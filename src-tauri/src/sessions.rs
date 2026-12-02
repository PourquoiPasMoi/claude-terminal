//! Project browsing for the UI: the files in a project folder, and the past
//! Claude Code conversations recorded for it under
//! `~/.claude/projects/<project>/<session-id>.jsonl`.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::usage::project_dir;

const MAX_ENTRIES: usize = 3000;
const MAX_TURNS: usize = 800;
const MAX_TEXT: usize = 12_000;

// ---- folder listing -------------------------------------------------------

#[derive(Serialize)]
pub struct DirEntry {
    name: String,
    path: String,
    dir: bool,
    size: u64,
}

/// One level of a folder, folders first, both sorted by name.
#[tauri::command(async)]
pub fn list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    let entries = fs::read_dir(&path).map_err(|e| format!("Cannot open folder: {e}"))?;
    let mut out: Vec<DirEntry> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == ".git" {
                return None;
            }
            let meta = entry.metadata().ok()?;
            Some(DirEntry {
                path: entry.path().to_string_lossy().into_owned(),
                dir: meta.is_dir(),
                size: if meta.is_dir() { 0 } else { meta.len() },
                name,
            })
        })
        .take(MAX_ENTRIES)
        .collect();
    out.sort_by(|a, b| {
        b.dir
            .cmp(&a.dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

// ---- session list -----------------------------------------------------------

#[derive(Clone, Serialize)]
pub struct SessionInfo {
    id: String,
    path: String,
    title: String,
    /// Milliseconds since the epoch.
    modified: u64,
    prompts: u32,
    /// Where it was started: "cli", "desktop" (the Claude app) or "sdk".
    source: &'static str,
}

/// Last scan of each session file, with the size and modified time it was
/// taken at, and when.
type Scan = (u64, Option<SystemTime>, Option<SessionInfo>, Instant);

/// A conversation file this big that is still growing is not read again
/// more often than `BIG_RESCAN` (its title and prompt count can wait): each
/// read parses the whole file.
const BIG_FILE: u64 = 2 * 1024 * 1024;
const BIG_RESCAN: Duration = Duration::from_secs(20);

/// The cached scan still stands for a file of `len` bytes modified at `modified`.
fn still_good(scan: &Scan, len: u64, modified: Option<SystemTime>) -> bool {
    let (l, m, _, at) = scan;
    (*l == len && *m == modified) || (len > BIG_FILE && *l > 0 && at.elapsed() < BIG_RESCAN)
}

#[derive(Default)]
pub struct SessionCache(Mutex<HashMap<PathBuf, Scan>>);

fn millis(time: Option<SystemTime>) -> u64 {
    time.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn shorten(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max).collect();
    out.push('…');
    out
}

/// Remove `<tag>…</tag>` blocks (system reminders and the like).
fn strip_block(text: &str, tag: &str) -> String {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(&open) {
        out.push_str(&rest[..start]);
        match rest[start..].find(&close) {
            Some(end) => rest = &rest[start + end + close.len()..],
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out
}

fn between<'a>(text: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = text.find(&open)? + open.len();
    let end = text[start..].find(&close)? + start;
    Some(&text[start..end])
}

/// What a user entry says, as ("user" | "note", text). None for tool results
/// and bookkeeping entries.
fn user_text(entry: &Value) -> Option<(&'static str, String)> {
    if entry.get("isMeta").and_then(Value::as_bool).unwrap_or(false) {
        return None;
    }
    let content = entry.get("message")?.get("content")?;
    let raw = match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => {
            let mut parts = Vec::new();
            for block in blocks {
                match block.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        if let Some(t) = block.get("text").and_then(Value::as_str) {
                            parts.push(t.to_string());
                        }
                    }
                    Some("image") => parts.push("[image]".to_string()),
                    _ => {}
                }
            }
            if parts.is_empty() {
                return None;
            }
            parts.join("\n")
        }
        _ => return None,
    };

    if let Some(name) = between(&raw, "command-name") {
        let args = between(&raw, "command-args").unwrap_or("").trim();
        let name = name.trim();
        let name = if name.starts_with('/') { name.to_string() } else { format!("/{name}") };
        return Some(("user", if args.is_empty() { name } else { format!("{name} {args}") }));
    }
    if let Some(out) = between(&raw, "local-command-stdout") {
        let out = out.trim();
        return (!out.is_empty()).then(|| ("note", shorten(out, MAX_TEXT)));
    }
    let text = strip_block(&raw, "system-reminder");
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    if text.starts_with("[Request interrupted") {
        return Some(("note", text.to_string()));
    }
    Some(("user", shorten(text, MAX_TEXT)))
}

/// What a user entry says, for the chat view: ("user" | "note", text).
pub(crate) fn user_entry(entry: &Value) -> Option<(&'static str, String)> {
    user_text(entry)
}

fn is_sidechain(entry: &Value) -> bool {
    entry.get("isSidechain").and_then(Value::as_bool).unwrap_or(false)
}

fn scan_session(path: &Path, modified: Option<SystemTime>) -> Option<SessionInfo> {
    let text = fs::read_to_string(path).ok()?;
    let mut custom: Option<String> = None;
    let mut ai: Option<String> = None;
    let mut first: Option<String> = None;
    let mut prompts = 0u32;
    let mut replies = 0u32;
    let mut source: Option<&'static str> = None;

    for line in text.lines() {
        if source.is_none() {
            if line.contains("\"entrypoint\":\"claude-desktop\"") {
                source = Some("desktop");
            } else if line.contains("\"entrypoint\":\"cli\"") {
                source = Some("cli");
            } else if line.contains("\"entrypoint\":\"sdk") {
                source = Some("sdk");
            }
        }
        if line.contains("\"type\":\"custom-title\"") {
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                custom = v.get("customTitle").and_then(Value::as_str).map(str::to_string);
            }
        } else if line.contains("\"type\":\"ai-title\"") {
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                ai = v.get("aiTitle").and_then(Value::as_str).map(str::to_string);
            }
        } else if line.contains("\"type\":\"assistant\"") {
            replies += 1;
        } else if line.contains("\"type\":\"user\"") && !line.contains("\"tool_result\"") {
            let Ok(v) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            if is_sidechain(&v) {
                continue;
            }
            if let Some(("user", text)) = user_text(&v) {
                prompts += 1;
                if first.is_none() && !text.starts_with('/') {
                    first = Some(shorten(&text.replace(['\n', '\r'], " "), 90));
                }
            }
        }
    }
    if prompts == 0 && replies == 0 {
        return None;
    }
    let title = custom
        .or(ai)
        .or(first)
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| "(untitled session)".to_string());
    Some(SessionInfo {
        id: path.file_stem()?.to_string_lossy().into_owned(),
        path: path.to_string_lossy().into_owned(),
        title,
        modified: millis(modified),
        prompts,
        source: source.unwrap_or("cli"),
    })
}

