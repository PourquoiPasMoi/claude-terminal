//! The memory as a picture: its notes, how they refer to each other, and
//! what the journals say about where each one came from.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

use crate::{journal, memops, vault};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    /// The note's path relative to the memory folder.
    id: String,
    kind: &'static str,
    title: String,
    summary: String,
    bytes: u64,
    lines: usize,
    modified: u64,
    created: u64,
    /// How many times it was written to, and read.
    learned: usize,
    recalled: usize,
    last_learned: Option<u64>,
}

#[derive(Serialize, PartialEq, Eq, Hash, Clone)]
pub struct Edge {
    pub(crate) from: String,
    pub(crate) to: String,
    /// "ref": one names the other. "project": a lesson or design note about a project.
    kind: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    notes: usize,
    bytes: u64,
    events: usize,
    conversations: usize,
    last_event: Option<u64>,
}

#[derive(Serialize)]
pub struct Graph {
    dir: String,
    nodes: Vec<Node>,
    links: Vec<Edge>,
    stats: Stats,
}

#[derive(Serialize)]
pub struct Note {
    id: String,
    text: String,
    modified: u64,
    /// It came out of the vault, where it has this name and title.
    #[serde(skip_serializing_if = "Option::is_none")]
    protected: Option<Protected>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Protected {
    path: String,
    title: String,
    /// It holds the protected lines of the ordinary note of that name.
    part_of_note: bool,
}

fn kind_of(id: &str) -> &'static str {
    if id == memops::INDEX {
        return "index";
    }
    match id.split_once('/').map(|(folder, _)| folder) {
        Some("soul") => "soul",
        Some("projects") => "project",
        Some("lessons") => "lesson",
        Some("design") => "design",
        Some("skills") => "skill",
        _ => "other",
    }
}

fn stem(id: &str) -> &str {
    id.rsplit('/').next().unwrap_or(id).trim_end_matches(".md")
}

fn short(text: &str) -> String {
    let text = text.replace("**", "").replace('`', "");
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.chars().count() <= 160 {
        return text;
    }
    format!("{}…", text.chars().take(159).collect::<String>().trim_end())
}

pub(crate) fn title_of(id: &str, text: &str) -> String {
    let first = text.lines().find_map(|l| l.strip_prefix("# ")).unwrap_or("").trim();
    let first = first.strip_prefix("Project:").unwrap_or(first).trim();
    if first.is_empty() { stem(id).to_string() } else { first.chars().take(120).collect() }
}

/// The first sentence of a note that is not a heading.
fn first_words(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with(['#', '`', '|', '>']) && *l != "---").unwrap_or("");
    let line = line.trim_start_matches(['-', '*', ' ']);
    short(line.split_inclusive(". ").next().unwrap_or(line))
}

/// `target`, written in the note `from`, as a path from the memory folder.
fn resolve(from: &str, target: &str) -> Option<String> {
    let target = target.split(['#', '?', ' ']).next()?.replace('\\', "/");
    if !target.ends_with(".md") || target.contains(':') || target.starts_with('/') {
        return None;
    }
    let mut parts: Vec<&str> = from.split('/').collect();
    parts.pop();
    for part in target.split('/') {
        match part {
            "." | "" => {}
            ".." => {
                parts.pop()?;
            }
            p => parts.push(p),
        }
    }
    Some(parts.join("/"))
}

/// What a text points to: `](path.md)` and `[[name]]`.
fn pointers(text: &str) -> (Vec<&str>, Vec<&str>) {
    let links = text.split("](").skip(1).filter_map(|r| r.split(')').next()).collect();
    let names = text.split("[[").skip(1).filter_map(|r| r.split("]]").next()).filter(|n| !n.is_empty() && n.len() < 100 && !n.contains('\n')).collect();
    (links, names)
}

/// Whether `text` (lower case) has `name` as words of their own.
fn names(text: &str, name: &str) -> bool {
    let letter = |c: Option<char>| c.is_some_and(|c| c.is_alphanumeric());
    text.match_indices(name).any(|(i, _)| !letter(text[..i].chars().next_back()) && !letter(text[i + name.len()..].chars().next()))
}

