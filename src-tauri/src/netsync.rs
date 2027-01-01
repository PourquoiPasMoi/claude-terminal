//! Connected computers: Claude Terminal on a person's own computers keeps
//! their conversations in step, on the same network or across the internet.
//!
//! - Everything between two computers travels over the secure link
//!   (`link.rs`): encrypted end to end, and only between computers the owner
//!   connected to each other.
//! - On a local network, each copy also announces itself over UDP broadcast
//!   every few seconds (name, system, and its link identity), so computers
//!   find each other on their own. An announcement proves nothing: it only
//!   says where to try, and who to offer in the list.
//! - A sync round pulls, for every project both computers have (matched by
//!   the project folder's name, since paths differ between machines), the
//!   conversation files that are new or have grown on the other side, and
//!   pushes the ones that grew here. Conversation files only ever grow, so
//!   the missing tail is appended.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::link::{Answer, Host, Link, Reply};
use crate::sessions::{scan_session_info, SessionCache};
use crate::usage::{claude_dir, raw_field};

const BEACON_PORT: u16 = 47830;
const BEACON_EVERY: Duration = Duration::from_secs(3);
/// A computer not heard from for this long is no longer "on this network".
const PEER_TIMEOUT: Duration = Duration::from_secs(15);
/// Announcements carry this; older versions (which cannot connect securely) do not.
const BEACON_VERSION: u64 = 2;

/// Requests that move data in the background: a computer set to sync only on
/// request answers them only when its owner pressed SYNC on the asking one.
const MOVES_DATA: &[&str] = &["/sizes", "/pull", "/append", "/index", "/sync/list", "/sync/hash", "/sync/gone", "/sync/delete", "/sync/fetch"];

/// One of the owner's other computers, or one heard on this network.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Peer {
    id: String,
    name: String,
    os: String,
    version: String,
    /// Connected to this computer and reachable right now: it syncs.
    paired: bool,
    /// Connected to this computer by its owner (it may be away).
    known: bool,
    /// Heard on this network a moment ago.
    nearby: bool,
    /// How it is reached: "lan", "direct" (straight across the internet),
    /// "relay", or "" when it is not reachable.
    route: String,
    /// It runs an older Claude Terminal that cannot connect securely.
    outdated: bool,
}

impl Peer {
    pub(crate) fn id(&self) -> &str {
        &self.id
    }
    pub(crate) fn name(&self) -> &str {
        &self.name
    }
    pub(crate) fn os(&self) -> &str {
        &self.os
    }
}

/// A computer that announced itself on the local network.
struct Heard {
    name: String,
    os: String,
    version: String,
    outdated: bool,
    last: Instant,
}

#[derive(Default)]
struct Inner {
    /// Project folders listed in the app (match key -> conversations folder name).
    shared: HashMap<String, String>,
    running: Option<Arc<AtomicBool>>,
    link: Option<Arc<Link>>,
    starting: bool,
    name: String,
    heard: HashMap<String, Heard>,
}

#[derive(Default)]
pub struct NetSync(Mutex<Inner>);

/// The app, as the link sees it.
struct AppHost(AppHandle);

impl Host for AppHost {
    fn emit(&self, event: &str, payload: Value) {
        let _ = self.0.emit(event, payload);
    }
    fn handle(&self, path: &str, body: &[u8]) -> Reply {
        handle(&self.0, path, body)
    }
    fn version(&self) -> String {
        self.0.package_info().version.to_string()
    }
}

/// The secure link, when connecting computers is turned on.
pub(crate) fn link(state: &State<'_, NetSync>) -> Result<Arc<Link>, String> {
    state.0.lock().map_err(|_| "busy")?.link.clone().ok_or_else(|| "Connecting your computers is turned off.".to_string())
}

pub(crate) fn os_name() -> &'static str {
    if cfg!(windows) {
        "Windows"
    } else if cfg!(target_os = "macos") {
        "macOS"
    } else {
        "Linux"
    }
}

/// This computer's name, as a default for the sync name.
#[tauri::command]
pub fn netsync_hostname() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::process::Command::new("hostname")
                .output()
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().trim_end_matches(".local").to_string())
        })
        .unwrap_or_else(|| "This computer".to_string())
}

// ---- what this computer has ------------------------------------------------------

pub(crate) fn projects_root() -> Option<PathBuf> {
    claude_dir().map(|d| d.join("projects"))
}

/// The project folder a conversation folder belongs to (its "cwd").
fn project_cwd(dir: &Path) -> Option<String> {
    let mut files: Vec<PathBuf> = fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().map(|e| e == "jsonl").unwrap_or(false))
        .collect();
    files.sort();
    for file in files.iter().take(5) {
        let mut head = vec![0u8; 64 * 1024];
        let n = File::open(file).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
        let text = String::from_utf8_lossy(&head[..n]);
        for line in text.lines() {
            if let Some(cwd) = raw_field(line, "cwd") {
                return Some(cwd.replace("\\\\", "\\"));
            }
        }
    }
    None
}

pub(crate) fn folder_name(cwd: &str) -> String {
    // "Claude Terminal" on one computer is "claude-terminal" on another.
    cwd.trim_end_matches(['\\', '/'])
        .rsplit(['\\', '/'])
        .next()
        .unwrap_or(cwd)
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

pub(crate) fn walk(dir: &Path, base: &Path, out: &mut Vec<(String, u64, u64)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            if path.file_name().map(|n| n != "memory").unwrap_or(false) {
                walk(&path, base, out);
            }
        } else if path.extension().map(|e| e == "jsonl").unwrap_or(false) {
            let rel = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            out.push((rel, meta.len(), modified));
        }
    }
}

/// Every project with its conversation files (and, for the main files, titles).
fn local_index(app: &AppHandle, name: &str) -> Value {
    index_of(&app.state::<SessionCache>(), name)
}

