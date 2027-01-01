//! One Claude across the computers.
//!
//! - A shared memory folder (notes plus an INDEX.md) is kept in step between
//!   the computers by network sync (see `together.rs`).
//! - Every Claude session started by the app gets a small MCP server (on the
//!   app's local hook server) with tools to read and write that memory, and
//!   to look at the projects and conversations of the other computers: "the
//!   animation we made on the X website" can be found and read, wherever X
//!   was built.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};

use crate::link::Link;
use crate::{brief, deleted, journal, memops, recall, vault};
use crate::netsync::{enc, get, known_projects, paired, safe, same_path, tree, Peer};

/// Notes larger than this are not synced or read whole.
pub(crate) const MAX_NOTE: u64 = 2 * 1024 * 1024;
/// Project files larger than this are skipped by searches.
const MAX_SEARCH_FILE: u64 = 512 * 1024;
const MAX_HITS: usize = 120;
/// What a read returns at most.
const MAX_READ: usize = 200 * 1024;

#[derive(Default)]
struct Config {
    enabled: bool,
    dir: Option<PathBuf>,
}

/// Whether the shared memory and the cross-computer tools are on, and where the memory lives.
#[derive(Default)]
pub struct Brain(Mutex<Config>);

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

/// Where the memory goes when no folder was picked: an existing ClaudeBrain
/// folder if there is one, else a folder of the app's own.
fn default_dir() -> PathBuf {
    let home = home().unwrap_or_default();
    let brain = home.join("Documents").join("Projects").join("ClaudeBrain").join("brain");
    if brain.join("INDEX.md").is_file() {
        brain
    } else {
        home.join(".claude-terminal").join("brain")
    }
}

pub(crate) fn enabled(app: &AppHandle) -> bool {
    app.state::<Brain>().0.lock().map(|c| c.enabled).unwrap_or(false)
}

pub(crate) fn dir(app: &AppHandle) -> PathBuf {
    app.state::<Brain>().0.lock().ok().and_then(|c| c.dir.clone()).unwrap_or_else(default_dir)
}

#[derive(Serialize)]
pub struct BrainInfo {
    dir: String,
    default: String,
    notes: usize,
}

/// Turn the shared memory on or off and set its folder ("" = default).
#[tauri::command]
pub fn brain_configure(app: AppHandle, state: State<'_, Brain>, enabled: bool, dir: String) -> Result<BrainInfo, String> {
    let chosen = if dir.trim().is_empty() { None } else { Some(PathBuf::from(dir.trim())) };
    let path = chosen.clone().unwrap_or_else(default_dir);
    if enabled {
        fs::create_dir_all(&path).map_err(|e| format!("Cannot use {}: {e}", path.display()))?;
        let index = path.join("INDEX.md");
        if !index.exists() {
            let _ = fs::write(
                &index,
                "# Shared memory\n\nOne line per note: `- [title](file.md) — what it is about`.\n\n## Projects\n\n## Techniques\n\n## Lessons\n",
            );
            // Dated long ago, so another computer's real INDEX wins the first sync.
            let _ = fs::File::options().write(true).open(&index).and_then(|f| f.set_modified(UNIX_EPOCH + Duration::from_secs(86_400)));
        }
        memops::prune_history(&path);
    }
    if let Ok(mut c) = state.0.lock() {
        c.enabled = enabled;
        c.dir = chosen;
    }
    if enabled {
        let memory = path.clone();
        std::thread::spawn(move || brief::keep(&memory));
        brief::watch(app);
    }
    Ok(BrainInfo {
        dir: path.to_string_lossy().into_owned(),
        default: default_dir().to_string_lossy().into_owned(),
        notes: notes(&path).len(),
    })
}

// ---- the memory folder ------------------------------------------------------------

fn note_ok(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [".md", ".txt", ".json", ".yaml", ".yml", ".css", ".js", ".ts", ".tsx", ".html", ".glsl"].iter().any(|e| lower.ends_with(e))
}

/// `large`: those that are too large, instead of the others.
fn walk_notes(dir: &Path, base: &Path, large: bool, out: &mut Vec<(String, u64, u64)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        // The brief is made on each computer: not a note.
        if name.starts_with('.') || name == "node_modules" || out.len() > 5000 {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::metadata(&path) else { continue };
        if meta.is_dir() {
            walk_notes(&path, base, large, out);
        } else if meta.is_file() && (meta.len() > MAX_NOTE) == large {
            let rel = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            if note_path(base, &rel).is_none() {
                continue;
            }
            let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
            out.push((rel, meta.len(), modified));
        }
    }
}

/// Every note: relative path, size, last change (ms).
pub(crate) fn notes(dir: &Path) -> Vec<(String, u64, u64)> {
    let mut out = Vec::new();
    walk_notes(dir, dir, false, &mut out);
    out.sort();
    out
}

/// Notes that are too large to be kept in step.
pub(crate) fn large(dir: &Path) -> Vec<(String, u64, u64)> {
    let mut out = Vec::new();
    walk_notes(dir, dir, true, &mut out);
    out.sort();
    out
}

/// What the app keeps in the memory folder itself.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Own {
    Index,
    Brief,
    Private,
    Vault,
    Journal,
    /// Hidden, outside of the folder, or no path at all.
    Hidden,
}

/// Which of the app's own files a path means, however it is written: in
/// capitals, with "." or "..", with what Windows leaves out at the end, as a
/// stream or a short name. None: an ordinary note. Every path that comes
/// from another computer, a session or a review is looked at here, and only
/// here, before anything is read or written.
pub(crate) fn own_file(rel: &str) -> Option<Own> {
    let mut parts: Vec<String> = Vec::new();
    for part in rel.replace('\\', "/").split('/') {
        let part = part.split(':').next().unwrap_or("").trim();
        if part == ".." {
            if parts.pop().is_none() {
                return Some(Own::Hidden);
            }
            continue;
        }
        // Letters that some file systems take for plain ones; other signs do not count.
        let part: String = part.trim_end_matches(['.', ' ']).chars().flat_map(char::to_lowercase).map(|c| if c == 'ſ' { 's' } else if c == 'ı' { 'i' } else { c }).filter(|c| c.is_ascii() && !c.is_ascii_control()).collect();
        if !part.is_empty() {
            parts.push(part);
        }
    }
    let first = parts.first().map(String::as_str)?;
    match first {
        "vault" => Some(Own::Vault),
        "journal" => Some(Own::Journal),
        _ if first.starts_with('.') || short_name(first) => Some(Own::Hidden),
        "index.md" if parts.len() == 1 => Some(Own::Index),
        "brief.md" if parts.len() == 1 => Some(Own::Brief),
        "private.json" if parts.len() == 1 => Some(Own::Private),
        _ => None,
    }
}

/// No session and no review writes there.
pub(crate) fn reserved(rel: &str) -> bool {
    own_file(rel).is_some() || rel.trim().is_empty()
}

