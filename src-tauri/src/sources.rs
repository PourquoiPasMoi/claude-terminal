//! What can be learned from besides Claude Code's own conversations.
//!
//! - "memory": the notes Claude Code keeps by itself for each project.
//! - "docs": each project's CLAUDE.md, README and handbooks, shortened.
//! - "codex": the sessions of the Codex program, if it was used here.
//! - "chats": what the Claude app has, from the account's data export (see `export.rs`).
//! - "subagents": what went wrong in the work of subagents, and the fix.
//!
//! Each gives pieces of text of the size a review reads. What was learned
//! from is in the journal, by the hash of a file or by the part of a
//! conversation, so no computer learns from the same thing twice.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use serde_json::Value;

use crate::export;
use crate::digest::{cut, digest_errors, typed, CHUNK};
use crate::journal::{self, Learned};
use crate::learn::{cwd_of, project_key, project_name};
use crate::netsync::same_path;
use crate::privacy::Private;

pub(crate) const KINDS: [&str; 5] = ["memory", "docs", "codex", "chats", "subagents"];
/// Where chats that belong to no folder are counted.
pub(crate) const CHATS: &str = "chats";

const MEMORY_FILE: usize = 8000;
/// What one project's documents may take at a time.
const DOCS: usize = 16_000;
const DOC: usize = 5000;
/// A document up to this size is read whole.
const WHOLE: usize = 2500;
const MAX_DOCS: usize = 60;
const ANSWER: usize = 1200;

/// A piece of a source, ready for a review.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Piece {
    pub source: &'static str,
    pub id: String,
    pub cwd: String,
    pub text: String,
    /// The part of a conversation, counted in its turns.
    pub from: u64,
    pub to: u64,
    /// Hashes of the files in it.
    pub marks: Vec<String>,
}

/// Where the sources are on this computer.
#[derive(Clone, Default)]
pub(crate) struct Places {
    /// Claude Code's conversations.
    pub talks: PathBuf,
    pub codex: PathBuf,
    /// Where the data export is, when the user gave one.
    pub export: Option<PathBuf>,
    /// The project folders known here.
    pub projects: Vec<String>,
    /// Folders that are never learned from.
    pub own: Vec<PathBuf>,
}

/// What was learned from on any computer. While the vault is open, only a
/// review that left nothing out counts: whatever had private facts that it
/// could not take is read again, until they are in there.
pub(crate) struct Known {
    marks: HashSet<String>,
    parts: Learned,
}

impl Known {
    pub(crate) fn of(events: &[Value], open: bool) -> Known {
        let counted: Vec<&Value> = events
            .iter()
            .filter(|e| e["kind"] == "learn" && e["source"].is_string())
            .filter(|e| !open || e["held"].as_u64().unwrap_or(0) == 0)
            .collect();
        let mut parts = Learned::new();
        for e in &counted {
            if let (Some(id), Some(to)) = (e["session"].as_str(), e["toOffset"].as_u64()) {
                parts.entry(id.to_string()).or_default().push((e["fromOffset"].as_u64().unwrap_or(0), to));
            }
        }
        Known { marks: counted.iter().flat_map(|e| e["marks"].as_array().into_iter().flatten()).filter_map(|m| m.as_str().map(str::to_string)).collect(), parts }
    }
}

fn mark(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex()[..32].to_string()
}

/// Every piece of these sources that is not learned from yet.
pub(crate) fn pieces(kinds: &[String], at: &Places, known: &Known, private: &Private) -> Result<Vec<Piece>, String> {
    let mut out = Vec::new();
    for kind in KINDS.iter().filter(|k| kinds.iter().any(|x| x == *k)) {
        match *kind {
            "memory" => memory(at, known, &mut out),
            "docs" => docs(at, known, &mut out),
            "codex" => codex(at, known, &mut out),
            "subagents" => subagents(at, known, &mut out),
            _ => {
                if let Some(file) = &at.export {
                    exported(file, known, &mut out)?;
                }
            }
        }
    }
    // The last part of an id says which conversation or agent it is.
    out.retain(|p| !p.text.trim().is_empty() && !p.id.split('/').any(|id| private.covers(&p.cwd, id)) && !at.own.iter().any(|o| Path::new(&p.cwd).starts_with(o) || same_path(&p.cwd, &o.to_string_lossy())));
    Ok(out)
}