fn index_of(cache: &SessionCache, name: &str) -> Value {
    let mut projects = Vec::new();
    if let Some(root) = projects_root() {
        for entry in fs::read_dir(&root).into_iter().flatten().flatten() {
            let dir = entry.path();
            if !dir.is_dir() || crate::chats::is_store(&dir) {
                continue;
            }
            let Some(cwd) = project_cwd(&dir) else { continue };
            let mut files = Vec::new();
            walk(&dir, &dir, &mut files);
            if files.is_empty() {
                continue;
            }
            let sessions: Vec<Value> = files
                .iter()
                .filter(|(rel, ..)| !rel.contains('/'))
                .filter_map(|(rel, ..)| scan_session_info(cache, &dir.join(rel)))
                .map(|s| serde_json::to_value(s).unwrap_or(Value::Null))
                .collect();
            projects.push(json!({
                "dir": dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
                "cwd": cwd,
                "folder": folder_name(&cwd),
                "files": files.iter().map(|(p, s, m)| json!({ "path": p, "size": s, "modified": m })).collect::<Vec<_>>(),
                "sessions": sessions,
            }));
        }
    }
    json!({ "name": name, "os": os_name(), "projects": projects })
}

/// A fingerprint of every conversation file on this computer (name, size,
/// time in seconds): the same until a conversation changes, so a computer
/// that has the project list already need not ask for it again.
fn index_digest() -> String {
    let mut files = Vec::new();
    if let Some(root) = projects_root() {
        for entry in fs::read_dir(&root).into_iter().flatten().flatten() {
            let dir = entry.path();
            if !dir.is_dir() || crate::chats::is_store(&dir) {
                continue;
            }
            let mut found = Vec::new();
            walk(&dir, &dir, &mut found);
            let name = entry.file_name().to_string_lossy().into_owned();
            files.extend(found.into_iter().map(|(rel, size, modified)| (format!("{name}/{rel}"), size, modified / 1000)));
        }
    }
    files.sort();
    let mut h = blake3::Hasher::new();
    for (name, size, modified) in files {
        h.update(name.as_bytes());
        h.update(&[0]);
        h.update(&size.to_be_bytes());
        h.update(&modified.to_be_bytes());
    }
    h.finalize().to_hex()[..16].to_string()
}

/// The folders listed in the app, as the conversations folder of each by match key.
pub(crate) fn conv_dirs(folders: &[String]) -> HashMap<String, String> {
    let mut shared = HashMap::new();
    for path in folders {
        let encoded: String = path.trim_end_matches(['\\', '/']).chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
        shared.insert(folder_name(path), encoded);
    }
    local_dirs(&shared)
}

pub(crate) fn safe(part: &str) -> bool {
    !part.is_empty() && !part.contains("..") && !part.contains(['/', '\\', ':'])
}

pub(crate) fn query(path: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Some((_, q)) = path.split_once('?') {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                out.insert(k.to_string(), decode(v));
            }
        }
    }
    out
}

fn decode(v: &str) -> String {
    let bytes = v.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                if let Some(b) = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                    out.push(b);
                    i += 3;
                    continue;
                }
                out.push(b'%');
            }
            b'+' => out.push(b' '),
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---- what this computer answers ------------------------------------------------------

/// The whole lines of a conversation file from `from` on (a line still
/// being written comes next time).
fn tail(file: &Path, from: u64) -> Option<Vec<u8>> {
    let mut f = File::open(file).ok()?;
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut bytes = Vec::new();
    if from < len {
        f.seek(SeekFrom::Start(from)).ok()?;
        f.take((len - from).min(64 * 1024 * 1024)).read_to_end(&mut bytes).ok()?;
        match bytes.iter().rposition(|&b| b == b'\n') {
            Some(end) => bytes.truncate(end + 1),
            None => bytes.clear(),
        }
    }
    Some(bytes)
}

fn as_json(v: &impl Serialize) -> Reply {
    Reply::ok(serde_json::to_vec(v).unwrap_or_default())
}