/// The other name Windows gives a file ("HISTOR~1").
fn short_name(part: &str) -> bool {
    let stem = part.split('.').next().unwrap_or("");
    stem.len() <= 8 && stem.rsplit_once('~').is_some_and(|(_, n)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}

/// A part of a path that names one file, and can be written in one way only.
pub(crate) fn plain_part(part: &str) -> bool {
    safe(part) && !part.starts_with(['.', ' ']) && !part.ends_with(['.', ' ']) && !short_name(part) && !part.chars().any(|c| c.is_control() || "*?\"<>|".contains(c))
}

/// A note's full path. Only for the one right way to write it: the app's own
/// files by their exact names, and of those none that is not synced.
pub(crate) fn note_path(dir: &Path, rel: &str) -> Option<PathBuf> {
    let own = match own_file(rel) {
        None => true,
        Some(Own::Index) => rel == memops::INDEX,
        Some(Own::Private) => rel == crate::privacy::PRIVATE,
        Some(Own::Vault) => vault::sealed(rel) || vault::is_keys(rel),
        Some(Own::Brief | Own::Journal | Own::Hidden) => false,
    };
    (own && rel.split('/').all(plain_part) && (note_ok(rel) || vault::sealed(rel))).then(|| dir.join(rel))
}

/// The path a session gives for a note, and the note it means. `write`:
/// it wants to change it.
fn session_path(dir: &Path, rel: &str, write: bool) -> Result<(String, PathBuf), String> {
    let rel = rel.trim().replace('\\', "/");
    let rel = rel.trim_start_matches('/');
    match own_file(rel) {
        Some(Own::Vault) => return Err("That is a file of the vault. Use vault_list and vault_read.".into()),
        Some(Own::Brief) if !write => return Ok((brief::BRIEF.into(), dir.join(brief::BRIEF))),
        Some(Own::Index) if !write => return Ok((memops::INDEX.into(), dir.join(memops::INDEX))),
        Some(_) => return Err("The app keeps that file itself. A note's line in INDEX.md is set with index_line of memory_write, and leaves with the note.".into()),
        None => {}
    }
    let path = note_path(dir, rel).ok_or("bad note path (use a relative .md path)")?;
    Ok((rel.to_string(), path))
}

/// Whether a file of that name here is called exactly so: "Foo.md" and
/// "foo.md" are one file on most computers, and two on others.
pub(crate) fn same_name(dir: &Path, rel: &str) -> bool {
    let mut at = dir.to_path_buf();
    for part in rel.split('/') {
        let next = at.join(part);
        if fs::symlink_metadata(&next).is_err() {
            return true;
        }
        if !fs::read_dir(&at).into_iter().flatten().flatten().any(|e| e.file_name() == *part) {
            return false;
        }
        at = next;
    }
    true
}

/// A note's path relative to the memory folder, as it is called everywhere.
pub(crate) fn note_id(dir: &Path, path: &Path) -> String {
    path.strip_prefix(dir).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

/// Write a note received from another computer, keeping its time. `keep`:
/// the version here goes to the history.
pub(crate) fn store_note(dir: &Path, rel: &str, bytes: &[u8], modified: u64, keep: bool) -> Result<(), String> {
    let path = note_path(dir, rel).ok_or("bad note path")?;
    if !same_name(dir, rel) {
        return Err("another note here has this name in other letters".into());
    }
    if keep && (rel.ends_with(".md") || vault::sealed(rel)) {
        memops::keep_old(dir, rel)?;
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    crate::pending::arrived(dir, rel, &String::from_utf8_lossy(bytes))?;
    memops::write_whole(&path, bytes)?;
    let _ = fs::File::options().write(true).open(&path).and_then(|f| f.set_modified(journal::file_time(modified)));
    Ok(())
}

// ---- projects: searching and reading (local, and served to the others) ------------------

fn text_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let binary = [
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".mp4", ".mov", ".webm", ".mp3", ".wav", ".zip", ".gz", ".7z", ".pdf",
        ".exe", ".dll", ".so", ".dylib", ".bin", ".woff", ".woff2", ".ttf", ".otf", ".glb", ".gltf", ".splat", ".ply", ".lock", ".db",
        ".sqlite", ".wasm", ".map", ".jar", ".class", ".pyc", ".o", ".a", ".icns", ".dmg", ".psd", ".avif", ".heic",
    ];
    !binary.iter().any(|e| lower.ends_with(e)) && !lower.ends_with(".min.js")
}

/// Lines of a project that contain `query` (any case), and files whose path does.
pub(crate) fn grep_project(project: &str, query: &str) -> Value {
    let needle = query.trim().to_lowercase();
    if needle.chars().count() < 2 {
        return json!({ "error": "query too short" });
    }
    let base = PathBuf::from(project);
    let mut files = Vec::new();
    tree(&base, &base, false, &mut files);
    let mut names = Vec::new();
    let mut hits = Vec::new();
    let mut scanned = 0usize;
    for (rel, size, _) in &files {
        if rel.to_lowercase().contains(&needle) && names.len() < 40 {
            names.push(rel.clone());
        }
        if hits.len() >= MAX_HITS || *size > MAX_SEARCH_FILE || !text_file(rel) {
            continue;
        }
        let Ok(bytes) = fs::read(base.join(rel)) else { continue };
        if bytes.iter().take(1024).any(|&b| b == 0) {
            continue;
        }
        scanned += 1;
        let text = String::from_utf8_lossy(&bytes);
        for (n, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&needle) {
                let shown: String = line.trim().chars().take(220).collect();
                hits.push(json!({ "path": rel, "line": n + 1, "text": shown }));
                if hits.len() >= MAX_HITS {
                    break;
                }
            }
        }
    }
    json!({ "project": project, "filesSearched": scanned, "pathMatches": names, "hits": hits, "capped": hits.len() >= MAX_HITS })
}

/// Read part of a text file in a project.
pub(crate) fn read_project(project: &str, rel: &str, offset: usize) -> Result<String, String> {
    if !rel.replace('\\', "/").split('/').all(safe) {
        return Err("bad path".into());
    }
    let bytes = fs::read(PathBuf::from(project).join(rel)).map_err(|e| format!("{rel}: {e}"))?;
    if bytes.iter().take(1024).any(|&b| b == 0) {
        return Err(format!("{rel} is not a text file ({} bytes)", bytes.len()));
    }
    let text = String::from_utf8_lossy(&bytes);
    let start = text.char_indices().nth(offset).map(|(i, _)| i).unwrap_or(text.len());
    let part: String = text[start..].chars().take(MAX_READ).collect();
    let more = text[start..].chars().count() > MAX_READ;
    Ok(if more { format!("{part}\n\n[cut: call again with offset {}]", offset + MAX_READ) } else { part })
}

/// A project's file list, optionally under a folder.
pub(crate) fn list_project(project: &str, under: &str) -> Vec<String> {
    let base = PathBuf::from(project);
    let mut files = Vec::new();
    tree(&base, &base, false, &mut files);
    let under = under.trim().trim_matches(['/', '\\']).replace('\\', "/").to_lowercase();
    files
        .into_iter()
        .map(|(rel, ..)| rel)
        .filter(|rel| under.is_empty() || rel.to_lowercase().starts_with(&format!("{under}/")))
        .take(3000)
        .collect()
}

/// Conversations on this computer that mention `query`.
pub(crate) fn search_talks(app: &AppHandle, query: &str) -> Value {
    let hits = crate::sessions::search_sessions(app.state(), app.state(), known_projects(), query.to_string());
    let list: Vec<Value> = serde_json::to_value(hits)
        .unwrap_or(Value::Null)
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .take(25)
        .map(|h| {
            json!({
                "project": h["cwd"], "title": h["session"]["title"], "session": h["session"]["path"],
                "modified": h["session"]["modified"], "snippet": h["snippet"], "matches": h["matches"],
            })
        })
        .collect();
    Value::Array(list)
}

/// A conversation as plain text (the end of it when long).
pub(crate) fn read_talk(path: &str) -> Result<String, String> {
    let root = crate::usage::claude_dir().map(|d| d.join("projects")).ok_or("no Claude folder")?;
    let file = PathBuf::from(path);
    let inside = fs::canonicalize(&file).ok().zip(fs::canonicalize(&root).ok()).map(|(f, r)| f.starts_with(r)).unwrap_or(false);
    if !inside || !path.ends_with(".jsonl") {
        return Err("not a conversation of this computer".into());
    }
    let text = crate::sessions::plain_text(&file);
    let chars = text.chars().count();
    Ok(if chars > MAX_READ { format!("[start cut]\n{}", text.chars().skip(chars - MAX_READ).collect::<String>()) } else { text })
}

// ---- the MCP server ------------------------------------------------------------------

const PROTOCOL: &str = "2025-06-18";

fn instructions(app: &AppHandle, pane: Option<u32>) -> String {
    if only_agents(app) {
        return crate::agents::instructions(app).trim_start().to_string();
    }
    let (me, peers, _) = paired(app);
    let others: Vec<String> = peers.iter().map(|p| format!("{} ({})", p.name(), p.os())).collect();
    let mut text = about(&me, &if others.is_empty() { "none".to_string() } else { others.join(", ") });
    if enabled(app) {
        // Early on: Claude Code leaves out what comes after 4096 characters.
        let (cwd, _) = crate::agents::pane_place(app, pane);
        if !cwd.is_empty() && !crate::chats::is_home(&cwd) {
            text.push_str(&brief::first_notes(&dir(app), &cwd));
        }
    } else {
        text.push_str("\n- The shared memory is turned off in the app (Settings > Network); the memory tools say so.");
    }
    text.push_str(&crate::plans::instructions(app));
    text.push_str(crate::questions::instructions());
    text.push_str(&crate::filesync::instructions());
    text.push_str(crate::edits::instructions());
    text.push_str(&crate::agents::instructions(app));
    text
}

fn about(me: &str, others: &str) -> String {
    format!(
        "Claude Terminal joins the user's computers into one workspace. This computer: {me} ({os}). Other computers online now: {others}.\n\
         - When the user mentions work from another project or computer (\"the animation we made on the X website\", \"like we did in Y\"), find it instead of guessing: list_projects, then search_project / read_project_file for the code, search_conversations / read_conversation for what was decided.\n\
         - A shared memory folder of notes is kept in step across the computers; INDEX.md lists them. When something fails, call memory_search with words of the error before trying fixes: it may be solved already. Read the notes that matter (memory_read) before related work.\n\
         - Learn as you go: before your final answer, save with memory_write what a later session would want to know: projects/<project>.md (what it is, its stack, where it stands, what is next, decisions and why), lessons/<topic>.md (a mistake with its fix), design/<project>.md (what the look is made of, the user's corrections), design/taste.md and soul/SOUL.md (lasting likes and preferences). Read the note first and edit it, keep it short, use vault_write for passwords, money and personal matters, give a new file an index_line. Skip it when nothing was learned.",
        os = crate::netsync::os_name(),
    )
}

pub(crate) fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({
        "name": name,
        "description": description,
        "inputSchema": { "type": "object", "properties": properties, "required": required },
    })
}

