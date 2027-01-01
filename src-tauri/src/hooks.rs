//! Activity feed from Claude Code. Claude is started with an extra settings
//! file whose hooks POST each event (prompt sent, tool started, finished...)
//! to a tiny HTTP listener on 127.0.0.1. Events are forwarded to the UI,
//! which uses them to drive the animations.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::thread;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

/// Events Claude Code can deliver over HTTP. (SessionStart cannot: it only
/// accepts command hooks, so the UI treats "process started" as online.)
const EVENTS: &[&str] = &[
    "SessionStart",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PermissionRequest",
    "Notification",
    "Stop",
    "SubagentStop",
    "PreCompact",
    "SessionEnd",
];

const MAX_BODY: usize = 8 * 1024 * 1024;

pub struct HookServer {
    port: u16,
    token: String,
}

#[derive(Clone, Serialize)]
struct HookEvent {
    session: u32,
    event: String,
    tool: Option<String>,
    detail: Option<String>,
    /// Full path of the file a Write/Edit tool is working on.
    file: Option<String>,
    /// True when that file does not exist yet (it is being created).
    fresh: bool,
    /// Claude's own session file, used for the usage figures.
    transcript: Option<String>,
    /// Claude's id for one tool call, shared by its Pre and Post events.
    id: Option<String>,
    /// What the tool call contains, for the work panel: code written, an
    /// edit, a command or its output. Stays on this machine (UI only).
    work: Option<Value>,
    /// The call started something that keeps running in the background.
    background: bool,
    /// Full path of the file any file tool (Read included) is working on,
    /// for the map's live view.
    path: Option<String>,
    /// Files a search (Grep, Glob) found, at most MAX_HITS.
    hits: Option<Vec<String>>,
}

/// Most search results passed on for the map's live view.
const MAX_HITS: usize = 80;

fn random_token() -> String {
    // Two independently seeded SipHash states: unpredictable enough to stop
    // other local programs from guessing the URL, without an extra crate.
    let a = RandomState::new().build_hasher().finish();
    let b = RandomState::new().build_hasher().finish();
    format!("{a:016x}{b:016x}")
}

pub fn start(app: AppHandle) -> io::Result<HookServer> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    let token = random_token();
    let expected = token.clone();

    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let app = app.clone();
            let expected = expected.clone();
            thread::spawn(move || {
                let _ = handle(stream, &app, &expected);
            });
        }
    });

    Ok(HookServer { port, token })
}

impl HookServer {
    /// Write the per-session settings file passed to `claude --settings`.
    /// `focus` turns on Claude Code's focus view (prompt, summary and reply
    /// only), so tool calls and diffs show in the work panel instead.
    /// The MCP config passed to `claude --mcp-config`: the app's own tools
    /// (shared memory, the other computers' projects and conversations).
    pub fn write_mcp_config(&self, session: u32) -> io::Result<PathBuf> {
        // The session says which conversation a call comes from.
        let url = format!("http://127.0.0.1:{}/mcp/{}/{}", self.port, self.token, session);
        let config = json!({ "mcpServers": { "claude-terminal": { "type": "http", "url": url } } });
        let dir = std::env::temp_dir().join("claude-terminal");
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("mcp-{}-{}.json", std::process::id(), session));
        std::fs::write(&path, serde_json::to_vec_pretty(&config)?)?;
        // It holds the key to these tools: nobody else on this computer reads it.
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        Ok(path)
    }

    pub fn write_settings(&self, session: u32, focus: bool) -> io::Result<PathBuf> {
        let url = format!(
            "http://127.0.0.1:{}/hook/{}/{}",
            self.port, self.token, session
        );
        let mut hooks = serde_json::Map::new();
        for event in EVENTS {
            hooks.insert(
                (*event).to_string(),
                json!([{ "hooks": [{ "type": "http", "url": url, "timeout": 3 }] }]),
            );
        }
        // The app's own MCP tools run without asking (they only read, and
        // write to the shared memory folder), by name. Handing work to
        // another agent is asked about by the app itself (agents.rs).
        let mut settings = json!({ "hooks": hooks, "permissions": permissions() });
        if focus {
            settings["viewMode"] = json!("focus");
        }

        let dir = std::env::temp_dir().join("claude-terminal");
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("hooks-{}-{}.json", std::process::id(), session));
        std::fs::write(&path, serde_json::to_vec_pretty(&settings)?)?;
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600))?;
        Ok(path)
    }
}