/// Answer a request from a connected computer. The link has already made
/// sure it is one the owner connected to this computer.
fn handle(app: &AppHandle, path: &str, body: &[u8]) -> Reply {
    let (name, shared) = match app.state::<NetSync>().0.lock() {
        Ok(inner) => (inner.name.clone(), inner.shared.clone()),
        Err(_) => return Reply::new(503, b"busy"),
    };
    let q = query(path);
    let arg = |key: &str| q.get(key).cloned().unwrap_or_default();
    let from: u64 = q.get("from").and_then(|f| f.parse().ok()).unwrap_or(0);
    let route = path.split('?').next().unwrap_or("");
    // Set to sync only when its owner presses SYNC: what moves data is
    // answered only to a computer whose owner pressed it (`go=1`). An older
    // version never says so, which is the point.
    if crate::filesync::manual() && MOVES_DATA.contains(&route) && q.get("go").map(String::as_str) != Some("1") {
        return Reply::new(403, b"this computer only syncs when its owner presses SYNC");
    }
    if route == "/sync/summaries" {
        return crate::filesync::summaries(&name, &shared);
    }
    if route.starts_with("/sync/") {
        let changed = || {
            let _ = app.emit("filesync-changed", Value::Null);
        };
        return crate::filesync::handle(&changed, route, &q, body);
    }
    match route {
        "/hello" => as_json(&json!({ "name": name, "os": os_name(), "version": app.package_info().version.to_string() })),
        "/sizes" => {
            // Every project's files, or only the projects asked for (an older computer asks for all).
            let mut dirs = local_dirs(&shared);
            if let Some(only) = q.get("only").filter(|o| !o.is_empty()) {
                let wanted: Vec<&str> = only.split(',').collect();
                dirs.retain(|key, _| wanted.contains(&key.as_str()));
            }
            as_json(&sizes(&dirs))
        }
        // What a quiet round asks first: a fingerprint per project instead of every file.
        "/chats/digest" => Reply::ok(crate::chatsync::digest_answer(&local_dirs(&shared), crate::filesync::manual(), &arg("etag"))),
        "/index/digest" => Reply::ok(index_digest().into_bytes()),
        // Cost and time per conversation, for the dashboards of the others.
        "/usage" => {
            let mut usage = crate::usage::export(&app.state::<crate::usage::UsageCache>());
            usage.name = name.clone();
            usage.os = os_name().to_string();
            as_json(&usage)
        }
        "/append" => {
            // Another computer sends the new end of a conversation file.
            let (folder, rel) = (arg("folder"), arg("path"));
            if !rel.split('/').all(safe) || !rel.ends_with(".jsonl") || body.len() > 64 * 1024 * 1024 {
                return Reply::new(400, b"bad request");
            }
            let dirs = local_dirs(&shared);
            let (Some(dir), Some(root)) = (dirs.get(&folder), projects_root()) else {
                return Reply::new(404, b"no such project here");
            };
            let target = root.join(dir).join(&rel);
            let have = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
            if have == from && !body.is_empty() {
                if let Some(parent) = target.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if OpenOptions::new().create(true).append(true).open(&target).and_then(|mut f| f.write_all(body)).is_err() {
                    return Reply::new(500, b"could not write");
                }
            }
            let now = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
            Reply::new(200, now.to_string())
        }
        // ---- one Claude across the computers (brain.rs) ----
        "/projects" => as_json(&crate::brain::project_list()),
        route @ ("/grep" | "/read" | "/tree") => {
            // Only the folders of projects this computer has conversations for.
            let project = arg("project");
            if project.is_empty() || !known_projects().iter().any(|p| same_path(p, &project)) {
                return Reply::new(403, b"not a project here");
            }
            match route {
                "/grep" => as_json(&crate::brain::grep_project(&project, &arg("q"))),
                "/read" => {
                    let offset = q.get("offset").and_then(|o| o.parse().ok()).unwrap_or(0);
                    Reply::new(200, crate::brain::read_project(&project, &arg("path"), offset).unwrap_or_else(|e| e))
                }
                _ => {
                    let base = PathBuf::from(&project);
                    let mut files = Vec::new();
                    tree(&base, &base, arg("git") == "1", &mut files);
                    as_json(&json!({
                        "files": files.iter().map(|(p, s, m)| json!({ "path": p, "size": s, "modified": m })).collect::<Vec<_>>(),
                    }))
                }
            }
        }
        "/talks" => as_json(&crate::brain::search_talks(app, &arg("q"))),
        "/talk" => Reply::new(200, crate::brain::read_talk(&arg("path")).unwrap_or_else(|e| e)),
        route @ ("/brain/list" | "/brain/file" | "/brain/put" | "/brain/had") => {
            if !crate::brain::enabled(app) {
                return Reply::new(404, b"memory sharing is off here");
            }
            let dir = crate::brain::dir(app);
            if route == "/brain/list" {
                let mut list = crate::together::told(&dir, arg("hash") == "1");
                // Only for a computer that asks: an older version would not know what to do with these.
                if arg("journal") == "1" {
                    list.extend(crate::journal::files(&dir).into_iter().map(|(p, s)| json!({ "path": p, "size": s, "journal": true })));
                }
                return as_json(&list);
            }
            let rel = arg("path");
            // A journal only grows: the other computer asks for what it does not have yet.
            // Any other name than the right one for a note is refused here.
            if let Some(file) = crate::journal::path_of(&dir, &rel).filter(|_| route == "/brain/file") {
                return Reply::ok(tail(&file, arg("from").parse().unwrap_or(0)).unwrap_or_default());
            }
            let Some(file) = crate::brain::note_path(&dir, &rel) else {
                return Reply::new(400, b"bad path");
            };
            if route == "/brain/had" {
                return Reply::new(200, if crate::together::had(&dir, &rel, &arg("hash")) { "yes" } else { "no" });
            }
            if route == "/brain/file" {
                return Reply::ok(fs::read(&file).unwrap_or_default());
            }
            if body.len() > 2 * 1024 * 1024 {
                return Reply::new(413, b"");
            }
            let modified = crate::journal::sane(q.get("modified").and_then(|m| m.parse().ok()).unwrap_or(0));
            // A note that was deleted does not come back with its old copy.
            let dead = crate::deleted::missing(app, &dir).contains(&rel) || crate::deleted::Deletions::load(&dir).dead(&rel, modified);
            // What the sender thinks the note here says; an older version sends nothing.
            let well = !dead && crate::together::take(&dir, &rel, body, modified, q.get("was").map(String::as_str)).unwrap_or(false);
            Reply::new(200, if well || !q.contains_key("was") { "ok" } else { crate::together::CHANGED })
        }
        // MCP servers, skills and plugins, for tool sync.
        "/tools" => as_json(&crate::toolsync::tools_index(&name)),
        "/skill" => match crate::toolsync::skill_file(&arg("name"), &arg("path")) {
            Some(file) => Reply::ok(fs::read(&file).unwrap_or_default()),
            None => Reply::new(404, b""),
        },
        "/index" => as_json(&local_index(app, &name)),
        "/pull" => {
            // A conversation file of a project both computers have, by match key.
            let rel = arg("path");
            if !rel.split('/').all(safe) || !rel.ends_with(".jsonl") {
                return Reply::new(400, b"bad path");
            }
            let dirs = local_dirs(&shared);
            let (Some(dir), Some(root)) = (dirs.get(&arg("folder")), projects_root()) else {
                return Reply::new(404, b"");
            };
            tail(&root.join(dir).join(&rel), from).map(Reply::ok).unwrap_or_else(|| Reply::new(404, b""))
        }
        "/file" => {
            // A conversation file by this computer's own folder name.
            let (dir, rel) = (arg("dir"), arg("path"));
            if !safe(&dir) || !rel.split('/').all(safe) || !rel.ends_with(".jsonl") {
                return Reply::new(400, b"bad path");
            }
            let Some(root) = projects_root() else {
                return Reply::new(404, b"");
            };
            tail(&root.join(&dir).join(&rel), from).map(Reply::ok).unwrap_or_else(|| Reply::new(404, b""))
        }
        _ => Reply::new(404, b""),
    }
}

/// Conversations folder of each project this computer has, by match key:
/// folders with conversations, plus the projects listed in the app.
pub(crate) fn local_dirs(shared: &HashMap<String, String>) -> HashMap<String, String> {
    static CWDS: Mutex<Option<HashMap<PathBuf, Option<String>>>> = Mutex::new(None);
    let mut out = HashMap::new();
    if let Some(root) = projects_root() {
        let mut cache = CWDS.lock().unwrap_or_else(|e| e.into_inner());
        let cache = cache.get_or_insert_with(HashMap::new);
        for entry in fs::read_dir(&root).into_iter().flatten().flatten() {
            let dir = entry.path();
            if !dir.is_dir() || crate::chats::is_store(&dir) {
                continue;
            }
            let cwd = cache.entry(dir.clone()).or_insert_with(|| project_cwd(&dir)).clone();
            if cwd.is_none() {
                // Read again later: a new folder may have no conversation yet.
                cache.remove(&dir);
            }
            if let (Some(cwd), Some(name)) = (cwd, dir.file_name()) {
                out.entry(folder_name(&cwd)).or_insert_with(|| name.to_string_lossy().into_owned());
            }
        }
    }
    for (key, dir) in shared {
        out.entry(key.clone()).or_insert_with(|| dir.clone());
    }
    out
}