pub(crate) fn links(notes: &[(String, String)]) -> Vec<Edge> {
    let ids: HashMap<String, &str> = notes.iter().map(|(id, _)| (id.to_lowercase(), id.as_str())).collect();
    let mut by_name: HashMap<String, &str> = HashMap::new();
    for (id, _) in notes {
        by_name.entry(stem(id).to_lowercase()).or_insert(id);
    }
    let mut out = HashSet::new();
    for (id, text) in notes {
        let (paths, called) = pointers(text);
        let mut add = |to: Option<&&str>, kind: &'static str| {
            if let Some(to) = to.filter(|to| **to != id) {
                out.insert(Edge { from: id.clone(), to: to.to_string(), kind });
            }
        };
        for path in paths {
            // Some notes write their links from the memory folder.
            let near = resolve(id, path).and_then(|p| ids.get(&p.to_lowercase()));
            add(near.or_else(|| resolve("", path).and_then(|p| ids.get(&p.to_lowercase()))), "ref");
        }
        for name in called {
            let name = name.split('|').next().unwrap_or(name).trim().trim_end_matches(".md").to_lowercase();
            add(ids.get(&format!("{name}.md")).or_else(|| by_name.get(stem(&name))), "ref");
        }
        if matches!(kind_of(id), "lesson" | "design") {
            let lower = text.to_lowercase();
            for (project, _) in notes.iter().filter(|(p, _)| kind_of(p) == "project") {
                let name = stem(project).to_lowercase();
                let same = kind_of(id) == "design" && stem(id).eq_ignore_ascii_case(&name);
                if same || (name.len() >= 4 && (names(&lower, &name) || names(&lower, &name.replace('-', " ")))) {
                    add(Some(&project.as_str()), "project");
                }
            }
        }
    }
    let mut out: Vec<Edge> = out.into_iter().collect();
    out.sort_by(|a, b| (&a.from, &a.to, a.kind).cmp(&(&b.from, &b.to, b.kind)));
    out
}

fn graph(memory: &Path) -> Graph {
    let events = journal::events(memory);
    #[derive(Default)]
    struct Seen {
        first: u64,
        last: Option<u64>,
        learned: usize,
        recalled: usize,
    }
    let mut seen: HashMap<String, Seen> = HashMap::new();
    for e in events.iter().filter(|e| e["kind"] != "delete") {
        let time = e["time"].as_u64().unwrap_or(0);
        for note in journal::notes_of(e) {
            let s = seen.entry(note.to_string()).or_default();
            if e["kind"] == "recall" {
                s.recalled += 1;
                continue;
            }
            if s.learned == 0 {
                s.first = time;
            }
            s.learned += 1;
            s.last = Some(time);
        }
    }
    let about: HashMap<String, String> = memops::index_entries(memory).into_iter().collect();
    let files: Vec<(String, u64, u64)> = crate::brain::notes(memory).into_iter().filter(|(id, ..)| id.ends_with(".md") && !memops::merged_away(memory, id)).collect();
    let texts: Vec<(String, String)> = files.iter().map(|(id, ..)| (id.clone(), memops::read(&memory.join(id)).unwrap_or_default())).collect();
    let mut nodes: Vec<Node> = files
        .iter()
        .zip(&texts)
        .map(|((id, bytes, modified), (_, text))| {
            let s = seen.remove(id).unwrap_or_default();
            let born = fs::metadata(memory.join(id)).and_then(|m| m.created()).ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
            Node {
                kind: kind_of(id),
                title: title_of(id, text),
                summary: about.get(id).filter(|a| !a.is_empty()).map(|a| short(a)).unwrap_or_else(|| first_words(text)),
                bytes: *bytes,
                lines: text.lines().count(),
                modified: *modified,
                // A copied file is "created" after it was last changed.
                created: if s.first > 0 { s.first } else { born.unwrap_or(*modified).min(*modified) },
                learned: s.learned,
                recalled: s.recalled,
                last_learned: s.last,
                id: id.clone(),
            }
        })
        .collect();
    let mut links = links(&texts);
    let vault = vault::open(memory);
    for (id, bytes, modified) in crate::brain::notes(memory).into_iter().filter(|(id, ..)| vault::sealed(id)) {
        let s = seen.remove(&id).unwrap_or_default();
        let note = vault.as_ref().and_then(|v| v.read(&id).ok());
        if let Some(n) = note.as_ref().filter(|n| texts.iter().any(|(t, _)| *t == n.path)) {
            links.push(Edge { from: id.clone(), to: n.path.clone(), kind: "ref" });
        }
        nodes.push(Node {
            kind: "protected",
            lines: note.as_ref().map(|n| n.text.lines().count()).unwrap_or(0),
            title: note.map(|n| n.title).unwrap_or_else(|| "Protected note".into()),
            summary: String::new(),
            bytes,
            modified,
            created: if s.first > 0 { s.first } else { modified },
            learned: s.learned,
            recalled: s.recalled,
            last_learned: s.last,
            id,
        });
    }
    let talks: HashSet<&str> = events.iter().filter(|e| e["kind"] == "learn" && e["source"].is_null()).filter_map(|e| e["session"].as_str()).collect();
    Graph {
        dir: memory.to_string_lossy().into_owned(),
        stats: Stats { notes: nodes.len(), bytes: nodes.iter().map(|n| n.bytes).sum(), events: events.len(), conversations: talks.len(), last_event: events.last().and_then(|e| e["time"].as_u64()) },
        links,
        nodes,
    }
}

