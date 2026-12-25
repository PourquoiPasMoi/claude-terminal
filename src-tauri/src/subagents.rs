//! The sub-agents of one conversation. Claude Code writes each one to
//! `<project>/<sessionId>/subagents/agent-<id>.jsonl` (with a `.meta.json`
//! beside it) next to the parent transcript `<project>/<sessionId>.jsonl`,
//! and records in the parent how it ended. The files are read incrementally,
//! so this can be asked every couple of seconds.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;

use crate::usage::{claude_dir, raw_field};

/// An agent written to this recently is running.
const FRESH: i64 = 90_000;
/// One silent for this long with no end record is not coming back.
const DEAD: i64 = 60 * 60_000;
/// The same, when no running process is known for the conversation.
const UNSEEN: i64 = 10 * 60_000;
/// Activity this long after an end record means the agent was resumed.
const RESUMED: i64 = 5_000;
/// Files remembered before the cache starts over.
const CACHE_MAX: usize = 2_000;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SubAgent {
    pub(crate) id: String,
    pub(crate) description: String,
    pub(crate) agent_type: String,
    pub(crate) model: String,
    /// "running", "completed", "failed" or "stopped".
    pub(crate) status: &'static str,
    pub(crate) started_at: i64,
    pub(crate) ended_at: Option<i64>,
    pub(crate) tokens: u64,
    pub(crate) tool_uses: u64,
    /// Path of the agent's own conversation file.
    pub(crate) transcript: String,
    depth: u32,
    /// Id of the tool call that started it, so the chat can put it there.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub(crate) tool_use_id: String,
    /// When a message set it to work again, while that run is going.
    #[serde(skip_serializing_if = "Option::is_none")]
    resumed_at: Option<i64>,
}

/// How a run ended, as recorded by whoever started the agent.
#[derive(Clone)]
struct End {
    status: &'static str,
    time: i64,
    tokens: u64,
    tool_uses: u64,
    /// Tells copies of one record from a later one.
    tag: u64,
}

#[derive(Clone, Default)]
struct Launch {
    description: String,
    agent_type: String,
    model: String,
}