/// Every conversation file's size, by project match key.
pub(crate) fn sizes(dirs: &HashMap<String, String>) -> HashMap<String, HashMap<String, u64>> {
    let mut out = HashMap::new();
    let Some(root) = projects_root() else { return out };
    for (key, dir) in dirs {
        let mut files = Vec::new();
        walk(&root.join(dir), &root.join(dir), &mut files);
        out.insert(key.clone(), files.into_iter().map(|(rel, size, _)| (rel, size)).collect());
    }
    out
}

/// Folders that are rebuilt on each computer (packages, build output,
/// caches): never copied between machines.
pub(crate) const SKIP_DIRS: &[&str] = &[
    "node_modules", "target", "target-build", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo",
    ".venv", "venv", "env", "__pycache__", ".pytest_cache", ".mypy_cache", ".gradle", ".idea", ".vs", ".cache",
    "coverage", ".codegraph", ".parcel-cache", "Pods", "DerivedData",
];
const SKIP_FILES: &[&str] = &[".DS_Store", "Thumbs.db", "desktop.ini"];

/// An ignored file this small still travels: it is likely a setting the
/// project needs (.env, local config), not something that gets built.
const IGNORED_KEEP: u64 = 1024 * 1024;

/// What the project's own .gitignore leaves out: files, and whole folders
/// (ending in "/"). Empty when the project is not a git repository.
fn git_ignored(base: &Path) -> std::collections::HashSet<String> {
    // Asked again and again for a project kept in sync: one answer serves for a while.
    type Cache = HashMap<PathBuf, (Instant, std::collections::HashSet<String>)>;
    static CACHE: Mutex<Option<Cache>> = Mutex::new(None);
    if let Some((at, list)) = CACHE.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).get(base) {
        if at.elapsed() < Duration::from_secs(30) {
            return list.clone();
        }
    }
    let list = git_ignored_now(base);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let cache = cache.get_or_insert_with(HashMap::new);
    cache.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(300));
    cache.insert(base.to_path_buf(), (Instant::now(), list.clone()));
    list
}

fn git_ignored_now(base: &Path) -> std::collections::HashSet<String> {
    let Some(git) = crate::pty::resolve_program("git") else { return Default::default() };
    if !base.join(".git").exists() {
        return Default::default();
    }
    let mut command = std::process::Command::new(git);
    command.arg("-C").arg(base).args(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
    command.stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    match command.output() {
        Ok(out) if out.status.success() => out.stdout.split(|&b| b == 0).filter(|p| !p.is_empty()).map(|p| String::from_utf8_lossy(p).into_owned()).collect(),
        _ => Default::default(),
    }
}

/// The files of a project that travel between computers: everything but
/// packages, build output and caches (by name, and by the project's own
/// .gitignore), which are rebuilt where the project arrives.
pub(crate) fn tree(dir: &Path, base: &Path, git: bool, out: &mut Vec<(String, u64, u64)>) {
    walk_tree(dir, base, git, &git_ignored(base), out, &mut None);
}

/// The same list, or why it could not be made whole. Used where a missing
/// file would be taken for a deleted one.
pub(crate) fn tree_checked(root: &Path) -> Result<Vec<(String, u64, u64)>, String> {
    let (mut out, mut trouble) = (Vec::new(), None);
    walk_tree(root, root, false, &git_ignored(root), &mut out, &mut trouble);
    match trouble {
        Some(why) => Err(why),
        None => Ok(out),
    }
}

/// A folder that is rebuilt on each computer, whatever the case of its name.
pub(crate) fn rebuilt_folder(name: &str) -> bool {
    SKIP_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

/// Whether this computer would itself carry a file at this place in a
/// project: not inside a packages, build or git folder, nor inside a folder
/// its own .gitignore leaves out. What another computer sends is never
/// written where this one keeps things of its own.
pub(crate) fn travels(base: &Path, rel: &str) -> bool {
    let parts: Vec<&str> = rel.split('/').collect();
    let folders = &parts[..parts.len().saturating_sub(1)];
    if folders.iter().any(|f| rebuilt_folder(f) || f.eq_ignore_ascii_case(".git")) {
        return false;
    }
    let ignored = git_ignored(base);
    let mut prefix = String::new();
    for folder in folders {
        prefix.push_str(folder);
        prefix.push('/');
        if ignored.contains(&prefix) {
            return false;
        }
    }
    true
}

/// No part of the way from a project's folder to this file is a link, so
/// the file really is inside the project.
pub(crate) fn stays_inside(root: &Path, rel: &str) -> bool {
    let mut at = root.to_path_buf();
    for part in rel.split('/') {
        at.push(part);
        match fs::symlink_metadata(&at) {
            Ok(meta) if meta.file_type().is_symlink() => return false,
            Ok(_) => {}
            Err(_) => break,
        }
    }
    true
}

const TREE_MAX: usize = 100_000;

fn walk_tree(dir: &Path, base: &Path, git: bool, ignored: &std::collections::HashSet<String>, out: &mut Vec<(String, u64, u64)>, trouble: &mut Option<String>) {
    if out.len() > TREE_MAX {
        *trouble = Some(format!("more than {TREE_MAX} files"));
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) => {
            *trouble = Some(format!("{} could not be read: {e}", dir.display()));
            return;
        }
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(meta) = entry.metadata() else { continue };
        let path = entry.path();
        let rel = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
        if meta.is_dir() {
            // Git hooks are programs: they are never carried to another computer.
            if SKIP_DIRS.contains(&name.as_str()) || (name == ".git" && !git) || rel == ".git/hooks" || ignored.contains(&format!("{rel}/")) {
                continue;
            }
            walk_tree(&path, base, git, ignored, out, trouble);
        } else if meta.is_file() {
            if SKIP_FILES.contains(&name.as_str()) || name.ends_with(".ct-download") || name.ends_with(".lock") && path.components().any(|c| c.as_os_str() == ".git") {
                continue;
            }
            if meta.len() > IGNORED_KEEP && ignored.contains(&rel) {
                continue;
            }
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            out.push((rel, meta.len(), modified));
        }
    }
}

pub(crate) fn same_path(a: &str, b: &str) -> bool {
    let norm = |p: &str| p.replace('\\', "/").trim_end_matches('/').to_lowercase();
    norm(a) == norm(b)
}

/// How Claude Code names a project's conversations folder: the path with
/// everything but letters and digits turned into "-".
fn dir_name_for(cwd: &str) -> String {
    cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect()
}

/// The project folder a conversations folder really belongs to: a path
/// named in its conversations that also gives the folder its name. A
/// conversation file can come from another computer, so what it says alone
/// is not enough to open a folder of this computer to the others.
fn verified_cwd(dir: &Path) -> Option<String> {
    let name = dir.file_name()?.to_string_lossy().into_owned();
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_default();
    let mut files: Vec<PathBuf> = fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).filter(|p| p.extension().map(|e| e == "jsonl").unwrap_or(false)).collect();
    files.sort();
    for file in files.iter().take(20) {
        let mut head = vec![0u8; 64 * 1024];
        let n = File::open(file).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
        let text = String::from_utf8_lossy(&head[..n]);
        for line in text.lines() {
            let Some(cwd) = raw_field(line, "cwd").map(|c| c.replace("\\\\", "\\")) else { continue };
            let whole = cwd.trim_end_matches(['/', '\\']);
            // Never the home folder or a drive: only real project folders.
            if whole.matches(['/', '\\']).count() < 2 || (!home.is_empty() && same_path(whole, &home)) {
                continue;
            }
            if dir_name_for(&cwd) == name {
                return Some(cwd);
            }
        }
    }
    None
}