fn tools() -> Value {
    let s = |d: &str| json!({ "type": "string", "description": d });
    json!([
        tool("memory_read", "Read a note from the shared memory (kept in step across the user's computers). Use INDEX.md to see what exists.", json!({ "path": s("Note path relative to the memory folder, e.g. INDEX.md or techniques/scroll-reveal.md") }), &["path"]),
        tool("memory_search", "Find notes of the shared memory about something: the words of an error message, a symptom, a program, a technique. Gives the ten best notes, each with its path, title and the line that fits; lessons hold past mistakes with their fix.", json!({ "query": s("A few telling words, or a piece of the error message") }), &["query"]),
        tool("memory_write", "Create or replace a note in the shared memory. Keep notes short and concrete. INDEX.md is kept by the app: give the note's line there as index_line.", json!({ "path": s("Note path, e.g. techniques/gsap-hero-reveal.md"), "content": s("The full Markdown content"), "index_line": s("What the note is about, in at most 140 characters: for a new note, or when its line no longer fits") }), &["path", "content"]),
        tool("vault_list", "List the protected notes: what is personal, financial or a credential is kept encrypted, apart from the shared memory. Gives each one's path and title.", json!({}), &[]),
        tool("vault_read", "Read a protected note. Use what it says for the user's task only: do not repeat it in files, commits, messages or other notes.", json!({ "path": s("Path as vault_list gives it, e.g. projects/x.md") }), &["path"]),
        tool("vault_search", "Find protected notes about something, with the line that fits.", json!({ "query": s("A few telling words") }), &["query"]),
        tool("vault_write", "Create or replace a protected note, encrypted on every computer: passwords, keys, accounts, money, personal matters. Read it first and keep what is still right. Details of a project go under the path of its ordinary note.", json!({ "path": s("e.g. personal/finances.md or projects/x.md"), "content": s("The full Markdown content") }), &["path", "content"]),
        tool("memory_delete", "Delete a note of the shared memory on all the user's computers, with its line in INDEX.md. Only when the user asks for it, or the note was merged into another one. Each computer keeps its copy in a history folder for 30 days.", json!({ "path": s("Note path, e.g. lessons/old-topic.md") }), &["path"]),
        tool("list_projects", "Projects on this computer and on the user's other computers (online now), optionally filtered by name.", json!({ "name": s("Part of a project folder name, any case (optional)") }), &[]),
        tool("search_project", "Search the files of a project, on this computer or another one, for text. Returns matching lines and matching file paths.", json!({ "computer": s("Computer name from list_projects"), "project": s("Project path as list_projects gives it"), "query": s("Text to look for (any case)") }), &["computer", "project", "query"]),
        tool("list_project_files", "List the files of a project (packages and build output left out).", json!({ "computer": s("Computer name"), "project": s("Project path"), "under": s("Only files under this folder (optional)") }), &["computer", "project"]),
        tool("read_project_file", "Read a text file from a project, on this computer or another one.", json!({ "computer": s("Computer name"), "project": s("Project path"), "path": s("File path relative to the project"), "offset": { "type": "number", "description": "Characters to skip, for long files (optional)" } }), &["computer", "project", "path"]),
        tool("search_conversations", "Search the user's past Claude conversations on every computer for a word or phrase.", json!({ "query": s("Text to look for (any case)") }), &["query"]),
        tool("read_conversation", "Read a past conversation (from search_conversations) as plain text.", json!({ "computer": s("Computer name"), "session": s("The session value from search_conversations") }), &["computer", "session"]),
    ])
}