/// Every recorded conversation for a project folder, newest first.
#[tauri::command(async)]
pub fn list_sessions(cache: State<'_, SessionCache>, cwd: String) -> Vec<SessionInfo> {
    let Some(dir) = project_dir(&cwd) else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let Ok(mut cache) = cache.0.lock() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().map(|e| e != "jsonl").unwrap_or(true) {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let (len, modified) = (meta.len(), meta.modified().ok());
        let info = match cache.get(&path) {
            Some(scan) if still_good(scan, len, modified) => scan.2.clone(),
            _ => {
                let info = scan_session(&path, modified);
                cache.insert(path.clone(), (len, modified, info.clone(), Instant::now()));
                info
            }
        };
        out.extend(info);
    }
    out.sort_by_key(|s| std::cmp::Reverse(s.modified));
    out
}

/// Delete a recorded conversation: its `.jsonl` file and the folder Claude
/// Code keeps next to it (sub-agent transcripts, large tool results).
#[tauri::command(async)]
pub fn delete_session(cache: State<'_, SessionCache>, cwd: String, id: String) -> Result<(), String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("Not a session id".into());
    }
    let dir = project_dir(&cwd).ok_or("No Claude folder for this project")?;
    let file = dir.join(format!("{id}.jsonl"));
    if file.exists() {
        fs::remove_file(&file).map_err(|e| format!("Cannot delete the session: {e}"))?;
    }
    let folder = dir.join(&id);
    if folder.is_dir() {
        fs::remove_dir_all(&folder).map_err(|e| format!("Cannot delete the session folder: {e}"))?;
    }
    if let Ok(mut cache) = cache.0.lock() {
        cache.remove(&file);
    }
    Ok(())
}

