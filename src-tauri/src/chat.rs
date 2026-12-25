//! The chat view: what Claude and you said, the tools it used and their
//! results, read from the conversation file Claude Code writes as it works.
//! The UI asks for whatever was added since its last read (by byte offset).

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};

use serde::Serialize;
use serde_json::{json, Value};

use crate::sessions::user_entry;

/// Longest text passed on per field (code written, a command's output...).
const MAX_FIELD: usize = 48 * 1024;
const MAX_RESULT: usize = 12 * 1024;
/// A first read of a long conversation starts this far from the end.
const MAX_FIRST_READ: u64 = 6 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatEntry {
    /// "user", "text", "thought", "tool", "result" or "note".
    kind: &'static str,
    /// Entry id, so nothing is shown twice.
    uuid: String,
    time: String,
    text: String,
    /// Tool name, for "tool".
    name: String,
    /// Tool call id, linking a "tool" to its "result".
    tool_id: String,
    /// Tool input, long strings cut down, for "tool".
    input: Value,
    /// For "result": the tool failed.
    error: bool,
    /// For the result of an edit: where it landed, as hunks with line numbers.
    #[serde(skip_serializing_if = "Value::is_null")]
    detail: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatChunk {
    entries: Vec<ChatEntry>,
    /// Where the next read starts.
    offset: u64,
    /// The first read skipped the start of a very long conversation.
    skipped: bool,
    /// Where the first line read starts: older lines lie before it.
    start: u64,
}

fn cut(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… (cut short)", &text[..end])
}

/// The input of a tool call with long strings shortened.
fn trim(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(cut(s, MAX_FIELD)),
        Value::Array(items) => Value::Array(items.iter().take(200).map(trim).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), trim(v))).collect()),
        other => other.clone(),
    }
}

