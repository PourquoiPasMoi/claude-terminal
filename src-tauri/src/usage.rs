//! Context-window and cost figures, read from the session files Claude Code
//! keeps under `~/.claude/projects/<project>/`. Every assistant message in
//! those files records the tokens it used, so nothing here talks to the API.
//!
//! Costs are estimates at public API prices (cached 2026-11-03). On a
//! subscription plan this is "what it would have cost", not a bill.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

#[derive(Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Totals {
    input: u64,
    output: u64,
    cache_write: u64,
    cache_read: u64,
    cost: f64,
    /// Messages from models with no known price (not counted in `cost`).
    unpriced: u64,
}

impl Totals {
    fn add(&mut self, other: &Totals) {
        self.input += other.input;
        self.output += other.output;
        self.cache_write += other.cache_write;
        self.cache_read += other.cache_read;
        self.cost += other.cost;
        self.unpriced += other.unpriced;
    }
}

#[derive(Clone)]
struct FileScan {
    len: u64,
    modified: Option<SystemTime>,
    totals: Totals,
    /// Size of the conversation as of the last main-thread reply.
    context: u64,
    model: String,
    /// Thinking effort of the last main-thread turn ("low" ... "max").
    effort: String,
    /// Project folder the session ran in, as Claude recorded it.
    cwd: String,
    /// Cost and output tokens per UTC hour ("2026-11-28T14") and model.
    hours: Vec<(String, String, f64, u64)>,
    /// First and last entry, ms since the epoch (0 when unknown).
    first: i64,
    last: i64,
    /// Time spent working: gaps between entries of up to 5 minutes, summed.
    active: i64,
    /// What started it: "cli", "claude-desktop", "sdk-cli"...
    entrypoint: String,
}

/// "2026-11-28T14:05:09.123Z" -> ms since the epoch.
fn iso_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[10] != b'T' {
        return None;
    }
    let n = |from: usize, len: usize| s.get(from..from + len)?.parse::<i64>().ok();
    let (y, m, d) = (n(0, 4)?, n(5, 2)?, n(8, 2)?);
    let (h, mi, sec) = (n(11, 2)?, n(14, 2)?, n(17, 2)?);
    let ms = if b.len() >= 23 && b[19] == b'.' { n(20, 3).unwrap_or(0) } else { 0 };
    // Days from 1970-01-01 (Howard Hinnant's civil-from-days, inverted).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + h) * 60 + mi) * 60_000 + sec * 1000 + ms)
}

/// The string value of `"key":"..."` in a JSON line, without parsing it.
pub(crate) fn raw_field<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let tag = format!("\"{key}\":\"");
    let start = line.find(&tag)? + tag.len();
    let rest = &line[start..];
    let mut end = 0;
    let bytes = rest.as_bytes();
    while end < bytes.len() {
        match bytes[end] {
            b'\\' => end += 2,
            b'"' => break,
            _ => end += 1,
        }
    }
    rest.get(..end.min(rest.len()))
}

const IDLE_GAP: i64 = 5 * 60_000;

#[derive(Default)]
pub struct UsageCache(Mutex<Scans>);

/// The last scan of each conversation file, plus (for files touched lately)
/// where it stopped reading, so a growing file is only read from its new end.
#[derive(Default)]
struct Scans {
    done: HashMap<PathBuf, FileScan>,
    resume: HashMap<PathBuf, ScanState>,
}

/// Conversations untouched for this long drop their resume point (memory).
const RESUME_FOR: std::time::Duration = std::time::Duration::from_secs(3 * 3600);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    context_tokens: u64,
    context_limit: u64,
    model: String,
    effort: String,
    session: Totals,
    project: Totals,
    sessions: usize,
}