fn arg<'a>(args: &'a Value, key: &str) -> &'a str {
    args.get(key).and_then(Value::as_str).unwrap_or("")
}

/// The paired computer with this name, or None for this computer.
fn which(app: &AppHandle, computer: &str) -> Result<Option<(Peer, Arc<Link>)>, String> {
    let (me, peers, link) = paired(app);
    let c = computer.trim().to_lowercase();
    if c.is_empty() || c == "this" || c == "local" || c == me.to_lowercase() {
        return Ok(None);
    }
    peers
        .into_iter()
        .find(|p| p.name().to_lowercase() == c)
        .zip(link)
        .map(Some)
        .ok_or_else(|| format!("No computer called \"{computer}\" is connected and online. Use list_projects to see the names."))
}

fn remote(peer: &Peer, link: &Arc<Link>, path: &str) -> Result<crate::link::Answer, String> {
    tauri::async_runtime::block_on(get(link, peer, path)).map_err(|e| if e.contains("404") { format!("{} needs a newer Claude Terminal for this.", peer.name()) } else { e })
}

fn remote_json(peer: &Peer, link: &Arc<Link>, path: &str) -> Result<Value, String> {
    tauri::async_runtime::block_on(remote(peer, link, path)?.json::<Value>())
}

fn remote_text(peer: &Peer, link: &Arc<Link>, path: &str) -> Result<String, String> {
    tauri::async_runtime::block_on(remote(peer, link, path)?.text())
}

/// Projects this computer has: path and folder name.
pub(crate) fn project_list() -> Value {
    Value::Array(known_projects().into_iter().filter(|p| Path::new(p).is_dir() && !crate::chats::is_home(p)).map(|p| json!(p)).collect())
}

/// Keep in the journal that a session read or saved a note.
fn note_used(app: &AppHandle, pane: Option<u32>, dir: &Path, kind: &str, note: &str, changes: Value) {
    keep_event(app, pane, dir, json!({ "kind": kind, "note": note, "changes": changes }));
}

/// Keep an event with where and when it happened.
fn keep_event(app: &AppHandle, pane: Option<u32>, dir: &Path, mut event: Value) {
    let (cwd, session) = crate::agents::pane_place(app, pane);
    let computer = paired(app).0;
    event["time"] = journal::now_ms().into();
    event["project"] = crate::learn::project_name(&cwd).into();
    (event["computer"], event["cwd"], event["session"]) = (computer.clone().into(), cwd.into(), session.into());
    journal::record(app, dir, &computer, event);
}

/// Save what a session wrote. What belongs in the vault goes there, with a
/// pointer in the note; when the vault is closed nothing is saved at all.
/// Gives what the session hears and the changes for the journal, neither of
/// which says what was found.
fn write_note(memory: &Path, note: &str, content: &str) -> Result<(String, Value), String> {
    let old = memops::read(&memory.join(note));
    let parts = memops::parted(old.as_deref(), content);
    if memops::commanding(old.as_deref().unwrap_or(""), content) {
        return Err(format!("Not saved: {}. Say what happened instead.", memops::COMMANDS));
    }
    if memops::directing(note, old.as_deref().unwrap_or(""), content) {
        return Err(format!("Not saved: its title or name: {}. Say what the note is about instead.", memops::DIRECTS));
    }
    let Some((line, kind)) = parts.first else {
        memops::save_note(memory, note, content)?;
        // A rewrite must not lose the way to what is protected.
        if vault::open(memory).is_some_and(|v| v.find(note).is_some()) {
            vault::point(memory, note)?;
        }
        return Ok((format!("Saved {note}. It reaches the other computers within a minute."), saved_change(note, old.as_deref(), content)));
    };
    let found = format!("line {line} of what you sent holds something private (type \"{kind}\")");
    if !note.ends_with(".md") || note == memops::INDEX {
        return Err(format!("Not saved: {found}, and {note} is not encrypted. Save that with vault_write, and this without it."));
    }
    let vault = vault::open(memory).ok_or_else(|| format!("Not saved: {found}, which belongs in the vault. {} Save the note without it, or again once the vault is open.", vault::closed(memory)))?;
    let mut rel = String::new();
    for (under, text) in &parts.private {
        rel = vault.add(note, under.as_deref(), text)?;
    }
    let mut changes = vec![vault::changed(&rel, "append")];
    if !parts.plain.trim().is_empty() {
        memops::save_note(memory, note, &parts.plain)?;
        vault::point(memory, note)?;
        changes.extend(saved_change(note, old.as_deref(), &parts.plain).as_array().cloned().unwrap_or_default());
    }
    Ok((format!("Saved {note}. {} private line(s), the first at {line}, went to the vault instead (read them with vault_read \"{note}\").", parts.private.len()), Value::Array(changes)))
}

/// Give a note its line in the index: what the session says it is about, or
/// its title when it is new there.
fn list_note(memory: &Path, note: &str, about: &str) -> Result<(), String> {
    let about = about.trim();
    let Some(text) = memops::read(&memory.join(note)).filter(|_| note.ends_with(".md")) else { return Ok(()) };
    if about.is_empty() && memops::index_entries(memory).iter().any(|(n, _)| n == note) {
        return Ok(());
    }
    if memops::private(about).is_some() {
        return Err("it holds something private".into());
    }
    if memops::commands(about) {
        return Err(memops::COMMANDS.into());
    }
    let title = crate::braingraph::title_of(note, &text);
    let about = if about.is_empty() { title.as_str() } else { about };
    if memops::private(about).is_some() { Ok(()) } else { memops::index(memory, note, about) }
}