fn history(memory: &Path, id: Option<&str>, limit: usize) -> Vec<Value> {
    let mut events = journal::events(memory);
    events.reverse();
    events.into_iter().filter(|e| id.map_or(true, |id| journal::notes_of(e).contains(&id))).take(limit).map(whole).collect()
}

/// An event with every field the view reads, whatever kind it is.
fn whole(mut event: Value) -> Value {
    for key in ["computer", "project", "cwd", "session", "transcript", "model", "summary"] {
        if !event[key].is_string() {
            event[key] = "".into();
        }
    }
    for key in ["digestChars", "inputTokens", "outputTokens"] {
        if !event[key].is_u64() {
            event[key] = 0.into();
        }
    }
    if !event["changes"].is_array() {
        event["changes"] = Value::Array(Vec::new());
    }
    event
}

/// Every note of the memory, how they are joined, and the totals.
#[tauri::command(async)]
pub fn brain_graph(app: AppHandle) -> Graph {
    graph(&crate::brain::dir(&app))
}

/// One note's text.
#[tauri::command(async)]
pub fn brain_note(app: AppHandle, id: String) -> Result<Note, String> {
    let dir = crate::brain::dir(&app);
    let path = crate::brain::note_path(&dir, &id).ok_or("Not a note of the memory.")?;
    let bytes = fs::read(&path).map_err(|e| format!("{id}: {e}"))?;
    let modified = fs::metadata(&path).ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
    if vault::inside(&id) {
        let note = vault::open(&dir).ok_or_else(|| vault::closed(&dir))?.unseal(&crate::brain::note_id(&dir, &path), &bytes)?;
        return Ok(Note { id, text: note.text, modified, protected: Some(Protected { path: note.path, title: note.title, part_of_note: note.companion }) });
    }
    Ok(Note { id, text: String::from_utf8_lossy(&bytes).into_owned(), modified, protected: None })
}

