//! The PLAN tab: a list of plans per project, each with its steps and
//! whether they are done. Kept in the app data folder (one file per
//! project). Claude reads and changes it through the app's MCP tools
//! (plan_read, plan_add, plan_update), the operator panel through the
//! commands below; every change goes through `apply`, one at a time.

use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

/// Longest plan title or step text kept.
const MAX_TEXT: usize = 400;
/// Most steps one plan_add call can add.
const MAX_STEPS: usize = 60;

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct PlanDoc {
    #[serde(default)]
    next: u32,
    #[serde(default)]
    plans: Vec<Plan>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Plan {
    id: String,
    title: String,
    created: u64,
    #[serde(default)]
    items: Vec<Step>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Step {
    id: String,
    text: String,
    /// "todo", "doing" or "done".
    status: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    note: String,
    /// When it was marked done (ms), 0 if not.
    #[serde(default)]
    done: u64,
    /// "claude" or "you".
    #[serde(default)]
    by: String,
}

/// One change to a project's plans.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PlanOp {
    AddPlan { title: String, steps: Vec<String> },
    AddSteps { plan: String, steps: Vec<String> },
    SetStatus { id: String, status: String, #[serde(default)] note: Option<String> },
    Edit { id: String, text: String },
    Remove { id: String },
}

/// How Claude is told to use the PLAN tab (Settings).
pub struct PlanMode(Mutex<(bool, bool)>);

impl Default for PlanMode {
    fn default() -> Self {
        // On, and Claude asks before adding a plan.
        Self(Mutex::new((true, true)))
    }
}

/// Changes go one at a time, so Claude and the panel never overwrite each other.
static LOCK: Mutex<()> = Mutex::new(());

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The same folder however it is written (case, slashes, a trailing slash).
pub(crate) fn project_key(root: &str) -> String {
    root.trim().trim_end_matches(['/', '\\']).replace('\\', "/").to_lowercase()
}

fn plan_file(app: &AppHandle, root: &str) -> Option<PathBuf> {
    project_file(app, "plans", root)
}

/// The file kept for a project in a folder of the app data (plans, questions).
pub(crate) fn project_file(app: &AppHandle, folder: &str, root: &str) -> Option<PathBuf> {
    let key = project_key(root);
    if key.is_empty() {
        return None;
    }
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in key.bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let tail: String = key.rsplit('/').next().unwrap_or("project").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect();
    app.path().app_data_dir().ok().map(|d| d.join(folder).join(format!("{tail}-{hash:016x}.json")))
}

fn load(app: &AppHandle, root: &str) -> PlanDoc {
    plan_file(app, root).and_then(|p| fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(app: &AppHandle, root: &str, doc: &PlanDoc) -> Result<(), String> {
    let path = plan_file(app, root).ok_or("no app data folder")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, serde_json::to_vec_pretty(doc).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

fn clean(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    line.chars().take(MAX_TEXT).collect()
}

fn steps_from(plan: &mut Plan, texts: &[String], by: &str) -> Vec<String> {
    let mut n = plan.items.iter().filter_map(|s| s.id.rsplit('.').next()?.parse::<u32>().ok()).max().unwrap_or(0);
    let mut ids = Vec::new();
    for text in texts.iter().map(|t| clean(t)).filter(|t| !t.is_empty()).take(MAX_STEPS) {
        n += 1;
        let id = format!("{}.{n}", plan.id);
        ids.push(id.clone());
        plan.items.push(Step { id, text, status: "todo".into(), note: String::new(), done: 0, by: by.into() });
    }
    ids
}

/// Apply one change to a doc; returns a short line saying what happened.
pub(crate) fn apply_op(doc: &mut PlanDoc, op: PlanOp, by: &str) -> Result<String, String> {
    match op {
        PlanOp::AddPlan { title, steps } => {
            let title = clean(&title);
            if title.is_empty() {
                return Err("A plan needs a title.".into());
            }
            doc.next = doc.next.max(doc.plans.iter().filter_map(|p| p.id.trim_start_matches('P').parse::<u32>().ok()).max().unwrap_or(0)) + 1;
            let mut plan = Plan { id: format!("P{}", doc.next), title, created: now(), items: Vec::new() };
            let ids = steps_from(&mut plan, &steps, by);
            let id = plan.id.clone();
            doc.plans.push(plan);
            Ok(format!("Added plan {id} with {} steps ({}).", ids.len(), ids.join(", ")))
        }
        PlanOp::AddSteps { plan, steps } => {
            let p = doc.plans.iter_mut().find(|p| p.id.eq_ignore_ascii_case(plan.trim())).ok_or_else(|| format!("No plan {plan}."))?;
            let ids = steps_from(p, &steps, by);
            Ok(format!("Added {} steps to {} ({}).", ids.len(), p.id, ids.join(", ")))
        }
        PlanOp::SetStatus { id, status, note } => {
            let status = match status.trim().to_lowercase().as_str() {
                "todo" | "to do" | "open" => "todo",
                "doing" | "in progress" | "started" => "doing",
                "done" | "finished" | "complete" | "completed" => "done",
                other => return Err(format!("Unknown status \"{other}\": use todo, doing or done.")),
            };
            let id = id.trim();
            // A whole plan: every step gets the status.
            if let Some(p) = doc.plans.iter_mut().find(|p| p.id.eq_ignore_ascii_case(id)) {
                for s in &mut p.items {
                    set_status(s, status);
                }
                return Ok(format!("Marked every step of {} {status}.", p.id));
            }
            let step = doc.plans.iter_mut().flat_map(|p| p.items.iter_mut()).find(|s| s.id.eq_ignore_ascii_case(id)).ok_or_else(|| format!("No step {id}. Use plan_read to see the ids."))?;
            set_status(step, status);
            if let Some(note) = note {
                step.note = clean(&note);
            }
            Ok(format!("Marked {} {status}.", step.id))
        }
        PlanOp::Edit { id, text } => {
            let text = clean(&text);
            if text.is_empty() {
                return Err("The text is empty.".into());
            }
            let id = id.trim();
            if let Some(p) = doc.plans.iter_mut().find(|p| p.id.eq_ignore_ascii_case(id)) {
                p.title = text;
                return Ok(format!("Renamed {}.", p.id));
            }
            let step = doc.plans.iter_mut().flat_map(|p| p.items.iter_mut()).find(|s| s.id.eq_ignore_ascii_case(id)).ok_or_else(|| format!("No step {id}."))?;
            step.text = text;
            Ok(format!("Changed {}.", step.id))
        }
        PlanOp::Remove { id } => {
            let id = id.trim();
            let before = doc.plans.len();
            doc.plans.retain(|p| !p.id.eq_ignore_ascii_case(id));
            if doc.plans.len() != before {
                return Ok(format!("Removed plan {id}."));
            }
            for p in &mut doc.plans {
                let n = p.items.len();
                p.items.retain(|s| !s.id.eq_ignore_ascii_case(id));
                if p.items.len() != n {
                    return Ok(format!("Removed {id}."));
                }
            }
            Err(format!("No step or plan {id}."))
        }
    }
}

fn set_status(step: &mut Step, status: &str) {
    if step.status != status {
        step.done = if status == "done" { now() } else { 0 };
    }
    step.status = status.into();
}

/// Load, change, save and tell the UI, all under the lock.
fn apply(app: &AppHandle, root: &str, op: PlanOp, by: &str) -> Result<(String, PlanDoc), String> {
    let _guard = LOCK.lock().map_err(|_| "busy")?;
    let mut doc = load(app, root);
    let said = apply_op(&mut doc, op, by)?;
    save(app, root, &doc)?;
    let _ = app.emit("plan-changed", json!({ "root": project_key(root), "by": by }));
    Ok((said, doc))
}

/// Move the plans titled `titles` from one list to another, renumbered.
fn transfer(from: &mut PlanDoc, to: &mut PlanDoc, titles: &[String]) -> usize {
    let wanted: Vec<String> = titles.iter().map(|t| clean(t)).collect();
    let (moving, staying): (Vec<Plan>, Vec<Plan>) = std::mem::take(&mut from.plans).into_iter().partition(|p| wanted.contains(&p.title));
    from.plans = staying;
    let count = moving.len();
    for mut plan in moving {
        let used = to.plans.iter().filter_map(|p| p.id.trim_start_matches('P').parse::<u32>().ok()).max().unwrap_or(0);
        to.next = to.next.max(used) + 1;
        plan.id = format!("P{}", to.next);
        for (n, step) in plan.items.iter_mut().enumerate() {
            step.id = format!("{}.{}", plan.id, n + 1);
        }
        to.plans.push(plan);
    }
    count
}

/// A chat became a project: the plans it made go there with it.
pub(crate) fn carry(app: &AppHandle, from: &str, to: &str, titles: &[String]) -> Result<(), String> {
    if titles.is_empty() {
        return Ok(());
    }
    let _guard = LOCK.lock().map_err(|_| "busy")?;
    let mut old = load(app, from);
    let mut new = load(app, to);
    if transfer(&mut old, &mut new, titles) == 0 {
        return Ok(());
    }
    // Written where they go before they leave where they were.
    save(app, to, &new)?;
    save(app, from, &old)?;
    let _ = app.emit("plan-changed", json!({ "root": project_key(to), "by": "you" }));
    Ok(())
}

// ---- commands for the operator panel ----------------------------------------------

#[tauri::command]
pub fn plan_load(app: AppHandle, root: String) -> PlanDoc {
    load(&app, &root)
}

#[tauri::command]
pub fn plan_change(app: AppHandle, root: String, op: PlanOp) -> Result<PlanDoc, String> {
    apply(&app, &root, op, "you").map(|(_, doc)| doc)
}

/// Settings: whether Claude uses the PLAN tab, and whether it asks first.
#[tauri::command]
pub fn plan_configure(state: State<'_, PlanMode>, enabled: bool, ask: bool) {
    if let Ok(mut m) = state.0.lock() {
        *m = (enabled, ask);
    }
}

fn mode(app: &AppHandle) -> (bool, bool) {
    app.state::<PlanMode>().0.lock().map(|m| *m).unwrap_or((true, true))
}

// ---- MCP: what Claude sees -----------------------------------------------------------

/// Lines added to the MCP server's instructions (empty when turned off).
pub(crate) fn instructions(app: &AppHandle) -> String {
    let (on, ask) = mode(app);
    if !on {
        return String::new();
    }
    let adding = if ask {
        "ask the user in one short line whether to add it to the PLAN tab, and only if they say yes, add it with plan_add"
    } else {
        "add it to the PLAN tab with plan_add right away (no need to ask) and say in one short line that you did"
    };
    format!(
        "\n- PLAN tab: Claude Terminal keeps a list of plans and their steps for each project, shown in its PLAN tab, so the user can see what is done and what is left. `project` is always your working directory (the project folder).\n\
         \x20 - At the start of a task, call plan_read to see the open steps.\n\
         \x20 - Whenever you make a plan or break work into steps (plan mode, a to-do list, a numbered proposal), {adding}: a short title and one short line per step.\n\
         \x20 - When you start a step that is on the plan, plan_update it to doing; when it is finished, plan_update it to done (with a short note if useful). If finished work clearly matches an open step, mark it done even if you didn't add it.\n\
         \x20 - Never add things the user declined, and don't mark a step done before the work is really finished."
    )
}

pub(crate) fn tools() -> Vec<Value> {
    let s = |d: &str| json!({ "type": "string", "description": d });
    let project = s("The project folder: your working directory, as a full path");
    vec![
        crate::brain::tool("plan_read", "Read the project's plans from Claude Terminal's PLAN tab: every plan and step with its id and status (todo, doing, done).", json!({ "project": project }), &["project"]),
        crate::brain::tool(
            "plan_add",
            "Add a plan with its steps to the project's PLAN tab, or more steps to an existing plan (give `plan`). Keep the title and each step to one short line.",
            json!({
                "project": project,
                "title": s("The plan's title (ignored when `plan` is given)"),
                "steps": { "type": "array", "items": { "type": "string" }, "description": "One short line per step, in order" },
                "plan": s("Id of an existing plan to add the steps to, e.g. P2 (optional)"),
            }),
            &["project", "steps"],
        ),
        crate::brain::tool(
            "plan_update",
            "Mark a step (e.g. P2.3), or every step of a plan (e.g. P2), as todo, doing or done in the project's PLAN tab.",
            json!({ "project": project, "id": s("Step id like P2.3, or a plan id like P2"), "status": s("todo, doing or done"), "note": s("A short note, e.g. what was done (optional)") }),
            &["project", "id", "status"],
        ),
    ]
}

fn summary(doc: &PlanDoc) -> String {
    if doc.plans.is_empty() {
        return "No plans yet for this project.".into();
    }
    let mut out = String::new();
    for p in &doc.plans {
        let done = p.items.iter().filter(|s| s.status == "done").count();
        out.push_str(&format!("{} {} ({done}/{} done)\n", p.id, p.title, p.items.len()));
        for s in &p.items {
            let mark = match s.status.as_str() {
                "done" => "[x]",
                "doing" => "[~]",
                _ => "[ ]",
            };
            out.push_str(&format!("  {mark} {} {}", s.id, s.text));
            if !s.note.is_empty() {
                out.push_str(&format!(" ({})", s.note));
            }
            out.push('\n');
        }
    }
    out
}

/// Run a plan tool; None when `name` is not one.
pub(crate) fn call(app: &AppHandle, name: &str, args: &Value) -> Option<Result<String, String>> {
    let text = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    if !name.starts_with("plan_") {
        return None;
    }
    if !mode(app).0 {
        return Some(Err("The PLAN tab is turned off in Claude Terminal (Settings > General).".into()));
    }
    let project = text("project");
    if project_key(&project).is_empty() {
        return Some(Err("Give `project`: your working directory.".into()));
    }
    let steps: Vec<String> = args.get("steps").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
    Some(match name {
        "plan_read" => Ok(summary(&load(app, &project))),
        "plan_add" => {
            let plan = text("plan");
            let op = if plan.trim().is_empty() { PlanOp::AddPlan { title: text("title"), steps } } else { PlanOp::AddSteps { plan, steps } };
            apply(app, &project, op, "claude").map(|(said, _)| said)
        }
        "plan_update" => {
            let note = args.get("note").and_then(Value::as_str).map(str::to_string);
            apply(app, &project, PlanOp::SetStatus { id: text("id"), status: text("status"), note }, "claude").map(|(said, _)| said)
        }
        _ => Err(format!("Unknown tool {name}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chats_own_plans_follow_it_into_its_project() {
        let (mut chats, mut project) = (PlanDoc::default(), PlanDoc::default());
        for title in ["Shop", "Another chat's"] {
            apply_op(&mut chats, PlanOp::AddPlan { title: title.into(), steps: vec!["one".into()] }, "claude").unwrap();
        }
        apply_op(&mut project, PlanOp::AddPlan { title: "Already here".into(), steps: vec![] }, "you").unwrap();
        assert_eq!(transfer(&mut chats, &mut project, &["Shop".into()]), 1);
        assert_eq!(chats.plans.len(), 1);
        assert_eq!((project.plans[1].id.as_str(), project.plans[1].items[0].id.as_str()), ("P2", "P2.1"));
    }

    #[test]
    fn adds_and_marks_steps() {
        let mut doc = PlanDoc::default();
        apply_op(&mut doc, PlanOp::AddPlan { title: "Live map".into(), steps: vec!["Hook fields".into(), " ".into(), "Comet".into()] }, "claude").unwrap();
        assert_eq!(doc.plans[0].id, "P1");
        assert_eq!(doc.plans[0].items.len(), 2);
        assert_eq!(doc.plans[0].items[1].id, "P1.2");
        apply_op(&mut doc, PlanOp::SetStatus { id: "p1.2".into(), status: "Done".into(), note: Some("works".into()) }, "claude").unwrap();
        assert_eq!(doc.plans[0].items[1].status, "done");
        assert!(doc.plans[0].items[1].done > 0);
        apply_op(&mut doc, PlanOp::AddSteps { plan: "P1".into(), steps: vec!["Docs".into()] }, "you").unwrap();
        assert_eq!(doc.plans[0].items[2].id, "P1.3");
        apply_op(&mut doc, PlanOp::AddPlan { title: "Next".into(), steps: vec![] }, "you").unwrap();
        assert_eq!(doc.plans[1].id, "P2");
        assert!(apply_op(&mut doc, PlanOp::SetStatus { id: "P9.1".into(), status: "done".into(), note: None }, "claude").is_err());
        apply_op(&mut doc, PlanOp::Remove { id: "P1.1".into() }, "you").unwrap();
        assert_eq!(doc.plans[0].items.len(), 2);
    }

    #[test]
    fn same_folder_same_key() {
        assert_eq!(project_key("C:\\Users\\Me\\Proj\\"), project_key("c:/users/me/proj"));
    }
}