/// What has been read from one conversation file. The parent's file and the
/// agents' files are read the same way: an agent can start agents too.
#[derive(Default)]
struct Scan {
    /// End records, by agent id.
    ends: HashMap<String, End>,
    /// What the start of each agent said about it.
    launches: HashMap<String, Launch>,
    /// Tool results by tool call id: (status, time). Ends an agent that was
    /// waited for and left no other record (interrupted, refused).
    results: HashMap<String, (&'static str, i64)>,
    /// When a finished agent was last sent a message, by agent id: it is at
    /// work again until a newer end record.
    resumes: HashMap<String, i64>,
    // The rest is filled by an agent's own lines.
    first: i64,
    last: i64,
    /// Tokens per message id: a reply is written several times while it streams.
    messages: HashMap<String, u64>,
    tokens: u64,
    tool_ids: HashSet<String>,
    model: String,
    agent_type: String,
}

struct Cached {
    len: u64,
    modified: Option<SystemTime>,
    /// Bytes already read, always the end of a whole line.
    offset: u64,
    scan: Scan,
}

static CACHE: Mutex<Option<HashMap<PathBuf, Cached>>> = Mutex::new(None);

/// When each open conversation's process started, read at most every 10 s.
static OPEN: Mutex<Option<(Instant, HashMap<String, i64>)>> = Mutex::new(None);

pub(crate) fn millis(time: Option<SystemTime>) -> i64 {
    time.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// "2026-11-28T14:05:09.123Z" -> ms since the epoch.
pub(crate) fn iso_ms(s: &str) -> Option<i64> {
    let n = |from: usize, len: usize| s.get(from..from + len)?.parse::<i64>().ok();
    let (y, m, d) = (n(0, 4)?, n(5, 2)?, n(8, 2)?);
    let (h, mi, sec) = (n(11, 2)?, n(14, 2)?, n(17, 2)?);
    let ms = if s.as_bytes().get(19) == Some(&b'.') { n(20, 3).unwrap_or(0) } else { 0 };
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    Some(((days * 24 + h) * 60 + mi) * 60_000 + sec * 1000 + ms)
}

fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn number(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn between<'a>(block: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let start = block.find(&open)? + open.len();
    let end = block[start..].find(&format!("</{tag}>"))? + start;
    Some(block[start..end].trim())
}

/// The texts of an entry that can hold a task notification: the places Claude
/// Code itself puts one, not a mention of one inside some other output.
fn notices(entry: &Value) -> Vec<&str> {
    let value = match text(entry, "type") {
        "queue-operation" => entry.get("content"),
        "user" => entry.pointer("/message/content"),
        "attachment" => entry.pointer("/attachment/prompt"),
        _ => None,
    };
    let all: Vec<&str> = match value {
        Some(Value::String(s)) => vec![s],
        Some(Value::Array(parts)) => parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect(),
        _ => Vec::new(),
    };
    all.into_iter().filter(|s| s.trim_start().starts_with("<task-notification>")).collect()
}

impl Scan {
    fn end(&mut self, id: &str, end: End) {
        match self.ends.get_mut(id) {
            Some(old) if old.tag == end.tag => old.time = old.time.min(end.time),
            Some(old) if old.time > end.time => {}
            _ => {
                self.ends.insert(id.to_string(), end);
            }
        }
    }

    fn feed(&mut self, line: &str) {
        // Large records of the requests themselves: nothing needed in them.
        if line.starts_with("{\"type\":\"api-request") || line.starts_with("{\"type\":\"data-flow") {
            return;
        }
        let notice = line.contains("<task-notification>");
        let agent = line.contains("\"toolUseResult\"") && line.contains("\"agentId\"");
        let side = line.contains("\"isSidechain\":true");
        let result = line.contains("\"type\":\"tool_result\"");
        let resume = line.contains("\"resumedAgentId\"");
        let parsed = if notice || agent || side || resume { serde_json::from_str::<Value>(line).ok() } else { None };

        if let Some(entry) = &parsed {
            let time = iso_ms(text(entry, "timestamp")).unwrap_or(0);
            if notice {
                for said in notices(entry) {
                    self.notification(said, time);
                }
            }
            if resume {
                self.resumption(entry, time);
            }
            if agent && self.agent_result(entry, time) {
                if side {
                    self.turn(entry, time);
                }
                return;
            }
            if side {
                self.turn(entry, time);
            }
        }
        if result {
            if let Some(id) = raw_field(line, "tool_use_id") {
                let status = if !line.contains("\"is_error\":true") {
                    "completed"
                } else if line.contains("interrupted") || line.contains("doesn't want to proceed") {
                    "stopped"
                } else {
                    "failed"
                };
                let time = raw_field(line, "timestamp").and_then(iso_ms).unwrap_or(0);
                self.results.insert(id.to_string(), (status, time));
            }
        }
    }

    /// The result of a message that woke an agent up.
    fn resumption(&mut self, entry: &Value, time: i64) {
        let id = entry.get("toolUseResult").map_or("", |result| text(result, "resumedAgentId"));
        if !id.is_empty() {
            let at = self.resumes.entry(id.to_string()).or_default();
            *at = (*at).max(time);
        }
    }

    fn notification(&mut self, said: &str, time: i64) {
        for block in said.split("<task-notification>").skip(1) {
            let block = block.split("</task-notification>").next().unwrap_or(block);
            // The agent's answer is free text: the fields are around it.
            let head = block.split("<result>").next().unwrap_or(block);
            let (Some(id), Some(status)) = (between(head, "task-id"), between(head, "status")) else {
                continue;
            };
            let status = match status {
                "completed" => "completed",
                "failed" => "failed",
                "killed" | "stopped" => "stopped",
                _ => continue,
            };
            let usage = block.rfind("<usage>").map(|at| &block[at..]).unwrap_or("");
            let count = |tag| between(usage, tag).and_then(|v| v.parse().ok()).unwrap_or(0);
            let mut hasher = DefaultHasher::new();
            block.hash(&mut hasher);
            let end = End { status, time, tokens: count("subagent_tokens"), tool_uses: count("tool_uses"), tag: hasher.finish() };
            self.end(id, end);
        }
    }

    /// The result of the call that started an agent. True when it was one.
    fn agent_result(&mut self, entry: &Value, time: i64) -> bool {
        let Some(result) = entry.get("toolUseResult") else { return false };
        let id = text(result, "agentId");
        if id.is_empty() {
            return false;
        }
        let status = match text(result, "status") {
            "async_launched" => None,
            "completed" => Some("completed"),
            "failed" => Some("failed"),
            "killed" | "stopped" => Some("stopped"),
            _ => return false,
        };
        let launch = self.launches.entry(id.to_string()).or_default();
        for (field, key) in [
            (&mut launch.description, "description"),
            (&mut launch.agent_type, "agentType"),
            (&mut launch.model, "resolvedModel"),
        ] {
            if !text(result, key).is_empty() {
                *field = text(result, key).to_string();
            }
        }
        if let Some(status) = status {
            let end = End {
                status,
                time,
                tokens: number(result, "totalTokens"),
                tool_uses: number(result, "totalToolUseCount"),
                tag: time as u64,
            };
            self.end(id, end);
        }
        true
    }

    /// One line of an agent's own conversation.
    fn turn(&mut self, entry: &Value, time: i64) {
        let kind = text(entry, "type");
        if !matches!(kind, "user" | "assistant" | "attachment" | "system") {
            return;
        }
        if time > 0 {
            if self.first == 0 {
                self.first = time;
            }
            self.last = self.last.max(time);
        }
        if !text(entry, "attributionAgent").is_empty() {
            self.agent_type = text(entry, "attributionAgent").to_string();
        }
        if kind != "assistant" {
            return;
        }
        let Some(message) = entry.get("message") else { return };
        let model = text(message, "model");
        if model.starts_with('<') {
            return; // synthetic entries (errors, interruptions)
        }
        if !model.is_empty() {
            self.model = model.to_string();
        }
        if let Some(Value::Array(blocks)) = message.get("content") {
            for block in blocks {
                if text(block, "type") == "tool_use" && !text(block, "id").is_empty() {
                    self.tool_ids.insert(text(block, "id").to_string());
                }
            }
        }
        let Some(usage) = message.get("usage") else { return };
        let total = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]
            .iter()
            .map(|key| number(usage, key))
            .sum::<u64>();
        let mut id = text(message, "id").to_string();
        if id.is_empty() {
            id = format!("line-{}", self.messages.len());
        }
        let old = self.messages.insert(id, total).unwrap_or(0);
        self.tokens = self.tokens - old + total;
    }
}

/// Bring what is known about `path` up to date, reading only what was added.
fn refresh<'a>(cache: &'a mut HashMap<PathBuf, Cached>, path: &Path) -> Option<&'a Cached> {
    let meta = fs::metadata(path).ok()?;
    let (len, modified) = (meta.len(), meta.modified().ok());
    let cached = cache.entry(path.to_path_buf()).or_insert_with(|| Cached {
        len: 0,
        modified: None,
        offset: 0,
        scan: Scan::default(),
    });
    if cached.len != len || cached.modified != modified {
        if len < cached.offset {
            cached.offset = 0;
            cached.scan = Scan::default();
        }
        let mut file = File::open(path).ok()?;
        file.seek(SeekFrom::Start(cached.offset)).ok()?;
        let mut reader = BufReader::new(file);
        let mut line = Vec::new();
        loop {
            line.clear();
            let read = reader.read_until(b'\n', &mut line).ok()?;
            // A line still being written is picked up next time.
            if read == 0 || line.last() != Some(&b'\n') {
                break;
            }
            cached.scan.feed(String::from_utf8_lossy(&line).trim_end());
            cached.offset += read as u64;
        }
        cached.len = len;
        cached.modified = modified;
    }
    Some(cached)
}