/// (input, output, cache read) in dollars per million tokens.
/// Cache writes are priced relative to input: 1.25x (5 minutes), 2x (1 hour).
fn price(model: &str) -> Option<(f64, f64, f64)> {
    // Longest prefixes first: "claude-opus-5-5" must win over "claude-opus-5".
    const TABLE: &[(&str, (f64, f64, f64))] = &[
        ("claude-fable-5-2", (8.0, 40.0, 0.20)),
        ("claude-mythos-5-2", (8.0, 40.0, 0.20)),
        ("claude-fable-5", (10.0, 50.0, 1.0)),
        ("claude-mythos-5", (10.0, 50.0, 1.0)),
        ("claude-opus-5-5", (4.0, 20.0, 0.20)),
        ("claude-opus-5", (5.0, 25.0, 0.50)),
        ("claude-opus-4-8", (5.0, 25.0, 0.50)),
        ("claude-opus-4-7", (5.0, 25.0, 0.50)),
        ("claude-opus-4-6", (5.0, 25.0, 0.50)),
        ("claude-sonnet-5-5", (2.0, 10.0, 0.10)),
        ("claude-sonnet-5", (2.0, 10.0, 0.20)),
        ("claude-sonnet-4-6", (3.0, 15.0, 0.30)),
        ("claude-haiku-5-5", (0.10, 0.50, 0.01)),
        ("claude-haiku-4-5", (1.0, 5.0, 0.10)),
    ];
    TABLE
        .iter()
        .find(|(prefix, _)| model.starts_with(prefix))
        .map(|(_, p)| *p)
}

fn context_limit(model: &str) -> u64 {
    if model.starts_with("claude-haiku-4-5") {
        200_000
    } else {
        1_000_000
    }
}