fn permissions() -> Value {
    let names: Vec<String> = crate::brain::quiet_tools().into_iter().map(|n| format!("mcp__claude-terminal__{n}")).collect();
    json!({ "allow": names })
}

fn respond(stream: &mut TcpStream, status: &str) -> io::Result<()> {
    // An empty 2xx body means "no decision, carry on" to Claude Code.
    stream.write_all(
        format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes(),
    )?;
    stream.flush()
}

/// What a UserPromptSubmit hook answers to add text to Claude's context.
fn context(note: &str) -> Value {
    json!({ "hookSpecificOutput": { "hookEventName": "UserPromptSubmit", "additionalContext": note } })
}

fn answer(stream: &mut TcpStream, body: &Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(body).unwrap_or_default();
    stream.write_all(
        format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len()).as_bytes(),
    )?;
    stream.write_all(&bytes)?;
    stream.flush()
}

fn handle(mut stream: TcpStream, app: &AppHandle, token: &str) -> io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;

    // Read until the end of the headers.
    let mut data: Vec<u8> = Vec::with_capacity(4096);
    let mut buf = [0u8; 8192];
    let header_end = loop {
        if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if data.len() > 64 * 1024 {
            return respond(&mut stream, "431 Request Header Fields Too Large");
        }
        let n = stream.read(&mut buf)?;
        if n == 0 {
            return Ok(());
        }
        data.extend_from_slice(&buf[..n]);
    };

    let head = String::from_utf8_lossy(&data[..header_end]).into_owned();
    let mut lines = head.split("\r\n");
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    // The MCP server for Claude's sessions: /mcp/<token>/<session id> (brain.rs).
    let mcp = path.strip_prefix("/mcp/").and_then(|p| p.strip_prefix(token)).and_then(|p| if p.is_empty() { Some(None) } else { p.strip_prefix('/')?.parse::<u32>().ok().map(Some) });
    if let Some(pane) = mcp {
        if method != "POST" {
            return respond(&mut stream, "405 Method Not Allowed");
        }
        let length = lines
            .clone()
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
            .and_then(|(_, value)| value.trim().parse::<usize>().ok())
            .unwrap_or(0);
        if length > MAX_BODY {
            return respond(&mut stream, "413 Payload Too Large");
        }
        let mut body = data[header_end..].to_vec();
        while body.len() < length {
            let n = stream.read(&mut buf)?;
            if n == 0 {
                break;
            }
            body.extend_from_slice(&buf[..n]);
        }
        // Tools may take a while (another computer's files): no write deadline.
        stream.set_write_timeout(None)?;
        return match crate::brain::mcp(app, pane, &body) {
            Some(answer) => {
                let bytes = serde_json::to_vec(&answer).unwrap_or_default();
                stream.write_all(
                    format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", bytes.len()).as_bytes(),
                )?;
                stream.write_all(&bytes)?;
                stream.flush()
            }
            None => respond(&mut stream, "202 Accepted"),
        };
    }

    // Expected path: /hook/<token>/<session id>
    let mut segments = path.trim_start_matches('/').split('/');
    let valid = method == "POST" && segments.next() == Some("hook") && segments.next() == Some(token);
    let session = segments.next().and_then(|s| s.parse::<u32>().ok());
    let (true, Some(session)) = (valid, session) else {
        return respond(&mut stream, "403 Forbidden");
    };

    let length = lines
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    if length > MAX_BODY {
        return respond(&mut stream, "413 Payload Too Large");
    }

    let mut body = data[header_end..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut buf)?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&buf[..n]);
    }

    let payload = serde_json::from_slice::<Value>(&body);
    // A new prompt carries along what the user edited by hand since the last.
    // So does word that its chat became a project, and the memory in brief
    // with the first one.
    let note = payload.as_ref().ok().and_then(|p| {
        let notes: Vec<String> = [crate::brief::for_prompt(app, session, p), crate::rehome::note_for(p), crate::edits::note_for(session, p)].into_iter().flatten().collect();
        (!notes.is_empty()).then(|| notes.join("\n\n"))
    });
    match note {
        Some(note) => answer(&mut stream, &context(&note))?,
        // Answer first so Claude is never kept waiting on the UI.
        None => respond(&mut stream, "200 OK")?,
    }

    if let Ok(payload) = payload {
        let event = summarize(session, &payload);
        crate::agents::pane_event(app, session, event.transcript.as_deref());
        #[cfg(debug_assertions)]
        println!(
            "[hook] session {} {} {} {}",
            event.session,
            event.event,
            event.tool.as_deref().unwrap_or("-"),
            event.detail.as_deref().unwrap_or("")
        );
        let _ = app.emit("claude-hook", event);
    }
    Ok(())
}