fn result_text(block: &Value) -> String {
    match block.get("content") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| match p.get("type").and_then(Value::as_str) {
                Some("text") => p.get("text").and_then(Value::as_str).map(str::to_string),
                Some("image") => Some("[image]".to_string()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn entry(kind: &'static str, uuid: String, time: &str) -> ChatEntry {
    ChatEntry {
        kind,
        uuid,
        time: time.to_string(),
        text: String::new(),
        name: String::new(),
        tool_id: String::new(),
        input: Value::Null,
        error: false,
        detail: Value::Null,
    }
}

/// Most lines of one change passed on, and the longest of them (characters).
const MAX_PATCH_LINES: usize = 600;
const MAX_PATCH_WIDTH: usize = 400;

/// The hunks Claude Code recorded for an edit.
fn patch(v: &Value) -> Value {
    let Some(Value::Array(hunks)) = v.pointer("/toolUseResult/structuredPatch") else { return Value::Null };
    let mut left = MAX_PATCH_LINES;
    let mut out = Vec::new();
    for hunk in hunks {
        let Some(lines) = hunk.get("lines").and_then(Value::as_array) else { continue };
        let lines: Vec<String> = lines
            .iter()
            .take(left)
            .filter_map(Value::as_str)
            .map(|line| line.chars().take(MAX_PATCH_WIDTH).collect())
            .collect();
        if lines.is_empty() {
            break;
        }
        left -= lines.len();
        out.push(json!({ "old": hunk.get("oldStart"), "new": hunk.get("newStart"), "lines": lines }));
    }
    if out.is_empty() { Value::Null } else { Value::Array(out) }
}

/// A message typed while Claude was still working: Claude Code keeps it as
/// an attachment line ("queued_command"), not as a user entry.
fn queued_line(line: &str, agent: bool, out: &mut Vec<ChatEntry>) {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return };
    if !agent && v.get("isSidechain").and_then(Value::as_bool).unwrap_or(false) {
        return;
    }
    let Some(att) = v.get("attachment") else { return };
    if att.get("type").and_then(Value::as_str) != Some("queued_command") {
        return;
    }
    if att.get("commandMode").and_then(Value::as_str).is_some_and(|m| m != "prompt") {
        return;
    }
    let text = match att.get("prompt") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("
"),
        _ => return,
    };
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    let uuid = v.get("uuid").and_then(Value::as_str).unwrap_or("").to_string();
    let time = v.get("timestamp").and_then(Value::as_str).unwrap_or("");
    let mut e = entry("user", uuid, time);
    e.text = cut(text, MAX_FIELD);
    out.push(e);
}

/// `agent`: the file is a sub-agent's own, where every line is a sidechain one.
fn parse_line(line: &str, agent: bool, out: &mut Vec<ChatEntry>) {
    if line.contains("\"queued_command\"") && line.contains("\"type\":\"attachment\"") {
        queued_line(line, agent, out);
        return;
    }
    let is_user = line.contains("\"type\":\"user\"");
    if !is_user && !line.contains("\"type\":\"assistant\"") {
        return;
    }
    let Ok(v) = serde_json::from_str::<Value>(line) else { return };
    if !agent && v.get("isSidechain").and_then(Value::as_bool).unwrap_or(false) {
        return;
    }
    let uuid = v.get("uuid").and_then(Value::as_str).unwrap_or("").to_string();
    let time = v.get("timestamp").and_then(Value::as_str).unwrap_or("");
    let content = v.pointer("/message/content");

    if is_user {
        // Tool results come back as user entries.
        if let Some(Value::Array(blocks)) = content {
            let mut any = false;
            for (i, block) in blocks.iter().enumerate() {
                if block.get("type").and_then(Value::as_str) != Some("tool_result") {
                    continue;
                }
                any = true;
                let mut e = entry("result", format!("{uuid}:{i}"), time);
                e.tool_id = block.get("tool_use_id").and_then(Value::as_str).unwrap_or("").to_string();
                e.error = block.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                e.text = cut(&result_text(block), MAX_RESULT);
                e.detail = patch(&v);
                out.push(e);
            }
            if any {
                return;
            }
        }
        if let Some((role, text)) = user_entry(&v) {
            let mut e = entry(if role == "user" { "user" } else { "note" }, uuid, time);
            e.text = text;
            out.push(e);
        }
        return;
    }

    let Some(Value::Array(blocks)) = content else { return };
    for (i, block) in blocks.iter().enumerate() {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                let text = block.get("text").and_then(Value::as_str).unwrap_or("").trim();
                if text.is_empty() {
                    continue;
                }
                let mut e = entry("text", format!("{uuid}:{i}"), time);
                e.text = cut(text, MAX_FIELD);
                out.push(e);
            }
            // Often empty: Claude Code does not always keep the words.
            Some("thinking") => {
                let mut e = entry("thought", format!("{uuid}:{i}"), time);
                e.text = cut(block.get("thinking").and_then(Value::as_str).unwrap_or("").trim(), MAX_FIELD);
                out.push(e);
            }
            Some("tool_use") => {
                let mut e = entry("tool", format!("{uuid}:{i}"), time);
                e.name = block.get("name").and_then(Value::as_str).unwrap_or("tool").to_string();
                e.tool_id = block.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                e.input = trim(block.get("input").unwrap_or(&json!({})));
                out.push(e);
            }
            _ => {}
        }
    }
}

/// Everything added to a conversation file since `offset`. Only whole lines
/// are read; a line still being written is picked up next time.
#[tauri::command(async)]
pub fn chat_since(path: String, offset: u64, agent: Option<bool>) -> Result<ChatChunk, String> {
    let mut file = File::open(&path).map_err(|e| format!("Cannot open the conversation: {e}"))?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    if offset >= len {
        return Ok(ChatChunk { entries: Vec::new(), offset: offset.min(len), skipped: false, start: offset.min(len) });
    }
    let mut start = offset;
    let mut skipped = false;
    if offset == 0 && len > MAX_FIRST_READ {
        start = len - MAX_FIRST_READ;
        skipped = true;
    }
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut bytes = Vec::with_capacity((len - start) as usize);
    file.take(len - start).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    // Skip a partial first line after jumping ahead.
    let mut from = 0;
    if skipped {
        from = bytes.iter().position(|&b| b == b'\n').map(|p| p + 1).unwrap_or(bytes.len());
    }
    let end = bytes.iter().rposition(|&b| b == b'\n').map(|p| p + 1).unwrap_or(0);
    if end <= from {
        return Ok(ChatChunk { entries: Vec::new(), offset: start + from as u64, skipped, start: start + from as u64 });
    }
    let text = String::from_utf8_lossy(&bytes[from..end]);
    let mut entries = Vec::new();
    for line in text.lines() {
        parse_line(line, agent == Some(true), &mut entries);
    }
    Ok(ChatChunk { entries, offset: start + end as u64, skipped, start: start + from as u64 })
}

