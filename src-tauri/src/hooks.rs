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
}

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
    pub fn write_settings(&self, session: u32) -> io::Result<PathBuf> {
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
        let settings = json!({ "hooks": hooks });

        let dir = std::env::temp_dir().join("claude-terminal");
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("hooks-{}-{}.json", std::process::id(), session));
        std::fs::write(&path, serde_json::to_vec_pretty(&settings)?)?;
        Ok(path)
    }
}

fn respond(stream: &mut TcpStream, status: &str) -> io::Result<()> {
    // An empty 2xx body means "no decision, carry on" to Claude Code.
    stream.write_all(
        format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes(),
    )?;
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

    // Answer first so Claude is never kept waiting on the UI.
    respond(&mut stream, "200 OK")?;

    if let Ok(payload) = serde_json::from_slice::<Value>(&body) {
        let event = summarize(session, &payload);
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

/// Keep only what the UI shows: event name, tool name and one short line
/// (file, command, pattern...). File contents and prompts stay out of it.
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

    HookEvent {
        session,
        event,
        tool,
        detail: detail.map(|d| shorten(&d, 160)),
        file,
        fresh,
        transcript: text(payload, "transcript_path"),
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