/// Keep only what the UI shows: event name, tool name, one short line
/// (file, command, pattern...) and, for the work panel, the code or output
/// of the tool call. Prompts stay out of it.
fn summarize(session: u32, payload: &Value) -> HookEvent {
    let text = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).map(str::to_string);
    let event = text(payload, "hook_event_name").unwrap_or_default();
    let tool = text(payload, "tool_name");

    let detail = if event == "Notification" {
        text(payload, "message")
    } else {
        payload.get("tool_input").and_then(|input| {
            [
                "file_path",
                "notebook_path",
                "command",
                "pattern",
                "url",
                "query",
                "description",
                "skill",
                "subagent_type",
            ]
            .iter()
            .find_map(|key| text(input, key))
        })
    };

    let writes = matches!(
        tool.as_deref(),
        Some("Write" | "Edit" | "MultiEdit" | "NotebookEdit")
    );
    let file = payload
        .get("tool_input")
        .filter(|_| writes)
        .and_then(|input| text(input, "file_path").or_else(|| text(input, "notebook_path")));
    let fresh = event == "PreToolUse"
        && file
            .as_deref()
            .map(|f| !std::path::Path::new(f).exists())
            .unwrap_or(false);

    let path = payload
        .get("tool_input")
        .filter(|_| {
            matches!(
                tool.as_deref(),
                Some("Read" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit" | "NotebookRead")
            )
        })
        .and_then(|input| text(input, "file_path").or_else(|| text(input, "notebook_path")));
    let hits = if event == "PostToolUse" && matches!(tool.as_deref(), Some("Grep" | "Glob")) {
        payload
            .get("tool_response")
            .and_then(|r| r.get("filenames"))
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .take(MAX_HITS)
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .filter(|list| !list.is_empty())
    } else {
        None
    };

    let work = work(&event, tool.as_deref(), payload);
    // A command or helper agent started in the background: it goes on
    // after this call returns, until a task notification says it ended.
    let background = event == "PostToolUse"
        && payload
            .get("tool_input")
            .and_then(|i| i.get("run_in_background"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
    // Its own description names it best ("Build the release").
    let detail = if background {
        payload.get("tool_input").and_then(|i| text(i, "description")).or(detail)
    } else {
        detail
    };
    HookEvent {
        session,
        event,
        tool,
        detail: detail.map(|d| shorten(&d, 160)),
        file,
        fresh,
        transcript: text(payload, "transcript_path"),
        id: text(payload, "tool_use_id"),
        work,
        background,
        path,
        hits,
    }
}

/// Largest piece of code or output passed on, per field.
const MAX_WORK: usize = 48 * 1024;
const MAX_OUTPUT: usize = 16 * 1024;

/// The first `max` bytes of `value`, cut on a character boundary.
fn head(value: &str, max: usize) -> (String, bool) {
    if value.len() <= max {
        return (value.to_string(), false);
    }
    let mut cut = max;
    while !value.is_char_boundary(cut) {
        cut -= 1;
    }
    (value[..cut].to_string(), true)
}

/// The last `max` bytes of `value` (the end of a command's output matters most).
fn tail(value: &str, max: usize) -> (String, bool) {
    if value.len() <= max {
        return (value.to_string(), false);
    }
    let mut cut = value.len() - max;
    while !value.is_char_boundary(cut) {
        cut += 1;
    }
    (value[cut..].to_string(), true)
}

fn work(event: &str, tool: Option<&str>, payload: &Value) -> Option<Value> {
    let str_of = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).map(str::to_string);
    match event {
        "PreToolUse" => {
            let input = payload.get("tool_input")?;
            match tool? {
                "Write" => {
                    let (text, clipped) = head(&str_of(input, "content")?, MAX_WORK);
                    Some(json!({ "kind": "write", "text": text, "clipped": clipped }))
                }
                "NotebookEdit" => {
                    let (text, clipped) = head(&str_of(input, "new_source")?, MAX_WORK);
                    Some(json!({ "kind": "write", "text": text, "clipped": clipped }))
                }
                "Edit" | "MultiEdit" => {
                    let list: Vec<Value> = match input.get("edits").and_then(Value::as_array) {
                        Some(edits) => edits.clone(),
                        None => vec![input.clone()],
                    };
                    let mut budget = MAX_WORK;
                    let mut clipped = false;
                    let mut edits = Vec::new();
                    for edit in &list {
                        let (old, a) = head(&str_of(edit, "old_string").unwrap_or_default(), budget / 2);
                        let (new, b) = head(&str_of(edit, "new_string").unwrap_or_default(), budget / 2);
                        budget = budget.saturating_sub(old.len() + new.len());
                        clipped |= a || b;
                        edits.push(json!({ "old": old, "new": new }));
                        if budget < 256 {
                            clipped |= edits.len() < list.len();
                            break;
                        }
                    }
                    Some(json!({ "kind": "edit", "edits": edits, "clipped": clipped }))
                }
                "Bash" | "PowerShell" => {
                    let (text, _) = head(&str_of(input, "command")?, MAX_OUTPUT);
                    Some(json!({ "kind": "bash", "text": text }))
                }
                "TodoWrite" => {
                    let items: Vec<Value> = input
                        .get("todos")?
                        .as_array()?
                        .iter()
                        .map(|t| {
                            json!({
                                "text": str_of(t, "content").unwrap_or_default(),
                                "status": str_of(t, "status").unwrap_or_default(),
                            })
                        })
                        .collect();
                    Some(json!({ "kind": "todos", "items": items }))
                }
                _ => None,
            }
        }
        "PostToolUse" | "PostToolUseFailure" => {
            let response = payload.get("tool_response");
            let output = match response {
                Some(Value::String(s)) => s.clone(),
                Some(r) if r.get("stdout").is_some() || r.get("stderr").is_some() => {
                    let out = str_of(r, "stdout").unwrap_or_default();
                    let err = str_of(r, "stderr").unwrap_or_default();
                    match (out.trim().is_empty(), err.trim().is_empty()) {
                        (_, true) => out,
                        (true, false) => err,
                        (false, false) => format!("{out}\n{err}"),
                    }
                }
                _ => str_of(payload, "error").unwrap_or_default(),
            };
            // Only commands and failures have output worth showing; a Read
            // returns the whole file, which the viewer already covers.
            let shell = matches!(tool, Some("Bash" | "PowerShell"));
            if output.trim().is_empty() || !(shell || event == "PostToolUseFailure") {
                return None;
            }
            let (text, clipped) = tail(output.trim_end(), MAX_OUTPUT);
            Some(json!({ "kind": "output", "text": text, "clipped": clipped }))
        }
        _ => None,
    }
}

fn shorten(value: &str, max: usize) -> String {
    let line = value.lines().next().unwrap_or("").trim();
    if line.chars().count() <= max {
        line.to_string()
    } else {
        let cut: String = line.chars().take(max).collect();
        format!("{cut}...")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_payloads() {
        let pre = json!({"tool_input": {"command": "npm test"}});
        assert_eq!(work("PreToolUse", Some("Bash"), &pre).unwrap()["text"], "npm test");
        let post = json!({"tool_response": {"stdout": "ok", "stderr": ""}});
        assert_eq!(work("PostToolUse", Some("Bash"), &post).unwrap()["text"], "ok");
        assert!(work("PostToolUse", Some("Read"), &post).is_none());
        let edit = json!({"tool_input": {"old_string": "a", "new_string": "b"}});
        assert_eq!(work("PreToolUse", Some("Edit"), &edit).unwrap()["edits"][0]["new"], "b");
        let (t, clipped) = tail("héllo", 4);
        assert!(clipped && t == "llo");
    }
}
