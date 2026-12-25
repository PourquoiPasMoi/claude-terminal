//! A run as spans on a time axis, for the trace view. One run is one prompt up
//! to the end of the work on it: model turns, tool calls, and the agents it
//! started (Claude's own, or a connected agent's) with their calls inside.
//! Files are read incrementally, so a live run can be asked every second.

use std::collections::HashMap;
use std::fs::{self, File};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::sessions::user_entry;
use crate::subagents::{iso_ms, millis, running, session_started, subagents_list, SubAgent};

/// A wake-up this long after the work ended starts a new run.
const WAKE_GAP: i64 = 30_000;
/// Silence this long ends a run even if it never said it was done.
const IDLE: i64 = 10 * 60_000;
/// Files remembered before the cache starts over.
const CACHE_MAX: usize = 500;
/// Agents inside agents, at most.
const DEPTH: u32 = 4;
/// Longest one-line detail.
const DETAIL: usize = 60;

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Span {
    id: String,
    label: String,
    /// "agent", "model", "tool" or "io".
    kind: &'static str,
    /// Milliseconds from the start of the run.
    start: i64,
    end: i64,
    /// "ok", "error", "running" or "cached".
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<String>,
    detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokens: Option<u64>,
    attempt: u32,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Trace {
    run_id: String,
    /// The first line of the prompt.
    title: String,
    model: String,
    /// Which run this is, and how many the file has.
    turn: usize,
    turns: usize,
    started_at: i64,
    duration: i64,
    live: bool,
    spans: Vec<Span>,
}

#[derive(Clone, Default)]
struct Reply {
    id: String,
    start: i64,
    end: i64,
    /// New tokens: what was read for the first time and what was written.
    tokens: u64,
    thought: bool,
    said: String,
    calls: u32,
}

#[derive(Clone, Default)]
struct Call {
    id: String,
    name: String,
    detail: String,
    /// Tells a repeat of the same call.
    sig: u64,
    start: i64,
    end: Option<i64>,
    error: bool,
    cached: bool,
    /// The agent it started or woke.
    agent: String,
    /// The connected agent's run it started.
    run: String,
}

#[derive(Clone, Default)]
struct Turn {
    key: String,
    title: String,
    model: String,
    start: i64,
    last: i64,
    ended: bool,
    /// The last thing written was not the model's: it is working on a reply.
    awaiting: bool,
    replies: Vec<Reply>,
    calls: Vec<Call>,
}

impl Turn {
    fn worked(&self) -> bool {
        !self.replies.is_empty() || !self.calls.is_empty()
    }
}

#[derive(Default)]
struct Doc {
    turns: Vec<Turn>,
    /// Calls still without a result.
    open: HashMap<String, (usize, usize)>,
    /// Time of the last entry: where the next reply starts.
    prev: i64,
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn number(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

/// The first line, shortened.
fn line(s: &str) -> String {
    let one = s.trim().lines().next().unwrap_or("").trim();
    if one.chars().count() <= DETAIL {
        return one.to_string();
    }
    let mut out: String = one.chars().take(DETAIL - 1).collect();
    out.push('…');
    out
}

fn base(path: &str) -> String {
    path.rsplit(['/', '\\']).find(|p| !p.is_empty()).unwrap_or(path).to_string()
}

/// The first words of a command, past the folder changes in front of it.
fn command_head(command: &str) -> String {
    let part = command
        .split(['\n', ';'])
        .flat_map(|l| l.split("&&"))
        .map(str::trim)
        .find(|p| !p.is_empty() && !["cd ", "export ", "set ", "source ", "pushd "].iter().any(|w| p.starts_with(w)))
        .unwrap_or(command);
    line(part)
}

fn call_detail(name: &str, input: &Value) -> String {
    let file = [text(input, "file_path"), text(input, "notebook_path")].into_iter().find(|s| !s.is_empty()).unwrap_or("");
    if !file.is_empty() {
        return base(file);
    }
    match name {
        "Bash" | "PowerShell" => {
            let said = text(input, "description");
            if said.is_empty() { command_head(text(input, "command")) } else { line(said) }
        }
        "WebFetch" => {
            let url = text(input, "url");
            line(url.split("://").nth(1).unwrap_or(url).split('/').next().unwrap_or(url))
        }
        _ => ["description", "pattern", "query", "skill", "prompt", "summary", "message", "path", "command"]
            .iter()
            .map(|k| text(input, k))
            .find(|s| !s.is_empty())
            .map(line)
            .unwrap_or_default(),
    }
}

fn count(n: u64, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

/// A connected agent's run id ("run-19af3-1") named in a result.
fn run_id(said: &str) -> String {
    for (at, _) in said.match_indices("run-") {
        let id: String = said[at..].chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
        let id = id.trim_end_matches('-');
        let mut parts = id.split('-').skip(1);
        let hex = parts.next().is_some_and(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_hexdigit()));
        let n = parts.next().is_some_and(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()));
        if hex && n {
            return id.to_string();
        }
    }
    String::new()
}

fn result_text(block: &Value) -> String {
    match block.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

fn signature(name: &str, input: &Value) -> u64 {
    let mut hasher = DefaultHasher::new();
    name.hash(&mut hasher);
    input.to_string().hash(&mut hasher);
    hasher.finish()
}

impl Doc {
    fn begin(&mut self, key: &str, title: String, time: i64) {
        self.turns.push(Turn { key: key.to_string(), title, start: time, last: time, awaiting: true, ..Turn::default() });
    }

    fn call(&mut self, call: Call) {
        let t = self.turns.len() - 1;
        let turn = &mut self.turns[t];
        self.open.insert(call.id.clone(), (t, turn.calls.len()));
        turn.calls.push(call);
    }

    /// One line of a Claude conversation; `agent` for a sub-agent's own file.
    fn feed(&mut self, raw: &str, agent: bool) {
        if raw.starts_with("{\"type\":\"api-request") || raw.starts_with("{\"type\":\"data-flow") {
            return;
        }
        if !raw.contains("\"type\":\"user\"") && !raw.contains("\"type\":\"assistant\"") {
            return;
        }
        let Ok(v) = serde_json::from_str::<Value>(raw) else { return };
        let flag = |key| v.get(key).and_then(Value::as_bool).unwrap_or(false);
        if (!agent && flag("isSidechain")) || flag("isCompactSummary") {
            return;
        }
        let Some(time) = iso_ms(text(&v, "timestamp")) else { return };
        match text(&v, "type") {
            "user" => self.user(&v, time),
            "assistant" => self.assistant(&v, time),
            _ => {}
        }
    }

    fn user(&mut self, v: &Value, time: i64) {
        let results: Vec<&Value> = v
            .pointer("/message/content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|b| text(b, "type") == "tool_result")
            .collect();
        if !results.is_empty() {
            for block in results {
                self.result(block, v.get("toolUseResult"), time);
            }
            self.prev = time;
            return;
        }
        let Some((role, said)) = user_entry(v) else { return };
        if said.starts_with("[Request interrupted") {
            if let Some(turn) = self.turns.last_mut() {
                turn.ended = true;
                turn.awaiting = false;
                turn.last = time;
            }
            self.prev = time;
            return;
        }
        if role != "user" {
            return;
        }
        let from = v.pointer("/origin/kind").and_then(Value::as_str).unwrap_or("");
        let wake = said.contains("<task-notification>") || from == "task-notification" || from == "peer";
        match self.turns.last_mut() {
            Some(turn) if wake && time - turn.last < if turn.ended { WAKE_GAP } else { IDLE } => {
                turn.last = time;
                turn.ended = false;
                turn.awaiting = true;
            }
            _ => {
                let title = if wake { "After an agent reported".to_string() } else { line(&said) };
                self.begin(text(v, "uuid"), title, time);
            }
        }
        self.prev = time;
    }

    fn result(&mut self, block: &Value, detail: Option<&Value>, time: i64) {
        let Some((t, c)) = self.open.remove(text(block, "tool_use_id")) else { return };
        let Some(turn) = self.turns.get_mut(t) else { return };
        turn.last = turn.last.max(time);
        turn.awaiting = true;
        let Some(call) = turn.calls.get_mut(c) else { return };
        call.end = Some(time);
        call.error = block.get("is_error").and_then(Value::as_bool).unwrap_or(false);
        if call.name.ends_with("__agent_run") {
            call.run = run_id(&result_text(block));
        }
        let Some(detail) = detail else { return };
        call.cached = text(detail, "type") == "file_unchanged";
        let woken = text(detail, "resumedAgentId");
        let started = text(detail, "agentId");
        if !woken.is_empty() {
            call.agent = woken.to_string();
        } else if !started.is_empty() && matches!(call.name.as_str(), "Agent" | "Task") {
            call.agent = started.to_string();
        }
        let files = detail.get("numFiles").and_then(Value::as_u64);
        match call.name.as_str() {
            "Grep" => {
                let hits = detail.get("numMatches").or_else(|| detail.get("numLines")).and_then(Value::as_u64);
                if let Some(n) = hits.filter(|&n| n > 0) {
                    call.detail = count(n, "match", "matches");
                } else if let Some(n) = files {
                    call.detail = count(n, "file", "files");
                }
            }
            "Glob" => {
                if let Some(n) = files {
                    call.detail = count(n, "file", "files");
                }
            }
            _ => {}
        }
    }

    fn assistant(&mut self, v: &Value, time: i64) {
        let Some(message) = v.get("message") else { return };
        let model = text(message, "model");
        if model.starts_with('<') {
            // Written by Claude Code itself: an error, or an interruption.
            if let Some(turn) = self.turns.last_mut() {
                turn.ended = true;
                turn.awaiting = false;
                turn.last = time;
            }
            self.prev = time;
            return;
        }
        if self.turns.is_empty() {
            self.begin(text(v, "uuid"), String::new(), time);
        }
        let id = [text(message, "id"), text(v, "uuid")].into_iter().find(|s| !s.is_empty()).unwrap_or("reply").to_string();
        // Silent that long and then speaking: woken with nothing on record.
        // The wait is not the model's time, nor part of the run before it.
        let woken = self.turns.last().is_some_and(|t| t.worked() && time - t.last > IDLE && t.replies.last().is_none_or(|r| r.id != id));
        if woken {
            self.begin(text(v, "uuid"), "After a pause".into(), time);
            self.prev = time;
        }
        let prev = if self.prev > 0 && self.prev <= time { self.prev } else { time };
        let t = self.turns.len() - 1;
        let turn = &mut self.turns[t];
        if turn.replies.last().is_none_or(|r| r.id != id) {
            turn.replies.push(Reply { id, start: prev, end: time, ..Reply::default() });
        }
        if !model.is_empty() {
            turn.model = model.to_string();
        }
        let r = turn.replies.len() - 1;
        let reply = &mut turn.replies[r];
        reply.end = reply.end.max(time);
        if let Some(usage) = message.get("usage") {
            reply.tokens = number(usage, "input_tokens") + number(usage, "cache_creation_input_tokens") + number(usage, "output_tokens");
        }
        turn.last = turn.last.max(time);
        turn.awaiting = false;
        turn.ended = matches!(text(message, "stop_reason"), "end_turn" | "stop_sequence" | "max_tokens" | "refusal");
        let mut calls = Vec::new();
        for block in message.get("content").and_then(Value::as_array).into_iter().flatten() {
            match text(block, "type") {
                "thinking" => reply.thought = true,
                "text" if !text(block, "text").trim().is_empty() => reply.said = line(text(block, "text")),
                "tool_use" => {
                    let id = text(block, "id").to_string();
                    if id.is_empty() || self.open.contains_key(&id) {
                        continue;
                    }
                    reply.calls += 1;
                    let name = text(block, "name").to_string();
                    let input = block.get("input").unwrap_or(&Value::Null);
                    let detail = call_detail(&name, input);
                    let sig = signature(&name, input);
                    calls.push(Call { id, name, detail, sig, start: time, ..Call::default() });
                }
                _ => {}
            }
        }
        for call in calls {
            self.turns[t].ended = false;
            self.call(call);
        }
        self.prev = time;
    }

    /// One kept line of a connected agent's run.
    fn feed_run(&mut self, raw: &str) {
        let Ok(v) = serde_json::from_str::<Value>(raw) else { return };
        let Some(time) = iso_ms(text(&v, "time")) else { return };
        let event = &v["event"];
        let kind = text(event, "type");
        if kind == "app.prompt" {
            self.begin("run", line(text(event, "text")), time);
            self.prev = time;
            return;
        }
        if self.turns.is_empty() {
            self.begin("run", String::new(), time);
            self.prev = time;
        }
        let t = self.turns.len() - 1;
        self.turns[t].last = self.turns[t].last.max(time);
        let item = &event["item"];
        let step = text(item, "id");
        match kind {
            "app.ended" => self.turns[t].ended = true,
            "turn.completed" => {
                let usage = &event["usage"];
                let fresh = number(usage, "input_tokens").saturating_sub(number(usage, "cached_input_tokens"));
                if let Some(reply) = self.turns[t].replies.last_mut() {
                    reply.tokens += fresh + number(usage, "output_tokens");
                }
            }
            "item.started" | "item.completed" => {
                let over = kind == "item.completed";
                let what = text(item, "type");
                if matches!(what, "agent_message" | "reasoning") {
                    if over {
                        let start = self.prev.min(time);
                        let said = line(text(item, "text"));
                        self.turns[t].replies.push(Reply {
                            id: format!("{step}:{time}"),
                            start,
                            end: time,
                            thought: what == "reasoning",
                            said,
                            ..Reply::default()
                        });
                        self.turns[t].awaiting = false;
                    }
                } else if !matches!(what, "" | "hook_prompt" | "error" | "todo_list") {
                    let failed = matches!(text(item, "status"), "failed" | "declined");
                    let calls: Vec<(String, String, Value)> = match what {
                        "command_execution" => vec![(step.into(), "Bash".into(), serde_json::json!({ "command": text(item, "command") }))],
                        "web_search" => vec![(step.into(), "WebSearch".into(), serde_json::json!({ "query": text(item, "query") }))],
                        "mcp_tool_call" => vec![(step.into(), text(item, "tool").into(), item["arguments"].clone())],
                        "file_change" => item["changes"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .enumerate()
                            .map(|(n, change)| {
                                let name = match text(change, "kind") {
                                    "add" => "Write",
                                    "delete" => "Delete",
                                    _ => "Edit",
                                };
                                (format!("{step}:{n}"), name.into(), serde_json::json!({ "file_path": text(change, "path") }))
                            })
                            .collect(),
                        other => vec![(step.into(), [text(item, "tool"), text(item, "name"), other].into_iter().find(|s| !s.is_empty()).unwrap_or("tool").into(), Value::Null)],
                    };
                    for (id, name, input) in calls {
                        if !over {
                            let detail = call_detail(&name, &input);
                            let sig = signature(&name, &input);
                            self.call(Call { id, name, detail, sig, start: time, ..Call::default() });
                        } else if let Some((t, c)) = self.open.remove(&id) {
                            if let Some(call) = self.turns.get_mut(t).and_then(|turn| turn.calls.get_mut(c)) {
                                call.end = Some(time);
                                call.error = failed;
                            }
                            self.turns[t].awaiting = true;
                        }
                    }
                }
            }
            _ => {}
        }
        self.prev = time;
    }
}

struct Cached {
    len: u64,
    modified: Option<SystemTime>,
    offset: u64,
    doc: Doc,
}

type Cache = HashMap<PathBuf, Cached>;

static CACHE: Mutex<Option<Cache>> = Mutex::new(None);

/// What `path` says, reading only what was added since the last look.
fn read<'a>(cache: &'a mut Cache, path: &Path) -> Option<&'a Cached> {
    let meta = fs::metadata(path).ok()?;
    let (len, modified) = (meta.len(), meta.modified().ok());
    let cached = cache.entry(path.to_path_buf()).or_insert_with(|| Cached { len: 0, modified: None, offset: 0, doc: Doc::default() });
    if cached.len != len || cached.modified != modified {
        if len < cached.offset {
            cached.offset = 0;
            cached.doc = Doc::default();
        }
        let run = path.file_name().is_some_and(|n| n == "events.jsonl");
        let agent = path.parent().and_then(Path::file_name).is_some_and(|n| n == "subagents");
        let mut file = File::open(path).ok()?;
        file.seek(SeekFrom::Start(cached.offset)).ok()?;
        let mut reader = BufReader::new(file);
        let mut bytes = Vec::new();
        loop {
            bytes.clear();
            let got = reader.read_until(b'\n', &mut bytes).ok()?;
            // A line still being written is picked up next time.
            if got == 0 || bytes.last() != Some(&b'\n') {
                break;
            }
            let raw = String::from_utf8_lossy(&bytes);
            if run {
                cached.doc.feed_run(raw.trim_end());
            } else {
                cached.doc.feed(raw.trim_end(), agent);
            }
            cached.offset += got as u64;
        }
        cached.len = len;
        cached.modified = modified;
    }
    Some(cached)
}

/// What a run is built with.
struct Build<'a> {
    cache: &'a mut Cache,
    now: i64,
    /// Time the offsets count from.
    base: i64,
    agents: HashMap<String, SubAgent>,
    /// Messages that woke each agent, oldest first.
    woken: HashMap<String, Vec<i64>>,
    /// The folder of connected agents' runs.
    runs: Option<PathBuf>,
    live: bool,
    spans: Vec<Span>,
}

impl Build<'_> {
    fn span(&mut self, id: String, label: String, kind: &'static str, start: i64, end: i64, status: &'static str, parent: Option<&str>) -> &mut Span {
        self.live |= status == "running";
        let start = (start - self.base).max(0);
        self.spans.push(Span {
            id,
            label,
            kind,
            start,
            end: (end - self.base).max(start),
            status,
            parent_id: parent.map(str::to_string),
            detail: String::new(),
            tokens: None,
            attempt: 1,
        });
        self.spans.last_mut().expect("just pushed")
    }

    /// The spans of `turn` that start inside `window`, under `parent`.
    /// Returns the new tokens of its replies and when the last one ended.
    fn turn(&mut self, turn: &Turn, live: bool, window: (i64, i64), parent: Option<&str>, depth: u32) -> (u64, i64) {
        let inside = |t: i64| t >= window.0 && t < window.1;
        // Ids of a connected agent's steps repeat from run to run.
        let prefix = parent.map(|p| format!("{p}/")).unwrap_or_default();
        let (mut tokens, mut last) = (0, 0);
        for reply in turn.replies.iter().filter(|r| inside(r.start)) {
            let label = if reply.thought {
                "model.think"
            } else if reply.calls == 0 {
                "model.reply"
            } else {
                "model.step"
            };
            let span = self.span(format!("{prefix}{}", reply.id), label.into(), "model", reply.start, reply.end, "ok", parent);
            span.tokens = (reply.tokens > 0).then_some(reply.tokens);
            span.detail = if reply.said.is_empty() && reply.calls > 0 { count(reply.calls.into(), "call", "calls") } else { reply.said.clone() };
            tokens += reply.tokens;
            last = last.max(reply.end);
        }
        let mut failures: HashMap<u64, u32> = HashMap::new();
        for call in turn.calls.iter().filter(|c| inside(c.start)) {
            let attempt = failures.get(&call.sig).map_or(1, |n| n + 1);
            if call.error {
                *failures.entry(call.sig).or_default() += 1;
            }
            last = last.max(call.end.unwrap_or(call.start));
            let id = format!("{prefix}{}", call.id);
            if let Some(end) = self.agent(call, &id, parent, depth) {
                last = last.max(end);
                continue;
            }
            if let Some(end) = self.connected(call, &id, parent, depth) {
                last = last.max(end);
                continue;
            }
            let (end, status) = match call.end {
                Some(end) if call.error => (end, "error"),
                Some(end) if call.cached => (end, "cached"),
                Some(end) => (end, "ok"),
                None if live => (self.now, "running"),
                None => (turn.last.max(call.start), "error"),
            };
            let label = match call.name.strip_prefix("mcp__") {
                Some(rest) => rest.rsplit("__").next().unwrap_or(rest).to_string(),
                None => call.name.clone(),
            };
            let kind = match call.name.as_str() {
                "Read" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit" | "Delete" => "io",
                _ => "tool",
            };
            let span = self.span(id, label, kind, call.start, end, status, parent);
            span.attempt = attempt;
            span.detail = if call.end.is_none() && status == "error" { "no result".into() } else { call.detail.clone() };
        }
        if live && !turn.ended && turn.awaiting && turn.calls.iter().all(|c| c.end.is_some()) && inside(turn.last) {
            self.span(format!("{prefix}pending"), "model.think".into(), "model", turn.last, self.now, "running", parent);
            last = self.now;
        }
        (tokens, last)
    }

    /// The span of a call that started or woke one of Claude's agents, with
    /// what the agent did inside. None for any other call.
    fn agent(&mut self, call: &Call, id: &str, parent: Option<&str>, depth: u32) -> Option<i64> {
        let launch = matches!(call.name.as_str(), "Agent" | "Task");
        let agent = if !call.agent.is_empty() {
            self.agents.get(&call.agent)?
        } else if launch {
            self.agents.values().find(|a| a.tool_use_id == call.id)?
        } else {
            return None;
        };
        if depth >= DEPTH {
            return None;
        }
        let (path, status, ended_at, kind_of, description, agent_id) = (
            PathBuf::from(&agent.transcript),
            agent.status,
            agent.ended_at,
            agent.agent_type.clone(),
            agent.description.clone(),
            agent.id.clone(),
        );
        // A run lasts until the next message that woke the agent again.
        let from = call.start - 2_000;
        let next = self.woken.get(&agent_id).and_then(|w| w.iter().copied().find(|&t| t > call.start + 2_000));
        let window = (from, next.unwrap_or(i64::MAX));
        let turns: Vec<Turn> = read(self.cache, &path).map(|c| c.doc.turns.clone()).unwrap_or_default();
        let mut working = next.is_none() && status == "running";
        let at = self.spans.len();
        let label = if kind_of.is_empty() { "agent".to_string() } else { format!("agent.{kind_of}") };
        self.span(id.to_string(), label, "agent", call.start, call.start, "ok", parent);
        let (mut tokens, mut last) = (0, 0);
        let latest = turns.len().saturating_sub(1);
        // Woken again long after, with no message on record: not this run.
        let mut cut = false;
        for (i, turn) in turns.iter().enumerate() {
            if last > 0 && turn.start - last > IDLE {
                (cut, working) = (true, false);
                break;
            }
            let (t, end) = self.turn(turn, working && i == latest, window, Some(id), depth + 1);
            tokens += t;
            last = last.max(end);
        }
        let end = if working {
            self.now
        } else {
            let ended = if next.is_none() && !cut { ended_at.unwrap_or(0) } else { 0 };
            last.max(ended).max(call.end.unwrap_or(call.start))
        };
        let status = match status {
            "running" if working => "running",
            "failed" | "stopped" if next.is_none() && !cut => "error",
            _ => "ok",
        };
        self.live |= working;
        let base = self.base;
        let span = &mut self.spans[at];
        span.end = (end - base).max(span.start);
        span.status = status;
        span.tokens = (tokens > 0).then_some(tokens);
        span.detail = line(if description.is_empty() { &call.detail } else { &description });
        Some(end)
    }

    /// The same for a connected agent's run.
    fn connected(&mut self, call: &Call, id: &str, parent: Option<&str>, depth: u32) -> Option<i64> {
        if call.run.is_empty() || depth >= DEPTH {
            return None;
        }
        let folder = self.runs.as_ref()?.join(&call.run);
        let record: Value = serde_json::from_slice(&fs::read(folder.join("run.json")).ok()?).ok()?;
        let status = text(&record, "status");
        let working = matches!(status, "running" | "waiting");
        let started = record.get("startedAt").and_then(Value::as_i64).unwrap_or(call.start);
        let turns: Vec<Turn> = read(self.cache, &folder.join("events.jsonl")).map(|c| c.doc.turns.clone()).unwrap_or_default();
        let at = self.spans.len();
        let name = [text(&record, "agent"), "agent"].into_iter().find(|s| !s.is_empty()).unwrap_or("agent").to_string();
        self.span(id.to_string(), format!("agent.{name}"), "agent", started, started, "ok", parent);
        let (mut tokens, mut last) = (0, 0);
        for turn in &turns {
            let (t, end) = self.turn(turn, working, (0, i64::MAX), Some(id), depth + 1);
            tokens += t;
            last = last.max(end);
        }
        let end = if working { self.now } else { record.get("endedAt").and_then(Value::as_i64).unwrap_or(0).max(last).max(started) };
        self.live |= working;
        let base = self.base;
        let span = &mut self.spans[at];
        span.end = (end - base).max(span.start);
        span.status = match status {
            "running" | "waiting" => "running",
            "done" => "ok",
            _ => "error",
        };
        span.tokens = (tokens > 0).then_some(tokens);
        span.detail = line(text(&record, "prompt"));
        Some(end)
    }
}

/// The run of `path` (a conversation, a sub-agent's file or a connected
/// agent's events): the one holding the call `call`, else number `turn`, else
/// the last.
fn trace(
    path: &Path,
    turn: Option<usize>,
    call: Option<&str>,
    now: i64,
    runs: Option<PathBuf>,
    session: &dyn Fn(&str) -> Option<i64>,
) -> Result<Trace, String> {
    let is_run = path.file_name().is_some_and(|n| n == "events.jsonl");
    let is_agent = path.parent().and_then(Path::file_name).is_some_and(|n| n == "subagents");
    // The conversation that holds the agents.
    let main = match path.parent().and_then(Path::parent) {
        Some(folder) if is_agent => folder.with_extension("jsonl"),
        _ => path.to_path_buf(),
    };
    let agents: HashMap<String, SubAgent> = if is_run {
        HashMap::new()
    } else {
        subagents_list(main.to_string_lossy().into_owned())?.into_iter().map(|a| (a.id.clone(), a)).collect()
    };

    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let cache = guard.get_or_insert_with(HashMap::new);
    if cache.len() > CACHE_MAX {
        cache.clear();
    }
    let parent_written = fs::metadata(&main).ok().map_or(0, |m| millis(m.modified().ok()));
    let cached = read(cache, path).ok_or("Cannot open the conversation.")?;
    let written = millis(cached.modified);
    let turns = &cached.doc.turns;

    // Whether the last run is still going.
    let going = turns.last().is_some_and(|t| {
        let unanswered = t.calls.iter().any(|c| c.end.is_none());
        if t.ended && !unanswered {
            return false;
        }
        if is_run {
            return !t.ended;
        }
        let id = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        let own = is_agent.then(|| agents.get(id.trim_start_matches("agent-"))).flatten();
        match own {
            Some(a) => a.status == "running",
            None => running(now, t.last.max(written), parent_written, || {
                session(main.file_stem().and_then(|s| s.to_str()).unwrap_or(""))
            }),
        }
    });
    let shown: Vec<usize> = (0..turns.len()).filter(|&i| turns[i].worked() || (going && i + 1 == turns.len())).collect();
    if shown.is_empty() {
        return Ok(Trace {
            run_id: "run".into(),
            title: String::new(),
            model: String::new(),
            turn: 0,
            turns: 0,
            started_at: 0,
            duration: 0,
            live: false,
            spans: Vec::new(),
        });
    }
    let at = call
        .and_then(|id| shown.iter().position(|&i| turns[i].calls.iter().any(|c| c.id == id)))
        .unwrap_or_else(|| turn.unwrap_or(usize::MAX).min(shown.len() - 1));
    let mut woken: HashMap<String, Vec<i64>> = HashMap::new();
    for c in turns.iter().flat_map(|t| &t.calls) {
        if !c.agent.is_empty() && !matches!(c.name.as_str(), "Agent" | "Task") {
            woken.entry(c.agent.clone()).or_default().push(c.start);
        }
    }
    let count_of_turns = shown.len();
    let last_turn = shown[at] + 1 == turns.len();
    let turn = turns[shown[at]].clone();

    let mut build = Build { cache, now, base: turn.start, agents, woken, runs, live: false, spans: Vec::new() };
    let live = going && last_turn;
    build.turn(&turn, live, (0, i64::MAX), None, 0);
    let duration = build.spans.iter().map(|s| s.end).max().unwrap_or(0).max(1);
    let key: String = turn.key.chars().filter(char::is_ascii_alphanumeric).take(6).collect();
    Ok(Trace {
        run_id: format!("run_{key}"),
        title: turn.title,
        model: turn.model,
        turn: at,
        turns: count_of_turns,
        started_at: turn.start,
        duration,
        live: live || build.live,
        spans: build.spans,
    })
}

/// The trace of one run of `transcript`, see [`trace`].
#[tauri::command(async)]
pub fn agent_trace(app: AppHandle, transcript: String, turn: Option<usize>, call: Option<String>) -> Result<Trace, String> {
    let path = Path::new(&transcript);
    if path.extension().is_none_or(|x| x != "jsonl") {
        return Err("Not a conversation file.".into());
    }
    let runs = app.path().app_data_dir().ok().map(|d| d.join("agents").join("runs"));
    trace(path, turn, call.as_deref(), millis(Some(SystemTime::now())), runs, &session_started)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(name: &str) -> Fixture {
            let dir = std::env::temp_dir().join(format!("ct-trace-{name}-{}", std::process::id()));
            fs::remove_dir_all(&dir).ok();
            fs::create_dir_all(dir.join("s1").join("subagents")).unwrap();
            fs::write(dir.join("s1.jsonl"), "").unwrap();
            Fixture(dir)
        }

        fn add(&self, file: &str, lines: &[String]) -> PathBuf {
            let path = self.0.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut f = fs::OpenOptions::new().create(true).append(true).open(&path).unwrap();
            for l in lines {
                writeln!(f, "{l}").unwrap();
            }
            path
        }

        fn trace(&self, path: &Path, turn: Option<usize>, later: i64) -> Trace {
            let now = millis(Some(SystemTime::now())) + later;
            trace(path, turn, None, now, Some(self.0.join("runs")), &|_| None).unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).ok();
        }
    }

    const HOURS: i64 = 2 * 60 * 60_000;

    fn at(ms: u32) -> String {
        format!("2026-01-01T00:{:02}:{:02}.{:03}Z", ms / 60_000, ms / 1000 % 60, ms % 1000)
    }

    fn user(side: bool, ms: u32, said: &str) -> String {
        format!(r#"{{"isSidechain":{side},"type":"user","uuid":"abc{ms}","timestamp":"{}","message":{{"content":"{said}"}}}}"#, at(ms))
    }

    fn reply(side: bool, ms: u32, id: &str, stop: &str, blocks: &str) -> String {
        format!(
            r#"{{"isSidechain":{side},"type":"assistant","uuid":"a{ms}","timestamp":"{}","message":{{"id":"{id}","model":"model-x","stop_reason":{stop},"content":[{blocks}],"usage":{{"input_tokens":3,"output_tokens":40,"cache_creation_input_tokens":7,"cache_read_input_tokens":9000}}}}}}"#,
            at(ms)
        )
    }

    fn call(id: &str, name: &str, input: &str) -> String {
        format!(r#"{{"type":"tool_use","id":"{id}","name":"{name}","input":{input}}}"#)
    }

    fn done(side: bool, ms: u32, id: &str, error: bool, detail: &str) -> String {
        format!(
            r#"{{"isSidechain":{side},"type":"user","timestamp":"{}","message":{{"content":[{{"type":"tool_result","tool_use_id":"{id}","is_error":{error},"content":"out"}}]}},"toolUseResult":{detail}}}"#,
            at(ms)
        )
    }

    fn pick<'a>(t: &'a Trace, id: &str) -> &'a Span {
        t.spans.iter().find(|s| s.id == id).unwrap_or_else(|| panic!("no span {id}: {:#?}", t.spans))
    }

    #[test]
    fn a_turn_with_parallel_calls_and_a_retry() {
        let f = Fixture::new("retry");
        let test = r#"{"command":"cd /x && npm test"}"#;
        let path = f.add(
            "s1.jsonl",
            &[
                user(false, 0, "fix it"),
                reply(false, 700, "m1", "null", r#"{"type":"thinking","thinking":""}"#),
                reply(false, 900, "m1", "\"tool_use\"", &call("r1", "Read", r#"{"file_path":"/p/src/auth.ts"}"#)),
                reply(false, 950, "m1", "\"tool_use\"", &call("g1", "Grep", r#"{"pattern":"token"}"#)),
                done(false, 1300, "r1", false, "{}"),
                done(false, 1500, "g1", false, r#"{"numMatches":12}"#),
                reply(false, 2000, "m2", "\"tool_use\"", &call("t1", "Bash", test)),
                done(false, 3000, "t1", true, "\"Error\""),
                reply(false, 3500, "m3", "\"tool_use\"", &call("t2", "Bash", test)),
                done(false, 4000, "t2", false, "{}"),
                reply(false, 4400, "m4", "\"end_turn\"", r#"{"type":"text","text":"All green.\nMore."}"#),
                "not json \"type\":\"user\"".into(),
                user(false, 600_000, "thanks"),
                reply(false, 600_500, "m5", "\"end_turn\"", r#"{"type":"text","text":"Sure."}"#),
            ],
        );
        let t = f.trace(&path, Some(0), HOURS);
        assert_eq!((t.turns, t.turn, t.duration, t.live, t.title.as_str(), t.run_id.as_str()), (2, 0, 4400, false, "fix it", "run_abc0"));
        let think = pick(&t, "m1");
        assert_eq!((think.label.as_str(), think.start, think.end, think.tokens, think.detail.as_str()), ("model.think", 0, 950, Some(50), "2 calls"));
        let (read, grep) = (pick(&t, "r1"), pick(&t, "g1"));
        assert_eq!((read.kind, read.start, read.end, read.status, read.detail.as_str()), ("io", 900, 1300, "ok", "auth.ts"));
        assert_eq!((grep.kind, grep.start, grep.detail.as_str()), ("tool", 950, "12 matches"));
        assert_eq!((pick(&t, "t1").status, pick(&t, "t1").attempt, pick(&t, "t1").detail.as_str()), ("error", 1, "npm test"));
        assert_eq!((pick(&t, "t2").status, pick(&t, "t2").attempt), ("ok", 2));
        assert_eq!((pick(&t, "m4").label.as_str(), pick(&t, "m4").detail.as_str()), ("model.reply", "All green."));
        let last = f.trace(&path, None, HOURS);
        assert_eq!((last.turn, last.duration), (1, 500));
        let by_call = trace(&path, None, Some("t1"), 0, None, &|_| None).unwrap();
        assert_eq!(by_call.turn, 0);
    }

    #[test]
    fn a_live_run_grows() {
        let f = Fixture::new("live");
        let path = f.add("s1.jsonl", &[user(false, 0, "go")]);
        let t = f.trace(&path, None, 0);
        assert_eq!((t.live, t.spans.len(), t.spans[0].status), (true, 1, "running"));
        f.add("s1.jsonl", &[reply(false, 500, "m1", "\"tool_use\"", &call("b1", "Bash", r#"{"command":"sleep 9"}"#))]);
        let t = f.trace(&path, None, 0);
        assert_eq!((t.live, t.spans.len(), pick(&t, "b1").status), (true, 2, "running"));
        assert!(t.duration > 500);
        // Left unanswered for hours: it is not running any more.
        let t = f.trace(&path, None, HOURS);
        assert_eq!((t.live, pick(&t, "b1").status, pick(&t, "b1").detail.as_str()), (false, "error", "no result"));
    }

    #[test]
    fn agents_and_connected_runs_nest_their_calls() {
        let f = Fixture::new("nested");
        let path = f.add(
            "s1.jsonl",
            &[
                user(false, 0, "review it"),
                reply(false, 500, "m1", "\"tool_use\"", &call("c1", "Agent", r#"{"description":"Review"}"#)),
                reply(false, 600, "m1", "\"tool_use\"", &call("c2", "mcp__claude-terminal__agent_run", r#"{"prompt":"draw"}"#)),
                format!(
                    r#"{{"type":"user","timestamp":"{}","message":{{"content":[{{"type":"tool_result","tool_use_id":"c2","content":"Codex started. Call agent_result with run \"run-1a-2\" for the answer."}}]}}}}"#,
                    at(700)
                ),
                done(false, 5000, "c1", false, r#"{"status":"completed","agentId":"a1"}"#),
                reply(false, 5400, "m2", "\"end_turn\"", r#"{"type":"text","text":"Done."}"#),
            ],
        );
        f.add(
            "s1/subagents/agent-a1.jsonl",
            &[
                user(true, 510, "look"),
                reply(true, 900, "s1", "\"tool_use\"", &call("x1", "Read", r#"{"file_path":"a/b.rs"}"#)),
                done(true, 1200, "x1", false, "{}"),
                reply(true, 4800, "s2", "\"end_turn\"", r#"{"type":"text","text":"Fine."}"#),
            ],
        );
        f.add("s1/subagents/agent-a1.meta.json", &[r#"{"agentType":"reviewer","description":"Review","toolUseId":"c1"}"#.into()]);
        fs::create_dir_all(f.0.join("runs/run-1a-2")).unwrap();
        let begun = iso_ms(&at(650)).unwrap();
        fs::write(
            f.0.join("runs/run-1a-2/run.json"),
            format!(r#"{{"agent":"codex","status":"done","startedAt":{begun},"endedAt":{},"prompt":"draw a cat"}}"#, begun + 6000),
        )
        .unwrap();
        let event = |ms: u32, body: &str| format!(r#"{{"time":"{}","event":{body}}}"#, at(ms));
        let events = f.add(
            "runs/run-1a-2/events.jsonl",
            &[
                event(650, r#"{"type":"app.prompt","text":"draw a cat"}"#),
                event(1000, r#"{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"ls"}}"#),
                event(1100, r#"{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"ls","status":"failed"}}"#),
                event(2000, r#"{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"Here."}}"#),
                event(2100, r#"{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":80,"output_tokens":5}}"#),
                event(6650, r#"{"type":"app.ended","status":"done"}"#),
            ],
        );
        let t = f.trace(&path, None, HOURS);
        assert!(!t.live);
        let agent = pick(&t, "c1");
        assert_eq!((agent.kind, agent.label.as_str(), agent.start, agent.end, agent.status, agent.tokens), ("agent", "agent.reviewer", 500, 5000, "ok", Some(100)));
        assert_eq!(pick(&t, "c1/x1").parent_id.as_deref(), Some("c1"));
        let codex = pick(&t, "c2");
        assert_eq!((codex.label.as_str(), codex.start, codex.end, codex.tokens), ("agent.codex", 650, 6650, Some(25)));
        let inside = pick(&t, "c2/item_1");
        assert_eq!((inside.parent_id.as_deref(), inside.status, inside.start, inside.end), (Some("c2"), "error", 1000, 1100));
        assert_eq!(t.duration, 6650);
        // The same files on their own, as the agent view asks for them.
        let own = f.trace(&f.0.join("s1/subagents/agent-a1.jsonl"), None, HOURS);
        assert_eq!((own.turns, own.spans.len(), own.live), (1, 3, false));
        let run = f.trace(&events, None, HOURS);
        assert_eq!((run.spans.len(), run.title.as_str()), (2, "draw a cat"));
    }

    #[test]
    fn an_agent_woken_much_later_does_not_stretch_the_run() {
        let f = Fixture::new("late");
        let path = f.add(
            "s1.jsonl",
            &[
                user(false, 0, "look"),
                reply(false, 500, "m1", "\"tool_use\"", &call("c1", "Agent", "{}")),
                done(false, 600, "c1", false, r#"{"status":"async_launched","agentId":"a1"}"#),
                reply(false, 900, "m2", "\"end_turn\"", r#"{"type":"text","text":"Started."}"#),
            ],
        );
        f.add(
            "s1/subagents/agent-a1.jsonl",
            &[
                user(true, 510, "look"),
                reply(true, 2000, "s1", "\"end_turn\"", r#"{"type":"text","text":"Fine."}"#),
                user(true, 1_500_000, "once more"),
                reply(true, 1_501_000, "s2", "\"end_turn\"", r#"{"type":"text","text":"Still fine."}"#),
            ],
        );
        let t = f.trace(&path, None, HOURS);
        assert_eq!((t.duration, pick(&t, "c1").end, t.spans.len()), (2000, 2000, 4));
    }

    #[test]
    fn a_reply_after_a_silence_is_not_model_time() {
        let f = Fixture::new("silence");
        let path = f.add(
            "s1.jsonl",
            &[
                user(false, 0, "look"),
                reply(false, 900, "m1", "\"end_turn\"", r#"{"type":"text","text":"Fine."}"#),
                reply(false, 1_500_000, "m2", "\"end_turn\"", r#"{"type":"text","text":"Still fine."}"#),
            ],
        );
        let first = f.trace(&path, Some(0), HOURS);
        let last = f.trace(&path, None, HOURS);
        assert_eq!((first.turns, first.duration, last.title.as_str()), (2, 900, "After a pause"));
        assert!(last.duration <= 1);
    }

    #[test]
    fn a_wake_after_a_pause_is_its_own_run() {
        let f = Fixture::new("wake");
        let path = f.add(
            "s1.jsonl",
            &[
                user(false, 0, "start them"),
                reply(false, 500, "m1", "\"end_turn\"", r#"{"type":"text","text":"Started."}"#),
                user(false, 300_000, "<task-notification>x</task-notification>"),
                reply(false, 301_000, "m2", "\"end_turn\"", r#"{"type":"text","text":"They are done."}"#),
            ],
        );
        let t = f.trace(&path, None, HOURS);
        assert_eq!((t.turns, t.duration, t.title.as_str()), (2, 1000, "After an agent reported"));
    }
}