/// Project folders this computer has conversations for: the only folders
/// whose files the connected computers may list, read and copy.
pub(crate) fn known_projects() -> Vec<String> {
    let Some(root) = projects_root() else { return Vec::new() };
    fs::read_dir(&root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| verified_cwd(&e.path()))
        .collect()
}

// ---- the computers --------------------------------------------------------------------

fn peers_now(inner: &Inner) -> Vec<Peer> {
    let Some(link) = &inner.link else { return Vec::new() };
    let fresh = |id: &str| inner.heard.get(id).filter(|h| h.last.elapsed() < PEER_TIMEOUT);
    let devices = link.devices();
    let mut peers: Vec<Peer> = devices
        .iter()
        .map(|d| {
            let route = link.route(&d.id);
            Peer {
                id: d.id.clone(),
                name: if d.name.is_empty() { fresh(&d.id).map(|h| h.name.clone()).unwrap_or_else(|| "Computer".into()) } else { d.name.clone() },
                os: d.os.clone(),
                version: d.version.clone(),
                paired: route.is_some(),
                known: true,
                nearby: fresh(&d.id).is_some(),
                route: route.unwrap_or("").to_string(),
                outdated: false,
            }
        })
        .collect();
    for (id, h) in &inner.heard {
        if h.last.elapsed() < PEER_TIMEOUT && !devices.iter().any(|d| &d.id == id) {
            peers.push(Peer {
                id: id.clone(),
                name: h.name.clone(),
                os: h.os.clone(),
                version: h.version.clone(),
                paired: false,
                known: false,
                nearby: true,
                route: String::new(),
                outdated: h.outdated,
            });
        }
    }
    peers.sort_by(|a, b| b.known.cmp(&a.known).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    peers
}

/// This computer's name, the connected computers reachable now, and the link to ask them.
pub(crate) fn paired(app: &AppHandle) -> (String, Vec<Peer>, Option<Arc<Link>>) {
    let state = app.state::<NetSync>();
    let Ok(inner) = state.0.lock() else { return (String::new(), Vec::new(), None) };
    let name = if inner.name.is_empty() { netsync_hostname() } else { inner.name.clone() };
    let peers = peers_now(&inner).into_iter().filter(|p| p.paired).collect();
    (name, peers, inner.link.clone())
}

/// Every computer connected to this one, reachable or not.
pub(crate) fn known(app: &AppHandle) -> Vec<Peer> {
    let state = app.state::<NetSync>();
    let Ok(inner) = state.0.lock() else { return Vec::new() };
    peers_now(&inner).into_iter().filter(|p| p.known).collect()
}

/// A connected computer that is reachable now, and the link to ask it.
pub(crate) fn peer_and_link(state: &State<'_, NetSync>, id: &str) -> Result<(Peer, Arc<Link>), String> {
    let inner = state.0.lock().map_err(|_| "busy")?;
    let link = inner.link.clone().ok_or("Connecting your computers is turned off.")?;
    let peer = peers_now(&inner).into_iter().find(|p| p.id == id && p.known).ok_or("That computer is not connected to this one any more.")?;
    Ok((peer, link))
}

/// Ask a connected computer for something.
pub(crate) async fn get(link: &Arc<Link>, peer: &Peer, path: &str) -> Result<Answer, String> {
    link.request(&peer.id, path, &[]).await
}

fn bind_beacon() -> Result<UdpSocket, String> {
    for _ in 0..40 {
        if let Ok(sock) = UdpSocket::bind(("0.0.0.0", BEACON_PORT)) {
            sock.set_broadcast(true).map_err(|e| e.to_string())?;
            sock.set_read_timeout(Some(Duration::from_millis(500))).ok();
            return Ok(sock);
        }
        thread::sleep(Duration::from_millis(150));
    }
    Err(format!("Port {BEACON_PORT} (used to find the other computers on this network) is busy. Restart Claude Terminal and try again."))
}

/// Turn connecting on (or update this computer's name). `internet`: also
/// reach the computers when they are not on the same network. Returns this
/// computer's link identity.
#[tauri::command]
pub async fn netsync_start(app: AppHandle, state: State<'_, NetSync>, name: String, internet: bool) -> Result<String, String> {
    let name: String = name.trim().chars().take(60).collect();
    let old = {
        let mut inner = state.0.lock().map_err(|_| "busy")?;
        inner.name = name.clone();
        if let Some(link) = &inner.link {
            if link.internet() == internet {
                link.set_name(&name);
                return Ok(link.id());
            }
        }
        if inner.starting {
            return Err("Still starting.".into());
        }
        inner.starting = true;
        if let Some(running) = inner.running.take() {
            running.store(false, Ordering::Relaxed);
        }
        inner.link.take()
    };
    if let Some(old) = old {
        old.stop().await;
    }
    let started = async {
        let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
        let link = Link::start(Arc::new(AppHost(app.clone())), dir, name, internet).await?;
        // The announcement port can take a moment to come free after a stop.
        match tauri::async_runtime::spawn_blocking(bind_beacon).await.map_err(|e| e.to_string()).and_then(|r| r) {
            Ok(beacon) => Ok((link, beacon)),
            Err(e) => {
                link.stop().await;
                Err(e)
            }
        }
    }
    .await;
    let mut inner = state.0.lock().map_err(|_| "busy")?;
    inner.starting = false;
    let (link, beacon) = started?;
    let running = Arc::new(AtomicBool::new(true));
    inner.running = Some(running.clone());
    inner.link = Some(link.clone());
    drop(inner);

    // Announce this computer on the local network and listen for the others.
    let id = link.id();
    thread::spawn(move || {
        let mut last_sent = Instant::now() - BEACON_EVERY;
        let mut buf = [0u8; 2048];
        while running.load(Ordering::Relaxed) {
            if last_sent.elapsed() >= BEACON_EVERY {
                last_sent = Instant::now();
                let name = app.state::<NetSync>().0.lock().map(|i| i.name.clone()).unwrap_or_default();
                let msg = json!({
                    "app": "claude-terminal", "v": BEACON_VERSION,
                    "id": link.id(), "name": name, "os": os_name(),
                    "version": app.package_info().version.to_string(),
                    "port": link.port(),
                })
                .to_string();
                let _ = beacon.send_to(msg.as_bytes(), ("255.255.255.255", BEACON_PORT));
            }
            if let Ok((n, from)) = beacon.recv_from(&mut buf) {
                heard(&app, &link, &buf[..n], from);
            }
        }
    });
    Ok(id)
}

fn heard(app: &AppHandle, link: &Arc<Link>, data: &[u8], from: SocketAddr) {
    let Ok(v) = serde_json::from_slice::<Value>(data) else { return };
    if v.get("app").and_then(Value::as_str) != Some("claude-terminal") {
        return;
    }
    let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").chars().take(80).collect::<String>();
    let id = s("id");
    if id.is_empty() || id == link.id() {
        return;
    }
    let outdated = v.get("v").and_then(Value::as_u64).unwrap_or(0) < BEACON_VERSION;
    if !outdated {
        let port = v.get("port").and_then(Value::as_u64).unwrap_or(0) as u16;
        if port != 0 {
            link.heard(&id, SocketAddr::new(from.ip(), port));
        }
    }
    let state = app.state::<NetSync>();
    let Ok(mut inner) = state.0.lock() else { return };
    if inner.heard.len() > 200 {
        inner.heard.retain(|_, h| h.last.elapsed() < PEER_TIMEOUT);
    }
    inner.heard.insert(id, Heard { name: s("name"), os: s("os"), version: s("version"), outdated, last: Instant::now() });
}

#[tauri::command]
pub async fn netsync_stop(state: State<'_, NetSync>) -> Result<(), String> {
    let link = {
        let mut inner = state.0.lock().map_err(|_| "busy")?;
        if let Some(running) = inner.running.take() {
            running.store(false, Ordering::Relaxed);
        }
        inner.heard.clear();
        inner.link.take()
    };
    if let Some(link) = link {
        link.stop().await;
    }
    Ok(())
}

/// The owner's other computers (reachable or away) and the ones heard on this network.
#[tauri::command]
pub fn netsync_peers(state: State<'_, NetSync>) -> Vec<Peer> {
    state.0.lock().map(|inner| peers_now(&inner)).unwrap_or_default()
}

// ---- connecting and disconnecting computers ---------------------------------------------

/// Ask a computer on this network to connect. Both computers then show the
/// same digits ("link-pair" event) and wait for `link_pair_answer`.
#[tauri::command]
pub async fn link_pair(state: State<'_, NetSync>, id: String) -> Result<(), String> {
    link(&state)?.pair(&id).await
}

/// The owner's answer to the digits shown for a connection request.
#[tauri::command]
pub fn link_pair_answer(state: State<'_, NetSync>, id: String, yes: bool) -> Result<(), String> {
    link(&state)?.answer(&id, yes);
    Ok(())
}

/// Disconnect a computer for good: it can no longer reach this one.
#[tauri::command]
pub fn link_forget(state: State<'_, NetSync>, id: String) -> Result<(), String> {
    link(&state)?.forget(&id);
    Ok(())
}

/// Make a one-time invite code for a computer that is somewhere else.
#[tauri::command]
pub async fn link_invite_start(state: State<'_, NetSync>) -> Result<String, String> {
    link(&state)?.invite_start().await
}

#[tauri::command]
pub async fn link_invite_stop(state: State<'_, NetSync>) -> Result<(), String> {
    link(&state)?.invite_stop().await;
    Ok(())
}

/// Connect to the computer showing this invite code. Returns its name.
#[tauri::command]
pub async fn link_invite_join(state: State<'_, NetSync>, code: String) -> Result<String, String> {
    link(&state)?.invite_join(&code).await
}

// ---- pulling from the others ----------------------------------------------------------

/// What another computer has: its projects and conversations.
#[tauri::command]
pub async fn netsync_remote_index(state: State<'_, NetSync>, id: String, force: Option<bool>) -> Result<Value, String> {
    static LAST: Mutex<Option<HashMap<String, (String, Value)>>> = Mutex::new(None);
    let link = link(&state)?;
    // A short fingerprint first: the list itself only when it changed. An
    // older computer has no fingerprint, so its list is asked for as before.
    let digest = match link.request(&id, "/index/digest", &[]).await {
        Ok(answer) => answer.text().await.ok().filter(|d| !d.is_empty()),
        Err(e) if e.contains("404") => None,
        Err(e) => return Err(e),
    };
    if let (Some(d), false) = (&digest, force.unwrap_or(false)) {
        let known = LAST.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|m| m.get(&id).cloned());
        if let Some((_, index)) = known.filter(|(seen, _)| seen == d) {
            return Ok(index);
        }
    }
    let index: Value = link.request(&id, "/index?go=1", &[]).await?.json().await?;
    if let Some(d) = digest {
        LAST.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(HashMap::new).insert(id, (d, index.clone()));
    }
    Ok(index)
}