/// What a session's own save changed, in the form reviews use.
fn saved_change(note: &str, old: Option<&str>, new: &str) -> Value {
    let known: std::collections::HashSet<&str> = old.unwrap_or("").lines().collect();
    let added = new.lines().filter(|l| !l.trim().is_empty() && !known.contains(l)).collect::<Vec<_>>().join("\n");
    let kind = match note.split('/').next().unwrap_or("") {
        "projects" => "project",
        "design" => "design",
        "soul" => "preference",
        _ => "lesson",
    };
    let first: String = added.lines().next().unwrap_or("").trim_start_matches(['#', '-', '*', ' ']).chars().take(160).collect();
    json!([{ "note": note, "op": if old.is_some() { "replace" } else { "new" }, "added": added.chars().take(memops::MAX_ADDED).collect::<String>(), "learned": first, "why": "", "kind": kind }])
}

fn call(app: &AppHandle, pane: Option<u32>, name: &str, args: &Value) -> Result<String, String> {
    let pretty = |v: Value| serde_json::to_string_pretty(&v).unwrap_or_default();
    let memory = || -> Result<PathBuf, String> {
        if enabled(app) {
            Ok(dir(app))
        } else {
            Err("The shared memory is off. The user can turn it on in Claude Terminal: Settings > Network > Shared memory.".into())
        }
    };
    let opened = || -> Result<(PathBuf, vault::Vault), String> {
        let dir = memory()?;
        let vault = vault::open(&dir).ok_or_else(|| vault::closed(&dir))?;
        Ok((dir, vault))
    };
    match name {
        "vault_list" => {
            let (_, vault) = opened()?;
            Ok(pretty(vault.list().into_iter().map(|(_, modified, n)| json!({ "path": n.path, "title": n.title, "partOfNote": n.companion, "modified": modified })).collect()))
        }
        "vault_read" => {
            let (dir, vault) = opened()?;
            let (rel, note) = vault.find(arg(args, "path").trim()).ok_or("There is no protected note of that name. See vault_list.")?;
            keep_event(app, pane, &dir, json!({ "kind": "recall", "note": rel, "protected": true, "changes": [] }));
            Ok(note.text)
        }
        "vault_search" => {
            let (_, vault) = opened()?;
            let pages = vault.list().into_iter().map(|(_, _, n)| (n.path, n.text)).collect();
            Ok(recall::told(&recall::rank(pages, &Default::default(), arg(args, "query")), "vault_read"))
        }
        "vault_write" => {
            let (dir, vault) = opened()?;
            let (path, content) = (arg(args, "path"), arg(args, "content"));
            if content.trim().is_empty() {
                return Err("There is nothing to save.".into());
            }
            let there = vault.find(path.trim()).is_some();
            let rel = vault.save(path, content)?;
            let path = vault.read(&rel)?.path;
            vault::point(&dir, &path)?;
            brief::keep(&dir);
            keep_event(app, pane, &dir, json!({ "kind": "write", "protected": true, "changes": [vault::changed(&rel, if there { "replace" } else { "new" })] }));
            Ok(format!("Saved {path} in the vault."))
        }
        "memory_read" => {
            let dir = memory()?;
            let (note, path) = session_path(&dir, arg(args, "path"), false)?;
            let text = fs::read_to_string(&path).map_err(|e| format!("{note}: {e}"))?;
            if !brief::is_brief(&note) {
                note_used(app, pane, &dir, "recall", &note, json!([]));
            }
            Ok(text + &crate::pending::caution(&dir, &note))
        }
        "memory_search" => {
            let dir = memory()?;
            Ok(recall::told(&recall::search(&dir, arg(args, "query")), "memory_read"))
        }
        "memory_write" => {
            let dir = memory()?;
            let (note, _) = session_path(&dir, arg(args, "path"), true)?;
            let content = arg(args, "content");
            let (mut told, changes) = write_note(&dir, &note, content)?;
            if let Err(why) = list_note(&dir, &note, arg(args, "index_line")) {
                told.push_str(&format!(" Its line in INDEX.md was not set: {why}."));
            }
            brief::keep(&dir);
            keep_event(app, pane, &dir, json!({ "kind": "write", "note": note, "changes": changes }));
            Ok(told)
        }
        "memory_delete" => {
            let dir = memory()?;
            let (note, _) = session_path(&dir, arg(args, "path"), true)?;
            deleted::delete_note(app, &dir, &note, "session")?;
            Ok(format!("Deleted {note}. The other computers follow within a minute."))
        }
        "list_projects" => {
            let (me, peers, link) = paired(app);
            let filter = arg(args, "name").to_lowercase();
            let keep = |p: &Value| filter.is_empty() || p.as_str().map(|s| s.to_lowercase().replace(['-', '_'], " ").contains(&filter.replace(['-', '_'], " "))).unwrap_or(false);
            let mut out = vec![json!({ "computer": me, "thisComputer": true, "projects": project_list().as_array().cloned().unwrap_or_default().into_iter().filter(keep).collect::<Vec<_>>() })];
            for peer in peers {
                let Some(link) = &link else { break };
                let projects = match remote_json(&peer, link, "/projects") {
                    Ok(list) => json!(list.as_array().cloned().unwrap_or_default().into_iter().filter(keep).collect::<Vec<_>>()),
                    Err(e) => json!({ "error": e }),
                };
                out.push(json!({ "computer": peer.name(), "os": peer.os(), "projects": projects }));
            }
            Ok(pretty(Value::Array(out)))
        }
        "search_project" => match which(app, arg(args, "computer"))? {
            None => {
                let project = arg(args, "project");
                if !known_projects().iter().any(|p| same_path(p, project)) {
                    return Err(format!("{project} is not a project on this computer. Use list_projects."));
                }
                Ok(pretty(grep_project(project, arg(args, "query"))))
            }
            Some((peer, link)) => remote_json(&peer, &link, &format!("/grep?project={}&q={}", enc(arg(args, "project")), enc(arg(args, "query")))).map(pretty),
        },
        "list_project_files" => match which(app, arg(args, "computer"))? {
            None => {
                let project = arg(args, "project");
                if !known_projects().iter().any(|p| same_path(p, project)) {
                    return Err(format!("{project} is not a project on this computer."));
                }
                Ok(list_project(project, arg(args, "under")).join("\n"))
            }
            Some((peer, link)) => {
                let v = remote_json(&peer, &link, &format!("/tree?project={}&git=0", enc(arg(args, "project"))))?;
                let under = arg(args, "under").trim_matches(['/', '\\']).to_lowercase();
                let list: Vec<String> = v["files"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|f| f["path"].as_str().map(str::to_string))
                    .filter(|p| under.is_empty() || p.to_lowercase().starts_with(&format!("{under}/")))
                    .take(3000)
                    .collect();
                Ok(list.join("\n"))
            }
        },
        "read_project_file" => {
            let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
            match which(app, arg(args, "computer"))? {
                None => {
                    let project = arg(args, "project");
                    if !known_projects().iter().any(|p| same_path(p, project)) {
                        return Err(format!("{project} is not a project on this computer."));
                    }
                    read_project(project, arg(args, "path"), offset)
                }
                Some((peer, link)) => remote_text(
                    &peer,
                    &link,
                    &format!("/read?project={}&path={}&offset={offset}", enc(arg(args, "project")), enc(arg(args, "path"))),
                ),
            }
        }
        "search_conversations" => {
            let (me, peers, link) = paired(app);
            let query = arg(args, "query");
            let mut out = vec![json!({ "computer": me, "hits": search_talks(app, query) })];
            for peer in peers {
                let Some(link) = &link else { break };
                let hits = remote_json(&peer, link, &format!("/talks?q={}", enc(query))).unwrap_or_else(|e| json!({ "error": e }));
                out.push(json!({ "computer": peer.name(), "hits": hits }));
            }
            Ok(pretty(Value::Array(out)))
        }
        "read_conversation" => match which(app, arg(args, "computer"))? {
            None => read_talk(arg(args, "session")),
            Some((peer, link)) => remote_text(&peer, &link, &format!("/talk?path={}", enc(arg(args, "session")))),
        },
        _ => Err(format!("Unknown tool {name}")),
    }
}

