//! A short, readable digest of a conversation file, made without any model.
//!
//! Conversation files reach hundreds of megabytes, nearly all of it tool
//! output, pictures and request logs. What a later session can learn from is
//! small: what the user typed, how each turn ended, and every tool call that
//! failed together with what was done next (that is where the fix is). The
//! file is read line by line from a byte offset, so a conversation that grew
//! is only read from where the last digest stopped.

use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;

use serde_json::Value;

/// What one digest holds at most; a longer conversation takes several.
pub(crate) const CHUNK: usize = 60_000;

const TYPED: usize = 2000;
const PASTED: usize = 600;
const REPLY: usize = 1500;
const FAILURE: usize = 600;
const CALL: usize = 300;
const SUMMARY: usize = 4000;
/// How many tool calls after a failure are noted.
const AFTER: u8 = 3;
/// How many files are named for one turn.
const FILES: usize = 15;
/// Calls remembered while their results are awaited.
const PENDING: usize = 64;

#[derive(Clone, Debug, Default)]
pub(crate) struct Digest {
    pub text: String,
    /// The bytes of the file it covers: both are line starts.
    pub from: u64,
    pub to: u64,
    /// The file goes on after `to` (the digest was full).
    pub more: bool,
    /// Nobody typed anything in it and nothing failed: not worth a review.
    pub empty: bool,
}

/// A piece of the digest, and the line of the file it came from.
struct Piece {
    at: u64,
    text: String,
    chars: usize,
    kind: Kind,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// Starts a turn: the best place to split.
    Turn,
    /// A place to split when one turn alone is too long.
    Split,
    /// Belongs to the piece before it.
    Glued,
}

/// The start, a mark and the end of a text that is too long.
pub(crate) fn cut(text: &str, max: usize, mark: &str) -> String {
    let text = text.trim();
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let (head, tail) = (max * 2 / 3, max / 3);
    let start: String = text.chars().take(head).collect();
    let end: String = text.chars().skip(count - tail).collect();
    format!("{} [{mark}{} chars cut] {}", start.trim_end(), count - head - tail, end.trim_start())
}