/// What one of the other computers has spent, for the dashboard: asked
/// fresh when it is reachable, otherwise its last answer kept on disk.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerUsage {
    id: String,
    name: String,
    os: String,
    online: bool,
    /// When these figures were read from it (ms).
    at: u64,
    stats: Vec<crate::usage::ProjectStat>,
    rows: Vec<crate::usage::SessionRow>,
}

#[tauri::command]
pub async fn usage_peers(app: AppHandle, state: State<'_, NetSync>) -> Result<Vec<PeerUsage>, String> {
    let Ok(link) = link(&state) else { return Ok(Vec::new()) };
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("peer-usage");
    let mut out = Vec::new();
    for device in link.devices() {
        let file = dir.join(format!("{}.json", device.id.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>()));
        let mut online = false;
        let mut fresh: Option<(u64, crate::usage::UsageExport)> = None;
        if link.route(&device.id).is_some() {
            if let Ok(answer) = link.request_slow(&device.id, "/usage", &[], std::time::Duration::from_secs(20)).await {
                if let Ok(usage) = answer.json::<crate::usage::UsageExport>().await {
                    online = true;
                    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
                    let _ = fs::create_dir_all(&dir);
                    if let Ok(bytes) = serde_json::to_vec(&json!({ "at": at, "usage": usage })) {
                        let _ = fs::write(&file, bytes);
                    }
                    fresh = Some((at, usage));
                }
            }
        }
        if fresh.is_none() {
            // Away (or an older version): the last figures it gave, if any.
            fresh = fs::read(&file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| {
                let at = v.get("at").and_then(Value::as_u64).unwrap_or(0);
                serde_json::from_value::<crate::usage::UsageExport>(v.get("usage")?.clone()).ok().map(|u| (at, u))
            });
        }
        let Some((at, usage)) = fresh else { continue };
        out.push(PeerUsage {
            id: device.id.clone(),
            name: if device.name.is_empty() { usage.name.clone() } else { device.name.clone() },
            os: if device.os.is_empty() { usage.os.clone() } else { device.os.clone() },
            online,
            at,
            stats: usage.stats,
            rows: usage.rows,
        });
    }
    Ok(out)
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    computers: usize,
    files: usize,
    bytes: u64,
    errors: Vec<String>,
}