/// How much of the file one "older messages" step reads.
const OLDER_READ: u64 = 2 * 1024 * 1024;

/// The lines just before `before` (a line start), about OLDER_READ bytes of
/// them, for showing older messages a piece at a time. `start` says where
/// they begin; 0 means the conversation's start is reached.
#[tauri::command(async)]
pub fn chat_before(path: String, before: u64, agent: Option<bool>) -> Result<ChatChunk, String> {
    let mut file = File::open(&path).map_err(|e| format!("Cannot open the conversation: {e}"))?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let before = before.min(len);
    let start = before.saturating_sub(OLDER_READ);
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut bytes = Vec::with_capacity((before - start) as usize);
    file.take(before - start).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    // Unless at the file's start, the first line is cut: it is read next time.
    let from = if start == 0 {
        0
    } else {
        bytes.iter().position(|&b| b == b'\n').map(|p| p + 1).unwrap_or(bytes.len())
    };
    let first = start + from as u64;
    let mut entries = Vec::new();
    if from < bytes.len() {
        for line in String::from_utf8_lossy(&bytes[from..]).lines() {
            parse_line(line, agent == Some(true), &mut entries);
        }
    }
    Ok(ChatChunk { entries, offset: before, skipped: first > 0, start: first })
}

#[cfg(test)]
mod tests {
    use super::parse_line;

    /// Reading older pieces back to the start gives every line once, in order.
    #[test]
    fn older_pieces_cover_the_file() {
        let path = std::env::temp_dir().join(format!("ct-chat-older-{}.jsonl", std::process::id()));
        let mut text = String::new();
        let pad = "x".repeat(3000);
        for i in 0..3000 {
            text.push_str(&format!(
                "{{\"type\":\"assistant\",\"uuid\":\"u{i}\",\"message\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{i} {pad}\"}}]}}}}
"
            ));
        }
        std::fs::write(&path, &text).unwrap();
        let p = path.to_string_lossy().to_string();
        let first = super::chat_since(p.clone(), 0, None).unwrap();
        assert!(first.skipped);
        let mut seen: Vec<String> = first.entries.iter().map(|e| e.uuid.clone()).collect();
        let mut before = first.start;
        while before > 0 {
            let chunk = super::chat_before(p.clone(), before, None).unwrap();
            assert!(chunk.start < before);
            let mut older: Vec<String> = chunk.entries.iter().map(|e| e.uuid.clone()).collect();
            older.append(&mut seen);
            seen = older;
            before = chunk.start;
        }
        std::fs::remove_file(&path).ok();
        let want: Vec<String> = (0..3000).map(|i| format!("u{i}:0")).collect();
        assert_eq!(seen, want);
    }