// ---- one conversation -------------------------------------------------------

#[derive(Serialize)]
pub struct Turn {
    /// "user", "assistant", "tool" or "note".
    role: &'static str,
    text: String,
    time: String,
}

#[derive(Serialize)]
pub struct Conversation {
    turns: Vec<Turn>,
    /// Older turns were left out.
    truncated: bool,
}

fn tool_summary(block: &Value) -> String {
    let name = block.get("name").and_then(Value::as_str).unwrap_or("tool");
    let name = if name.starts_with("mcp__") {
        name.rsplit("__").next().unwrap_or(name)
    } else {
        name
    };
    let input = block.get("input");
    let detail = ["file_path", "path", "command", "pattern", "query", "url", "description", "prompt"]
        .iter()
        .find_map(|key| input?.get(*key)?.as_str())
        .unwrap_or("");
    let detail = shorten(&detail.replace(['\n', '\r'], " "), 160);
    if detail.is_empty() {
        name.to_string()
    } else {
        format!("{name}  {detail}")
    }
}

#[tauri::command(async)]
pub fn read_session(path: String) -> Result<Conversation, String> {
    let text = fs::read_to_string(&path).map_err(|e| format!("Cannot read session: {e}"))?;
    let mut turns = Vec::new();
    for line in text.lines() {
        let is_user = line.contains("\"type\":\"user\"");
        if !is_user && !line.contains("\"type\":\"assistant\"") {
            continue;
        }
        if is_user && line.contains("\"tool_result\"") {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if is_sidechain(&entry) {
            continue;
        }
        let time = entry
            .get("timestamp")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if is_user {
            if let Some((role, text)) = user_text(&entry) {
                turns.push(Turn { role, text, time });
            }
            continue;
        }
        let Some(blocks) = entry
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(Value::as_array)
        else {
            continue;
        };
        for block in blocks {
            match block.get("type").and_then(Value::as_str) {
                Some("text") => {
                    let t = block.get("text").and_then(Value::as_str).unwrap_or("").trim();
                    if !t.is_empty() {
                        turns.push(Turn {
                            role: "assistant",
                            text: shorten(t, MAX_TEXT),
                            time: time.clone(),
                        });
                    }
                }
                Some("tool_use") => turns.push(Turn {
                    role: "tool",
                    text: tool_summary(block),
                    time: time.clone(),
                }),
                _ => {}
            }
        }
    }
    let truncated = turns.len() > MAX_TURNS;
    if truncated {
        turns.drain(..turns.len() - MAX_TURNS);
    }
    Ok(Conversation { turns, truncated })
}

// ---- search -------------------------------------------------------------------

/// Plain text of each conversation file (what was said, not tool output),
/// with an ASCII-lowercased copy for matching.
#[derive(Default)]
pub struct SearchCache(Mutex<HashMap<PathBuf, (u64, Option<SystemTime>, String, String)>>);

const MAX_SEARCH_TEXT: usize = 4 * 1024 * 1024;
const MAX_HITS: usize = 200;

pub(crate) fn plain_text(path: &Path) -> String {
    let Ok(text) = fs::read_to_string(path) else {
        return String::new();
    };
    let mut out = String::new();
    for line in text.lines() {
        let is_user = line.contains("\"type\":\"user\"");
        if (!is_user && !line.contains("\"type\":\"assistant\"")) || (is_user && line.contains("\"tool_result\"")) {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if is_sidechain(&entry) {
            continue;
        }
        if is_user {
            if let Some(("user", t)) = user_text(&entry) {
                out.push_str(&t);
                out.push('\n');
            }
        } else if let Some(blocks) = entry.get("message").and_then(|m| m.get("content")).and_then(Value::as_array) {
            for block in blocks {
                if block.get("type").and_then(Value::as_str) == Some("text") {
                    out.push_str(block.get("text").and_then(Value::as_str).unwrap_or(""));
                    out.push('\n');
                }
            }
        }
        if out.len() > MAX_SEARCH_TEXT {
            break;
        }
    }
    out
}

#[derive(Serialize)]
pub struct SearchHit {
    cwd: String,
    session: SessionInfo,
    /// Text around the first match, on one line.
    snippet: String,
    /// Where the match starts and ends in `snippet` (characters).
    start: usize,
    end: usize,
    matches: usize,
}

fn floor_boundary(text: &str, mut i: usize) -> usize {
    while i > 0 && !text.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// A one-line excerpt of `text` around bytes `at..at+len`, and where the
/// match sits in it, counted in characters.
fn excerpt(text: &str, at: usize, len: usize) -> (String, usize, usize) {
    let from = floor_boundary(text, at.saturating_sub(70));
    let to = floor_boundary(text, (at + len + 110).min(text.len()));
    let end_match = floor_boundary(text, at + len);
    let flat = |s: &str| s.replace(['\n', '\r', '\t'], " ");
    let before = flat(&text[from..at]);
    let hit = flat(&text[at..end_match]);
    let after = flat(&text[end_match..to]);
    let lead = if from > 0 { "…" } else { "" };
    let start = lead.chars().count() + before.chars().count();
    let end = start + hit.chars().count();
    (format!("{lead}{before}{hit}{after}"), start, end)
}

/// Conversations in the given project folders whose title or text contains
/// `query` (ignoring ASCII case), newest first.
#[tauri::command(async)]
pub fn search_sessions(
    sessions: State<'_, SessionCache>,
    texts: State<'_, SearchCache>,
    cwds: Vec<String>,
    query: String,
) -> Vec<SearchHit> {
    let needle = query.trim().to_ascii_lowercase();
    if needle.chars().count() < 2 {
        return Vec::new();
    }
    let mut hits = Vec::new();
    for cwd in cwds {
        for session in list_sessions(sessions.clone(), cwd.clone()) {
            let title = session.title.to_ascii_lowercase();
            let path = PathBuf::from(&session.path);
            let meta = fs::metadata(&path).ok();
            let (len, modified) = (meta.as_ref().map(|m| m.len()).unwrap_or(0), meta.and_then(|m| m.modified().ok()));
            let Ok(mut cache) = texts.0.lock() else {
                return hits;
            };
            let fresh = matches!(cache.get(&path), Some((l, m, ..)) if *l == len && *m == modified);
            if !fresh {
                let text = plain_text(&path);
                let lower = text.to_ascii_lowercase();
                cache.insert(path.clone(), (len, modified, text, lower));
            }
            let (_, _, text, lower) = &cache[&path];
            let matches = lower.matches(&needle).take(999).count();
            if matches == 0 && !title.contains(&needle) {
                continue;
            }
            let (snippet, start, end) = match lower.find(&needle) {
                Some(at) => excerpt(text, at, needle.len()),
                None => (String::new(), 0, 0),
            };
            hits.push(SearchHit { cwd: cwd.clone(), session, snippet, start, end, matches });
        }
    }
    hits.sort_by_key(|h| std::cmp::Reverse(h.session.modified));
    hits.truncate(MAX_HITS);
    hits
}

#[cfg(test)]
mod tests {
    use super::excerpt;

    #[test]
    fn excerpt_marks_the_match() {
        let (s, a, b) = excerpt("hello\nbig world", 10, 5);
        assert_eq!(s, "hello big world");
        assert_eq!(&s.chars().collect::<String>()[a..b], "world");
    }
}

/// One conversation file's summary (cached like the session list), for
/// network sync's index.
pub(crate) fn scan_session_info(cache: &SessionCache, path: &Path) -> Option<SessionInfo> {
    let meta = fs::metadata(path).ok()?;
    let (len, modified) = (meta.len(), meta.modified().ok());
    let mut cache = cache.0.lock().ok()?;
    if let Some(scan) = cache.get(path) {
        if still_good(scan, len, modified) {
            return scan.2.clone();
        }
    }
    let info = scan_session(path, modified);
    cache.insert(path.to_path_buf(), (len, modified, info.clone(), Instant::now()));
    info
}