/// When the process holding conversation `session` started (0 if it does not
/// say), or None when no running process has it open.
pub(crate) fn session_started(session: &str) -> Option<i64> {
    let mut open = OPEN.lock().unwrap_or_else(|e| e.into_inner());
    if !open.as_ref().is_some_and(|(at, _)| at.elapsed() < Duration::from_secs(10)) {
        let mut started: HashMap<String, i64> =
            crate::live::open_sessions().into_iter().map(|id| (id, 0)).collect();
        let files = claude_dir().and_then(|d| fs::read_dir(d.join("sessions")).ok());
        for file in files.into_iter().flatten().flatten() {
            let Ok(bytes) = fs::read(file.path()) else { continue };
            let Ok(record) = serde_json::from_slice::<Value>(&bytes) else { continue };
            if let Some(at) = started.get_mut(text(&record, "sessionId")) {
                *at = (*at).max(number(&record, "startedAt") as i64);
            }
        }
        *open = Some((Instant::now(), started));
    }
    open.as_ref().and_then(|(_, started)| started.get(session).copied())
}

/// Whether an agent with no end record is still at work. `last` is when it
/// last wrote anything.
pub(crate) fn running(now: i64, last: i64, parent_written: i64, session: impl FnOnce() -> Option<i64>) -> bool {
    let age = now - last;
    if age < FRESH {
        return true;
    }
    if age >= DEAD {
        return false;
    }
    match session() {
        // A process started after the agent went quiet cannot be running it.
        Some(started) => started <= last + 10_000,
        None => now - parent_written < FRESH && age < UNSEEN,
    }
}