/// Turns of a conversation in pieces of the size of a review, from the
/// first one that is not known.
fn slices(source: &'static str, id: &str, cwd: &str, turns: &[String], known: &Known, out: &mut Vec<Piece>) {
    let mut from = journal::reach(known.parts.get(id), 0, turns.len() as u64) as usize;
    while from < turns.len() {
        let (mut to, mut size) = (from, 0);
        while to < turns.len() && (to == from || size + turns[to].chars().count() < CHUNK) {
            size += turns[to].chars().count() + 1;
            to += 1;
        }
        out.push(Piece { source, id: id.into(), cwd: cwd.into(), text: turns[from..to].join("\n"), from: from as u64, to: to as u64, marks: Vec::new() });
        from = to;
    }
}

fn listed(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = fs::read_dir(dir).into_iter().flatten().flatten().map(|e| e.path()).collect();
    out.sort();
    out
}

fn name_of(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

fn is_md(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("md")) && path.is_file()
}

// ---- Claude Code's own memory ---------------------------------------------------------------

fn memory(at: &Places, known: &Known, out: &mut Vec<Piece>) {
    let mut met = HashSet::new();
    for dir in listed(&at.talks) {
        let mut files: Vec<PathBuf> = listed(&dir.join("memory")).into_iter().filter(|p| is_md(p)).collect();
        // MEMORY.md is the list of the others.
        if files.len() > 1 {
            files.retain(|f| name_of(f) != "MEMORY.md");
        }
        if files.is_empty() {
            continue;
        }
        let cwd = listed(&dir).iter().filter(|p| p.extension().is_some_and(|e| e == "jsonl")).find_map(|f| cwd_of(f)).unwrap_or_else(|| name_of(&dir));
        let mut piece = Piece { source: "memory", id: format!("memory:{}", name_of(&dir)), cwd, ..Piece::default() };
        for file in files {
            let Ok(bytes) = fs::read(&file) else { continue };
            let mark = mark(&bytes);
            // A moved projects folder has two folders with the same notes.
            if known.marks.contains(&mark) || !met.insert(mark.clone()) {
                continue;
            }
            let text = format!("FILE {}:\n{}\n\n", name_of(&file), cut(&String::from_utf8_lossy(&bytes).replace("\r\n", "\n"), MEMORY_FILE, ""));
            if !piece.text.is_empty() && piece.text.chars().count() + text.chars().count() > CHUNK {
                out.push(piece.clone());
                (piece.text, piece.marks) = (String::new(), Vec::new());
            }
            piece.text.push_str(&text);
            piece.marks.push(mark);
        }
        if !piece.marks.is_empty() {
            out.push(piece);
        }
    }
}

// ---- the documents of a project -----------------------------------------------------------------

/// The documents that say what a project is, the telling ones first.
fn documents(project: &Path) -> Vec<PathBuf> {
    fn under(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
        for path in listed(dir) {
            let name = name_of(&path);
            if name.starts_with('.') || ["node_modules", "target", "dist", "build", "vendor"].contains(&name.as_str()) {
                continue;
            }
            if is_md(&path) {
                out.push(path);
            } else if depth > 0 && path.is_dir() {
                under(&path, depth - 1, out);
            }
        }
    }
    let top = listed(project);
    let named = |name: &str| top.iter().filter(|p| p.is_file() && name_of(p).to_uppercase().starts_with(name)).cloned().collect::<Vec<_>>();
    let mut out = named("CLAUDE.MD");
    out.extend(named("README").into_iter().filter(|p| is_md(p) || p.extension().is_none_or(|e| e == "txt")));
    for dir in ["project-log", "devdocs", "docs"] {
        under(&project.join(dir), 2, &mut out);
    }
    out.truncate(MAX_DOCS);
    out
}

