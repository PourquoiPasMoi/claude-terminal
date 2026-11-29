//! Network sync: Claude Terminal copies on the same local network find each
//! other and keep their conversations in step.
//!
//! - Each copy with sync turned on announces itself over UDP broadcast every
//!   few seconds (name, system, the port of its sync server, and a hash of
//!   its sync code) and listens for the others.
//! - Its small HTTP server answers only requests that carry the same sync
//!   code: the list of projects and conversation files, and the bytes of a
//!   file from an offset.
//! - A sync round pulls, for every project both computers have (matched by
//!   the project folder's name, since paths differ between machines), the
//!   conversation files that are new or have grown on the other side.
//!   Conversation files only ever grow, so the missing tail is appended.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};

use crate::sessions::{scan_session_info, SessionCache};
use crate::usage::{claude_dir, raw_field};

const BEACON_PORT: u16 = 47830;
const BEACON_EVERY: Duration = Duration::from_secs(3);
/// A computer not heard from for this long is dropped from the list.
const PEER_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Peer {
    id: String,
    name: String,
    os: String,
    version: String,
    addr: String,
    port: u16,
    /// Same sync code as this computer: it can sync.
    paired: bool,
    /// Seconds since it was last heard from.
    seen: u64,
    /// It reached this computer's server lately (so the firewall lets it in).
    reaches: bool,
    #[serde(skip)]
    last: Option<Instant>,
}

impl Peer {
    pub(crate) fn name(&self) -> &str {
        &self.name
    }
    pub(crate) fn os(&self) -> &str {
        &self.os
    }
}

struct Inner {
    /// Project folders listed in the app (match key -> conversations folder name).
    shared: HashMap<String, String>,
    /// When each address last reached this computer's server.
    reached: HashMap<String, Instant>,
    running: Option<Arc<AtomicBool>>,
    id: String,
    name: String,
    code: String,
    port: u16,
    peers: HashMap<String, Peer>,
}

pub struct NetSync(Mutex<Inner>);

impl Default for NetSync {
    fn default() -> Self {
        let id = format!("{:016x}", {
            let mut h = DefaultHasher::new();
            SystemTime::now().hash(&mut h);
            std::process::id().hash(&mut h);
            h.finish()
        });
        NetSync(Mutex::new(Inner { shared: HashMap::new(), reached: HashMap::new(), running: None, id, name: String::new(), code: String::new(), port: 0, peers: HashMap::new() }))
    }
}