fn num(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

/// What one assistant message cost, kept small (a conversation can hold tens of thousands).
struct Msg {
    model: String,
    hour: String,
    input: u64,
    output: u64,
    read: u64,
    write_all: u64,
    write_5m: u64,
    write_1h: u64,
}

/// Where a scan of a conversation file stands: lets the next scan read only
/// what was appended instead of the whole (growing) file again.
#[derive(Default)]
struct ScanState {
    /// Bytes already read (always the end of a complete line).
    offset: u64,
    /// A reply is written several times while it streams; keep the last copy
    /// of each message id so nothing is counted twice.
    order: Vec<String>,
    messages: HashMap<String, Msg>,
    context: u64,
    context_model: String,
    effort: String,
    cwd: String,
    entrypoint: String,
    first: i64,
    last: i64,
    active: i64,
}

impl ScanState {
    fn feed(&mut self, line: &str) {
        if let Some(t) = raw_field(line, "timestamp").and_then(iso_ms) {
            if self.first == 0 {
                self.first = t;
            }
            if self.last > 0 && t > self.last && t - self.last <= IDLE_GAP {
                self.active += t - self.last;
            }
            self.last = self.last.max(t);
        }
        if self.cwd.is_empty() {
            if let Some(dir) = raw_field(line, "cwd") {
                self.cwd = dir.replace("\\\\", "\\");
            }
        }
        if self.entrypoint.is_empty() {
            if let Some(e) = raw_field(line, "entrypoint") {
                self.entrypoint = e.to_string();
            }
        }
        let has_usage = line.contains("\"usage\"");
        let has_effort = line.contains("\"effort\":\"");
        if !has_usage && !has_effort {
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if has_effort && !entry.get("isSidechain").and_then(Value::as_bool).unwrap_or(false) {
            if let Some(level) = entry.get("effort").and_then(Value::as_str) {
                self.effort = level.to_string();
            }
        }
        if !has_usage {
            return;
        }
        if self.cwd.is_empty() {
            if let Some(dir) = entry.get("cwd").and_then(Value::as_str) {
                self.cwd = dir.to_string();
            }
        }
        if entry.get("type").and_then(Value::as_str) != Some("assistant") {
            return;
        }
        let Some(message) = entry.get("message") else {
            return;
        };
        let Some(usage) = message.get("usage") else {
            return;
        };
        let model = message.get("model").and_then(Value::as_str).unwrap_or("").to_string();
        if model.is_empty() || model.starts_with('<') {
            return; // synthetic entries (errors, interruptions)
        }

        let side = entry.get("isSidechain").and_then(Value::as_bool).unwrap_or(false);
        if !side {
            self.context = num(usage, "input_tokens")
                + num(usage, "cache_read_input_tokens")
                + num(usage, "cache_creation_input_tokens")
                + num(usage, "output_tokens");
            self.context_model = model.clone();
        }

        let id = message
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("line-{}", self.order.len()));
        if !self.messages.contains_key(&id) {
            self.order.push(id.clone());
        }
        let hour: String = entry
            .get("timestamp")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(13)
            .collect();
        let write_all = num(usage, "cache_creation_input_tokens");
        let (write_5m, write_1h) = match usage.get("cache_creation") {
            Some(detail) => (
                num(detail, "ephemeral_5m_input_tokens"),
                num(detail, "ephemeral_1h_input_tokens"),
            ),
            None => (write_all, 0),
        };
        self.messages.insert(
            id,
            Msg {
                model,
                hour,
                input: num(usage, "input_tokens"),
                output: num(usage, "output_tokens"),
                read: num(usage, "cache_read_input_tokens"),
                write_all,
                write_5m,
                write_1h,
            },
        );
    }

    fn summary(&self, len: u64, modified: Option<SystemTime>) -> FileScan {
        let mut totals = Totals::default();
        let mut hours: HashMap<(String, String), (f64, u64)> = HashMap::new();
        for id in &self.order {
            let m = &self.messages[id];
            totals.input += m.input;
            totals.output += m.output;
            totals.cache_read += m.read;
            totals.cache_write += m.write_all;
            let cost = match price(&m.model) {
                Some((p_in, p_out, p_read)) => {
                    (m.input as f64 * p_in
                        + m.output as f64 * p_out
                        + m.read as f64 * p_read
                        + m.write_5m as f64 * p_in * 1.25
                        + m.write_1h as f64 * p_in * 2.0)
                        / 1_000_000.0
                }
                None => {
                    totals.unpriced += 1;
                    0.0
                }
            };
            totals.cost += cost;
            if m.hour.len() == 13 {
                let slot = hours.entry((m.hour.clone(), m.model.clone())).or_default();
                slot.0 += cost;
                slot.1 += m.output;
            }
        }
        let mut hours: Vec<(String, String, f64, u64)> = hours.into_iter().map(|((h, m), (c, t))| (h, m, c, t)).collect();
        hours.sort_by(|a, b| a.0.cmp(&b.0));
        FileScan {
            len,
            modified,
            totals,
            context: self.context,
            model: self.context_model.clone(),
            effort: self.effort.clone(),
            cwd: self.cwd.clone(),
            hours,
            first: self.first,
            last: self.last,
            active: self.active,
            entrypoint: self.entrypoint.clone(),
        }
    }
}

/// Read a conversation file, continuing from `previous` when it only grew.
fn scan_file(path: &Path, previous: Option<ScanState>) -> Option<(FileScan, ScanState)> {
    let mut file = fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    let mut state = previous.filter(|s| s.offset <= meta.len()).unwrap_or_default();
    file.seek(SeekFrom::Start(state.offset)).ok()?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).ok()?;
    // Whole lines only; one still being written is picked up next time.
    let end = bytes.iter().rposition(|&b| b == b'\n').map(|p| p + 1).unwrap_or(0);
    for line in String::from_utf8_lossy(&bytes[..end]).lines() {
        state.feed(line);
    }
    state.offset += end as u64;
    let scan = state.summary(meta.len(), meta.modified().ok());
    Some((scan, state))
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionStat {
    id: String,
    cost: f64,
    output: u64,
    /// Time worked, ms.
    active: i64,
    first: i64,
    last: i64,
    /// "cli", "desktop" or "sdk".
    source: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStat {
    cwd: String,
    /// The folder still exists on disk.
    exists: bool,
    cost: f64,
    output: u64,
    active: i64,
    first: i64,
    last: i64,
    /// Conversations started from the Claude app.
    desktop: usize,
    sessions: Vec<SessionStat>,
}

fn source_of(entrypoint: &str) -> &'static str {
    match entrypoint {
        "claude-desktop" => "desktop",
        "cli" | "" => "cli",
        _ => "sdk",
    }
}

/// Every project Claude has recorded (from the CLI, the Claude app or the
/// SDK), with cost, time worked and the same per conversation.
#[tauri::command(async)]
pub fn project_stats(cache: State<'_, UsageCache>) -> Vec<ProjectStat> {
    stats_of(&cache)
}

/// Time worked in one conversation, ms, read from its log: the gaps of up
/// to 5 minutes between entries, summed (sub-agents not included).
#[tauri::command(async)]
pub fn session_time(cache: State<'_, UsageCache>, transcript: String) -> i64 {
    let Ok(mut cache) = cache.0.lock() else { return 0 };
    cached_scan(&mut cache, Path::new(&transcript)).map(|s| s.active).unwrap_or(0)
}

fn stats_of(cache: &UsageCache) -> Vec<ProjectStat> {
    let Some(base) = claude_dir().map(|d| d.join("projects")) else {
        return Vec::new();
    };
    let Ok(projects) = fs::read_dir(&base) else {
        return Vec::new();
    };
    let Ok(mut cache) = cache.0.lock() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for project in projects.flatten() {
        let dir = project.path();
        if !dir.is_dir() || crate::chats::is_store(&dir) {
            continue;
        }
        let mut files = Vec::new();
        collect(&dir, 3, &mut files);
        let mut stat = ProjectStat::default();
        let mut sessions: HashMap<String, SessionStat> = HashMap::new();
        for path in files {
            let Some(scan) = cached_scan(&mut cache, &path) else {
                continue;
            };
            // A conversation's own file sits in the project folder; its
            // sub-agents live in a folder named after it.
            let Ok(rel) = path.strip_prefix(&dir) else { continue };
            let mut parts = rel.components();
            let first_part = parts.next().map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
            let main = parts.next().is_none();
            let id = first_part.trim_end_matches(".jsonl").to_string();
            let entry = sessions.entry(id.clone()).or_insert_with(|| SessionStat { id, ..Default::default() });
            entry.cost += scan.totals.cost;
            entry.output += scan.totals.output;
            if main {
                entry.active = scan.active;
                entry.first = scan.first;
                entry.last = scan.last;
                entry.source = source_of(&scan.entrypoint).to_string();
                if stat.cwd.is_empty() && !scan.cwd.is_empty() {
                    stat.cwd = scan.cwd.clone();
                }
            }
        }
        // Folders of deleted conversations leave sub-agent files only.
        let mut list: Vec<SessionStat> = sessions.into_values().filter(|s| s.last > 0).collect();
        if stat.cwd.is_empty() || list.is_empty() {
            continue;
        }
        list.sort_by_key(|s| std::cmp::Reverse(s.last));
        for s in &list {
            stat.cost += s.cost;
            stat.output += s.output;
            stat.active += s.active;
            stat.first = if stat.first == 0 { s.first } else { stat.first.min(s.first) };
            stat.last = stat.last.max(s.last);
            if s.source == "desktop" {
                stat.desktop += 1;
            }
        }
        stat.exists = Path::new(&stat.cwd).is_dir();
        stat.sessions = list;
        out.push(stat);
    }
    out.sort_by_key(|p| std::cmp::Reverse(p.last));
    out
}

fn collect(dir: &Path, depth: u8, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if depth > 0 && path.file_name().map(|n| n != "memory").unwrap_or(false) {
                collect(&path, depth - 1, out);
            }
        } else if path.extension().map(|e| e == "jsonl").unwrap_or(false) {
            out.push(path);
        }
    }
}