/// Replace every `<tag ...>...</tag ...>` by what `with` makes of its inside.
/// An unclosed one runs to the end.
fn tagged(text: &str, tag: &str, with: impl Fn(&str) -> String) -> String {
    let (open, close) = (format!("<{tag}"), format!("</{tag}"));
    let mut out = String::new();
    let mut rest = text;
    loop {
        // "<tag" must be the whole name: followed by ">" or a space.
        let found = rest.match_indices(&open).map(|(i, _)| i).find(|i| rest[i + open.len()..].starts_with(['>', ' ']));
        let Some(start) = found else { break };
        out.push_str(&rest[..start]);
        let Some(body) = rest[start..].find('>').map(|i| start + i + 1) else {
            rest = "";
            break;
        };
        match rest[body..].find(&close) {
            Some(end) => {
                out.push_str(&with(&rest[body..body + end]));
                let after = body + end + close.len();
                rest = rest[after..].find('>').map(|i| &rest[after + i + 1..]).unwrap_or("");
            }
            None => {
                out.push_str(&with(&rest[body..]));
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out
}

/// Blocks that programs put into the user's messages.
const NOT_TYPED: [&str; 13] = [
    "system-reminder",
    "task-notification",
    "teammate-message",
    "cross-session-message",
    "command-message",
    "local-command-caveat",
    "local-command-stdout",
    "local-command-stderr",
    "bash-stdout",
    "bash-stderr",
    "ide_opened_file",
    "ide_selection",
    "ide_diagnostics",
];

/// What the user typed, without what programs added to it.
pub(crate) fn typed(raw: &str) -> String {
    let mut text = raw.to_string();
    for tag in NOT_TYPED {
        if text.contains(tag) {
            text = tagged(&text, tag, |_| String::new());
        }
    }
    if text.contains("<command-name>") {
        let args = std::cell::RefCell::new(String::new());
        let name = std::cell::RefCell::new(String::new());
        tagged(&text, "command-name", |n| {
            *name.borrow_mut() = n.trim().to_string();
            String::new()
        });
        tagged(&text, "command-args", |a| {
            *args.borrow_mut() = a.trim().to_string();
            String::new()
        });
        let (name, args) = (name.into_inner(), args.into_inner());
        // A bare command (/model, /clear) says nothing worth keeping.
        return if args.is_empty() { String::new() } else { cut(&format!("{name} {args}"), TYPED, "") };
    }
    if text.contains("<pasted_content") {
        text = tagged(&text, "pasted_content", |inside| cut(inside, PASTED, "pasted, "));
    }
    let text = text.trim();
    if text.starts_with("[Request interrupted") {
        return "(stopped the work here)".into();
    }
    cut(text, TYPED, "")
}

/// The text blocks of a message.
fn words(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter(|b| b["type"] == "text")
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A tool call in one line.
fn call(block: &Value) -> String {
    let name = block["name"].as_str().unwrap_or("tool");
    let name = if name.starts_with("mcp__") { name.rsplit("__").next().unwrap_or(name) } else { name };
    let input = &block["input"];
    let field = |key: &str| input[key].as_str().unwrap_or("");
    let detail = if !field("new_string").is_empty() || !field("old_string").is_empty() {
        format!("{}: \"{}\" -> \"{}\"", field("file_path"), cut(&flat(field("old_string")), 80, ""), cut(&flat(field("new_string")), 130, ""))
    } else if !field("command").is_empty() {
        flat(field("command"))
    } else if !field("file_path").is_empty() {
        format!("{} {}", field("file_path"), flat(field("content")))
    } else {
        input.to_string()
    };
    let detail: String = detail.trim().chars().take(CALL).collect();
    format!("{name} {detail}")
}

#[derive(Default)]
struct Reading {
    pieces: Vec<Piece>,
    chars: usize,
    day: String,
    /// The latest visible words of Claude in this turn.
    reply: Option<(u64, String)>,
    /// Recent calls: id, line, whether it is in the digest already.
    calls: VecDeque<(String, String, bool)>,
    /// Calls still to note after a failure.
    after: u8,
    /// The folder the conversation is held in.
    cwd: String,
    /// Files written or edited in this turn, with the line that did it.
    files: Vec<(u64, String)>,
    /// A subagent's file: only what failed, and its last words.
    errors: bool,
}

impl Reading {
    fn push(&mut self, at: u64, kind: Kind, text: String) {
        let chars = text.chars().count() + 1;
        self.chars += chars;
        self.pieces.push(Piece { at, text, chars, kind });
    }

    /// Claude's last words of the turn that just ended.
    fn end_turn(&mut self) {
        if let Some((at, _)) = self.files.first() {
            let at = *at;
            let mut list: Vec<String> = self.files.iter().take(FILES).map(|(_, f)| f.clone()).collect();
            if self.files.len() > FILES {
                list.push(format!("{} more", self.files.len() - FILES));
            }
            self.files.clear();
            self.push(at, Kind::Glued, format!("FILES: {}", list.join(", ")));
        }
        if let Some((at, text)) = self.reply.take() {
            self.push(at, Kind::Glued, format!("CLAUDE: {}", cut(&text, REPLY, "")));
        }
        self.after = 0;
    }

    fn date(&mut self, entry: &Value) -> String {
        let day: String = entry["timestamp"].as_str().unwrap_or("").chars().take(10).collect();
        if day.is_empty() || day == self.day {
            return String::new();
        }
        self.day = day;
        format!("--- {} ---\n", self.day)
    }

    fn said(&mut self, at: u64, entry: &Value, raw: &str) {
        let text = typed(raw);
        if !text.is_empty() {
            self.end_turn();
            let date = self.date(entry);
            self.push(at, Kind::Turn, format!("{date}USER: {text}"));
        }
    }

    fn line(&mut self, at: u64, line: &str) {
        let has = |what: &str| line.contains(what);
        // Most of the bytes are in lines that never matter: leave those unparsed.
        if line.starts_with("{\"type\":\"api-request") {
            return;
        }
        let wanted = if has("\"type\":\"user\"") {
            !has("\"tool_result\"") || has("\"is_error\":true")
        } else {
            has("\"type\":\"assistant\"") || (has("\"queued_command\"") && has("\"type\":\"attachment\""))
        };
        if !wanted {
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else { return };
        let flag = |key: &str| entry[key].as_bool().unwrap_or(false);
        if (flag("isSidechain") && !self.errors) || flag("isApiErrorMessage") {
            return;
        }
        match entry["type"].as_str() {
            Some("user") => self.user(at, &entry, flag("isMeta"), flag("isCompactSummary")),
            Some("assistant") => self.assistant(at, &entry),
            Some("attachment") => {
                let queued = &entry["attachment"];
                let human = queued["origin"]["kind"].as_str().map_or(true, |k| k == "human");
                let prompt = queued["commandMode"].as_str().map_or(true, |m| m == "prompt");
                if queued["type"] == "queued_command" && human && prompt && !queued["isMeta"].as_bool().unwrap_or(false) {
                    self.said(at, &entry, &words(queued.get("prompt")));
                }
            }
            _ => {}
        }
    }

    fn user(&mut self, at: u64, entry: &Value, meta: bool, summary: bool) {
        let content = entry.pointer("/message/content");
        if summary && !self.errors {
            self.end_turn();
            let date = self.date(entry);
            let text = cut(&words(content), SUMMARY, "");
            return self.push(at, Kind::Turn, format!("{date}SUMMARY OF WHAT CAME BEFORE: {text}"));
        }
        let mut results = false;
        for block in content.and_then(Value::as_array).into_iter().flatten().filter(|b| b["type"] == "tool_result") {
            results = true;
            if block["is_error"].as_bool().unwrap_or(false) {
                self.failure(at, block);
            }
        }
        // What a subagent was told is not learned from.
        if results || meta || self.errors {
            return;
        }
        // A finished background task also starts a turn, but nobody typed it.
        if entry["origin"]["kind"].as_str().is_some_and(|k| k != "human") {
            return self.end_turn();
        }
        self.said(at, entry, &words(content));
    }

    fn failure(&mut self, at: u64, block: &Value) {
        let id = block["tool_use_id"].as_str().unwrap_or("");
        let what = match self.calls.iter_mut().find(|(i, ..)| i == id) {
            Some((_, head, noted)) if *noted => head.chars().take(80).collect(),
            Some((_, head, noted)) => {
                *noted = true;
                head.clone()
            }
            None => "an earlier call".to_string(),
        };
        let text = tagged(&words(block.get("content")), "system-reminder", |_| String::new());
        self.push(at, Kind::Split, format!("FAILED: {what}\n  {}", cut(&text, FAILURE, "")));
        self.after = AFTER;
    }

    /// Note the file a call writes to: from the conversation's folder when it
    /// is in there. Scratch files are nobody's to find again.
    fn file(&mut self, at: u64, block: &Value) {
        if self.errors || !["Write", "Edit", "MultiEdit", "NotebookEdit"].contains(&block["name"].as_str().unwrap_or("")) {
            return;
        }
        let Some(path) = ["file_path", "notebook_path"].iter().find_map(|k| block["input"][k].as_str()) else { return };
        let (path, folder) = (path.replace('\\', "/"), format!("{}/", self.cwd.replace('\\', "/").trim_end_matches('/')));
        let inside = folder.len() > 1 && path.get(..folder.len()).is_some_and(|p| p.eq_ignore_ascii_case(&folder));
        let scratch = ["/appdata/local/temp/", "/scratchpad/"].iter().any(|s| path.to_lowercase().contains(s)) || ["/tmp/", "/private/tmp/", "/var/folders/"].iter().any(|s| path.starts_with(s));
        if scratch && !inside {
            return;
        }
        let path: String = if inside { &path[folder.len()..] } else { &path }.chars().take(200).collect();
        if !self.files.iter().any(|(_, f)| *f == path) {
            self.files.push((at, path));
        }
    }

    fn assistant(&mut self, at: u64, entry: &Value) {
        if self.cwd.is_empty() {
            self.cwd = entry["cwd"].as_str().unwrap_or("").to_string();
        }
        for block in entry.pointer("/message/content").and_then(Value::as_array).into_iter().flatten() {
            match block["type"].as_str() {
                Some("text") => {
                    let text = block["text"].as_str().unwrap_or("").trim();
                    if !text.is_empty() {
                        self.reply = Some((at, text.to_string()));
                    }
                }
                Some("tool_use") => {
                    self.file(at, block);
                    let head = call(block);
                    let noted = self.after > 0;
                    if noted {
                        self.after -= 1;
                        self.push(at, Kind::Glued, format!("  THEN: {head}"));
                    }
                    if self.calls.len() >= PENDING {
                        self.calls.pop_front();
                    }
                    self.calls.push_back((block["id"].as_str().unwrap_or("").to_string(), head, noted));
                }
                _ => {}
            }
        }
    }

    /// Keep what fits in `max` characters. Where the rest starts, if there is any.
    fn split(&mut self, max: usize) -> Option<u64> {
        let (mut before, mut any, mut turn) = (0, None, None);
        for (i, piece) in self.pieces.iter().enumerate() {
            if i > 0 && before <= max {
                match piece.kind {
                    Kind::Turn => {
                        any = Some(i);
                        // Not worth it when that leaves the digest nearly empty.
                        if before >= max / 2 {
                            turn = Some(i);
                        }
                    }
                    Kind::Split => any = Some(i),
                    Kind::Glued => {}
                }
            }
            before += piece.chars;
        }
        let at = turn.or(any)?;
        let to = self.pieces[at].at;
        self.pieces.truncate(at);
        // What Claude said and wrote last before the split would not be met again.
        self.files.retain(|(at, _)| *at < to);
        match self.reply.take() {
            Some((said, text)) if said < to => self.reply = Some((said, text)),
            _ => {}
        }
        self.end_turn();
        Some(to)
    }

    fn empty(&self) -> bool {
        self.pieces.iter().all(|p| p.kind == Kind::Glued)
    }

    fn text(&self) -> String {
        self.pieces.iter().map(|p| p.text.as_str()).collect::<Vec<_>>().join("\n")
    }
}

/// Whether a conversation was started by a program and not by a person: run
/// headless, or only there to read or write notes. Judged by its first
/// human message; `ours` is how the app's own reviews begin.
pub(crate) fn automated(file: &Path, ours: &[&str]) -> bool {
    const LOOK: u64 = 8 * 1024 * 1024;
    let Ok(f) = File::open(file) else { return false };
    let mut entrypoint = false;
    for line in BufReader::with_capacity(1 << 16, f.take(LOOK)).split(b'\n') {
        let Ok(line) = line else { return false };
        let line = String::from_utf8_lossy(&line);
        if !entrypoint {
            if let Some(how) = crate::usage::raw_field(&line, "entrypoint") {
                if how == "sdk-cli" {
                    return true;
                }
                entrypoint = true;
            }
        }
        if !line.contains("\"type\":\"user\"") || line.contains("\"tool_result\"") {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(&line) else { continue };
        let flag = |key: &str| entry[key].as_bool().unwrap_or(false);
        if entry["type"] != "user" || flag("isMeta") || flag("isSidechain") || flag("isCompactSummary") {
            continue;
        }
        let raw = words(entry.pointer("/message/content"));
        let command = raw.split("<command-name>").nth(1).and_then(|r| r.split('<').next()).map(|c| format!("/{}", c.trim().trim_start_matches('/')));
        let text = typed(&raw);
        let begins = command.clone().unwrap_or_else(|| text.clone());
        if ["/harvest", "/absorb"].contains(&begins.split_whitespace().next().unwrap_or("")) {
            return true;
        }
        // A bare command (/model) comes before the first real message.
        if !text.is_empty() {
            return ours.iter().any(|o| text.starts_with(o));
        }
    }
    false
}

/// Digest `file` from byte `from` on, up to the line that starts at `until`
/// or later, about `max` characters of it at most.
/// A `from` beyond the end means the file was replaced: it is read from the start.
pub(crate) fn digest(file: &Path, from: u64, until: u64, max: usize) -> io::Result<Digest> {
    read(file, from, until, max, false)
}

/// The same for a subagent's file: only what failed, what was done next, and
/// its last words. Empty when nothing failed.
pub(crate) fn digest_errors(file: &Path, from: u64, max: usize) -> io::Result<Digest> {
    read(file, from, u64::MAX, max, true)
}

fn read(file: &Path, from: u64, until: u64, max: usize, errors: bool) -> io::Result<Digest> {
    let mut f = File::open(file)?;
    let len = f.metadata()?.len();
    let mut at = if from > len { 0 } else { from };
    let mut inside = false;
    if at > 0 {
        let mut before = [0u8];
        f.seek(SeekFrom::Start(at - 1))?;
        f.read_exact(&mut before)?;
        inside = before[0] != b'\n';
    }
    let mut reader = BufReader::with_capacity(1 << 20, f);
    let mut line = Vec::new();
    if inside {
        at += reader.read_until(b'\n', &mut line)? as u64;
    }
    let from = at;
    let mut reading = Reading { errors, ..Reading::default() };
    while at < until {
        line.clear();
        let read = reader.read_until(b'\n', &mut line)?;
        // Nothing left, or a line still being written: that one comes next time.
        if read == 0 || line.last() != Some(&b'\n') {
            break;
        }
        reading.line(at, &String::from_utf8_lossy(&line));
        at += read as u64;
        if reading.chars > max {
            if let Some(to) = reading.split(max) {
                return Ok(Digest { text: reading.text(), from, to, more: true, empty: reading.empty() });
            }
        }
    }
    reading.end_turn();
    Ok(Digest { text: reading.text(), from, to: at, more: false, empty: reading.empty() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    struct Talk(PathBuf);

    impl Talk {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("ct-digest-{name}-{}.jsonl", std::process::id()));
            std::fs::write(&path, "").unwrap();
            Talk(path)
        }
        fn add(&self, text: &str) -> u64 {
            use std::io::Write;
            let mut f = File::options().append(true).open(&self.0).unwrap();
            f.write_all(text.as_bytes()).unwrap();
            f.metadata().unwrap().len()
        }
        fn line(&self, v: Value) -> u64 {
            self.add(&format!("{v}\n"))
        }
        fn user(&self, text: &str) -> u64 {
            self.line(json!({ "isSidechain": false, "type": "user", "message": { "role": "user", "content": text }, "origin": { "kind": "human" }, "timestamp": "2026-12-03T10:00:00Z" }))
        }
        fn says(&self, text: &str) -> u64 {
            self.line(json!({ "type": "assistant", "message": { "content": [{ "type": "text", "text": text }] } }))
        }
        fn calls(&self, id: &str, command: &str) -> u64 {
            self.line(json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": "Bash", "input": { "command": command } }] } }))
        }
        fn result(&self, id: &str, text: &str, error: bool) -> u64 {
            let mut block = json!({ "tool_use_id": id, "type": "tool_result", "content": text });
            if error {
                block["is_error"] = json!(true);
            }
            self.line(json!({ "type": "user", "message": { "content": [block] } }))
        }
        fn read(&self, from: u64) -> Digest {
            digest(&self.0, from, u64::MAX, CHUNK).unwrap()
        }
    }

    impl Drop for Talk {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn keeps_what_was_said_and_what_failed() {
        let t = Talk::new("keeps");
        t.line(json!({ "type": "api-request-blob", "message": { "content": "\"type\":\"user\" log" } }));
        t.user("make the margins wide<system-reminder id=\"1\">hidden</system-reminder id=\"1\">");
        t.line(json!({ "type": "assistant", "message": { "content": [{ "type": "thinking", "thinking": "secret thought" }] } }));
        t.says("Let me look.");
        t.calls("a", "cargo build");
        t.result("a", "error[E0382]: borrow of moved value", true);
        t.calls("b", "fix one");
        t.result("b", "plenty of output", false);
        t.calls("c", "fix two");
        t.calls("d", "fix three");
        t.calls("e", "unrelated");
        t.line(json!({ "isSidechain": true, "type": "user", "message": { "content": "side talk" } }));
        t.line(json!({ "type": "attachment", "attachment": { "type": "queued_command", "prompt": "and no gradients", "commandMode": "prompt", "origin": { "kind": "human" } } }));
        t.line(json!({ "type": "attachment", "attachment": { "type": "queued_command", "prompt": "robot", "commandMode": "task-notification", "origin": { "kind": "task-notification" } } }));
        t.says("Done, 24 px margins.");
        t.line(json!({ "type": "user", "isMeta": true, "message": { "content": "meta" } }));
        t.line(json!({ "type": "user", "message": { "content": "<command-name>/model</command-name><command-args></command-args>" } }));
        let end = t.line(json!({ "type": "user", "isCompactSummary": true, "message": { "content": "s".repeat(9000) } }));
        let d = t.read(0);
        assert_eq!((d.from, d.to, d.more), (0, end, false));
        for kept in ["--- 2026-12-03 ---\nUSER: make the margins wide", "FAILED: Bash cargo build\n  error[E0382]", "THEN: Bash fix one", "THEN: Bash fix three", "USER: and no gradients", "CLAUDE: Done, 24 px margins.", "SUMMARY OF WHAT CAME BEFORE: sss"] {
            assert!(d.text.contains(kept), "{kept}\n{}", d.text);
        }
        for left in ["hidden", "secret thought", "plenty of output", "unrelated", "side talk", "robot", "meta", "/model", "log"] {
            assert!(!d.text.contains(left), "{left}");
        }
        assert!(d.text.contains("chars cut]") && d.text.chars().count() < 6000);
    }

    #[test]
    fn each_turn_names_the_files_it_wrote() {
        let t = Talk::new("files");
        let writes = |tool: &str, key: &str, path: &str| {
            t.line(json!({ "type": "assistant", "cwd": "C:\\Work\\Shop", "message": { "content": [{ "type": "tool_use", "id": "x", "name": tool, "input": { key: path, "content": "the code" } }] } }))
        };
        t.user("build the list");
        writes("Write", "file_path", "C:\\Work\\Shop\\src\\list.ts");
        writes("Edit", "file_path", "c:/work/shop/src/list.ts");
        writes("NotebookEdit", "notebook_path", "C:\\Work\\Shop\\look.ipynb");
        writes("Edit", "file_path", "C:\\Work\\Shop 2\\other.ts");
        writes("Read", "file_path", "C:\\Work\\Shop\\only-read.ts");
        writes("Write", "file_path", "C:\\Users\\x\\AppData\\Local\\Temp\\claude\\try.py");
        t.says("Done.");
        t.user("and more");
        for i in 0..18 {
            writes("Write", "file_path", &format!("C:\\Work\\Shop\\f{i}.ts"));
        }
        t.says("More done.");
        t.user("thanks");
        t.says("You're welcome.");
        let text = t.read(0).text;
        assert!(text.contains("USER: build the list\nFILES: src/list.ts, look.ipynb, C:/Work/Shop 2/other.ts\nCLAUDE: Done."), "{text}");
        assert!(text.contains("f14.ts, 3 more\nCLAUDE: More done.") && !text.contains("f15.ts") && !text.contains("the code"));
        assert_eq!(text.matches("FILES:").count(), 2);
        // Split in the middle of a turn: every file is named once.
        let t = Talk::new("filesplit");
        t.user("go");
        for i in 0..14 {
            t.line(json!({ "type": "assistant", "cwd": "/w", "message": { "content": [{ "type": "tool_use", "id": "x", "name": "Write", "input": { "file_path": format!("/w/part{i}.ts") } }] } }));
            t.calls(&format!("c{i}"), "run");
            t.result(&format!("c{i}"), &format!("failure. {}", "x".repeat(400)), true);
        }
        let (mut all, mut from) = (String::new(), 0);
        loop {
            let d = digest(&t.0, from, u64::MAX, 3000).unwrap();
            all.push_str(&d.text);
            all.push('\n');
            from = d.to;
            if !d.more {
                break;
            }
        }
        let named: Vec<&str> = all.lines().filter_map(|l| l.strip_prefix("FILES: ")).flat_map(|l| l.split(", ")).collect();
        assert_eq!(named, (0..14).map(|i| format!("part{i}.ts")).collect::<Vec<_>>());
    }

    #[test]
    fn a_paste_is_cut_harder_than_what_was_typed() {
        let text = typed(&format!("look at this <pasted_content id=\"1\">{}</pasted_content id=\"1\"> and fix it", "p".repeat(5000)));
        assert!(text.contains("[pasted, 4400 chars cut]") && text.ends_with("and fix it"), "{text}");
        assert_eq!(typed("<command-name>/ship</command-name><command-args>the fix</command-args>"), "/ship the fix");
        assert_eq!(typed("<local-command-stdout>x</local-command-stdout>"), "");
        assert!(typed(&"é".repeat(5000)).chars().count() < 2100);
    }

    #[test]
    fn a_grown_conversation_is_read_from_where_it_stopped() {
        let t = Talk::new("grown");
        t.user("first");
        let end = t.says("one");
        // A line still being written waits for its end.
        t.add("{\"type\":\"user\",\"message\":{\"content\":\"sec");
        let d = t.read(0);
        assert_eq!(d.to, end);
        assert!(d.text.contains("first") && !d.text.contains("sec"));
        let end = t.add("ond\"}}\n");
        let d = t.read(d.to);
        assert!(d.text.contains("USER: second") && !d.text.contains("first"));
        assert_eq!(d.to, end);
        let d = t.read(end);
        assert!(d.text.is_empty() && d.to == end);
        // An offset inside a line moves on to the next one.
        assert!(t.read(3).text.contains("CLAUDE: one"));
    }

    #[test]
    fn a_smaller_file_in_its_place_is_read_from_the_start() {
        let t = Talk::new("replaced");
        t.user("short and new");
        assert!(!t.read(0).empty);
        let d = t.read(1_000_000);
        assert_eq!(d.from, 0);
        assert!(d.text.contains("short and new"));
    }

    #[test]
    fn two_reads_that_meet_take_each_line_once() {
        let t = Talk::new("until");
        t.user("before");
        let edge = t.says("old answer");
        t.user("after");
        // The edge can lie inside a line: the first read finishes that line, the second skips it.
        for edge in [edge, edge + 5] {
            let (a, b) = (digest(&t.0, 0, edge, CHUNK).unwrap(), digest(&t.0, edge, u64::MAX, CHUNK).unwrap());
            assert!(a.text.contains("before") && a.to == b.from && !a.more);
            assert!(a.text.contains("USER: after") != b.text.contains("USER: after"));
        }
    }

    #[test]
    fn conversations_without_a_person_are_known() {
        let is = |lines: &[Value]| {
            let t = Talk::new("auto");
            for line in lines {
                t.line(line.clone());
            }
            automated(&t.0, &["Your one job"])
        };
        let user = |text: &str| json!({ "type": "user", "entrypoint": "cli", "message": { "content": text } });
        assert!(is(&[json!({ "type": "user", "entrypoint": "sdk-cli", "message": { "content": "a long task" } })]));
        assert!(is(&[user("/harvest C:/x.jsonl")]) && is(&[user("Your one job: decide")]));
        assert!(is(&[user("<command-name>/model</command-name>"), user("<command-name>/absorb</command-name><command-args></command-args>")]));
        // One prompt alone is no reason, and neither is naming the command later.
        assert!(!is(&[user("build me a game")]) && !is(&[user("what does /harvest do"), user("/harvest")]) && !is(&[user("/harvester")]));
    }

    #[test]
    fn only_what_a_person_said_or_what_failed_counts() {
        let t = Talk::new("empty");
        t.says("talking to myself");
        assert!(t.read(0).empty);
        t.calls("a", "run");
        t.result("a", "no", true);
        assert!(!t.read(0).empty);
    }

    #[test]
    fn a_long_one_comes_in_chunks_that_lose_nothing() {
        let t = Talk::new("chunks");
        for i in 0..40 {
            t.user(&format!("question {i}. {}", "q".repeat(300)));
            t.calls(&format!("c{i}"), "run");
            t.result(&format!("c{i}"), &format!("failure {i}."), true);
            t.says(&format!("answer {i}. {}", "a".repeat(300)));
        }
        let (mut all, mut from, mut chunks) = (String::new(), 0, 0);
        loop {
            let d = digest(&t.0, from, u64::MAX, 5000).unwrap();
            assert!(d.text.chars().count() <= 5000 + REPLY && d.from == from);
            assert!(d.text.contains("USER: question") && d.text.trim_start_matches("--- 2026-12-03 ---\n").starts_with("USER"));
            all.push_str(&d.text);
            (from, chunks) = (d.to, chunks + 1);
            if !d.more {
                break;
            }
        }
        assert!(chunks > 4);
        for i in 0..40 {
            for what in ["question", "failure", "answer"] {
                assert_eq!(all.matches(&format!("{what} {i}.")).count(), 1, "{what} {i}");
            }
        }
    }

    #[test]
    fn one_endless_turn_is_split_at_its_failures() {
        let t = Talk::new("endless");
        t.user("go");
        for i in 0..50 {
            t.calls(&format!("c{i}"), "run");
            t.result(&format!("c{i}"), &format!("failure {i}. {}", "x".repeat(400)), true);
        }
        t.says("finished");
        let (mut all, mut from) = (String::new(), 0);
        loop {
            let d = digest(&t.0, from, u64::MAX, 5000).unwrap();
            assert!(d.to > from);
            all.push_str(&d.text);
            from = d.to;
            if !d.more {
                break;
            }
        }
        assert!((0..50).all(|i| all.matches(&format!("failure {i}.")).count() == 1) && all.contains("CLAUDE: finished"));
    }

    /// Sizes and times over every real conversation of this computer (nothing
    /// of them is printed): cargo test measure_digests -- --ignored --nocapture
    #[test]
    #[ignore]
    fn measure_digests() {
        let root = crate::usage::claude_dir().unwrap().join("projects");
        let mut files: Vec<(u64, PathBuf)> = std::fs::read_dir(root)
            .unwrap()
            .flatten()
            .flat_map(|d| std::fs::read_dir(d.path()).into_iter().flatten().flatten())
            .filter(|f| f.path().extension().is_some_and(|e| e == "jsonl"))
            .map(|f| (f.metadata().unwrap().len(), f.path()))
            .collect();
        files.sort_by_key(|f| std::cmp::Reverse(f.0));
        let (mut raw, mut kept, mut chunks) = (0, 0, 0);
        for (n, (size, file)) in files.iter().enumerate() {
            let begun = std::time::Instant::now();
            let (mut from, mut chars, mut parts) = (0, 0, 0);
            loop {
                let d = digest(file, from, u64::MAX, CHUNK).unwrap();
                chars += d.text.chars().count();
                parts += usize::from(!d.text.is_empty());
                from = d.to;
                if !d.more {
                    break;
                }
            }
            if n < 8 {
                println!("{:>7.1} MB -> {:>7} chars ({}:1) in {parts} part(s), {} ms", *size as f64 / 1e6, chars, *size as usize / chars.max(1), begun.elapsed().as_millis());
            }
            (raw, kept, chunks) = (raw + size, kept + chars, chunks + parts);
        }
        println!("all {}: {:.0} MB -> {kept} chars in {chunks} parts", files.len(), raw as f64 / 1e6);
    }
}