    #[test]
    fn lines() {
        let mut out = Vec::new();
        parse_line(r#"{"type":"user","uuid":"u1","timestamp":"t","message":{"content":"fix it"}}"#, false, &mut out);
        parse_line(
            r#"{"type":"assistant","uuid":"a1","timestamp":"t","message":{"content":[{"type":"text","text":"Sure."},{"type":"tool_use","id":"x","name":"Bash","input":{"command":"ls"}}]}}"#,
            false,
            &mut out,
        );
        parse_line(
            r#"{"type":"user","uuid":"u2","timestamp":"t","message":{"content":[{"type":"tool_result","tool_use_id":"x","content":"a.txt"}]}}"#,
            false,
            &mut out,
        );
        let kinds: Vec<_> = out.iter().map(|e| e.kind).collect();
        assert_eq!(kinds, ["user", "text", "tool", "result"]);
        parse_line(
            r#"{"type":"attachment","uuid":"q1","timestamp":"t","attachment":{"type":"queued_command","prompt":"and this too","commandMode":"prompt"}}"#,
            false,
            &mut out,
        );
        assert_eq!(out.last().map(|e| (e.kind, e.text.as_str())), Some(("user", "and this too")));
        assert_eq!(out[3].tool_id, "x");
        assert_eq!(out[3].text, "a.txt");
    }

    /// Thoughts are kept, and an edit's answer says where it landed.
    #[test]
    fn thoughts_and_patches() {
        let mut out = Vec::new();
        parse_line(
            r#"{"type":"assistant","uuid":"a1","timestamp":"t","message":{"content":[{"type":"thinking","thinking":" look first "}]}}"#,
            false,
            &mut out,
        );
        parse_line(
            r#"{"type":"user","uuid":"u1","timestamp":"t","message":{"content":[{"type":"tool_result","tool_use_id":"x","content":"ok"}]},"toolUseResult":{"structuredPatch":[{"oldStart":4,"newStart":4,"oldLines":1,"newLines":1,"lines":["-a","+b"]}]}}"#,
            false,
            &mut out,
        );
        assert_eq!((out[0].kind, out[0].text.as_str()), ("thought", "look first"));
        assert_eq!(out[1].detail[0]["new"], 4);
        assert_eq!(out[1].detail[0]["lines"][1], "+b");
    }

    /// A sub-agent's file is all sidechain lines: shown only when asked for.
    #[test]
    fn sidechain_lines() {
        let lines = [
            r#"{"isSidechain":true,"type":"user","uuid":"u1","timestamp":"t","message":{"content":"look"}}"#,
            r#"{"isSidechain":true,"type":"assistant","uuid":"a1","timestamp":"t","message":{"content":[{"type":"text","text":"Found."}]}}"#,
            r#"{"isSidechain":true,"type":"attachment","uuid":"q1","timestamp":"t","attachment":{"type":"queued_command","prompt":"more"}}"#,
        ];
        let path = std::env::temp_dir().join(format!("ct-chat-agent-{}.jsonl", std::process::id()));
        std::fs::write(&path, lines.join("\n") + "\n").unwrap();
        let p = path.to_string_lossy().to_string();
        let end = std::fs::metadata(&path).unwrap().len();
        assert!(super::chat_since(p.clone(), 0, None).unwrap().entries.is_empty());
        assert!(super::chat_since(p.clone(), 0, Some(false)).unwrap().entries.is_empty());
        assert_eq!(super::chat_since(p.clone(), 0, Some(true)).unwrap().entries.len(), 3);
        assert!(super::chat_before(p.clone(), end, None).unwrap().entries.is_empty());
        assert_eq!(super::chat_before(p, end, Some(true)).unwrap().entries.len(), 3);
        std::fs::remove_file(&path).ok();
    }
}

// ---- what Claude looked at ------------------------------------------------------

/// An image Claude saw: one a tool returned (a screenshot, an image file it
/// read) or one you pasted into your prompt.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisionItem {
    uuid: String,
    /// "tool" or "pasted".
    kind: &'static str,
    /// The tool call it came from, for "tool".
    tool_id: String,
    time: String,
    /// `data:` URL of the image.
    data: String,
}

/// A tool call, so an image can be labelled with the tool that made it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisionCall {
    id: String,
    name: String,
    target: String,
}

#[derive(Serialize)]
pub struct VisionChunk {
    items: Vec<VisionItem>,
    calls: Vec<VisionCall>,
    offset: u64,
}

/// Biggest image passed on (base64 characters).
const MAX_IMAGE_B64: usize = 6 * 1024 * 1024;
const MAX_VISION_FIRST_READ: u64 = 24 * 1024 * 1024;