/// The scan of one session file, re-read only when it changed.
fn cached_scan(cache: &mut Scans, path: &Path) -> Option<FileScan> {
    let meta = fs::metadata(path).ok();
    let fresh = cache.done.get(path).filter(|scan| {
        meta.as_ref()
            .map(|m| m.len() == scan.len && m.modified().ok() == scan.modified)
            .unwrap_or(false)
    });
    if let Some(scan) = fresh {
        return Some(scan.clone());
    }
    let previous = cache.resume.remove(path);
    let (scan, state) = scan_file(path, previous)?;
    let recent = scan
        .modified
        .and_then(|m| m.elapsed().ok())
        .map(|age| age < RESUME_FOR)
        .unwrap_or(false);
    if recent {
        cache.resume.insert(path.to_path_buf(), state);
    }
    cache.done.insert(path.to_path_buf(), scan.clone());
    Some(scan)
}

pub(crate) fn claude_dir() -> Option<PathBuf> {
    std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).or_else(|| {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(|home| PathBuf::from(home).join(".claude"))
    })
}

#[derive(Serialize)]
pub struct HistoryRow {
    /// Project folder ("" when unknown).
    cwd: String,
    /// UTC hour, "2026-11-28T14".
    hour: String,
    model: String,
    cost: f64,
    output: u64,
}