/// Copy one conversation from another computer to a temporary file, to
/// read it here (for live sessions in projects this computer doesn't have).
#[tauri::command]
pub async fn netsync_fetch(state: State<'_, NetSync>, id: String, dir: String, session: String) -> Result<String, String> {
    if !safe(&dir) || !safe(&session) {
        return Err("bad path".into());
    }
    let path = format!("/file?dir={}&path={}.jsonl&from=0", enc(&dir), enc(&session));
    let bytes = link(&state)?.request(&id, &path, &[]).await?.bytes().await?;
    let out = std::env::temp_dir().join("claude-terminal").join("network");
    fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    let file = out.join(format!("{session}.jsonl"));
    fs::write(&file, &bytes).map_err(|e| e.to_string())?;
    Ok(file.to_string_lossy().into_owned())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeInfo {
    files: usize,
    bytes: u64,
}

/// How many files and bytes a project's folder holds on another computer
/// (packages and build output left out).
#[tauri::command]
pub async fn netsync_tree(state: State<'_, NetSync>, id: String, project: String, git: bool) -> Result<TreeInfo, String> {
    let path = format!("/tree?project={}&git={}", enc(&project), if git { 1 } else { 0 });
    let v: Value = link(&state)?.request(&id, &path, &[]).await?.json().await?;
    let files = v["files"].as_array().cloned().unwrap_or_default();
    Ok(TreeInfo { files: files.len(), bytes: files.iter().filter_map(|f| f["size"].as_u64()).sum() })
}

/// A background sync round of the conversations with every connected
/// computer, both ways: conversation files that grew over there are pulled,
/// files that grew here are pushed. Set to sync on request, it moves nothing
/// (the SYNC button of a project does).
#[tauri::command]
pub async fn netsync_sync(state: State<'_, NetSync>, folders: Option<Vec<String>>) -> Result<SyncReport, String> {
    let (peers, link, dirs) = {
        let mut inner = state.0.lock().map_err(|_| "busy")?;
        let link = inner.link.clone().ok_or("Connecting your computers is turned off.")?;
        let mut shared = HashMap::new();
        let folders = folders.unwrap_or_default();
        crate::filesync::set_folders(&folders);
        for path in folders {
            let encoded: String = path.trim_end_matches(['\\', '/']).chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
            shared.insert(folder_name(&path), encoded);
        }
        inner.shared = shared.clone();
        (peers_now(&inner).into_iter().filter(|p| p.paired).collect::<Vec<_>>(), link, local_dirs(&shared))
    };
    let mut report = SyncReport::default();
    if crate::filesync::manual() {
        report.computers = peers.len();
        return Ok(report);
    }
    for peer in peers {
        report.computers += 1;
        let round = crate::chatsync::chats_with(&link, &peer.id, &dirs, None, false).await;
        report.files += round.files_in + round.files_out;
        report.bytes += round.bytes_in + round.bytes_out;
        report.errors.extend(round.errors);
    }
    Ok(report)
}

/// The whole lines of a file between two sizes, or None when there is none yet.
pub(crate) fn tail_part(file: &Path, from: u64, to: u64) -> Option<Vec<u8>> {
    let mut f = File::open(file).ok()?;
    f.seek(SeekFrom::Start(from)).ok()?;
    let mut bytes = Vec::new();
    f.take((to - from).min(64 * 1024 * 1024)).read_to_end(&mut bytes).ok()?;
    let end = bytes.iter().rposition(|&b| b == b'\n')?;
    bytes.truncate(end + 1);
    Some(bytes)
}

pub(crate) fn enc(v: &str) -> String {
    v.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~/".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// Windows: let other computers reach this one's sync server through the
/// firewall (asks for administrator permission).
#[tauri::command]
pub fn netsync_allow_firewall() -> Result<(), String> {
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let args = format!(
            "advfirewall firewall add rule name=\"Claude Terminal\" dir=in action=allow program=\"{}\" enable=yes profile=any",
            exe.display()
        );
        let ps = format!("Start-Process netsh -Verb RunAs -WindowStyle Hidden -ArgumentList '{}'", args.replace('\'', "''"));
        std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", &ps])
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) -> bool {
        std::process::Command::new("git").arg("-C").arg(dir).args(args).output().map(|o| o.status.success()).unwrap_or(false)
    }

    #[test]
    fn a_project_travels_without_what_gets_rebuilt() {
        let root = std::env::temp_dir().join(format!("ct-tree-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let put = |rel: &str, bytes: usize| {
            let file = root.join(rel);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, vec![b'x'; bytes]).unwrap();
        };
        put("src/main.ts", 10);
        put("node_modules/dep/index.js", 10);
        put("target/debug/app", 10);
        put("releases/v1/installer.exe", 10);
        put(".env", 10);
        put("dump.sql", 2 * 1024 * 1024);
        put(".gitignore", 0);
        fs::write(root.join(".gitignore"), "releases/\n.env\ndump.sql\n").unwrap();
        if !git(&root, &["init", "-q"]) {
            return; // no git on this machine
        }
        let mut files = Vec::new();
        tree(&root, &root, false, &mut files);
        let mut names: Vec<&str> = files.iter().map(|(p, ..)| p.as_str()).collect();
        names.sort();
        // Packages and build folders by name; the ignored folder and the big
        // ignored file by .gitignore; the small ignored setting still travels.
        assert_eq!(names, vec![".env", ".gitignore", "src/main.ts"]);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_conversation_cannot_open_another_folder_to_the_other_computers() {
        let root = std::env::temp_dir().join(format!("ct-cwd-{}", std::process::id()));
        let dir = root.join("-Users-me-Projects-site");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&dir).unwrap();
        // A file that arrived from elsewhere claims the home folder, and sorts first.
        fs::write(dir.join("0.jsonl"), "{\"cwd\":\"/Users/me\"}\n{\"cwd\":\"/etc\"}\n").unwrap();
        assert_eq!(verified_cwd(&dir), None);
        fs::write(dir.join("a.jsonl"), "{\"type\":\"x\"}\n{\"cwd\":\"/Users/me/Projects/site\"}\n").unwrap();
        assert_eq!(verified_cwd(&dir).as_deref(), Some("/Users/me/Projects/site"));
        assert_eq!(dir_name_for("C:\\Users\\Me\\My App"), "C--Users-Me-My-App");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn odd_request_paths_do_not_break_decoding() {
        assert_eq!(decode("%a\u{e9}"), "%a\u{e9}");
        assert_eq!(decode("%"), "%");
        assert_eq!(decode("%zz%41"), "%zzA");
    }

    #[test]
    fn projects_match_by_folder_name_across_systems() {
        assert_eq!(folder_name("C:\\Users\\Me\\Projects\\Claude Terminal\\"), "claudeterminal");
        assert_eq!(folder_name("/Users/me/claude-terminal"), "claudeterminal");
        assert!(same_path("C:\\A\\b", "c:/a/B/"));
    }

    #[test]
    fn only_plain_names_are_safe_path_parts() {
        assert!(safe("src") && safe(".git") && safe("a b.txt"));
        assert!(!safe("..") && !safe("") && !safe("/etc") && !safe("C:") && !safe("a..b") && !safe("a\\b") && !safe("a/b"));
        assert!(travels(Path::new("/nowhere"), "src/build") && travels(Path::new("/nowhere"), "a.txt"));
        assert!(!travels(Path::new("/nowhere"), "Node_Modules/x/a.js") && !travels(Path::new("/nowhere"), "sub/.GIT/config"));
    }

    #[test]
    fn query_values_are_decoded() {
        let q = query("/tree?project=%2FUsers%2Fme%2FMy+App&git=1");
        assert_eq!(q.get("project").map(String::as_str), Some("/Users/me/My App"));
        assert_eq!(q.get("git").map(String::as_str), Some("1"));
        assert_eq!(query("/tree?project=x").len(), 1);
        assert_eq!(decode(&enc("a b/ç&=?")), "a b/ç&=?");
    }

    /// Measures what the background rounds put on the wire, on this computer's
    /// real data. Run by hand: `CT_TEST_PROJECT=<folder> cargo test --lib -- --ignored --nocapture measure_round_costs`
    #[test]
    #[ignore]
    fn measure_round_costs() {
        let packed = |b: &[u8]| zstd::encode_all(b, 3).map(|c| c.len()).unwrap_or(0);
        // Every project folder with conversations stands for "listed in the app".
        let shared: HashMap<String, String> = HashMap::new();
        let dirs = local_dirs(&shared);
        let sizes_json = serde_json::to_vec(&sizes(&dirs)).unwrap();
        let files: usize = sizes(&dirs).values().map(|m| m.len()).sum();
        println!("/sizes (every 3 s, both directions): {} projects, {} conversation files, {} bytes, {} zstd", dirs.len(), files, sizes_json.len(), packed(&sizes_json));
        let index = index_of(&SessionCache::default(), "x");
        let index_json = serde_json::to_vec(&index).unwrap();
        println!("/index (every 20 s, both directions): {} bytes, {} zstd", index_json.len(), packed(&index_json));
        // What the same quiet round asks now.
        let first = crate::chatsync::digest_answer(&dirs, false, "");
        let tag = serde_json::from_slice::<Value>(&first).unwrap()["etag"].as_str().unwrap().to_string();
        let again = crate::chatsync::digest_answer(&dirs, false, &tag);
        println!("NOW /chats/digest: {} bytes first, {} bytes when unchanged (path {} bytes)", first.len(), again.len(), format!("/chats/digest?etag={tag}").len());
        println!("NOW /index/digest: {} bytes", index_digest().len());
        let tools = serde_json::to_vec(&crate::toolsync::tools_index("x")).unwrap();
        println!("/tools (every 60 s when tool sync is on): {} bytes, {} zstd", tools.len(), packed(&tools));
        if let Ok(project) = std::env::var("CT_TEST_PROJECT") {
            let list = crate::filesync::measure_list(Path::new(&project));
            println!("/sync/list for the project: {} files, {} bytes, {} zstd", list.0, list.1, packed(&list.2));
            println!("/sync/digest for the project: {} bytes", list.3);
            println!("NOW /sync/summaries for the project: {} bytes", crate::filesync::measure_summary(Path::new(&project), &dirs));
        }
    }
}