/// What happened to the memory, or to one note of it, newest first.
#[tauri::command(async)]
pub fn brain_history(app: AppHandle, id: Option<String>, limit: u32) -> Vec<Value> {
    history(&crate::brain::dir(&app), id.as_deref(), limit as usize)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_picture_joins_notes_and_their_history() {
        let m = std::env::temp_dir().join(format!("ct-graph-{}", std::process::id()));
        let _ = fs::remove_dir_all(&m);
        let put = |id: &str, text: &str| memops::write_whole(&m.join(id), text.as_bytes()).unwrap();
        put("INDEX.md", "# Index\n## Projects\n- [shop](projects/shop-site.md) — sells things\n");
        put("projects/shop-site.md", "# Project: Shop\n\nA shop. See [lag](../lessons/lag.md) and [[SOUL]].\n");
        put("lessons/lag.md", "# Lag\n\n**Problem:** the Shop Site froze. More.\n");
        put("design/shop-site.md", "thin lines");
        put("soul/SOUL.md", "# Who\n");
        put("lessons/files/x.js", "code");
        // Not drawn: it only says where its text went.
        put("lessons/slow.md", "# Merged into lag\n\nAll of this note is now in [lag](lag.md) (2027-01-01). This pointer can be deleted on all computers.\n");
        let change = |note: &str| json!([{ "note": note, "op": "append" }]);
        journal::append(&m, "A", &json!({ "time": 50, "kind": "learn", "computer": "A", "session": "s1", "toOffset": 9, "changes": change("lessons/lag.md") })).unwrap();
        journal::append(&m, "B", &json!({ "time": 70, "kind": "write", "computer": "B", "note": "lessons/lag.md", "changes": change("lessons/lag.md") })).unwrap();
        journal::append(&m, "B", &json!({ "time": 80, "kind": "recall", "computer": "B", "note": "lessons/lag.md" })).unwrap();
        let g = graph(&m);
        let node = |id: &str| g.nodes.iter().find(|n| n.id == id).unwrap();
        let lag = node("lessons/lag.md");
        assert_eq!((lag.kind, lag.learned, lag.recalled, lag.created, lag.last_learned), ("lesson", 2, 1, 50, Some(70)));
        assert_eq!(lag.summary, "Problem: the Shop Site froze.");
        let shop = node("projects/shop-site.md");
        assert_eq!((shop.kind, shop.title.as_str(), shop.summary.as_str()), ("project", "Shop", "sells things"));
        assert_eq!((node("INDEX.md").kind, node("soul/SOUL.md").kind, g.nodes.len()), ("index", "soul", 5));
        let edge = |from: &str, to: &str, kind: &str| g.links.iter().any(|l| l.from == from && l.to == to && l.kind == kind);
        assert!(edge("INDEX.md", "projects/shop-site.md", "ref"));
        assert!(edge("projects/shop-site.md", "lessons/lag.md", "ref") && edge("projects/shop-site.md", "soul/SOUL.md", "ref"));
        assert!(edge("lessons/lag.md", "projects/shop-site.md", "project") && edge("design/shop-site.md", "projects/shop-site.md", "project"));
        assert_eq!((g.links.len(), g.stats.events, g.stats.conversations, g.stats.last_event), (5, 3, 1, Some(80)));
        assert_eq!(history(&m, Some("lessons/lag.md"), 2).iter().map(|e| e["time"].as_u64().unwrap()).collect::<Vec<_>>(), [80, 70]);
        assert_eq!(history(&m, Some("soul/SOUL.md"), 9).len(), 0);
        assert_eq!(history(&m, None, 9).len(), 3);
        let recall = &history(&m, None, 1)[0];
        assert_eq!((&recall["note"], &recall["changes"], &recall["summary"], &recall["inputTokens"]), (&json!("lessons/lag.md"), &json!([]), &json!(""), &json!(0)));
        let shape = serde_json::to_value(&g).unwrap();
        assert!(shape["nodes"][0].get("lastLearned").is_some() && shape["stats"].get("lastEvent").is_some());
        let _ = fs::remove_dir_all(&m);
    }

    /// The picture of a real memory folder: CT_TEST_MEMORY=<folder> cargo test real_memory -- --ignored --nocapture
    #[test]
    #[ignore]
    fn a_real_memory_can_be_drawn() {
        let begun = std::time::Instant::now();
        let m = std::env::var("CT_TEST_MEMORY").unwrap();
        let g = graph(Path::new(&m));
        println!("{} notes, {} links ({} to projects), {} ms", g.nodes.len(), g.links.len(), g.links.iter().filter(|l| l.kind == "project").count(), begun.elapsed().as_millis());
        println!("slim index: {} chars", memops::slim_index(Path::new(&m), 80).len());
    }
}