/// Cost per project and hour, across every project Claude Code has
/// recorded, from `since` (a UTC hour key) on.
#[tauri::command(async)]
pub fn usage_history(cache: State<'_, UsageCache>, since: String) -> Vec<HistoryRow> {
    let Some(base) = claude_dir().map(|d| d.join("projects")) else {
        return Vec::new();
    };
    let Ok(projects) = fs::read_dir(&base) else {
        return Vec::new();
    };
    let Ok(mut cache) = cache.0.lock() else {
        return Vec::new();
    };
    let mut rows: HashMap<(String, String, String), (f64, u64)> = HashMap::new();
    for project in projects.flatten() {
        let dir = project.path();
        if !dir.is_dir() || crate::chats::is_store(&dir) {
            continue;
        }
        let mut files = Vec::new();
        collect(&dir, 3, &mut files);
        // Sub-agent files carry no cwd of their own: use the project's.
        let mut fallback = String::new();
        let mut scans = Vec::new();
        for path in files {
            if let Some(scan) = cached_scan(&mut cache, &path) {
                if fallback.is_empty() && !scan.cwd.is_empty() {
                    fallback = scan.cwd.clone();
                }
                scans.push(scan);
            }
        }
        for scan in scans {
            let cwd = if scan.cwd.is_empty() { fallback.clone() } else { scan.cwd.clone() };
            for (hour, model, cost, output) in &scan.hours {
                if hour.as_str() < since.as_str() {
                    continue;
                }
                let slot = rows.entry((cwd.clone(), hour.clone(), model.clone())).or_default();
                slot.0 += cost;
                slot.1 += output;
            }
        }
    }
    rows.into_iter()
        .map(|((cwd, hour, model), (cost, output))| HistoryRow { cwd, hour, model, cost, output })
        .collect()
}

/// Cost per conversation, hour and model: what another computer is sent,
/// so a conversation both computers have (a synced project) counts once.
#[derive(Serialize, Deserialize, Clone)]
pub struct SessionRow {
    session: String,
    cwd: String,
    hour: String,
    model: String,
    cost: f64,
    output: u64,
}

fn session_rows(cache: &UsageCache) -> Vec<SessionRow> {
    let Some(base) = claude_dir().map(|d| d.join("projects")) else {
        return Vec::new();
    };
    let Ok(projects) = fs::read_dir(&base) else {
        return Vec::new();
    };
    let Ok(mut cache) = cache.0.lock() else {
        return Vec::new();
    };
    let mut rows: HashMap<(String, String, String, String), (f64, u64)> = HashMap::new();
    for project in projects.flatten() {
        let dir = project.path();
        if !dir.is_dir() || crate::chats::is_store(&dir) {
            continue;
        }
        let mut files = Vec::new();
        collect(&dir, 3, &mut files);
        let mut fallback = String::new();
        let mut scans = Vec::new();
        for path in files {
            let Some(scan) = cached_scan(&mut cache, &path) else { continue };
            if fallback.is_empty() && !scan.cwd.is_empty() {
                fallback = scan.cwd.clone();
            }
            let id = path
                .strip_prefix(&dir)
                .ok()
                .and_then(|rel| rel.components().next())
                .map(|c| c.as_os_str().to_string_lossy().trim_end_matches(".jsonl").to_string())
                .unwrap_or_default();
            scans.push((id, scan));
        }
        for (id, scan) in scans {
            let cwd = if scan.cwd.is_empty() { fallback.clone() } else { scan.cwd.clone() };
            for (hour, model, cost, output) in &scan.hours {
                let slot = rows.entry((id.clone(), cwd.clone(), hour.clone(), model.clone())).or_default();
                slot.0 += cost;
                slot.1 += output;
            }
        }
    }
    rows.into_iter()
        .map(|((session, cwd, hour, model), (cost, output))| SessionRow { session, cwd, hour, model, cost, output })
        .collect()
}

/// Everything this computer has recorded, for the dashboards of the others.
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct UsageExport {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub os: String,
    pub stats: Vec<ProjectStat>,
    pub rows: Vec<SessionRow>,
}

pub(crate) fn export(cache: &UsageCache) -> UsageExport {
    UsageExport { name: String::new(), os: String::new(), stats: stats_of(cache), rows: session_rows(cache) }
}

/// Claude Code names a project's folder after its path, with every
/// character that is not a letter or digit replaced by "-".
pub(crate) fn project_dir(cwd: &str) -> Option<PathBuf> {
    Some(claude_dir()?.join("projects").join(dir_name(cwd)))
}

/// That folder's name. Claude Code counts as JavaScript does, so a character
/// outside the basic plane takes two "-".
pub(crate) fn dir_name(cwd: &str) -> String {
    cwd.trim_end_matches(['\\', '/'])
        .encode_utf16()
        .map(|unit| match u8::try_from(unit) {
            Ok(byte) if byte.is_ascii_alphanumeric() => byte as char,
            _ => '-',
        })
        .collect()
}

