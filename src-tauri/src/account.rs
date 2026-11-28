//! Account and context details for the operator panel:
//! - plan usage limits (5-hour and weekly), read from the same endpoint
//!   Claude Code's /usage uses, with the login Claude Code already stored;
//! - what sits in the context besides the conversation: memory files
//!   (CLAUDE.md) and MCP servers.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

fn claude_dir() -> Option<PathBuf> {
    std::env::var_os("CLAUDE_CONFIG_DIR").map(PathBuf::from).or_else(|| {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(|home| PathBuf::from(home).join(".claude"))
    })
}

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

// ---- plan usage limits --------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    /// "5-hour limit", "Weekly · all models", "Weekly · Fable"...
    label: String,
    /// Percent used, 0-100.
    used: f64,
    /// ISO time the window resets, when known.
    resets_at: Option<String>,
    /// Close to running out.
    warn: bool,
}

#[derive(Serialize)]
pub struct PlanUsage {
    /// "max", "pro"... as Claude Code recorded it.
    plan: Option<String>,
    limits: Vec<Limit>,
}

#[tauri::command]
pub async fn plan_usage() -> Result<PlanUsage, String> {
    let path = claude_dir().ok_or("No home folder")?.join(".credentials.json");
    let text = fs::read_to_string(&path).map_err(|_| "Not signed in to Claude Code".to_string())?;
    let creds: Value = serde_json::from_str(&text).map_err(|e| format!("Bad credentials file: {e}"))?;
    let oauth = creds.get("claudeAiOauth").ok_or("Not signed in with a Claude plan")?;
    let token = oauth
        .get("accessToken")
        .and_then(Value::as_str)
        .ok_or("Not signed in with a Claude plan")?;
    let plan = oauth.get("subscriptionType").and_then(Value::as_str).map(str::to_string);

    let response = reqwest::Client::new()
        .get("https://api.anthropic.com/api/oauth/usage")
        .bearer_auth(token)
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("User-Agent", "claude-terminal")
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Could not reach Anthropic: {e}"))?;
    if response.status().as_u16() == 401 {
        return Err("Login expired. Run any prompt in Claude Code to refresh it.".into());
    }
    if !response.status().is_success() {
        return Err(format!("Usage limits unavailable ({})", response.status()));
    }
    let body: Value = response.json().await.map_err(|e| format!("Bad answer: {e}"))?;

    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
    let mut limits = Vec::new();
    // Newer answers list the limits the way the Claude apps show them.
    for item in body.get("limits").and_then(Value::as_array).into_iter().flatten() {
        let Some(used) = item.get("percent").and_then(Value::as_f64) else {
            continue;
        };
        let scoped = item
            .pointer("/scope/model/display_name")
            .and_then(Value::as_str)
            .or_else(|| item.pointer("/scope/surface/display_name").and_then(Value::as_str));
        let label = match (item.get("kind").and_then(Value::as_str).unwrap_or(""), scoped) {
            ("session", _) => "5-hour limit".to_string(),
            ("weekly_all", _) => "Weekly · all models".to_string(),
            (_, Some(name)) => format!("Weekly · {name}"),
            (kind, None) => kind.replace('_', " "),
        };
        limits.push(Limit {
            label,
            used,
            resets_at: text(item, "resets_at"),
            warn: text(item, "severity").is_some_and(|s| s != "normal"),
        });
    }
    // Older answers: one object per window.
    if limits.is_empty() {
        for (key, label) in [
            ("five_hour", "5-hour limit"),
            ("seven_day", "Weekly · all models"),
            ("seven_day_opus", "Weekly · Opus"),
            ("seven_day_sonnet", "Weekly · Sonnet"),
        ] {
            let Some(window) = body.get(key) else { continue };
            let Some(used) = window.get("utilization").and_then(Value::as_f64) else {
                continue;
            };
            limits.push(Limit {
                label: label.to_string(),
                used,
                resets_at: text(window, "resets_at"),
                warn: used >= 80.0,
            });
        }
    }
    Ok(PlanUsage { plan, limits })
}

// ---- context contents -----------------------------------------------------------

#[derive(Serialize)]
pub struct MemoryFile {
    path: String,
    bytes: u64,
}

#[derive(Serialize)]
pub struct McpServer {
    name: String,
    /// "user", "project" or "local".
    scope: &'static str,
}

#[derive(Serialize)]
pub struct ContextInfo {
    memory: Vec<MemoryFile>,
    mcp: Vec<McpServer>,
}

fn memory_file(path: PathBuf, out: &mut Vec<MemoryFile>) {
    if let Ok(meta) = fs::metadata(&path) {
        if meta.is_file() {
            out.push(MemoryFile {
                path: path.to_string_lossy().into_owned(),
                bytes: meta.len(),
            });
        }
    }
}

fn norm(path: &str) -> String {
    path.replace('\\', "/").trim_end_matches('/').to_lowercase()
}

fn servers(value: Option<&Value>, scope: &'static str, out: &mut Vec<McpServer>) {
    if let Some(map) = value.and_then(Value::as_object) {
        for name in map.keys() {
            if !out.iter().any(|s| &s.name == name) {
                out.push(McpServer { name: name.clone(), scope });
            }
        }
    }
}

/// Memory files Claude Code loads for `cwd`, and the MCP servers set up for it.
#[tauri::command(async)]
pub fn context_info(cwd: String) -> ContextInfo {
    let mut memory = Vec::new();
    if let Some(dir) = claude_dir() {
        memory_file(dir.join("CLAUDE.md"), &mut memory);
    }
    // The project folder and every folder above it.
    let mut folders: Vec<&Path> = Path::new(&cwd).ancestors().collect();
    folders.reverse();
    for folder in folders {
        memory_file(folder.join("CLAUDE.md"), &mut memory);
        memory_file(folder.join("CLAUDE.local.md"), &mut memory);
        memory_file(folder.join(".claude").join("CLAUDE.md"), &mut memory);
    }

    let mut mcp = Vec::new();
    let config: Option<Value> = home()
        .and_then(|h| fs::read_to_string(h.join(".claude.json")).ok())
        .and_then(|t| serde_json::from_str(&t).ok());
    if let Some(config) = &config {
        if let Some(projects) = config.get("projects").and_then(Value::as_object) {
            let want = norm(&cwd);
            if let Some((_, project)) = projects.iter().find(|(k, _)| norm(k) == want) {
                servers(project.get("mcpServers"), "local", &mut mcp);
            }
        }
        servers(config.get("mcpServers"), "user", &mut mcp);
    }
    let project: Option<Value> = fs::read_to_string(Path::new(&cwd).join(".mcp.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok());
    servers(project.as_ref().and_then(|p| p.get("mcpServers")), "project", &mut mcp);

    ContextInfo { memory, mcp }
}
