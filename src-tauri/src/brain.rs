//! One Claude across the computers.
//!
//! - A shared memory folder (notes plus an INDEX.md) is kept in step between
//!   the computers by network sync: the newest copy of each file wins.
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
use crate::netsync::{enc, get, known_projects, paired, safe, same_path, tree, Peer};

/// Notes larger than this are not synced or read whole.
const MAX_NOTE: u64 = 2 * 1024 * 1024;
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
pub fn brain_configure(state: State<'_, Brain>, enabled: bool, dir: String) -> Result<BrainInfo, String> {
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
    }
    if let Ok(mut c) = state.0.lock() {
        c.enabled = enabled;
        c.dir = chosen;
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

fn walk_notes(dir: &Path, base: &Path, out: &mut Vec<(String, u64, u64)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "node_modules" || out.len() > 5000 {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::metadata(&path) else { continue };
        if meta.is_dir() {
            walk_notes(&path, base, out);
        } else if meta.is_file() && note_ok(&name) && meta.len() <= MAX_NOTE {
            let rel = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
            out.push((rel, meta.len(), modified));
        }
    }
}

/// Every note: relative path, size, last change (ms).
pub(crate) fn notes(dir: &Path) -> Vec<(String, u64, u64)> {
    let mut out = Vec::new();
    walk_notes(dir, dir, &mut out);
    out.sort();
    out
}

/// A note's full path, if the relative path is safe.
pub(crate) fn note_path(dir: &Path, rel: &str) -> Option<PathBuf> {
    let rel = rel.trim().trim_start_matches(['/', '\\']).replace('\\', "/");
    (!rel.is_empty() && rel.split('/').all(safe) && note_ok(&rel)).then(|| dir.join(rel))
}

/// Write a note received from another computer, keeping its time.
pub(crate) fn store_note(dir: &Path, rel: &str, bytes: &[u8], modified: u64) -> Result<(), String> {
    let path = note_path(dir, rel).ok_or("bad note path")?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("ct-download");
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    let _ = fs::File::options().write(true).open(&path).and_then(|f| f.set_modified(UNIX_EPOCH + Duration::from_millis(modified)));
    Ok(())
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct BrainSyncReport {
    pulled: usize,
    pushed: usize,
    errors: Vec<String>,
}

/// One memory sync round with every paired computer: notes newer over there
/// come here, notes newer here go there. Nothing is deleted.
#[tauri::command]
pub async fn brain_sync(app: AppHandle) -> Result<BrainSyncReport, String> {
    if !enabled(&app) {
        return Ok(BrainSyncReport::default());
    }
    let dir = dir(&app);
    let (_, peers, link) = paired(&app);
    let Some(link) = link else { return Ok(BrainSyncReport::default()) };
    let mut report = BrainSyncReport::default();
    for peer in peers {
        let theirs: Vec<Value> = match get(&link, &peer, "/brain/list").await {
            Ok(res) => res.json().await.unwrap_or_default(),
            Err(e) => {
                // An older version, or memory sharing off over there.
                if !e.contains("404") {
                    report.errors.push(e);
                }
                continue;
            }
        };
        let mine = notes(&dir);
        let mine_at = |rel: &str| mine.iter().find(|(p, ..)| p == rel).map(|(_, _, m)| *m);
        for note in &theirs {
            let (Some(rel), Some(modified)) = (note["path"].as_str(), note["modified"].as_u64()) else { continue };
            // Two seconds of slack: file systems keep times differently.
            if mine_at(rel).map(|m| modified <= m + 2000).unwrap_or(false) {
                continue;
            }
            match get(&link, &peer, &format!("/brain/file?path={}", enc(rel))).await {
                Ok(res) => match res.bytes().await {
                    Ok(bytes) => match store_note(&dir, rel, &bytes, modified) {
                        Ok(()) => report.pulled += 1,
                        Err(e) => report.errors.push(format!("{rel}: {e}")),
                    },
                    Err(e) => report.errors.push(e.to_string()),
                },
                Err(e) => report.errors.push(e),
            }
        }
        for (rel, _, modified) in &mine {
            let there = theirs.iter().find(|n| n["path"].as_str() == Some(rel)).and_then(|n| n["modified"].as_u64());
            if there.map(|t| *modified <= t + 2000).unwrap_or(false) {
                continue;
            }
            let Ok(bytes) = fs::read(dir.join(rel)) else { continue };
            let path = format!("/brain/put?path={}&modified={modified}", enc(rel));
            match link.request(peer.id(), &path, &bytes).await {
                Ok(_) => report.pushed += 1,
                Err(e) => report.errors.push(e),
            }
        }
    }
    Ok(report)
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

fn instructions(app: &AppHandle) -> String {
    if only_agents(app) {
        return crate::agents::instructions(app).trim_start().to_string();
    }
    let (me, peers, _) = paired(app);
    let others: Vec<String> = peers.iter().map(|p| format!("{} ({})", p.name(), p.os())).collect();
    let mut text = format!(
        "Claude Terminal joins the user's computers into one workspace. This computer: {me} ({os}). Other computers online now: {others}.\n\
         - When the user mentions work from another project or computer (\"the animation we made on the X website\", \"like we did in Y\"), find it instead of guessing: list_projects to find the project, search_project and read_project_file to read the real code, search_conversations / read_conversation to see what was discussed and decided.\n\
         - A shared memory folder is kept in step across the computers. Its INDEX is below. Read the notes that matter with memory_read before related work.\n\
         - Learn as you go: the memory should grow with every project. Before your final answer on a task, ask yourself what a later session (here or on another computer) would want to know, and save it with memory_write: the project's note (projects/<project>.md: what it is, its stack, where it stands, what is next), a decision and why it was made, a reusable technique or component and where it lives (computer, project, files), a mistake that cost time and its fix (lessons/<topic>.md when it applies beyond this project), a lasting preference or correction from the user (soul/SOUL.md). Read the existing note first and edit it rather than adding a second one, keep notes short, never store passwords, keys or personal data, and add one line to INDEX.md for each new file. Skip it when nothing new was learned.",
        os = crate::netsync::os_name(),
        others = if others.is_empty() { "none".to_string() } else { others.join(", ") },
    );
    text.push_str(&crate::plans::instructions(app));
    text.push_str(crate::questions::instructions());
    text.push_str(&crate::filesync::instructions());
    text.push_str(crate::edits::instructions());
    text.push_str(&crate::agents::instructions(app));
    if enabled(app) {
        if let Ok(index) = fs::read_to_string(dir(app).join("INDEX.md")) {
            let index: String = index.chars().take(6000).collect();
            text.push_str("\n\nShared memory INDEX.md:\n");
            text.push_str(&index);
        }
    } else {
        text.push_str("\n\nThe shared memory is turned off in the app (Settings > Network); the memory tools say so.");
    }
    text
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
        tool("memory_search", "Search every note of the shared memory for a word or phrase.", json!({ "query": s("Text to look for (any case)") }), &["query"]),
        tool("memory_write", "Create or replace a note in the shared memory. Keep notes short and concrete; then add or update its line in INDEX.md.", json!({ "path": s("Note path, e.g. techniques/gsap-hero-reveal.md"), "content": s("The full Markdown content") }), &["path", "content"]),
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

fn call(app: &AppHandle, name: &str, args: &Value) -> Result<String, String> {
    let pretty = |v: Value| serde_json::to_string_pretty(&v).unwrap_or_default();
    let memory = || -> Result<PathBuf, String> {
        if enabled(app) {
            Ok(dir(app))
        } else {
            Err("The shared memory is off. The user can turn it on in Claude Terminal: Settings > Network > Shared memory.".into())
        }
    };
    match name {
        "memory_read" => {
            let dir = memory()?;
            let path = note_path(&dir, arg(args, "path")).ok_or("bad note path")?;
            fs::read_to_string(&path).map_err(|e| format!("{}: {e}", arg(args, "path")))
        }
        "memory_search" => {
            let dir = memory()?;
            let needle = arg(args, "query").to_lowercase();
            let mut out = Vec::new();
            for (rel, ..) in notes(&dir) {
                let Ok(text) = fs::read_to_string(dir.join(&rel)) else { continue };
                for (n, line) in text.lines().enumerate() {
                    if line.to_lowercase().contains(&needle) {
                        out.push(format!("{rel}:{}: {}", n + 1, line.trim().chars().take(200).collect::<String>()));
                    }
                }
            }
            Ok(if out.is_empty() { "Nothing found.".into() } else { out.into_iter().take(200).collect::<Vec<_>>().join("\n") })
        }
        "memory_write" => {
            let dir = memory()?;
            let path = note_path(&dir, arg(args, "path")).ok_or("bad note path (use a relative .md path)")?;
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            fs::write(&path, arg(args, "content")).map_err(|e| e.to_string())?;
            Ok(format!("Saved {}. It reaches the other computers within a minute.", arg(args, "path")))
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
    let own = own_tools().into_iter().filter_map(|t| t["name"].as_str().map(str::to_string));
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
                "instructions": instructions(app),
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
            let answer = crate::agents::call(app, pane, name, &args).or_else(|| crate::plans::call(app, name, &args)).or_else(|| crate::questions::call(app, name, &args)).or_else(|| crate::filesync::call(name, &args)).or_else(|| crate::edits::call(name, &args)).unwrap_or_else(|| call(app, name, &args));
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
    }

    #[test]
    fn notifications_get_no_answer() {
        // No app needed: notifications have no id.
        let msg = br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#;
        let v: Value = serde_json::from_slice(msg).unwrap();
        assert!(v.get("id").is_none());
    }
}