#[tauri::command(async)]
pub fn project_usage(
    cache: State<'_, UsageCache>,
    cwd: String,
    transcript: Option<String>,
) -> UsageReport {
    let transcript = transcript.map(PathBuf::from).filter(|p| p.is_file());
    let dir = transcript
        .as_ref()
        .and_then(|t| t.parent().map(Path::to_path_buf))
        .or_else(|| project_dir(&cwd));

    let mut report = UsageReport {
        context_tokens: 0,
        context_limit: 0,
        model: String::new(),
        effort: String::new(),
        session: Totals::default(),
        project: Totals::default(),
        sessions: 0,
    };
    let Some(dir) = dir else {
        return report;
    };

    let mut files = Vec::new();
    collect(&dir, 3, &mut files);

    // Sub-agent files of a session live in a folder named after the session.
    let session_dir = transcript.as_ref().map(|t| t.with_extension(""));

    let Ok(mut cache) = cache.0.lock() else {
        return report;
    };
    for path in files {
        let Some(scan) = cached_scan(&mut cache, &path) else {
            continue;
        };

        report.project.add(&scan.totals);
        if path.parent() == Some(dir.as_path()) {
            report.sessions += 1;
        }
        let is_session = transcript.as_deref() == Some(path.as_path());
        let is_sub = session_dir
            .as_ref()
            .map(|d| path.starts_with(d))
            .unwrap_or(false);
        if is_session || is_sub {
            report.session.add(&scan.totals);
        }
        if is_session {
            report.context_tokens = scan.context;
            report.context_limit = context_limit(&scan.model);
            report.model = scan.model;
            report.effort = scan.effort;
        }
    }
    #[cfg(debug_assertions)]
    println!(
        "[usage] {} sessions, project ${:.2}, session ${:.2}, context {} / {} ({})",
        report.sessions,
        report.project.cost,
        report.session.cost,
        report.context_tokens,
        report.context_limit,
        report.model
    );
    report
}

#[cfg(test)]
mod tests {
    use super::{iso_ms, raw_field, scan_file};

    #[test]
    fn timestamps_and_fields() {
        assert_eq!(iso_ms("1970-01-01T00:00:01.500Z"), Some(1500));
        assert_eq!(iso_ms("2026-11-28T00:00:00.000Z"), Some(1_795_824_000_000));
        let line = r#"{"cwd":"C:\\Users\\me","entrypoint":"cli","timestamp":"2026-11-28T00:00:00.000Z"}"#;
        assert_eq!(raw_field(line, "cwd"), Some(r"C:\\Users\\me"));
        assert_eq!(raw_field(line, "entrypoint"), Some("cli"));
    }

    fn reply(id: &str, time: &str, output: u64) -> String {
        format!(
            r#"{{"type":"assistant","timestamp":"{time}","cwd":"/p","message":{{"id":"{id}","model":"claude-sonnet-4-5","usage":{{"input_tokens":10,"output_tokens":{output},"cache_read_input_tokens":5,"cache_creation_input_tokens":2}}}}}}"#
        ) + "\n"
    }

    #[test]
    fn growing_file_is_read_from_its_new_end() {
        let path = std::env::temp_dir().join(format!("ct-usage-test-{}.jsonl", std::process::id()));
        std::fs::write(&path, format!("{}{}", reply("a", "2026-11-28T10:00:00.000Z", 100), reply("b", "2026-11-28T10:01:00.000Z", 50))).unwrap();
        let (first, state) = scan_file(&path, None).unwrap();
        assert_eq!(first.totals.output, 150);
        let read_so_far = state.offset;
        // "b" is rewritten while streaming, "c" is new, the last line is unfinished.
        let more = format!("{}{}{}", reply("b", "2026-11-28T10:01:30.000Z", 70), reply("c", "2026-11-28T10:02:00.000Z", 5), "{\"type\":\"assis");
        let mut text = std::fs::read_to_string(&path).unwrap();
        text.push_str(&more);
        std::fs::write(&path, &text).unwrap();
        let (next, state) = scan_file(&path, Some(state)).unwrap();
        assert!(state.offset > read_so_far);
        let (whole, _) = scan_file(&path, None).unwrap();
        assert_eq!(next.totals.output, 100 + 70 + 5);
        assert_eq!(next.totals.output, whole.totals.output);
        assert_eq!(next.totals.cost, whole.totals.cost);
        assert_eq!((next.first, next.last, next.active), (whole.first, whole.last, whole.active));
        assert_eq!(next.context, whole.context);
        // A file that shrank is read again from the start.
        std::fs::write(&path, reply("z", "2026-11-28T11:00:00.000Z", 9)).unwrap();
        let (small, _) = scan_file(&path, Some(state)).unwrap();
        assert_eq!(small.totals.output, 9);
        let _ = std::fs::remove_file(&path);
    }
}