fn code_hash(code: &str) -> String {
    let mut h = DefaultHasher::new();
    ("claude-terminal-sync", code.trim()).hash(&mut h);
    format!("{:016x}", h.finish())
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

fn projects_root() -> Option<PathBuf> {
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

fn folder_name(cwd: &str) -> String {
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

fn walk(dir: &Path, base: &Path, out: &mut Vec<(String, u64, u64)>) {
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
    let mut projects = Vec::new();
    if let Some(root) = projects_root() {
        let cache = app.state::<SessionCache>();
        for entry in fs::read_dir(&root).into_iter().flatten().flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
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
                .filter_map(|(rel, ..)| scan_session_info(&cache, &dir.join(rel)))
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

pub(crate) fn safe(part: &str) -> bool {
    !part.is_empty() && !part.contains("..") && !part.starts_with('/') && !part.starts_with('\\') && !part.contains(':')
}

// ---- the server ---------------------------------------------------------------------

fn respond(stream: &mut TcpStream, status: &str, kind: &str, body: &[u8]) -> io::Result<()> {
    stream.write_all(
        format!("HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len())
            .as_bytes(),
    )?;
    stream.write_all(body)?;
    stream.flush()
}

fn query(path: &str) -> HashMap<String, String> {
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
                if let Ok(b) = u8::from_str_radix(&v[i + 1..i + 3], 16) {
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

fn serve(mut stream: TcpStream, app: &AppHandle, code: &str, name: &str) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    let mut data = Vec::new();
    let mut buf = [0u8; 4096];
    while !data.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut buf)?;
        if n == 0 || data.len() > 32 * 1024 {
            return Ok(());
        }
        data.extend_from_slice(&buf[..n]);
    }
    let head = String::from_utf8_lossy(&data).into_owned();
    let mut lines = head.split("\r\n");
    let path = lines.next().unwrap_or("").split_whitespace().nth(1).unwrap_or("").to_string();
    let given = lines
        .filter_map(|l| l.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("x-sync-code"))
        .map(|(_, v)| v.trim().to_string())
        .unwrap_or_default();
    if given.is_empty() || given != code_hash(code) {
        return respond(&mut stream, "403 Forbidden", "text/plain", b"wrong sync code");
    }
    if let Ok(addr) = stream.peer_addr() {
        if let Ok(mut inner) = app.state::<NetSync>().0.lock() {
            inner.reached.insert(addr.ip().to_string(), Instant::now());
        }
    }
    if path.starts_with("/sizes") {
        let shared = app.state::<NetSync>().0.lock().map(|i| i.shared.clone()).unwrap_or_default();
        let body = serde_json::to_vec(&sizes(&local_dirs(&shared))).unwrap_or_default();
        return respond(&mut stream, "200 OK", "application/json", &body);
    }
    if path.starts_with("/append") {
        // Another computer sends the new end of a conversation file.
        let q = query(&path);
        let (folder, rel) = (q.get("folder").cloned().unwrap_or_default(), q.get("path").cloned().unwrap_or_default());
        let from: u64 = q.get("from").and_then(|f| f.parse().ok()).unwrap_or(0);
        let length = head
            .split("\r\n")
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.trim().parse::<usize>().ok())
            .unwrap_or(0);
        if !rel.split('/').all(safe) || !rel.ends_with(".jsonl") || length > 64 * 1024 * 1024 {
            return respond(&mut stream, "400 Bad Request", "text/plain", b"bad request");
        }
        let start = data.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4).unwrap_or(data.len());
        let mut body = data[start..].to_vec();
        while body.len() < length {
            let n = stream.read(&mut buf)?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&buf[..n]);
        }
        body.truncate(length);
        let shared = app.state::<NetSync>().0.lock().map(|i| i.shared.clone()).unwrap_or_default();
        let dirs = local_dirs(&shared);
        let (Some(dir), Some(root)) = (dirs.get(&folder), projects_root()) else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"no such project here");
        };
        let target = root.join(dir).join(&rel);
        let have = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        if have == from && !body.is_empty() {
            if let Some(parent) = target.parent() {
                let _ = fs::create_dir_all(parent);
            }
            OpenOptions::new().create(true).append(true).open(&target)?.write_all(&body)?;
        }
        let now = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
        return respond(&mut stream, "200 OK", "text/plain", now.to_string().as_bytes());
    }
    // ---- one Claude across the computers (brain.rs) ----
    if path.starts_with("/projects") {
        let body = serde_json::to_vec(&crate::brain::project_list()).unwrap_or_default();
        return respond(&mut stream, "200 OK", "application/json", &body);
    }
    if path.starts_with("/grep") || path.starts_with("/read") {
        let q = query(&path);
        let project = q.get("project").cloned().unwrap_or_default();
        if project.is_empty() || !known_projects().iter().any(|p| same_path(p, &project)) {
            return respond(&mut stream, "403 Forbidden", "text/plain", b"not a project here");
        }
        if path.starts_with("/grep") {
            let body = serde_json::to_vec(&crate::brain::grep_project(&project, q.get("q").map(String::as_str).unwrap_or(""))).unwrap_or_default();
            return respond(&mut stream, "200 OK", "application/json", &body);
        }
        let offset = q.get("offset").and_then(|o| o.parse().ok()).unwrap_or(0);
        return match crate::brain::read_project(&project, q.get("path").map(String::as_str).unwrap_or(""), offset) {
            Ok(text) => respond(&mut stream, "200 OK", "text/plain; charset=utf-8", text.as_bytes()),
            Err(e) => respond(&mut stream, "200 OK", "text/plain; charset=utf-8", e.as_bytes()),
        };
    }
    if path.starts_with("/talks") {
        let q = query(&path);
        let body = serde_json::to_vec(&crate::brain::search_talks(app, q.get("q").map(String::as_str).unwrap_or(""))).unwrap_or_default();
        return respond(&mut stream, "200 OK", "application/json", &body);
    }
    if path.starts_with("/talk") {
        let q = query(&path);
        let text = crate::brain::read_talk(q.get("path").map(String::as_str).unwrap_or("")).unwrap_or_else(|e| e);
        return respond(&mut stream, "200 OK", "text/plain; charset=utf-8", text.as_bytes());
    }
    if path.starts_with("/brain/") {
        if !crate::brain::enabled(app) {
            return respond(&mut stream, "404 Not Found", "text/plain", b"memory sharing is off here");
        }
        let dir = crate::brain::dir(app);
        let q = query(&path);
        if path.starts_with("/brain/list") {
            let list: Vec<Value> = crate::brain::notes(&dir).into_iter().map(|(p, s, m)| json!({ "path": p, "size": s, "modified": m })).collect();
            return respond(&mut stream, "200 OK", "application/json", &serde_json::to_vec(&list).unwrap_or_default());
        }
        let rel = q.get("path").cloned().unwrap_or_default();
        let Some(file) = crate::brain::note_path(&dir, &rel) else {
            return respond(&mut stream, "400 Bad Request", "text/plain", b"bad path");
        };
        if path.starts_with("/brain/file") {
            let bytes = fs::read(&file).unwrap_or_default();
            return respond(&mut stream, "200 OK", "application/octet-stream", &bytes);
        }
        if path.starts_with("/brain/put") {
            let modified: u64 = q.get("modified").and_then(|m| m.parse().ok()).unwrap_or(0);
            let length = head
                .split("\r\n")
                .filter_map(|l| l.split_once(':'))
                .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-length"))
                .and_then(|(_, v)| v.trim().parse::<usize>().ok())
                .unwrap_or(0);
            if length > 2 * 1024 * 1024 {
                return respond(&mut stream, "413 Payload Too Large", "text/plain", b"");
            }
            let start = data.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4).unwrap_or(data.len());
            let mut body = data[start..].to_vec();
            while body.len() < length {
                let n = stream.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                body.extend_from_slice(&buf[..n]);
            }
            body.truncate(length);
            let mine = fs::metadata(&file).ok().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
            if mine.map(|m| modified > m + 2000).unwrap_or(true) {
                let _ = crate::brain::store_note(&dir, &rel, &body, modified);
            }
            return respond(&mut stream, "200 OK", "text/plain", b"ok");
        }
    }
    if path.starts_with("/tools") {
        // MCP servers, skills and plugins, for tool sync.
        let body = serde_json::to_vec(&crate::toolsync::tools_index(name)).unwrap_or_default();
        return respond(&mut stream, "200 OK", "application/json", &body);
    }
    if path.starts_with("/skill") {
        let q = query(&path);
        let (skill, rel) = (q.get("name").cloned().unwrap_or_default(), q.get("path").cloned().unwrap_or_default());
        let Some(file) = crate::toolsync::skill_file(&skill, &rel) else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"");
        };
        let bytes = fs::read(&file).unwrap_or_default();
        return respond(&mut stream, "200 OK", "application/octet-stream", &bytes);
    }
    if path.starts_with("/index") {
        let body = serde_json::to_vec(&local_index(app, name)).unwrap_or_default();
        return respond(&mut stream, "200 OK", "application/json", &body);
    }
    if path.starts_with("/pull") {
        let q = query(&path);
        let (folder, rel) = (q.get("folder").cloned().unwrap_or_default(), q.get("path").cloned().unwrap_or_default());
        let from: u64 = q.get("from").and_then(|f| f.parse().ok()).unwrap_or(0);
        let shared = app.state::<NetSync>().0.lock().map(|i| i.shared.clone()).unwrap_or_default();
        let dirs = local_dirs(&shared);
        if !rel.split('/').all(safe) || !rel.ends_with(".jsonl") {
            return respond(&mut stream, "400 Bad Request", "text/plain", b"bad path");
        }
        let (Some(dir), Some(root)) = (dirs.get(&folder), projects_root()) else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"");
        };
        let Ok(mut f) = File::open(root.join(dir).join(&rel)) else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"");
        };
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        let mut bytes = Vec::new();
        if from < len {
            f.seek(SeekFrom::Start(from))?;
            f.take((len - from).min(64 * 1024 * 1024)).read_to_end(&mut bytes)?;
            match bytes.iter().rposition(|&b| b == b'\n') {
                Some(end) => bytes.truncate(end + 1),
                None => bytes.clear(),
            }
        }
        return respond(&mut stream, "200 OK", "application/octet-stream", &bytes);
    }
    if path.starts_with("/file") {
        let q = query(&path);
        let (dir, rel) = (q.get("dir").cloned().unwrap_or_default(), q.get("path").cloned().unwrap_or_default());
        let from: u64 = q.get("from").and_then(|f| f.parse().ok()).unwrap_or(0);
        if !safe(&dir) || !rel.split('/').all(safe) || !rel.ends_with(".jsonl") {
            return respond(&mut stream, "400 Bad Request", "text/plain", b"bad path");
        }
        let Some(root) = projects_root() else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"");
        };
        let file = root.join(&dir).join(&rel);
        let Ok(mut f) = File::open(&file) else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"");
        };
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        let mut bytes = Vec::new();
        if from < len {
            f.seek(SeekFrom::Start(from))?;
            f.take((len - from).min(64 * 1024 * 1024)).read_to_end(&mut bytes)?;
            // Only whole lines: a line still being written comes next time.
            if let Some(end) = bytes.iter().rposition(|&b| b == b'\n') {
                bytes.truncate(end + 1);
            } else {
                bytes.clear();
            }
        }
        return respond(&mut stream, "200 OK", "application/octet-stream", &bytes);
    }
    if path.starts_with("/tree") || path.starts_with("/raw") {
        let q = query(&path);
        let project = q.get("project").cloned().unwrap_or_default();
        // Only the folders of projects this computer has conversations for.
        if project.is_empty() || !known_projects().iter().any(|p| same_path(p, &project)) {
            return respond(&mut stream, "403 Forbidden", "text/plain", b"not a project here");
        }
        let base = PathBuf::from(&project);
        if path.starts_with("/tree") {
            let git = q.get("git").map(|v| v == "1").unwrap_or(false);
            let mut files = Vec::new();
            tree(&base, &base, git, &mut files);
            let body = serde_json::to_vec(&json!({
                "files": files.iter().map(|(p, s, m)| json!({ "path": p, "size": s, "modified": m })).collect::<Vec<_>>(),
            }))
            .unwrap_or_default();
            return respond(&mut stream, "200 OK", "application/json", &body);
        }
        let rel = q.get("path").cloned().unwrap_or_default();
        if !rel.split('/').all(safe) {
            return respond(&mut stream, "400 Bad Request", "text/plain", b"bad path");
        }
        let file = base.join(&rel);
        let Ok(mut f) = File::open(&file) else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"");
        };
        let len = f.metadata().map(|m| m.len()).unwrap_or(0);
        stream.write_all(
            format!("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {len}\r\nConnection: close\r\n\r\n").as_bytes(),
        )?;
        io::copy(&mut f, &mut stream)?;
        return stream.flush();
    }
    respond(&mut stream, "404 Not Found", "text/plain", b"")
}