/// A document's headings, each with the first lines under it.
pub(crate) fn outline(text: &str) -> String {
    if text.chars().count() <= WHOLE {
        return text.trim().to_string();
    }
    let (mut out, mut left, mut fenced) = (Vec::new(), 3, false);
    for line in text.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced || line.trim().is_empty() {
            continue;
        }
        if line.starts_with('#') {
            out.push(line.trim().to_string());
            left = 2;
        } else if left > 0 {
            out.push(cut(line, 240, ""));
            left -= 1;
        }
    }
    cut(&out.join("\n"), DOC, "")
}

fn docs(at: &Places, known: &Known, out: &mut Vec<Piece>) {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    let mut met = HashSet::new();
    for project in &at.projects {
        if !Path::new(project).is_dir() || same_path(project, &home) || crate::chats::is_home(project) || !met.insert(project_key(project)) {
            continue;
        }
        let mut piece = Piece { source: "docs", id: format!("docs:{}", project_name(project)), cwd: project.clone(), ..Piece::default() };
        for file in documents(Path::new(project)) {
            let Ok(bytes) = fs::read(&file) else { continue };
            let mark = mark(&bytes);
            if known.marks.contains(&mark) || piece.marks.contains(&mark) {
                continue;
            }
            let name = file.strip_prefix(project).unwrap_or(&file).to_string_lossy().replace('\\', "/");
            let text = format!("FILE {name}:\n{}\n\n", outline(&String::from_utf8_lossy(&bytes).replace("\r\n", "\n")));
            // What does not fit is left for another time.
            if piece.text.chars().count() + text.chars().count() > DOCS {
                continue;
            }
            piece.text.push_str(&text);
            piece.marks.push(mark);
        }
        if !piece.marks.is_empty() {
            out.push(piece);
        }
    }
}

// ---- conversations in other forms -------------------------------------------------------------------

/// What was read of a file: reading it takes long, and a run asks for it
/// before every review. Kept in memory only, until the run is over.
type Turns = Vec<(String, Vec<String>)>;
type Kept = HashMap<PathBuf, (u64, u64, Arc<Turns>)>;
static READ: Mutex<Option<Kept>> = Mutex::new(None);

pub(crate) fn forget() {
    *READ.lock().unwrap_or_else(|e| e.into_inner()) = None;
    export::forget();
}

fn kept(file: &Path, read: impl FnOnce() -> Result<Turns, String>) -> Result<Arc<Turns>, String> {
    let meta = fs::metadata(file).map_err(|e| format!("{}: {e}", file.display()))?;
    let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
    if let Some((_, _, turns)) = READ.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|k| k.get(file)).filter(|(s, m, _)| (*s, *m) == (meta.len(), modified)) {
        return Ok(turns.clone());
    }
    let turns = Arc::new(read()?);
    READ.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_default().insert(file.to_path_buf(), (meta.len(), modified, turns.clone()));
    Ok(turns)
}

fn day(at: &str) -> String {
    at.chars().take(10).collect()
}

/// Every file below a folder.
fn below(dir: &Path, out: &mut Vec<PathBuf>) {
    for path in listed(dir) {
        if path.is_dir() {
            below(&path, out);
        } else {
            out.push(path);
        }
    }
}

/// Codex keeps one file of JSON lines per session, packed when it is old.
fn codex(at: &Places, known: &Known, out: &mut Vec<Piece>) {
    let mut files = Vec::new();
    for dir in ["sessions", "archived_sessions"] {
        below(&at.codex.join(dir), &mut files);
    }
    for file in files {
        let name = name_of(&file);
        if !name.ends_with(".jsonl") && !name.ends_with(".jsonl.zst") {
            continue;
        }
        let turns = kept(&file, || {
            let raw = fs::File::open(&file).map_err(|e| e.to_string())?;
            let lines: Box<dyn Read> = if name.ends_with(".zst") { Box::new(zstd::Decoder::new(raw).map_err(|e| e.to_string())?) } else { Box::new(raw) };
            Ok(codex_turns(BufReader::with_capacity(1 << 20, lines)))
        });
        match turns {
            Ok(turns) => turns.iter().for_each(|(cwd, t)| slices("codex", &format!("codex:{}", name.split(".jsonl").next().unwrap_or(&name)), cwd, t, known, out)),
            Err(e) => eprintln!("codex: {e}"),
        }
    }
}