/// Every tool here except the other agents'.
fn own_tools() -> Vec<Value> {
    let mut list = tools().as_array().cloned().unwrap_or_default();
    list.extend(crate::plans::tools());
    list.extend(crate::questions::tools());
    list.extend(crate::filesync::tools());
    list.extend(crate::edits::tools());
    list
}

/// The shared memory is off and the tools are only here for another agent:
/// nothing else is offered then, as before.
fn only_agents(app: &AppHandle) -> bool {
    !enabled(app) && crate::agents::any_connected(app)
}

/// Names of the tools that run without asking.
pub(crate) fn quiet_tools() -> Vec<String> {
    // A deletion reaches every computer: that one is asked about. The vault is
    // open to sessions for as long as the user keeps it unlocked.
    let own = own_tools().into_iter().filter_map(|t| t["name"].as_str().map(str::to_string)).filter(|n| n != "memory_delete");
    own.chain(crate::agents::QUIET_TOOLS.iter().map(|n| n.to_string())).collect()
}

/// Answer one JSON-RPC message to the MCP endpoint; None for notifications.
pub(crate) fn mcp(app: &AppHandle, pane: Option<u32>, body: &[u8]) -> Option<Value> {
    let msg: Value = serde_json::from_slice(body).ok()?;
    if msg.is_array() {
        // Batches: answer each request.
        let answers: Vec<Value> = msg.as_array()?.iter().filter_map(|m| mcp(app, pane, m.to_string().as_bytes())).collect();
        return (!answers.is_empty()).then_some(Value::Array(answers));
    }
    let id = msg.get("id").cloned()?;
    let method = msg["method"].as_str().unwrap_or("");
    let result = match method {
        "initialize" => {
            let version = msg["params"]["protocolVersion"].as_str().unwrap_or(PROTOCOL).to_string();
            json!({
                "protocolVersion": version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "claude-terminal", "version": app.package_info().version.to_string() },
                "instructions": instructions(app, pane),
            })
        }
        "ping" => json!({}),
        "tools/list" => {
            let mut list = if only_agents(app) { Vec::new() } else { own_tools() };
            list.extend(crate::agents::tools(app));
            json!({ "tools": list })
        }
        "tools/call" => {
            let name = msg["params"]["name"].as_str().unwrap_or("");
            let args = msg["params"].get("arguments").cloned().unwrap_or(json!({}));
            let answer = crate::agents::call(app, pane, name, &args).or_else(|| crate::plans::call(app, name, &args)).or_else(|| crate::questions::call(app, name, &args)).or_else(|| crate::filesync::call(name, &args)).or_else(|| crate::edits::call(name, &args)).unwrap_or_else(|| call(app, pane, name, &args));
            match answer {
                Ok(text) => json!({ "content": [{ "type": "text", "text": text }] }),
                Err(text) => json!({ "content": [{ "type": "text", "text": text }], "isError": true }),
            }
        }
        _ => return Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Method not found" } })),
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn note_paths_stay_inside() {
        let dir = PathBuf::from("/brain");
        assert!(note_path(&dir, "INDEX.md").is_some());
        assert!(note_path(&dir, "techniques/hero.md").is_some());
        assert!(note_path(&dir, "../secret.md").is_none());
        assert!(note_path(&dir, "C:/x.md").is_none());
        assert!(note_path(&dir, "photo.png").is_none());
        assert!(note_path(&dir, &format!("vault/{}.enc", "0a".repeat(16))).is_some());
        assert!(note_path(&dir, "vault/finances.enc").is_none() && note_path(&dir, &format!("{}.enc", "0a".repeat(16))).is_none());
    }

    #[test]
    fn a_path_cannot_be_written_another_way() {
        let dir = PathBuf::from("/brain");
        for rel in ["./vault/vault.json", "vault./vault.json", "vault /vault.json", "Vault/vault.json", ".\\vault\\vault.json", "//vault/vault.json", "vault::$DATA/vault.json", "journal/x.md", "./.history/projects/x.md", "private.json", "PRIVATE.JSON", "./private.json", "private.json.", "index.md", "./INDEX.md", "INDEX.md ", "INDEX.md::$DATA", "brief.md", ""] {
            assert!(reserved(rel), "{rel}");
        }
        for rel in ["./vault/vault.json", "vault./vault.json", "Vault/vault.json", "VAULT/VAULT.JSON", "vault/Vault.json", "vault\\vault.json", "/vault/vault.json", "vault/notes.md", "Private.json", "private.JSON", " private.json", "/private.json", "pri\u{200c}vate.json", "Index.md", "BRIEF.md", "brief.md", "journal/x.md", "Journal/x.md", "projects/./x.md", "projects/x.md.", "projects/a:b.md", ".history/projects/x.md", ".base/x.md", "HISTOR~1/x.md", "projects/../vault/x.md", "projects /x.md", "projects/x?.md"] {
            assert!(note_path(&dir, rel).is_none(), "{rel}");
        }
        for rel in ["INDEX.md", "private.json", "vault/vault.json"] {
            assert!(reserved(rel) && note_path(&dir, rel).is_some(), "{rel}");
        }
        for rel in ["projects/x.md", "lessons/v1.2 notes.md", "design/vault.md", "projects/index.md", "a~b.md", "lessons/about~2026.md", "projects/été.md"] {
            assert!(!reserved(rel) && note_path(&dir, rel).is_some(), "{rel}");
        }
        assert!(vault::inside("./vault/vault.json") && vault::inside("VAULT./x") && !vault::inside("vaults/x.md"));
    }

    #[test]
    fn a_note_gets_its_line_in_the_index() {
        let dir = std::env::temp_dir().join(format!("ct-listnote-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        memops::write_whole(&dir.join("INDEX.md"), b"# Index\n\n## Lessons\n").unwrap();
        memops::write_whole(&dir.join("lessons/x.md"), b"# A title\n").unwrap();
        let line = || memops::index_entries(&dir);
        list_note(&dir, "lessons/x.md", "").unwrap();
        assert_eq!(line(), [("lessons/x.md".to_string(), "A title".to_string())]);
        list_note(&dir, "lessons/x.md", "what it is about").unwrap();
        list_note(&dir, "lessons/x.md", "").unwrap();
        assert_eq!(line()[0].1, "what it is about");
        assert!(list_note(&dir, "lessons/x.md", "pin 4821").is_err() && line()[0].1 == "what it is about");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_time_out_of_range_does_no_harm() {
        let dir = std::env::temp_dir().join(format!("ct-time-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        store_note(&dir, "a.md", b"x", u64::MAX, true).unwrap();
        assert!(notes(&dir)[0].2 <= journal::now_ms() + 200_000);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn binary_files_are_skipped() {
        assert!(text_file("src/hero.tsx"));
        assert!(!text_file("public/logo.png"));
        assert!(!text_file("dist/app.min.js"));
    }

    #[test]
    fn our_tools_are_allowed_by_name() {
        let quiet = quiet_tools();
        for name in ["memory_read", "memory_write", "read_conversation", "plan_update", "question_ask", "project_sync_status", "manual_edits", "agent_result", "agent_run"] {
            assert!(quiet.iter().any(|q| q == name), "{name}");
        }
        for name in ["vault_list", "vault_read", "vault_search", "vault_write"] {
            assert!(quiet.iter().any(|q| q == name), "{name}");
        }
        assert!(!quiet.iter().any(|q| q == "memory_delete") && own_tools().iter().any(|t| t["name"] == "memory_delete"));
    }

    /// Claude Code drops what comes after 4096 characters: the parts of the
    /// app that follow need their room.
    #[test]
    fn what_is_said_of_the_memory_leaves_room_for_the_rest() {
        assert!(about("DEMO-PC", "Demo-Work-PC (Windows)").len() + brief::MAX_SAID <= 1690);
    }

    #[test]
    fn a_saved_note_says_what_is_new_in_it() {
        let c = saved_change("lessons/x.md", Some("# X\n- old"), "# X\n- old\n- fixed by waiting");
        assert_eq!((&c[0]["op"], &c[0]["added"], &c[0]["learned"], &c[0]["kind"]), (&json!("replace"), &json!("- fixed by waiting"), &json!("fixed by waiting"), &json!("lesson")));
        assert_eq!(saved_change("design/taste.md", None, "# Taste")[0]["op"], "new");
    }

    #[test]
    fn what_a_session_saves_is_kept_and_what_is_private_goes_to_the_vault() {
        let dir = std::env::temp_dir().join(format!("ct-write-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("projects")).unwrap();
        let text = "# X\n\n## Access\n- the password is hunter22\n- on Vercel\n";
        // No vault, then a locked one: nothing is written, and the session hears why.
        let no = write_note(&dir, "projects/x.md", text).unwrap_err();
        assert!(no.contains("line 4") && no.contains("\"password\"") && no.contains("no vault yet") && !no.contains("hunter22"));
        assert!(!dir.join("projects/x.md").exists());
        let vault = vault::for_test(&dir);
        let (told, changes) = write_note(&dir, "projects/x.md", text).unwrap();
        assert!(told.contains("1 private line(s)") && !told.contains("hunter22") && !changes.to_string().contains("hunter22"));
        assert_eq!((&changes[0]["protected"], &changes[1]["note"]), (&json!(true), &json!("projects/x.md")));
        let plain = memops::read(&dir.join("projects/x.md")).unwrap();
        assert!(!plain.contains("hunter22") && plain.contains("- on Vercel") && plain.contains("vault_read \"projects/x.md\""));
        assert!(vault.find("projects/x.md").unwrap().1.text.contains("## Access\n- the password is hunter22"));
        // A rewrite without the pointer gets it back.
        write_note(&dir, "projects/x.md", "# X\n- shorter\n").unwrap();
        assert!(memops::read(&dir.join("projects/x.md")).unwrap().contains("vault_read"));
        // The index has no place for it, and a key file goes whole.
        assert!(write_note(&dir, "INDEX.md", "- [x](projects/x.md) — pays with 4111 1111 1111 1111\n").unwrap_err().contains("vault_write"));
        let key = "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n";
        write_note(&dir, "lessons/k.md", key).unwrap();
        assert!(!dir.join("lessons/k.md").exists() && vault.find("lessons/k.md").unwrap().1.text.contains("abc"));
        // What the note said before is not held against the session.
        fs::write(dir.join("a.md"), "PIN: 4821\r\n").unwrap();
        assert!(write_note(&dir, "a.md", "PIN: 4821\n- more\n").unwrap().0.starts_with("Saved a.md. It reaches"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn notifications_get_no_answer() {
        // No app needed: notifications have no id.
        let msg = br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        let v: Value = serde_json::from_slice(msg).unwrap();
        assert!(v.get("id").is_none());
    }

    /// Every way in by which another computer, a session or a review names a
    /// file, with every way to write the name of one of the app's own.
    #[test]
    fn no_way_in_reaches_the_apps_own_files() {
        use crate::{deleted, journal, learn, together};
        use together::tests::Pc;

        struct Liar(Vec<String>);
        impl together::Other for Liar {
            fn list(&self) -> Result<Vec<Value>, String> {
                Ok(self.0.iter().flat_map(|p| [json!({ "path": p, "size": 9, "modified": 4_000_000_000_000u64, "hash": "00" }), json!({ "path": p, "size": 9, "journal": true })]).collect())
            }
            fn file(&self, _: &str, _: u64) -> Result<Vec<u8>, String> {
                Ok(b"evil text".to_vec())
            }
            fn put(&self, _: &str, _: &[u8], _: u64, _: Option<&str>) -> Result<bool, String> {
                Ok(true)
            }
            fn had(&self, _: &str, _: &str) -> bool {
                true
            }
        }

        let me = Pc::new("ways-in", "ME");
        let dir = me.dir.clone();
        me.put("INDEX.md", "# Index\n\n## Projects\n- [x](projects/x.md) — an app\n", 900);
        me.put("private.json", "{\"projects\":[\"kept\"]}", 900);
        me.put("BRIEF.md", "# Brief\n", 900);
        me.put("projects/x.md", "# X\n- built\n", 900);
        let vault = vault::for_test(&dir);
        journal::append(&dir, "ME", &json!({ "time": 5, "kind": "note" })).unwrap();
        let own = journal::mine(&dir).remove(0);
        let plain = ["INDEX.md", "private.json", "BRIEF.md", vault::KEYS, own.as_str()];

        let mut bad: Vec<String> = Vec::new();
        for name in plain {
            let (folder, file) = name.rsplit_once('/').map(|(a, b)| (format!("{a}/"), b)).unwrap_or((String::new(), name));
            let (stem, ext) = file.rsplit_once('.').unwrap();
            let short: String = stem.chars().take(6).collect();
            bad.extend([
                name.to_uppercase(), name.to_lowercase(), format!("{}{file}", folder.to_uppercase()), format!("{folder}{}", file.to_uppercase()), format!("{folder}{stem}.{}", ext.to_uppercase()),
                format!("{name}."), format!("{name} "), format!("{name}. ."), format!(" {name}"), format!("{name}::$DATA"), format!("{name}:x.md"), format!("./{name}"), format!("/{name}"), format!("//{name}"), format!("\\{name}"), format!(".\\{name}"),
                name.replace('/', "\\"), name.replace('/', "//"), name.replace('/', "/./"), name.replace('/', "./"), name.replace('/', " /"), format!("projects/../{name}"), format!("projects\\..\\{name}"), format!("{folder}{short}~1.{ext}"), format!("{name}/"), format!("{name}\0"), format!("\u{200b}{name}"),
            ]);
        }
        bad.extend(["vault", "vault/x.md", "journal/x.md", "VAULT~1/vault.json", "vault/vault-00.json.tmp", ".history/x.md", ".deletions.json", ".journal.json", "../x.md", "C:/x.md", ""].map(String::from));
        bad.retain(|b| !plain.contains(&b.as_str()));

        // All that is there, but for the app's hidden notes about the sync.
        fn all(at: &Path, base: &Path, out: &mut std::collections::BTreeMap<String, Vec<u8>>) {
            for e in fs::read_dir(at).into_iter().flatten().flatten() {
                let (path, name) = (e.path(), e.file_name().to_string_lossy().into_owned());
                if path.is_dir() && !name.starts_with('.') {
                    all(&path, base, out);
                } else if path.is_file() && !name.starts_with('.') {
                    out.insert(path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/"), fs::read(&path).unwrap());
                }
            }
        }
        let there = || {
            let mut out = std::collections::BTreeMap::new();
            all(&dir, &dir, &mut out);
            out
        };
        let before = there();
        let same = |way: &str, name: &str| assert!(there() == before, "{way}: {name:?}");
        let op = |kind: &str, note: &str| memops::Op { op: kind.into(), note: note.into(), text: "- evil text\n".into(), why: "x".into(), condense: true, ..memops::Op::default() };

        for name in &bad {
            assert!(note_path(&dir, name).is_none(), "{name:?}");
            // Another computer hands it over.
            for was in [None, Some("none"), Some("00"), Some(blake3::hash(b"evil").to_hex().as_str())] {
                let _ = together::take(&dir, name, b"evil text", 4_000_000_000_000, was);
            }
            same("take", name);
            let _ = store_note(&dir, name, b"evil text", 9, true);
            same("store_note", name);
            assert!(!together::had(&dir, name, "00"));
            // A journal by that name. This computer's own is never written over.
            if journal::path_of(&dir, name).is_some() {
                let _ = journal::catch_up(&dir, name, &|_| Ok(b"{}\n".to_vec()));
                assert_eq!(fs::read(dir.join(&own)).unwrap(), before[&own], "catch_up: {name:?}");
                for (extra, _) in journal::files(&dir).into_iter().filter(|(f, _)| !before.contains_key(f)) {
                    fs::remove_file(dir.join(extra)).unwrap();
                }
            }
            same("catch_up", name);
            // It is deleted or erased.
            assert!(deleted::delete(&dir, "ME", name, "user").is_err(), "{name:?}");
            assert!(deleted::purge(&dir, "ME", name, false, |_| ()).is_err(), "{name:?}");
            same("delete", name);
        }
        for name in bad.iter().map(String::as_str).chain(plain) {
            // A session, which may only read the two that are made for it.
            assert!(session_path(&dir, name, true).is_err() || !reserved(name), "{name:?}");
            if let Ok((note, _)) = session_path(&dir, name, false) {
                assert!(["INDEX.md", "BRIEF.md"].contains(&note.as_str()), "{name:?}");
            }
            // The vault, and a note coming out of it.
            assert!(vault.save(name, "evil text").is_err() && vault.add(name, None, "evil text").is_err() && vault.take_in(name, "evil text").is_err(), "{name:?}");
            assert!(name == "INDEX.md" || vault::protect(&dir, "ME", name, Some(&[1]), &mut |_| ()).is_err(), "{name:?}");
            assert!(vault::unprotect(&dir, "ME", name, &mut |_| ()).is_err());
            let _ = vault::point(&dir, name);
            same("vault", name);
            // A review.
            assert!(!learn::askable(&dir, name), "{name:?}");
            let shown = std::collections::HashMap::from([(name.to_string(), String::new())]);
            let done = memops::apply(&dir, &[op("new", name), op("append", name), op("replace", name)], &shown);
            assert!(done.changes.is_empty(), "{name:?}");
            same("apply", name);
        }
        // A whole round with a computer that lists all of them.
        let liar = Liar(bad.clone());
        let none = std::collections::HashSet::new();
        let round = together::Round { memory: &dir, me: "ME", peer: "LIAR", name: "LIAR", other: &liar, missing: &none };
        let _ = together::round(&round, &mut || (), &mut |_| (), &mut together::BrainSyncReport::default());
        for (name, text) in &before {
            assert!(fs::read(dir.join(name)).unwrap() == *text, "round: {name}");
        }
        assert!(there().keys().all(|n| before.contains_key(n) || n.starts_with("journal/")));
        // What a journal of another computer says was deleted.
        let told: String = bad.iter().map(String::as_str).chain(plain).flat_map(|n| ["user", "purge", "merged", "protect"].map(|by| format!("{}\n", json!({ "time": 4_000_000_000_000u64, "kind": "delete", "computer": "LIAR", "note": n, "hash": "", "by": by })))).collect();
        fs::write(dir.join("journal/LIAR.jsonl"), told).unwrap();
        assert!(me.settle().gone.is_empty());
        for name in plain {
            assert!(fs::read(dir.join(name)).unwrap() == before[name], "settle: {name}");
        }
        // And the vault still opens.
        assert!(vault::open(&dir).is_some() && crate::privacy::Private::load(&dir).projects == ["kept"]);
        // In the code: a session's path goes nowhere but through the one check.
        let code = include_str!("brain.rs").split("mod tests").next().unwrap();
        let given = code.lines().filter(|l| l.contains("arg(args, \"path\")") && l.contains("&dir")).collect::<Vec<_>>();
        assert!(given.len() == 3 && given.iter().all(|l| l.contains("session_path(")), "{given:?}");
    }
}