fn list(parent: &Path, now: i64, session: &dyn Fn(&str) -> Option<i64>) -> Vec<SubAgent> {
    let session_id = parent.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let folder = parent.with_extension("").join("subagents");
    let Ok(entries) = fs::read_dir(&folder) else {
        return Vec::new();
    };
    let files: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let id = name.strip_prefix("agent-")?.strip_suffix(".jsonl")?;
            // Claude Code's own housekeeping, not agents anyone started.
            let internal = ["acompact", "aside_question", "aprompt_suggestion"];
            (!internal.iter().any(|p| id.starts_with(p))).then(|| (id.to_string(), entry.path()))
        })
        .collect();
    if files.is_empty() {
        return Vec::new();
    }

    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let cache = guard.get_or_insert_with(HashMap::new);
    if cache.len() > CACHE_MAX {
        cache.clear();
    }

    // Every file first: an agent's end can be written in another agent's file.
    let mut all = Scan::default();
    let mut parent_written = 0;
    let paths = std::iter::once(parent).chain(files.iter().map(|(_, p)| p.as_path()));
    for path in paths {
        let Some(cached) = refresh(cache, path) else { continue };
        if path == parent {
            parent_written = millis(cached.modified);
        }
        for (id, end) in &cached.scan.ends {
            all.end(id, end.clone());
        }
        all.launches.extend(cached.scan.launches.iter().map(|(k, v)| (k.clone(), v.clone())));
        all.results.extend(cached.scan.results.iter().map(|(k, v)| (k.clone(), *v)));
        for (id, &at) in &cached.scan.resumes {
            let held = all.resumes.entry(id.clone()).or_default();
            *held = (*held).max(at);
        }
    }

    let mut agents = Vec::new();
    for (id, path) in files {
        let Some(cached) = cache.get(&path) else { continue };
        let scan = &cached.scan;
        let meta: Value = fs::read(path.with_extension("meta.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or(Value::Null);
        let launch = all.launches.get(&id).cloned().unwrap_or_default();
        let first_of = |choices: [&str; 3]| choices.iter().find(|s| !s.is_empty()).map(|s| s.to_string()).unwrap_or_default();

        let end = all.ends.get(&id).cloned().or_else(|| {
            let (status, time) = *all.results.get(text(&meta, "toolUseId"))?;
            Some(End { status, time, tokens: 0, tool_uses: 0, tag: 0 })
        });
        let woken = all.resumes.get(&id).copied().unwrap_or(0);
        let last = scan.last.max(millis(cached.modified)).max(woken);
        let resumed = end.as_ref().is_some_and(|e| e.time > 0 && (scan.last > e.time + RESUMED || woken > e.time));
        let current = end.as_ref().filter(|_| !resumed);
        let finished = end.is_none() && meta.get("finished").and_then(Value::as_bool) == Some(true);
        let status = match current {
            Some(e) => e.status,
            None if finished => "completed",
            None if running(now, last, parent_written, || session(session_id)) => "running",
            None => "stopped",
        };
        let ended_at = (status != "running").then(|| {
            current.map(|e| e.time).filter(|&t| t > 0).unwrap_or(if scan.last > 0 { scan.last } else { last })
        });
        // A run that was woken is timed from the message, not from the first start.
        let resumed_at = (status == "running" && resumed && woken > 0).then_some(woken);

        agents.push(SubAgent {
            description: first_of([text(&meta, "description"), &launch.description, ""]),
            agent_type: first_of([text(&meta, "agentType"), &scan.agent_type, &launch.agent_type]),
            model: first_of([&scan.model, &launch.model, text(&meta, "model")]),
            status,
            started_at: resumed_at.unwrap_or(if scan.first > 0 { scan.first } else { last }),
            ended_at,
            resumed_at,
            tokens: if scan.tokens > 0 { scan.tokens } else { end.as_ref().map_or(0, |e| e.tokens) },
            tool_uses: (scan.tool_ids.len() as u64).max(end.as_ref().map_or(0, |e| e.tool_uses)),
            transcript: path.to_string_lossy().into_owned(),
            depth: number(&meta, "spawnDepth").max(1) as u32,
            tool_use_id: text(&meta, "toolUseId").to_string(),
            id,
        });
    }
    agents.sort_by(|a, b| a.started_at.cmp(&b.started_at).then_with(|| a.id.cmp(&b.id)));
    agents
}

/// The sub-agents of the conversation whose file is `transcript`, oldest first.
#[tauri::command(async)]
pub fn subagents_list(transcript: String) -> Result<Vec<SubAgent>, String> {
    let path = Path::new(&transcript);
    if path.extension().is_none_or(|x| x != "jsonl") {
        return Err("Not a conversation file.".into());
    }
    Ok(list(path, millis(Some(SystemTime::now())), &session_started))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new(name: &str) -> Fixture {
            let dir = std::env::temp_dir().join(format!("ct-subagents-{name}-{}", std::process::id()));
            fs::remove_dir_all(&dir).ok();
            fs::create_dir_all(dir.join("s1").join("subagents")).unwrap();
            fs::write(dir.join("s1.jsonl"), "").unwrap();
            Fixture(dir)
        }

        fn parent(&self) -> PathBuf {
            self.0.join("s1.jsonl")
        }

        fn add(&self, lines: &[String]) {
            let mut file = fs::OpenOptions::new().append(true).open(self.parent()).unwrap();
            for line in lines {
                writeln!(file, "{line}").unwrap();
            }
        }

        fn agent(&self, id: &str, meta: Option<&str>, lines: &[String]) {
            let folder = self.0.join("s1").join("subagents");
            let body: String = lines.iter().map(|l| format!("{l}\n")).collect();
            fs::write(folder.join(format!("agent-{id}.jsonl")), body).unwrap();
            if let Some(meta) = meta {
                fs::write(folder.join(format!("agent-{id}.meta.json")), meta).unwrap();
            }
        }

        fn list(&self, later: i64) -> Vec<SubAgent> {
            list(&self.parent(), millis(Some(SystemTime::now())) + later, &|_| None)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).ok();
        }
    }

    fn at(second: u32) -> String {
        format!("2026-01-01T00:00:{second:02}.000Z")
    }

    fn prompt(second: u32) -> String {
        format!(r#"{{"isSidechain":true,"type":"user","uuid":"u{second}","timestamp":"{}","message":{{"content":"go"}}}}"#, at(second))
    }

    fn reply(second: u32, message: &str, output: u64, tool: &str) -> String {
        format!(
            r#"{{"isSidechain":true,"type":"assistant","uuid":"a{second}","timestamp":"{}","attributionAgent":"Explore","message":{{"id":"{message}","model":"model-x","content":[{{"type":"tool_use","id":"{tool}","name":"Read","input":{{}}}}],"usage":{{"input_tokens":10,"output_tokens":{output},"cache_read_input_tokens":5,"cache_creation_input_tokens":2}}}}}}"#,
            at(second)
        )
    }

    fn launched(id: &str) -> String {
        format!(
            r#"{{"isSidechain":false,"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"call-{id}","content":"started"}}]}},"timestamp":"{}","toolUseResult":{{"status":"async_launched","agentId":"{id}","description":"Look around","resolvedModel":"model-y"}}}}"#,
            at(1)
        )
    }

    fn notified(id: &str, status: &str, second: u32) -> String {
        format!(
            r#"{{"type":"queue-operation","operation":"enqueue","timestamp":"{}","content":"<task-notification>\n<task-id>{id}</task-id>\n<status>{status}</status>\n<result>done</result>\n<usage><subagent_tokens>99</subagent_tokens><tool_uses>7</tool_uses><duration_ms>5</duration_ms></usage>\n</task-notification>"}}"#,
            at(second)
        )
    }

    const HOURS: i64 = 2 * 60 * 60_000;

    #[test]
    fn running_then_stopped() {
        let f = Fixture::new("running");
        f.add(&[launched("a1")]);
        // The same message twice while it streams: counted once, last copy.
        f.agent("a1", None, &[prompt(2), reply(3, "m1", 1, "t1"), reply(4, "m1", 3, "t1")]);
        let a = &f.list(0)[0];
        assert_eq!((a.status, a.ended_at, a.tokens, a.tool_uses, a.depth), ("running", None, 20, 1, 1));
        assert_eq!((a.description.as_str(), a.agent_type.as_str(), a.model.as_str()), ("Look around", "Explore", "model-x"));
        assert_eq!(a.started_at, iso_ms(&at(2)).unwrap());
        let a = &f.list(HOURS)[0];
        assert_eq!((a.status, a.ended_at), ("stopped", iso_ms(&at(4))));
    }

    #[test]
    fn quiet_agents_depend_on_the_process() {
        let (now, last) = (10_000_000, 10_000_000 - 5 * 60_000);
        assert!(running(now, last, 0, || Some(last - 1000)));
        assert!(!running(now, last, now, || Some(now - 1000)));
        assert!(running(now, last, now, || None));
        assert!(!running(now, last, 0, || None));
    }

    #[test]
    fn completed_by_notification_then_resumed() {
        let f = Fixture::new("completed");
        let meta = r#"{"agentType":"general-purpose","description":"Build it","model":"sonnet","toolUseId":"call-a2","spawnDepth":2,"unknown":[1]}"#;
        f.add(&[launched("a2")]);
        f.agent("a2", Some(meta), &[prompt(2), reply(3, "m1", 1, "t1")]);
        assert_eq!(f.list(0)[0].status, "running");
        // Added later: only the new part of the file is read.
        f.add(&[notified("a2", "completed", 9), notified("a2", "completed", 30)]);
        let a = &f.list(HOURS)[0];
        assert_eq!((a.status, a.ended_at, a.tool_uses, a.depth), ("completed", iso_ms(&at(9)), 7, 2));
        assert_eq!((a.description.as_str(), a.agent_type.as_str()), ("Build it", "general-purpose"));
        f.agent("a2", Some(meta), &[prompt(2), reply(3, "m1", 1, "t1"), prompt(40), reply(41, "m2", 1, "t2")]);
        assert_eq!(f.list(0)[0].status, "running");
    }

    #[test]
    fn failed_stopped_and_finished() {
        let f = Fixture::new("failed");
        f.add(&[
            notified("a3", "failed", 9),
            notified("a4", "killed", 9),
            format!(
                r#"{{"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"call-a5","is_error":true,"content":"[Request interrupted by user]"}}]}},"timestamp":"{}"}}"#,
                at(9)
            ),
        ]);
        f.agent("a3", None, &[prompt(2)]);
        f.agent("a4", None, &[prompt(3)]);
        f.agent("a5", Some(r#"{"toolUseId":"call-a5"}"#), &[prompt(4)]);
        f.agent("a6", Some(r#"{"finished":true}"#), &[prompt(5)]);
        f.agent("acompact-1", None, &[prompt(6)]);
        let states: Vec<_> = f.list(0).iter().map(|a| (a.id.clone(), a.status)).collect();
        let want = [("a3", "failed"), ("a4", "stopped"), ("a5", "stopped"), ("a6", "completed")];
        assert_eq!(states, want.map(|(id, s)| (id.to_string(), s)));
    }

    #[test]
    fn malformed_lines_are_skipped() {
        let f = Fixture::new("malformed");
        f.add(&[
            "not json <task-notification> \"isSidechain\":true".into(),
            r#"{"toolUseResult":"Error","agentId":5}"#.into(),
            r#"{"type":"queue-operation","content":"<task-notification><task-id>a7"}"#.into(),
            r#"{"type":"user","message":{"content":"quoting <task-notification><task-id>a7</task-id><status>failed</status>"}}"#.into(),
        ]);
        let broken = r#"{"isSidechain":true,"type":"assistant","message":{"usage":"#.to_string();
        let odd = r#"{"isSidechain":true,"type":"assistant","timestamp":"é","message":{"content":7,"usage":[]}}"#.to_string();
        f.agent("a7", Some("{"), &[broken, odd, prompt(2)]);
        let a = &f.list(0)[0];
        assert_eq!((a.status, a.tokens, a.tool_uses), ("running", 0, 0));
        assert!(subagents_list("nope.txt".into()).is_err());
        assert!(subagents_list(f.0.join("none.jsonl").to_string_lossy().into()).unwrap().is_empty());
    }

    /// The result of a message sent to a finished agent.
    fn woken(id: &str, success: bool, second: u32) -> String {
        let key = if success { "resumedAgentId" } else { "otherAgentId" };
        format!(
            r#"{{"isSidechain":false,"type":"user","message":{{"content":[{{"type":"tool_result","tool_use_id":"send-{second}","content":"sent"}}]}},"timestamp":"{}","toolUseResult":{{"success":{success},"message":"sent","{key}":"{id}"}}}}"#,
            at(second)
        )
    }

    #[test]
    fn resumed_by_a_message() {
        let f = Fixture::new("woken");
        let meta = r#"{"agentType":"general-purpose","description":"Draw it","toolUseId":"call-a9","spawnDepth":1}"#;
        f.add(&[launched("a9"), notified("a9", "completed", 9)]);
        f.agent("a9", Some(meta), &[prompt(2), reply(3, "m1", 1, "t1")]);
        assert_eq!(f.list(0)[0].status, "completed");
        f.add(&[woken("a9", false, 12)]);
        assert_eq!(f.list(0)[0].status, "completed");
        // At work again from the message on, before it has written anything.
        f.add(&[woken("a9", true, 20)]);
        let a = &f.list(0)[0];
        let sent = iso_ms(&at(20));
        assert_eq!((a.status, a.ended_at, a.resumed_at, Some(a.started_at)), ("running", None, sent, sent));
        assert_eq!(a.tool_use_id, "call-a9");
        // Its next report ends this run; a copy of the old one does not.
        f.add(&[notified("a9", "completed", 9)]);
        assert_eq!(f.list(0)[0].status, "running");
        f.add(&[notified("a9", "failed", 40)]);
        let a = &f.list(0)[0];
        assert_eq!((a.status, a.ended_at, a.resumed_at), ("failed", iso_ms(&at(40)), None));
        assert_eq!(a.started_at, iso_ms(&at(2)).unwrap());
    }

    #[test]
    fn field_names() {
        let f = Fixture::new("names");
        f.agent("a8", None, &[prompt(2)]);
        let value = serde_json::to_value(f.list(0)).unwrap();
        let mut keys: Vec<&str> = value[0].as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        let want = [
            "agentType", "depth", "description", "endedAt", "id", "model", "startedAt", "status", "tokens",
            "toolUses", "transcript",
        ];
        assert_eq!(keys, want);
    }
}