fn image_url(block: &Value) -> Option<String> {
    let source = block.get("source")?;
    if source.get("type").and_then(Value::as_str) != Some("base64") {
        return None;
    }
    let data = source.get("data").and_then(Value::as_str)?;
    if data.len() > MAX_IMAGE_B64 {
        return None;
    }
    let media = source.get("media_type").and_then(Value::as_str).unwrap_or("image/png");
    Some(format!("data:{media};base64,{data}"))
}

fn vision_line(line: &str, items: &mut Vec<VisionItem>, calls: &mut Vec<VisionCall>) {
    let is_user = line.contains("\"type\":\"user\"");
    let is_assistant = !is_user && line.contains("\"type\":\"assistant\"");
    if !is_user && !is_assistant {
        return;
    }
    // Only lines with images or tool calls are worth parsing.
    if is_user && !line.contains("\"image\"") {
        return;
    }
    if is_assistant && !line.contains("\"tool_use\"") {
        return;
    }
    let Ok(v) = serde_json::from_str::<Value>(line) else { return };
    if v.get("isSidechain").and_then(Value::as_bool).unwrap_or(false) {
        return;
    }
    let uuid = v.get("uuid").and_then(Value::as_str).unwrap_or("").to_string();
    let time = v.get("timestamp").and_then(Value::as_str).unwrap_or("").to_string();
    let Some(Value::Array(blocks)) = v.pointer("/message/content") else { return };
    for (i, block) in blocks.iter().enumerate() {
        match block.get("type").and_then(Value::as_str) {
            Some("tool_use") => {
                let input = block.get("input");
                let target = ["file_path", "url", "path", "action", "description", "query"]
                    .iter()
                    .find_map(|k| input?.get(*k)?.as_str())
                    .unwrap_or("")
                    .chars()
                    .take(200)
                    .collect();
                calls.push(VisionCall {
                    id: block.get("id").and_then(Value::as_str).unwrap_or("").to_string(),
                    name: block.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
                    target,
                });
            }
            Some("tool_result") => {
                let tool_id = block.get("tool_use_id").and_then(Value::as_str).unwrap_or("").to_string();
                if let Some(Value::Array(parts)) = block.get("content") {
                    for (j, part) in parts.iter().enumerate() {
                        if part.get("type").and_then(Value::as_str) != Some("image") {
                            continue;
                        }
                        if let Some(data) = image_url(part) {
                            items.push(VisionItem {
                                uuid: format!("{uuid}:{i}:{j}"),
                                kind: "tool",
                                tool_id: tool_id.clone(),
                                time: time.clone(),
                                data,
                            });
                        }
                    }
                }
            }
            Some("image") if is_user => {
                if let Some(data) = image_url(block) {
                    items.push(VisionItem {
                        uuid: format!("{uuid}:{i}"),
                        kind: "pasted",
                        tool_id: String::new(),
                        time: time.clone(),
                        data,
                    });
                }
            }
            _ => {}
        }
    }
}

/// Images Claude saw since byte `offset` of a conversation file.
#[tauri::command(async)]
pub fn vision_since(path: String, offset: u64) -> Result<VisionChunk, String> {
    let mut file = File::open(&path).map_err(|e| format!("Cannot open the conversation: {e}"))?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    if offset >= len {
        return Ok(VisionChunk { items: Vec::new(), calls: Vec::new(), offset: offset.min(len) });
    }
    let start = if offset == 0 && len > MAX_VISION_FIRST_READ { len - MAX_VISION_FIRST_READ } else { offset };
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut bytes = Vec::with_capacity((len - start) as usize);
    file.take(len - start).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    let from = if start != offset {
        bytes.iter().position(|&b| b == b'\n').map(|p| p + 1).unwrap_or(bytes.len())
    } else {
        0
    };
    let end = bytes.iter().rposition(|&b| b == b'\n').map(|p| p + 1).unwrap_or(0);
    let mut items = Vec::new();
    let mut calls = Vec::new();
    if end > from {
        let text = String::from_utf8_lossy(&bytes[from..end]);
        for line in text.lines() {
            vision_line(line, &mut items, &mut calls);
        }
    }
    Ok(VisionChunk { items, calls, offset: start + end.max(from) as u64 })
}
