//! Context-window and cost figures, read from the session files Claude Code
//! keeps under `~/.claude/projects/<project>/`. Every assistant message in
//! those files records the tokens it used, so nothing here talks to the API.
//!
//! Costs are estimates at public API prices (cached 2026-11-03). On a
//! subscription plan this is "what it would have cost", not a bill.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::Serialize;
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
}

#[derive(Default)]
pub struct UsageCache(Mutex<HashMap<PathBuf, FileScan>>);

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

fn scan_file(path: &Path) -> Option<FileScan> {
    let meta = fs::metadata(path).ok()?;
    let text = fs::read_to_string(path).ok()?;

    // A reply is written several times while it streams; keep the last copy
    // of each message id so nothing is counted twice.
    let mut order: Vec<String> = Vec::new();
    let mut messages: HashMap<String, (String, Value, String)> = HashMap::new();
    let mut context = 0u64;
    let mut context_model = String::new();
    let mut effort = String::new();
    let mut cwd = String::new();

    for line in text.lines() {
        let has_usage = line.contains("\"usage\"");
        let has_effort = line.contains("\"effort\":\"");
        if !has_usage && !has_effort {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if has_effort && !entry.get("isSidechain").and_then(Value::as_bool).unwrap_or(false) {
            if let Some(level) = entry.get("effort").and_then(Value::as_str) {
                effort = level.to_string();
            }
        }
        if !has_usage {
            continue;
        }
        if cwd.is_empty() {
            if let Some(dir) = entry.get("cwd").and_then(Value::as_str) {
                cwd = dir.to_string();
            }
        }
        if entry.get("type").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let Some(message) = entry.get("message") else {
            continue;
        };
        let Some(usage) = message.get("usage") else {
            continue;
        };
        let model = message
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if model.is_empty() || model.starts_with('<') {
            continue; // synthetic entries (errors, interruptions)
        }

        let side = entry.get("isSidechain").and_then(Value::as_bool).unwrap_or(false);
        if !side {
            context = num(usage, "input_tokens")
                + num(usage, "cache_read_input_tokens")
                + num(usage, "cache_creation_input_tokens")
                + num(usage, "output_tokens");
            context_model = model.clone();
        }

        let id = message
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("line-{}", order.len()));
        if !messages.contains_key(&id) {
            order.push(id.clone());
        }
        let hour: String = entry
            .get("timestamp")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(13)
            .collect();
        messages.insert(id, (model, usage.clone(), hour));
    }

    let mut totals = Totals::default();
    let mut hours: HashMap<(String, String), (f64, u64)> = HashMap::new();
    for id in &order {
        let (model, usage, hour) = &messages[id];
        let input = num(usage, "input_tokens");
        let output = num(usage, "output_tokens");
        let read = num(usage, "cache_read_input_tokens");
        let write_all = num(usage, "cache_creation_input_tokens");
        let (write_5m, write_1h) = match usage.get("cache_creation") {
            Some(detail) => (
                num(detail, "ephemeral_5m_input_tokens"),
                num(detail, "ephemeral_1h_input_tokens"),
            ),
            None => (write_all, 0),
        };

        totals.input += input;
        totals.output += output;
        totals.cache_read += read;
        totals.cache_write += write_all;
        let cost = match price(model) {
            Some((p_in, p_out, p_read)) => {
                (input as f64 * p_in
                    + output as f64 * p_out
                    + read as f64 * p_read
                    + write_5m as f64 * p_in * 1.25
                    + write_1h as f64 * p_in * 2.0)
                    / 1_000_000.0
            }
            None => {
                totals.unpriced += 1;
                0.0
            }
        };
        totals.cost += cost;
        if hour.len() == 13 {
            let slot = hours.entry((hour.clone(), model.clone())).or_default();
            slot.0 += cost;
            slot.1 += output;
        }
    }
    let mut hours: Vec<(String, String, f64, u64)> = hours.into_iter().map(|((h, m), (c, t))| (h, m, c, t)).collect();
    hours.sort_by(|a, b| a.0.cmp(&b.0));

    Some(FileScan {
        len: meta.len(),
        modified: meta.modified().ok(),
        totals,
        context,
        model: context_model,
        effort,
        cwd,
        hours,
    })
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
fn cached_scan(cache: &mut HashMap<PathBuf, FileScan>, path: &Path) -> Option<FileScan> {
    let meta = fs::metadata(path).ok();
    let fresh = cache.get(path).filter(|scan| {
        meta.as_ref()
            .map(|m| m.len() == scan.len && m.modified().ok() == scan.modified)
            .unwrap_or(false)
    });
    if let Some(scan) = fresh {
        return Some(scan.clone());
    }
    let scan = scan_file(path)?;
    cache.insert(path.to_path_buf(), scan.clone());
    Some(scan)
}

fn claude_dir() -> Option<PathBuf> {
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
        if !dir.is_dir() {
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

/// Claude Code names a project's folder after its path, with every
/// character that is not a letter or digit replaced by "-".
pub(crate) fn project_dir(cwd: &str) -> Option<PathBuf> {
    let base = claude_dir()?;
    let name: String = cwd
        .trim_end_matches(['\\', '/'])
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    Some(base.join("projects").join(name))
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
