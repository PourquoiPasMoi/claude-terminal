//! The QUESTIONS tab: what Claude wants to know from the user, one entry per
//! question, kept per project in the app data folder. Claude adds them
//! through the app's MCP tools (question_ask, question_read); the user
//! answers each in the operator panel, and the answer is sent to the
//! conversation as a message. Every change goes through `apply`.

use std::fs;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::plans::{project_file, project_key};

/// Longest question, option or answer kept.
const MAX_TEXT: usize = 2000;
/// Most questions one question_ask call can add, and options one can have.
const MAX_ASKED: usize = 30;
const MAX_OPTIONS: usize = 8;
/// Answered and skipped questions kept; older ones are dropped.
const MAX_CLOSED: usize = 200;

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct QuestionDoc {
    #[serde(default)]
    next: u32,
    #[serde(default)]
    items: Vec<Question>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Question {
    id: String,
    text: String,
    /// Why it is asked, or what it is about (optional).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    context: String,
    /// Answers to pick from, when there are clear choices.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    options: Vec<String>,
    asked: u64,
    /// "open", "answered" or "skipped".
    status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    answer: String,
    /// When it was answered or skipped (ms), 0 while open.
    #[serde(default)]
    closed: u64,
}

/// A question as Claude hands it over.
pub(crate) struct Asked {
    text: String,
    context: String,
    options: Vec<String>,
}

/// One change made in the panel.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum QuestionOp {
    Answer { id: String, answer: String },
    Skip { id: String },
    Reopen { id: String },
    Remove { id: String },
    /// Forget every answered and skipped question.
    Clear,
}