/// Conversations folder of each project this computer has, by match key:
/// folders with conversations, plus the projects listed in the app.
fn local_dirs(shared: &HashMap<String, String>) -> HashMap<String, String> {
    static CWDS: Mutex<Option<HashMap<PathBuf, Option<String>>>> = Mutex::new(None);
    let mut out = HashMap::new();
    if let Some(root) = projects_root() {
        let mut cache = CWDS.lock().unwrap_or_else(|e| e.into_inner());
        let cache = cache.get_or_insert_with(HashMap::new);
        for entry in fs::read_dir(&root).into_iter().flatten().flatten() {
            let dir = entry.path();
            if !dir.is_dir() {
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
fn sizes(dirs: &HashMap<String, String>) -> HashMap<String, HashMap<String, u64>> {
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
const SKIP_DIRS: &[&str] = &[
    "node_modules", "target", "target-build", "dist", "build", "out", ".next", ".nuxt", ".svelte-kit", ".turbo",
    ".venv", "venv", "env", "__pycache__", ".pytest_cache", ".mypy_cache", ".gradle", ".idea", ".vs", ".cache",
    "coverage", ".codegraph", ".parcel-cache", "Pods", "DerivedData",
];
const SKIP_FILES: &[&str] = &[".DS_Store", "Thumbs.db", "desktop.ini"];

pub(crate) fn tree(dir: &Path, base: &Path, git: bool, out: &mut Vec<(String, u64, u64)>) {
    if out.len() > 100_000 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(meta) = entry.metadata() else { continue };
        let path = entry.path();
        if meta.is_dir() {
            if SKIP_DIRS.contains(&name.as_str()) || (name == ".git" && !git) {
                continue;
            }
            tree(&path, base, git, out);
        } else if meta.is_file() {
            if SKIP_FILES.contains(&name.as_str()) || name.ends_with(".lock") && path.components().any(|c| c.as_os_str() == ".git") {
                continue;
            }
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

pub(crate) fn same_path(a: &str, b: &str) -> bool {
    let norm = |p: &str| p.replace('\\', "/").trim_end_matches('/').to_lowercase();
    norm(a) == norm(b)
}

/// Project folders this computer has conversations for.
pub(crate) fn known_projects() -> Vec<String> {
    let Some(root) = projects_root() else { return Vec::new() };
    fs::read_dir(&root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().is_dir())
        .filter_map(|e| project_cwd(&e.path()))
        .collect()
}

/// This computer's sync name, the paired computers online now, and the code to talk to them.
pub(crate) fn paired(app: &AppHandle) -> (String, Vec<Peer>, String) {
    let state = app.state::<NetSync>();
    let Ok(inner) = state.0.lock() else { return (String::new(), Vec::new(), String::new()) };
    if inner.running.is_none() {
        return (netsync_hostname(), Vec::new(), String::new());
    }
    let name = if inner.name.is_empty() { netsync_hostname() } else { inner.name.clone() };
    let peers = inner.peers.values().filter(|p| p.paired && p.last.map(|l| l.elapsed() < PEER_TIMEOUT).unwrap_or(false)).cloned().collect();
    (name, peers, code_hash(&inner.code))
}

/// Turn network sync on (or update its name and code). Returns the server port.
#[tauri::command]
pub fn netsync_start(app: AppHandle, state: State<'_, NetSync>, name: String, code: String) -> Result<u16, String> {
    let mut inner = state.0.lock().map_err(|_| "busy")?;
    inner.name = name.trim().chars().take(60).collect();
    inner.code = code.trim().to_string();
    if inner.code.len() < 6 {
        return Err("The sync code must be at least 6 characters.".into());
    }
    if inner.running.is_some() {
        return Ok(inner.port);
    }
    let listener = TcpListener::bind("0.0.0.0:0").map_err(|e| format!("Cannot open the sync server: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let mut beacon = None;
    for _ in 0..40 {
        match UdpSocket::bind(("0.0.0.0", BEACON_PORT)) {
            Ok(sock) => {
                beacon = Some(sock);
                break;
            }
            Err(_) => thread::sleep(Duration::from_millis(150)),
        }
    }
    let beacon = beacon.ok_or_else(|| {
        format!("Port {BEACON_PORT} (used to find the other computers) is busy. Restart Claude Terminal and try again.")
    })?;
    beacon.set_broadcast(true).map_err(|e| e.to_string())?;
    beacon.set_read_timeout(Some(Duration::from_millis(500))).ok();
    let running = Arc::new(AtomicBool::new(true));
    inner.running = Some(running.clone());
    inner.port = port;

    // Server: answers the other computers.
    {
        let running = running.clone();
        let app = app.clone();
        listener.set_nonblocking(true).ok();
        thread::spawn(move || {
            while running.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        stream.set_nonblocking(false).ok();
                        let app = app.clone();
                        let (code, name) = {
                            let state = app.state::<NetSync>();
                            let inner = state.0.lock();
                            match inner {
                                Ok(i) => (i.code.clone(), i.name.clone()),
                                Err(_) => continue,
                            }
                        };
                        thread::spawn(move || {
                            let _ = serve(stream, &app, &code, &name);
                        });
                    }
                    Err(_) => thread::sleep(Duration::from_millis(150)),
                }
            }
        });
    }

    // Beacon: announce this computer and listen for the others.
    {
        let running = running.clone();
        let app = app.clone();
        thread::spawn(move || {
            let mut last_sent = Instant::now() - BEACON_EVERY;
            let mut buf = [0u8; 2048];
            while running.load(Ordering::Relaxed) {
                if last_sent.elapsed() >= BEACON_EVERY {
                    last_sent = Instant::now();
                    let state = app.state::<NetSync>();
                    let msg = match state.0.lock() {
                        Ok(i) => json!({
                            "app": "claude-terminal",
                            "id": i.id, "name": i.name, "os": os_name(),
                            "version": app.package_info().version.to_string(),
                            "port": i.port, "code": code_hash(&i.code),
                        })
                        .to_string(),
                        Err(_) => continue,
                    };
                    let _ = beacon.send_to(msg.as_bytes(), ("255.255.255.255", BEACON_PORT));
                }
                if let Ok((n, from)) = beacon.recv_from(&mut buf) {
                    heard(&app, &buf[..n], from);
                }
            }
        });
    }
    Ok(port)
}

fn heard(app: &AppHandle, data: &[u8], from: SocketAddr) {
    let Ok(v) = serde_json::from_slice::<Value>(data) else { return };
    if v.get("app").and_then(Value::as_str) != Some("claude-terminal") {
        return;
    }
    let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let state = app.state::<NetSync>();
    let Ok(mut inner) = state.0.lock() else { return };
    let id = s("id");
    if id.is_empty() || id == inner.id {
        return;
    }
    let paired = s("code") == code_hash(&inner.code);
    inner.peers.insert(
        id.clone(),
        Peer {
            id,
            name: s("name"),
            os: s("os"),
            version: s("version"),
            addr: from.ip().to_string(),
            port: v.get("port").and_then(Value::as_u64).unwrap_or(0) as u16,
            paired,
            seen: 0,
            reaches: false,
            last: Some(Instant::now()),
        },
    );
}

#[tauri::command]
pub fn netsync_stop(state: State<'_, NetSync>) {
    if let Ok(mut inner) = state.0.lock() {
        if let Some(running) = inner.running.take() {
            running.store(false, Ordering::Relaxed);
        }
        inner.peers.clear();
        inner.port = 0;
    }
}

/// The computers heard from recently.
#[tauri::command]
pub fn netsync_peers(state: State<'_, NetSync>) -> Vec<Peer> {
    let Ok(mut inner) = state.0.lock() else { return Vec::new() };
    inner.peers.retain(|_, p| p.last.map(|l| l.elapsed() < PEER_TIMEOUT).unwrap_or(false));
    let mut peers: Vec<Peer> = inner
        .peers
        .values()
        .cloned()
        .map(|mut p| {
            p.seen = p.last.map(|l| l.elapsed().as_secs()).unwrap_or(0);
            p.reaches = inner.reached.get(&p.addr).map(|t| t.elapsed() < Duration::from_secs(30)).unwrap_or(false);
            p
        })
        .collect();
    peers.sort_by(|a, b| a.name.cmp(&b.name));
    peers
}

// ---- pulling from the others ----------------------------------------------------------

pub(crate) fn peer_and_code(state: &State<'_, NetSync>, id: &str) -> Result<(Peer, String), String> {
    let inner = state.0.lock().map_err(|_| "busy")?;
    let peer = inner.peers.get(id).cloned().ok_or("That computer is not on the network any more.")?;
    if !peer.paired {
        return Err(format!("{} uses a different sync code.", peer.name));
    }
    Ok((peer, code_hash(&inner.code)))
}

pub(crate) async fn get(client: &reqwest::Client, peer: &Peer, code: &str, path: &str) -> Result<reqwest::Response, String> {
    let res = client
        .get(format!("http://{}:{}{}", peer.addr, peer.port, path))
        .header("X-Sync-Code", code)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .map_err(|e| format!("{} did not answer: {e}", peer.name))?;
    if !res.status().is_success() {
        return Err(format!("{} answered {}", peer.name, res.status()));
    }
    Ok(res)
}

pub(crate) fn enc(v: &str) -> String {
    v.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~/".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// What another computer has: its projects and conversations.
#[tauri::command]
pub async fn netsync_remote_index(state: State<'_, NetSync>, id: String) -> Result<Value, String> {
    let (peer, code) = peer_and_code(&state, &id)?;
    let client = reqwest::Client::new();
    get(&client, &peer, &code, "/index").await?.json::<Value>().await.map_err(|e| e.to_string())
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    computers: usize,
    files: usize,
    bytes: u64,
    errors: Vec<String>,
}

/// One sync round: pull new and grown conversations, for the projects this
/// computer also has, from every paired computer.
#[tauri::command]
pub async fn netsync_pull(app: AppHandle, state: State<'_, NetSync>, folders: Option<Vec<String>>) -> Result<SyncReport, String> {
    let (peers, code, name) = {
        let inner = state.0.lock().map_err(|_| "busy")?;
        if inner.running.is_none() {
            return Err("Network sync is off.".into());
        }
        (inner.peers.values().filter(|p| p.paired).cloned().collect::<Vec<_>>(), code_hash(&inner.code), inner.name.clone())
    };
    let Some(root) = projects_root() else { return Err("No Claude folder".into()) };
    // Local projects by folder name.
    let mine = local_index(&app, &name);
    let mut local: HashMap<String, String> = HashMap::new();
    for p in mine["projects"].as_array().into_iter().flatten() {
        if let (Some(folder), Some(dir)) = (p["folder"].as_str(), p["dir"].as_str()) {
            local.entry(folder.to_string()).or_insert_with(|| dir.to_string());
        }
    }
    for path in folders.unwrap_or_default() {
        let encoded: String = path.trim_end_matches(['\\', '/']).chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
        local.entry(folder_name(&path)).or_insert(encoded);
    }
    let client = reqwest::Client::new();
    let mut report = SyncReport::default();
    for peer in peers {
        report.computers += 1;
        let index = match get(&client, &peer, &code, "/index").await {
            Ok(res) => match res.json::<Value>().await {
                Ok(v) => v,
                Err(e) => {
                    report.errors.push(e.to_string());
                    continue;
                }
            },
            Err(e) => {
                report.errors.push(e);
                continue;
            }
        };
        for project in index["projects"].as_array().into_iter().flatten() {
            let (Some(folder), Some(remote_dir)) = (project["folder"].as_str(), project["dir"].as_str()) else { continue };
            let Some(local_dir) = local.get(folder) else { continue };
            for file in project["files"].as_array().into_iter().flatten() {
                let (Some(rel), Some(size)) = (file["path"].as_str(), file["size"].as_u64()) else { continue };
                if !rel.split('/').all(safe) {
                    continue;
                }
                let target = root.join(local_dir).join(rel);
                let have = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
                if size <= have {
                    continue;
                }
                let path = format!("/file?dir={}&path={}&from={have}", enc(remote_dir), enc(rel));
                match get(&client, &peer, &code, &path).await {
                    Ok(res) => match res.bytes().await {
                        Ok(bytes) if !bytes.is_empty() => {
                            if let Some(dir) = target.parent() {
                                let _ = fs::create_dir_all(dir);
                            }
                            let written = OpenOptions::new()
                                .create(true)
                                .append(true)
                                .open(&target)
                                .and_then(|mut f| f.write_all(&bytes));
                            match written {
                                Ok(()) => {
                                    report.files += 1;
                                    report.bytes += bytes.len() as u64;
                                }
                                Err(e) => report.errors.push(format!("{rel}: {e}")),
                            }
                        }
                        Ok(_) => {}
                        Err(e) => report.errors.push(e.to_string()),
                    },
                    Err(e) => report.errors.push(e),
                }
            }
        }
    }
    Ok(report)
}

/// Copy one conversation from another computer to a temporary file, to
/// read it here (for live sessions in projects this computer doesn't have).
#[tauri::command]
pub async fn netsync_fetch(state: State<'_, NetSync>, id: String, dir: String, session: String) -> Result<String, String> {
    if !safe(&dir) || !safe(&session) {
        return Err("bad path".into());
    }
    let (peer, code) = peer_and_code(&state, &id)?;
    let client = reqwest::Client::new();
    let path = format!("/file?dir={}&path={}.jsonl&from=0", enc(&dir), enc(&session));
    let bytes = get(&client, &peer, &code, &path).await?.bytes().await.map_err(|e| e.to_string())?;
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

async fn remote_tree(client: &reqwest::Client, peer: &Peer, code: &str, project: &str, git: bool) -> Result<Vec<Value>, String> {
    let path = format!("/tree?project={}&git={}", enc(project), if git { 1 } else { 0 });
    let v: Value = get(client, peer, code, &path).await?.json().await.map_err(|e| e.to_string())?;
    Ok(v["files"].as_array().cloned().unwrap_or_default())
}

/// How many files and bytes a project's folder holds on another computer.
#[tauri::command]
pub async fn netsync_tree(state: State<'_, NetSync>, id: String, project: String, git: bool) -> Result<TreeInfo, String> {
    let (peer, code) = peer_and_code(&state, &id)?;
    let files = remote_tree(&reqwest::Client::new(), &peer, &code, &project, git).await?;
    Ok(TreeInfo { files: files.len(), bytes: files.iter().filter_map(|f| f["size"].as_u64()).sum() })
}

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CopyReport {
    copied: usize,
    skipped: usize,
    bytes: u64,
    errors: Vec<String>,
    /// Stopped before the end (STOP, or the app closing).
    stopped: bool,
}

/// Files fetched at the same time during a project copy.
const COPY_WORKERS: usize = 8;

/// Project copies asked to stop, by target folder.
static STOP_COPY: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn copy_stopped(target: &str) -> bool {
    STOP_COPY.lock().map(|s| s.iter().any(|t| t == target)).unwrap_or(false)
}

/// Stop a running project copy. What was copied stays; copying the same
/// project again carries on from there.
#[tauri::command]
pub fn netsync_stop_copy(target: String) {
    if let Ok(mut s) = STOP_COPY.lock() {
        s.push(target);
    }
}

/// Whether a file over there still has to come here: missing, or newer there.
fn needs_copy(dest: &Path, size: u64, modified: u64) -> bool {
    match fs::metadata(dest) {
        Ok(meta) => {
            let mine = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
            // A second of slack: file systems store times differently.
            meta.len() != size && modified > mine || modified > mine + 2000
        }
        Err(_) => true,
    }
}

async fn copy_one(client: &reqwest::Client, peer: &Peer, code: &str, project: &str, rel: &str, dest: &Path, modified: u64) -> Result<u64, String> {
    let path = format!("/raw?project={}&path={}", enc(project), enc(rel));
    let bytes = get(client, peer, code, &path).await?.bytes().await.map_err(|e| e.to_string())?;
    if let Some(dir) = dest.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // Written aside first, so a copy cut short never leaves half a file.
    let tmp = dest.with_extension("ct-download");
    fs::write(&tmp, &bytes)
        .and_then(|_| fs::rename(&tmp, dest))
        .and_then(|_| File::options().write(true).open(dest)?.set_modified(UNIX_EPOCH + Duration::from_millis(modified)))
        .map_err(|e| {
            let _ = fs::remove_file(&tmp);
            e.to_string()
        })?;
    Ok(bytes.len() as u64)
}

/// Copy a project's folder from another computer into `target`: files that
/// are missing here or newer there, several at a time. Nothing here is
/// deleted, and a file is only in place once complete, so a copy that was
/// stopped (or cut by closing the app) picks up where it was when started
/// again. Progress goes out as "netsync-progress" events.
#[tauri::command]
pub async fn netsync_get_project(
    app: AppHandle,
    state: State<'_, NetSync>,
    id: String,
    project: String,
    target: String,
    git: bool,
) -> Result<CopyReport, String> {
    use std::sync::atomic::AtomicUsize;
    use tauri::Emitter;
    if let Ok(mut s) = STOP_COPY.lock() {
        s.retain(|t| t != &target);
    }
    let (peer, code) = peer_and_code(&state, &id)?;
    let client = reqwest::Client::builder().timeout(Duration::from_secs(300)).build().map_err(|e| e.to_string())?;
    let files = Arc::new(remote_tree(&client, &peer, &code, &project, git).await?);
    let base = PathBuf::from(&target);
    fs::create_dir_all(&base).map_err(|e| format!("Cannot create {}: {e}", base.display()))?;
    let total = files.len();
    let next = Arc::new(AtomicUsize::new(0));
    let done = Arc::new(AtomicUsize::new(0));
    let report = Arc::new(Mutex::new(CopyReport::default()));
    let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(1)));
    let emit = {
        let (app, target, report, done, last_emit) = (app.clone(), target.clone(), report.clone(), done.clone(), last_emit.clone());
        move |force: bool| {
            let Ok(mut last) = last_emit.lock() else { return };
            if !force && last.elapsed() < Duration::from_millis(300) {
                return;
            }
            *last = Instant::now();
            let r = report.lock().map(|r| r.clone()).unwrap_or_default();
            let _ = app.emit(
                "netsync-progress",
                json!({ "target": target, "done": done.load(Ordering::Relaxed), "total": total, "bytes": r.bytes, "copied": r.copied, "skipped": r.skipped }),
            );
        }
    };
    let mut workers = Vec::new();
    for _ in 0..COPY_WORKERS {
        let (files, next, done, report, client, peer, code, project, base, target, emit) =
            (files.clone(), next.clone(), done.clone(), report.clone(), client.clone(), peer.clone(), code.clone(), project.clone(), base.clone(), target.clone(), emit.clone());
        workers.push(tauri::async_runtime::spawn(async move {
            loop {
                if copy_stopped(&target) {
                    break;
                }
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(file) = files.get(i) else { break };
                let (Some(rel), Some(size), Some(modified)) = (file["path"].as_str(), file["size"].as_u64(), file["modified"].as_u64()) else {
                    done.fetch_add(1, Ordering::Relaxed);
                    continue;
                };
                let dest = base.join(rel);
                if !rel.split('/').all(safe) {
                    if let Ok(mut r) = report.lock() {
                        r.errors.push(format!("{rel}: unsafe path, left out"));
                    }
                } else if !needs_copy(&dest, size, modified) {
                    if let Ok(mut r) = report.lock() {
                        r.skipped += 1;
                    }
                } else {
                    let result = copy_one(&client, &peer, &code, &project, rel, &dest, modified).await;
                    if let Ok(mut r) = report.lock() {
                        match result {
                            Ok(n) => {
                                r.copied += 1;
                                r.bytes += n;
                            }
                            Err(e) if r.errors.len() < 200 => r.errors.push(format!("{rel}: {e}")),
                            Err(_) => {}
                        }
                    }
                }
                done.fetch_add(1, Ordering::Relaxed);
                emit(false);
            }
        }));
    }
    for worker in workers {
        let _ = worker.await;
    }
    emit(true);
    let mut out = report.lock().map(|r| r.clone()).unwrap_or_default();
    out.stopped = copy_stopped(&target);
    if let Ok(mut s) = STOP_COPY.lock() {
        s.retain(|t| t != &target);
    }
    Ok(out)
}

/// A live sync round with every paired computer, both ways: conversation
/// files that grew over there are pulled, files that grew here are pushed.
/// Pushing means a computer whose firewall blocks incoming connections
/// still gets everything.
#[tauri::command]
pub async fn netsync_sync(state: State<'_, NetSync>, folders: Option<Vec<String>>) -> Result<SyncReport, String> {
    let (peers, code, dirs) = {
        let mut inner = state.0.lock().map_err(|_| "busy")?;
        if inner.running.is_none() {
            return Err("Network sync is off.".into());
        }
        let mut shared = HashMap::new();
        for path in folders.unwrap_or_default() {
            let encoded: String = path.trim_end_matches(['\\', '/']).chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
            shared.insert(folder_name(&path), encoded);
        }
        inner.shared = shared.clone();
        (inner.peers.values().filter(|p| p.paired).cloned().collect::<Vec<_>>(), code_hash(&inner.code), local_dirs(&shared))
    };
    let Some(root) = projects_root() else { return Err("No Claude folder".into()) };
    let mine = sizes(&dirs);
    let client = reqwest::Client::builder().timeout(Duration::from_secs(30)).build().map_err(|e| e.to_string())?;
    let mut report = SyncReport::default();
    for peer in peers {
        report.computers += 1;
        let theirs: HashMap<String, HashMap<String, u64>> = match get(&client, &peer, &code, "/sizes").await {
            Ok(res) => res.json().await.unwrap_or_default(),
            Err(e) => {
                report.errors.push(e);
                continue;
            }
        };
        for (key, remote_files) in &theirs {
            let Some(dir) = dirs.get(key) else { continue };
            let local_files = mine.get(key).cloned().unwrap_or_default();
            // Pull: grown over there.
            for (rel, size) in remote_files {
                if !rel.split('/').all(safe) {
                    continue;
                }
                let have = local_files.get(rel).copied().unwrap_or(0);
                if *size <= have {
                    continue;
                }
                let target = root.join(dir).join(rel);
                // The remote's own folder name for this project is not known here: ask by key.
                let path = format!("/pull?folder={}&path={}&from={have}", enc(key), enc(rel));
                match get(&client, &peer, &code, &path).await {
                    Ok(res) => {
                        if let Ok(bytes) = res.bytes().await {
                            if !bytes.is_empty() && fs::metadata(&target).map(|m| m.len()).unwrap_or(0) == have {
                                if let Some(parent) = target.parent() {
                                    let _ = fs::create_dir_all(parent);
                                }
                                if OpenOptions::new().create(true).append(true).open(&target).and_then(|mut f| f.write_all(&bytes)).is_ok() {
                                    report.files += 1;
                                    report.bytes += bytes.len() as u64;
                                }
                            }
                        }
                    }
                    Err(e) => report.errors.push(e),
                }
            }
            // Push: grown here.
            for (rel, size) in &local_files {
                let have = remote_files.get(rel).copied().unwrap_or(0);
                if *size <= have {
                    continue;
                }
                let file = root.join(dir).join(rel);
                let Ok(mut f) = File::open(&file) else { continue };
                if f.seek(SeekFrom::Start(have)).is_err() {
                    continue;
                }
                let mut bytes = Vec::new();
                if f.take((size - have).min(64 * 1024 * 1024)).read_to_end(&mut bytes).is_err() {
                    continue;
                }
                // Whole lines only.
                match bytes.iter().rposition(|&b| b == b'\n') {
                    Some(end) => bytes.truncate(end + 1),
                    None => continue,
                }
                let url = format!("http://{}:{}/append?folder={}&path={}&from={have}", peer.addr, peer.port, enc(key), enc(rel));
                match client.post(url).header("X-Sync-Code", &code).body(bytes.clone()).send().await {
                    Ok(res) if res.status().is_success() => {
                        report.files += 1;
                        report.bytes += bytes.len() as u64;
                    }
                    Ok(res) => report.errors.push(format!("{} answered {}", peer.name, res.status())),
                    Err(e) => report.errors.push(format!("{} could not be reached: {e}", peer.name)),
                }
            }
        }
    }
    Ok(report)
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