/// What was typed in a session, and how each turn ended. One that a program
/// held gives nothing.
fn codex_turns(mut lines: impl BufRead) -> Turns {
    let (mut cwd, mut turns, mut line) = (String::new(), Vec::new(), Vec::new());
    loop {
        line.clear();
        if lines.read_until(b'\n', &mut line).unwrap_or(0) == 0 {
            break;
        }
        let text = String::from_utf8_lossy(&line);
        // Most of the bytes are tool output: left unparsed.
        if !["\"session_meta\"", "\"task_complete\"", "\"role\":\"user\""].iter().any(|w| text.contains(w)) {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(&text) else { continue };
        let p = &entry["payload"];
        match (entry["type"].as_str(), p["type"].as_str()) {
            (Some("session_meta"), _) => {
                if p["originator"].as_str().is_some_and(|o| o.contains("exec")) {
                    return Vec::new();
                }
                cwd = p["cwd"].as_str().unwrap_or("").to_string();
            }
            (_, Some("message")) if p["role"] == "user" => {
                let said: String = p["content"].as_array().into_iter().flatten().filter_map(|b| b["text"].as_str()).filter(|t| !t.trim_start().starts_with('<') && !t.starts_with("# AGENTS.md")).collect::<Vec<_>>().join("\n");
                let said = typed(&said);
                if !said.is_empty() {
                    turns.push(format!("--- {} ---\nUSER: {said}", day(entry["timestamp"].as_str().unwrap_or(""))));
                }
            }
            (_, Some("task_complete")) => turns.extend(p["last_agent_message"].as_str().filter(|t| !t.trim().is_empty()).map(|t| format!("AGENT: {}", cut(t, ANSWER, "")))),
            _ => {}
        }
    }
    if turns.is_empty() || cwd.is_empty() { Vec::new() } else { vec![(cwd, turns)] }
}

/// What failed in the work of subagents, with what was done next and their
/// last words. What they were told to do is not learned from.
fn subagents(at: &Places, known: &Known, out: &mut Vec<Piece>) {
    for file in agent_files(&at.talks) {
        let Some(session) = file.ancestors().find(|a| a.file_name().is_some_and(|n| n == "subagents")).and_then(Path::parent).map(name_of) else { continue };
        let turns = kept(&file, || {
            let Some(cwd) = cwd_of(&file) else { return Ok(Vec::new()) };
            let (mut from, mut turns) = (0, Vec::new());
            loop {
                let d = digest_errors(&file, from, CHUNK).map_err(|e| e.to_string())?;
                if !d.empty {
                    turns.push(d.text);
                }
                if !d.more {
                    break;
                }
                from = d.to;
            }
            Ok(if turns.is_empty() { Vec::new() } else { vec![(cwd, turns)] })
        });
        for (cwd, t) in turns.unwrap_or_default().iter() {
            slices("subagents", &format!("{session}/{}", name_of(&file).trim_end_matches(".jsonl")), cwd, t, known, out);
        }
    }
}

fn agent_files(talks: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for session in listed(talks).iter().flat_map(|d| listed(d)).filter(|p| p.is_dir()) {
        below(&session.join("subagents"), &mut out);
    }
    out.retain(|p| p.extension().is_some_and(|e| e == "jsonl"));
    out
}

// ---- the account's data export ------------------------------------------------------------------------

/// What an export has that was not learned from, in pieces of the size of a
/// review. Each text counts by its mark, so a chat that went on, or was
/// changed in the middle, only gives what is new in it.
fn exported(from: &Path, known: &Known, out: &mut Vec<Piece>) -> Result<(), String> {
    for item in &export::read(from)?.items {
        let mut piece = Piece { source: CHATS, id: item.id.clone(), cwd: item.cwd.clone(), ..Piece::default() };
        let mut size = 0;
        for (text, mark) in item.texts.iter().filter(|(_, m)| !known.marks.contains(m)) {
            let chars = text.chars().count() + 1;
            if size > 0 && size + chars > CHUNK {
                out.push(std::mem::replace(&mut piece, Piece { source: CHATS, id: item.id.clone(), cwd: item.cwd.clone(), ..Piece::default() }));
                size = 0;
            }
            if size == 0 {
                piece.text.clone_from(&item.head);
            }
            piece.text.push('\n');
            piece.text.push_str(text);
            piece.marks.push(mark.clone());
            size += chars;
        }
        if size > 0 {
            out.push(piece);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    struct Folder(PathBuf);
    impl Folder {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ct-sources-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Folder(dir)
        }
        fn put(&self, rel: &str, text: &str) -> PathBuf {
            let path = self.0.join(rel);
            crate::memops::write_whole(&path, text.as_bytes()).unwrap();
            path
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn nothing() -> Known {
        Known::of(&[], true)
    }

    fn of(kind: &str, at: &Places, known: &Known) -> Vec<Piece> {
        pieces(&[kind.to_string()], at, known, &Private::default()).unwrap()
    }

    /// What the journal has after a piece was learned from.
    fn learned(p: &Piece, held: u64) -> Value {
        json!({ "kind": "learn", "source": p.source, "session": p.id, "fromOffset": p.from, "toOffset": p.to, "marks": p.marks, "held": held })
    }

    #[test]
    fn the_built_in_memory_is_read_once_by_its_content() {
        let f = Folder::new("memory");
        let talk = json!({ "type": "user", "cwd": "C:\\Work\\Shop" }).to_string();
        for dir in ["C--Work-Shop", "B--Shop"] {
            f.put(&format!("{dir}/s.jsonl"), &format!("{talk}\n"));
            f.put(&format!("{dir}/memory/MEMORY.md"), "- [a](a.md)\n");
            f.put(&format!("{dir}/memory/a.md"), "uses port 4000\n");
        }
        f.put("C--Other/memory/MEMORY.md", "alone\n");
        let at = Places { talks: f.0.clone(), ..Places::default() };
        let all = of("memory", &at, &nothing());
        assert_eq!(all.iter().map(|p| (p.cwd.as_str(), p.marks.len())).collect::<Vec<_>>(), [("C:\\Work\\Shop", 1), ("C--Other", 1)]);
        assert!(all[0].text.contains("FILE a.md:\nuses port 4000") && !all[0].text.contains("MEMORY.md"));
        // Learned from, on any computer; private facts that waited count again.
        let events: Vec<Value> = all.iter().map(|p| learned(p, 0)).collect();
        assert!(of("memory", &at, &Known::of(&events, true)).is_empty());
        let waits = [learned(&all[0], 1), learned(&all[1], 0)];
        assert_eq!((of("memory", &at, &Known::of(&waits, false)).len(), of("memory", &at, &Known::of(&waits, true)).len()), (0, 1));
        let twice = [waits[0].clone(), waits[0].clone(), waits[1].clone()];
        // Closed again while it was read once more: it is still to be read.
        assert_eq!((of("memory", &at, &Known::of(&twice, false)).len(), of("memory", &at, &Known::of(&twice, true)).len()), (0, 1));
        let then = [twice.to_vec(), vec![learned(&all[0], 0)]].concat();
        assert!(of("memory", &at, &Known::of(&then, true)).is_empty());
        // Changed: that file again.
        f.put("C--Work-Shop/memory/a.md", "uses port 5000\n");
        assert_eq!(of("memory", &at, &Known::of(&events, true)).len(), 1);
    }

    #[test]
    fn documents_are_shortened_to_their_headings() {
        let f = Folder::new("docs");
        f.put("shop/CLAUDE.md", "# Rules\nUse pnpm.\n");
        f.put("shop/readme.md", &format!("# Shop\nSells things.\n\n## Setup\nfirst\nsecond\nthird\n```\ncode\n```\n{}", "x ".repeat(2000)));
        f.put("shop/docs/deep/api.md", "# API\nGET /a\n");
        f.put("shop/docs/node_modules/x.md", "# no\n");
        f.put("shop/src/notes.md", "# no\n");
        let at = Places { projects: vec![f.0.join("shop").to_string_lossy().into_owned(), f.0.join("gone").to_string_lossy().into_owned()], ..Places::default() };
        let all = of("docs", &at, &nothing());
        assert_eq!((all.len(), all[0].marks.len()), (1, 3));
        let t = &all[0].text;
        assert!(t.starts_with("FILE CLAUDE.md:\n# Rules\nUse pnpm.") && t.contains("FILE docs/deep/api.md") && !t.contains("# no"));
        assert!(t.contains("# Shop\nSells things.\n## Setup\nfirst\nsecond\n") && !t.contains("third") && !t.contains("code"));
        assert!(of("docs", &at, &Known::of(&[learned(&all[0], 0)], true)).is_empty());
        let own = Places { own: vec![f.0.join("shop")], ..at };
        assert!(of("docs", &own, &nothing()).is_empty());
    }

    #[test]
    fn an_export_is_learned_from_once() {
        let f = Folder::new("export");
        let dir = f.0.join("claude-export");
        export::tests::whole(&dir);
        let at = Places { export: Some(dir.clone()), ..Places::default() };
        let all = of("chats", &at, &nothing());
        assert!(all.iter().all(|p| p.source == CHATS && !p.marks.is_empty() && (p.from, p.to) == (0, 0)));
        let bread = all.iter().find(|p| p.id == "c-bread").unwrap();
        assert!(bread.text.starts_with("CHAT \"Bread\" 2026-03-01 to 2026-03-02\nUSER: How long") && bread.marks.len() == 2);
        let events: Vec<Value> = all.iter().map(|p| learned(p, 0)).collect();
        assert!(of("chats", &at, &Known::of(&events, true)).is_empty());
        // A later export, in which one chat went on, one is new, and a
        // document was changed.
        let mut chats = export::tests::chats();
        let more = json!([{ "uuid": "m6", "parent_message_uuid": "m5", "sender": "human", "text": "And with less salt?", "content": [], "created_at": "2026-06-01T00:00:00Z" }, { "uuid": "m7", "parent_message_uuid": "m6", "sender": "assistant", "text": "The same.", "content": [], "created_at": "2026-06-01T00:01:00Z" }]);
        chats[0]["chat_messages"].as_array_mut().unwrap().extend(more.as_array().unwrap().clone());
        chats.as_array_mut().unwrap().push(json!({ "uuid": "c-new", "name": "New", "chat_messages": [{ "sender": "human", "text": "Hello there" }] }));
        let mut shop = export::tests::shop();
        shop["docs"][0]["content"] = "# Plan\nImages first.\n".into();
        let later = f.0.join("later");
        export::tests::zipped(&later.join("conversations-000.zip"), &[("conversations.json", &chats)]);
        export::tests::zipped(&later.join("projects-000.zip"), &[("projects/1.json", &shop)]);
        let new = of("chats", &Places { export: Some(later), ..Places::default() }, &Known::of(&events, true));
        let mut ids: Vec<(&str, usize)> = new.iter().map(|p| (p.id.as_str(), p.marks.len())).collect();
        ids.sort();
        // The last turn of the chat had no answer before, and is the same; the rest of it is not read again.
        assert_eq!(ids, [("c-bread", 1), ("c-new", 1), ("claude-projects:11111111-aaaa", 1)]);
        let text: String = new.iter().map(|p| p.text.as_str()).collect();
        assert!(text.contains("USER: And with less salt?\nCLAUDE: The same.") && text.contains("Images first") && !text.contains("How long") && !text.contains("let a"));
        // Kept private: by the chat, or with all of its project.
        for (list, gone) in [(r#"{"sessions":["c-bread"]}"#, "c-bread"), (r#"{"projects":["claude.ai/Plant shop"]}"#, "c-shop")] {
            let private: Private = serde_json::from_str(list).unwrap();
            let left = pieces(&["chats".into()], &at, &nothing(), &private).unwrap();
            assert!(!left.is_empty() && left.iter().all(|p| p.id != gone), "{gone}");
        }
        let bad = pieces(&["chats".into()], &Places { export: Some(f.0.join("none")), ..Places::default() }, &nothing(), &Private::default()).unwrap_err();
        assert!(bad.contains("not there"));
    }

    #[test]
    fn a_long_chat_comes_in_parts() {
        let f = Folder::new("long");
        let said: Vec<Value> = (0..60).map(|i| json!({ "sender": "human", "text": format!("{i} {}", "word ".repeat(390)) })).collect();
        let file = f.put("conversations.json", &json!([{ "uuid": "c", "name": "Long", "chat_messages": said }]).to_string());
        let at = Places { export: Some(file), ..Places::default() };
        let all = of("chats", &at, &nothing());
        assert!(all.len() == 2 && all.iter().all(|p| p.text.starts_with("CHAT \"Long\"") && p.text.chars().count() < CHUNK + 100));
        // The second part, once the first was learned from.
        assert_eq!(of("chats", &at, &Known::of(&[learned(&all[0], 0)], true)), all[1..]);
    }

    #[test]
    fn a_codex_session_gives_what_was_typed_and_how_turns_ended() {
        let f = Folder::new("codex");
        let user = |t: &str| json!({ "timestamp": "2026-10-02T09:00:00Z", "type": "response_item", "payload": { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": t }] } });
        let lines = |origin: &str| {
            [
                json!({ "type": "session_meta", "payload": { "id": "x", "cwd": "D:\\Game", "originator": origin } }),
                user("<environment_context>none</environment_context>"),
                user("make it jump"),
                json!({ "type": "response_item", "payload": { "type": "function_call_output", "output": "noise" } }),
                json!({ "type": "event_msg", "payload": { "type": "task_complete", "last_agent_message": "It jumps now." } }),
            ]
            .map(|l| l.to_string())
            .join("\n")
        };
        fs::create_dir_all(f.0.join("sessions/2026")).unwrap();
        fs::write(f.0.join("sessions/2026/rollout-1.jsonl.zst"), zstd::encode_all(lines("codex-tui").as_bytes(), 3).unwrap()).unwrap();
        f.put("archived_sessions/rollout-2.jsonl", &lines("codex_exec"));
        let at = Places { codex: f.0.clone(), ..Places::default() };
        let all = of("codex", &at, &nothing());
        assert_eq!(all.len(), 1);
        assert_eq!((all[0].id.as_str(), all[0].cwd.as_str(), all[0].text.as_str()), ("codex:rollout-1", "D:\\Game", "--- 2026-10-02 ---\nUSER: make it jump\nAGENT: It jumps now."));
        assert!(of("codex", &at, &Known::of(&[learned(&all[0], 0)], true)).is_empty());
    }

    #[test]
    fn of_subagents_only_failures_are_read() {
        let f = Folder::new("agents");
        let say = |v: Value| { let mut v = v; v["isSidechain"] = true.into(); v["cwd"] = "D:\\Game".into(); v.to_string() };
        let bash = |id: &str, c: &str| say(json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": "Bash", "input": { "command": c } }] } }));
        let text = [
            say(json!({ "type": "user", "message": { "content": "THE PROMPT" } })),
            bash("1", "cargo build"),
            say(json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "1", "is_error": true, "content": "linker not found" }] } })),
            bash("2", "install the linker"),
            say(json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": "Fixed by installing it." }] } })),
        ];
        f.put("p/s-1/subagents/agent-7.jsonl", &(text.join("\n") + "\n"));
        f.put("p/s-1/subagents/agent-8.jsonl", &format!("{}\n", text[0]));
        let at = Places { talks: f.0.clone(), ..Places::default() };
        let all = of("subagents", &at, &nothing());
        assert_eq!((all.len(), all[0].id.as_str()), (1, "s-1/agent-7"));
        let t = &all[0].text;
        assert!(t.contains("FAILED: Bash cargo build") && t.contains("THEN: Bash install the linker") && t.contains("Fixed by installing it.") && !t.contains("THE PROMPT"), "{t}");
        // A private conversation's agents are private too.
        let private: Private = serde_json::from_str(r#"{"sessions":["s-1"]}"#).unwrap();
        assert!(pieces(&["subagents".into()], &at, &nothing(), &private).unwrap().is_empty());
    }
}