/// Changes go one at a time, so Claude and the panel never overwrite each other.
static LOCK: Mutex<()> = Mutex::new(());

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn load(app: &AppHandle, root: &str) -> QuestionDoc {
    project_file(app, "questions", root).and_then(|p| fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(app: &AppHandle, root: &str, doc: &QuestionDoc) -> Result<(), String> {
    let path = project_file(app, "questions", root).ok_or("no app data folder")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(doc).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Trimmed, without blank lines at the ends, cut to the longest kept.
fn clean(text: &str) -> String {
    text.trim().chars().take(MAX_TEXT).collect()
}

fn one_line(text: &str) -> String {
    clean(&text.split_whitespace().collect::<Vec<_>>().join(" "))
}

/// Add questions; returns their ids. One already open with the same words is not added twice.
pub(crate) fn ask(doc: &mut QuestionDoc, asked: Vec<Asked>) -> Vec<String> {
    let mut ids = Vec::new();
    for q in asked.into_iter().take(MAX_ASKED) {
        let text = clean(&q.text);
        if text.is_empty() {
            continue;
        }
        if let Some(same) = doc.items.iter().find(|i| i.status == "open" && i.text.eq_ignore_ascii_case(&text)) {
            ids.push(same.id.clone());
            continue;
        }
        doc.next = doc.next.max(doc.items.iter().filter_map(|i| i.id.trim_start_matches('Q').parse::<u32>().ok()).max().unwrap_or(0)) + 1;
        let id = format!("Q{}", doc.next);
        ids.push(id.clone());
        let options = q.options.iter().map(|o| one_line(o)).filter(|o| !o.is_empty()).take(MAX_OPTIONS).collect();
        doc.items.push(Question { id, text, context: one_line(&q.context), options, asked: now(), status: "open".into(), answer: String::new(), closed: 0 });
    }
    ids
}

/// Apply one change from the panel.
pub(crate) fn apply_op(doc: &mut QuestionDoc, op: QuestionOp) -> Result<(), String> {
    let find = |doc: &mut QuestionDoc, id: &str| -> Result<usize, String> {
        doc.items.iter().position(|i| i.id.eq_ignore_ascii_case(id.trim())).ok_or_else(|| format!("No question {id}."))
    };
    match op {
        QuestionOp::Answer { id, answer } => {
            let answer = clean(&answer);
            if answer.is_empty() {
                return Err("The answer is empty.".into());
            }
            let at = find(doc, &id)?;
            let q = &mut doc.items[at];
            q.status = "answered".into();
            q.answer = answer;
            q.closed = now();
        }
        QuestionOp::Skip { id } => {
            let at = find(doc, &id)?;
            let q = &mut doc.items[at];
            q.status = "skipped".into();
            q.closed = now();
        }
        QuestionOp::Reopen { id } => {
            let at = find(doc, &id)?;
            let q = &mut doc.items[at];
            q.status = "open".into();
            q.closed = 0;
        }
        QuestionOp::Remove { id } => {
            let at = find(doc, &id)?;
            doc.items.remove(at);
        }
        QuestionOp::Clear => doc.items.retain(|i| i.status == "open"),
    }
    // The oldest closed ones go once there are too many.
    let closed = doc.items.iter().filter(|i| i.status != "open").count();
    if closed > MAX_CLOSED {
        let mut drop = closed - MAX_CLOSED;
        doc.items.retain(|i| {
            if i.status != "open" && drop > 0 {
                drop -= 1;
                return false;
            }
            true
        });
    }
    Ok(())
}

fn changed(app: &AppHandle, root: &str, by: &str, added: usize) {
    let _ = app.emit("questions-changed", json!({ "root": project_key(root), "by": by, "added": added }));
}

// ---- commands for the operator panel ----------------------------------------------

#[tauri::command]
pub fn questions_load(app: AppHandle, root: String) -> QuestionDoc {
    load(&app, &root)
}

#[tauri::command]
pub fn questions_change(app: AppHandle, root: String, op: QuestionOp) -> Result<QuestionDoc, String> {
    let _guard = LOCK.lock().map_err(|_| "busy")?;
    let mut doc = load(&app, &root);
    apply_op(&mut doc, op)?;
    save(&app, &root, &doc)?;
    changed(&app, &root, "you", 0);
    Ok(doc)
}

// ---- MCP: what Claude sees -----------------------------------------------------------

/// Lines added to the MCP server's instructions.
pub(crate) fn instructions() -> &'static str {
    "\n- QUESTIONS tab: Claude Terminal has a QUESTIONS tab for each project, where the user answers your questions one by one. `project` is always your working directory (the project folder).\n\
     \x20 - When you have questions for the user (more than one, or one that can wait while you carry on), do not list them in your reply: add them with question_ask, one entry per question, each one clear on its own without the rest of your message, with `options` when there are a few clear choices. Then say in one short line that your questions are in the QUESTIONS tab.\n\
     \x20 - Each answer comes back as a message in this conversation that starts with the question's id (\"Answer to Q3\"). Several can come one after the other, or together in one message that starts with \"Answers from the QUESTIONS tab:\" and lists each id with its answer. Meanwhile, do the work that does not depend on an answer, and do not repeat the questions in the chat.\n\
     \x20 - A single quick question in the middle of a back-and-forth can still be asked directly in the chat.\n\
     \x20 - Call question_read to see which questions are still open and what was answered (also after a new session starts, before asking again)."
}

pub(crate) fn tools() -> Vec<Value> {
    let s = |d: &str| json!({ "type": "string", "description": d });
    let project = s("The project folder: your working directory, as a full path");
    vec![
        crate::brain::tool(
            "question_ask",
            "Put questions for the user in the project's QUESTIONS tab of Claude Terminal. The user answers each one there and the answer arrives as a message in the conversation, starting with the question's id.",
            json!({
                "project": project,
                "questions": {
                    "type": "array",
                    "description": "One entry per question, in the order to answer them",
                    "items": {
                        "type": "object",
                        "properties": {
                            "question": s("The question, clear on its own"),
                            "context": s("One short line on why you ask or what it decides (optional)"),
                            "options": { "type": "array", "items": { "type": "string" }, "description": "A few answers to pick from, when the choices are clear (optional; the user can always write their own)" },
                        },
                        "required": ["question"],
                    },
                },
            }),
            &["project", "questions"],
        ),
        crate::brain::tool("question_read", "Read the project's QUESTIONS tab: the questions still open, and the latest answered or skipped ones with their answers.", json!({ "project": project }), &["project"]),
    ]
}

fn asked_from(args: &Value) -> Vec<Asked> {
    let list = args.get("questions").and_then(Value::as_array).cloned().unwrap_or_default();
    list.iter()
        .filter_map(|q| {
            // A bare string is a question too.
            if let Some(text) = q.as_str() {
                return Some(Asked { text: text.to_string(), context: String::new(), options: Vec::new() });
            }
            let text = q.get("question").or_else(|| q.get("text")).and_then(Value::as_str)?.to_string();
            let context = q.get("context").and_then(Value::as_str).unwrap_or("").to_string();
            let options = q.get("options").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            Some(Asked { text, context, options })
        })
        .collect()
}

fn summary(doc: &QuestionDoc) -> String {
    if doc.items.is_empty() {
        return "No questions in this project's QUESTIONS tab.".into();
    }
    let mut out = String::new();
    let open: Vec<&Question> = doc.items.iter().filter(|i| i.status == "open").collect();
    out.push_str(&format!("Open ({}):\n", open.len()));
    for q in &open {
        out.push_str(&format!("  {} {}\n", q.id, q.text));
    }
    let closed: Vec<&Question> = doc.items.iter().filter(|i| i.status != "open").collect();
    if !closed.is_empty() {
        out.push_str("Answered or skipped (latest last):\n");
        for q in closed.iter().rev().take(30).rev() {
            let answer = if q.status == "skipped" { "(skipped by the user)" } else { q.answer.as_str() };
            out.push_str(&format!("  {} {}\n    -> {}\n", q.id, q.text, answer));
        }
    }
    out
}

/// Run a question tool; None when `name` is not one.
pub(crate) fn call(app: &AppHandle, name: &str, args: &Value) -> Option<Result<String, String>> {
    if !name.starts_with("question_") {
        return None;
    }
    let project = args.get("project").and_then(Value::as_str).unwrap_or("").to_string();
    if project_key(&project).is_empty() {
        return Some(Err("Give `project`: your working directory.".into()));
    }
    Some(match name {
        "question_read" => Ok(summary(&load(app, &project))),
        "question_ask" => (|| {
            let asked = asked_from(args);
            if asked.is_empty() {
                return Err("Give `questions`: one entry per question.".to_string());
            }
            let _guard = LOCK.lock().map_err(|_| "busy")?;
            let mut doc = load(app, &project);
            let ids = ask(&mut doc, asked);
            if ids.is_empty() {
                return Err("Every question was empty.".to_string());
            }
            save(app, &project, &doc)?;
            changed(app, &project, "claude", ids.len());
            Ok(format!(
                "Added to the QUESTIONS tab: {}. Tell the user in one short line that your questions are there. Each answer will arrive as a message starting with its id.",
                ids.join(", ")
            ))
        })(),
        _ => Err(format!("Unknown tool {name}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn asked(text: &str) -> Asked {
        Asked { text: text.into(), context: String::new(), options: vec!["Yes".into(), " ".into(), "No".into()] }
    }

    #[test]
    fn asks_answers_and_clears() {
        let mut doc = QuestionDoc::default();
        let ids = ask(&mut doc, vec![asked("Dark or light?"), asked("  "), asked("Which port?")]);
        assert_eq!(ids, vec!["Q1", "Q2"]);
        assert_eq!(doc.items[0].options, vec!["Yes", "No"]);
        // The same open question is not added twice.
        assert_eq!(ask(&mut doc, vec![asked("dark or light?")]), vec!["Q1"]);
        assert_eq!(doc.items.len(), 2);

        apply_op(&mut doc, QuestionOp::Answer { id: "q1".into(), answer: " Dark \n".into() }).unwrap();
        assert_eq!((doc.items[0].status.as_str(), doc.items[0].answer.as_str()), ("answered", "Dark"));
        assert!(apply_op(&mut doc, QuestionOp::Answer { id: "Q2".into(), answer: "  ".into() }).is_err());
        assert!(apply_op(&mut doc, QuestionOp::Skip { id: "Q9".into() }).is_err());
        apply_op(&mut doc, QuestionOp::Skip { id: "Q2".into() }).unwrap();
        apply_op(&mut doc, QuestionOp::Reopen { id: "Q2".into() }).unwrap();
        assert!(summary(&doc).contains("Open (1)"));
        apply_op(&mut doc, QuestionOp::Clear).unwrap();
        assert_eq!(doc.items.len(), 1);
        // Ids are never reused.
        assert_eq!(ask(&mut doc, vec![asked("Another?")]), vec!["Q3"]);
    }

    #[test]
    fn reads_questions_as_strings_or_objects() {
        let args = json!({ "questions": ["One?", { "question": "Two?", "options": ["a", "b"], "context": "why" }, { "nothing": 1 }] });
        let list = asked_from(&args);
        assert_eq!(list.len(), 2);
        assert_eq!((list[1].text.as_str(), list[1].options.len(), list[1].context.as_str()), ("Two?", 2, "why"));
    }
}
