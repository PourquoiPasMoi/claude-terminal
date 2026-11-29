//! Account and context details for the operator panel:
//! - plan usage limits (5-hour and weekly), read from the same endpoint
//!   Claude Code's /usage uses, with the login Claude Code already stored;
//! - what sits in the context besides the conversation: memory files
//!   (CLAUDE.md) and MCP servers.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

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

#[derive(Serialize, Clone)]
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

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PlanUsage {
    /// "max", "pro"... as Claude Code recorded it.
    plan: Option<String>,
    limits: Vec<Limit>,
    /// When these figures were read from Anthropic, ms since the epoch.
    fetched_at: u64,
    /// The last read failed, so these are older figures.
    stale: bool,
    /// Why they are old, and when the next try is.
    note: Option<String>,
}

/// The usage endpoint answers "429 Too Many Requests" when asked too often.
/// Every caller shares one cached answer, Anthropic is asked at most every
/// 45 seconds, and after a refusal the app waits (as long as Anthropic says,
/// or longer each time) and keeps showing the last figures meanwhile.
#[derive(Default)]
struct PlanCache {
    last: Option<(Instant, PlanUsage)>,
    retry_at: Option<Instant>,
    failures: u32,
    error: Option<String>,
}

const MIN_AGE: Duration = Duration::from_secs(45);

fn cache() -> &'static Mutex<PlanCache> {
    static CACHE: OnceLock<Mutex<PlanCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(PlanCache::default()))
}

fn wait_text(until: Instant) -> String {
    let secs = until.saturating_duration_since(Instant::now()).as_secs();
    if secs < 90 {
        format!("{secs}s")
    } else {
        format!("{} min", secs.div_ceil(60))
    }
}

/// The last good figures marked as old, or the error when there are none.
fn fallback(cache: &PlanCache, why: &str) -> Result<PlanUsage, String> {
    let next = cache.retry_at.map(wait_text).unwrap_or_else(|| "a moment".into());
    match &cache.last {
        Some((_, usage)) => {
            let mut usage = usage.clone();
            usage.stale = true;
            usage.note = Some(format!("{why}. Showing the last figures, trying again in {next}."));
            Ok(usage)
        }
        None => Err(format!("{why}. Trying again in {next}.")),
    }
}

#[tauri::command]
pub async fn plan_usage() -> Result<PlanUsage, String> {
    {
        let cache = cache().lock().map_err(|_| "busy")?;
        if let Some((at, usage)) = &cache.last {
            if at.elapsed() < MIN_AGE && cache.error.is_none() {
                return Ok(usage.clone());
            }
        }
        if let Some(retry) = cache.retry_at {
            if Instant::now() < retry {
                let why = cache.error.clone().unwrap_or_else(|| "Anthropic asked to wait".into());
                return fallback(&cache, &why);
            }
        }
    }
    let result = fetch_plan().await;
    let mut cache = cache().lock().map_err(|_| "busy")?;
    match result {
        Ok(usage) => {
            cache.failures = 0;
            cache.retry_at = None;
            cache.error = None;
            cache.last = Some((Instant::now(), usage.clone()));
            Ok(usage)
        }
        Err(Fetch::Final(message)) => {
            cache.error = None;
            Err(message)
        }
        Err(Fetch::Retry { why, after }) => {
            // 1, 2, 4, 8 minutes... up to 15, or what Anthropic asked for.
            let backoff = Duration::from_secs(60 * 2u64.pow(cache.failures.min(4))).min(Duration::from_secs(900));
            cache.failures += 1;
            cache.retry_at = Some(Instant::now() + after.unwrap_or_default().max(backoff));
            cache.error = Some(why.clone());
            fallback(&cache, &why)
        }
    }
}

/// On macOS, Claude Code stores its login in the Keychain instead of a file.
fn keychain_credentials() -> Option<String> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let out = std::process::Command::new("security")
        .args(["find-generic-password", "-s", "Claude Code-credentials", "-w"])
        .output()
        .ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

enum Fetch {
    /// Worth trying again later (rate limited, offline, server trouble).
    Retry { why: String, after: Option<Duration> },
    /// Won't fix itself by waiting (not signed in...).
    Final(String),
}

async fn fetch_plan() -> Result<PlanUsage, Fetch> {
    let final_err = |e: String| Fetch::Final(e);
    let path = claude_dir().ok_or_else(|| final_err("No home folder".into()))?.join(".credentials.json");
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(_) => keychain_credentials().ok_or_else(|| final_err("Not signed in to Claude Code".into()))?,
    };
    let creds: Value = serde_json::from_str(&text).map_err(|e| final_err(format!("Bad credentials file: {e}")))?;
    let oauth = creds.get("claudeAiOauth").ok_or_else(|| final_err("Not signed in with a Claude plan".into()))?;
    let token = oauth
        .get("accessToken")
        .and_then(Value::as_str)
        .ok_or_else(|| final_err("Not signed in with a Claude plan".into()))?;
    let plan = oauth.get("subscriptionType").and_then(Value::as_str).map(str::to_string);

    let response = reqwest::Client::new()
        .get("https://api.anthropic.com/api/oauth/usage")
        .bearer_auth(token)
        .header("anthropic-beta", "oauth-2025-04-20")
        .header("User-Agent", "claude-terminal")
        .timeout(std::time::Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| Fetch::Retry { why: "Could not reach Anthropic".into(), after: None })?;
    let status = response.status().as_u16();
    if status == 401 {
        // Claude Code refreshes the login on its next request; try again soon.
        return Err(Fetch::Retry {
            why: "Login expired (Claude Code refreshes it on its next prompt)".into(),
            after: Some(Duration::from_secs(60)),
        });
    }
    if status == 429 {
        let after = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
            .map(Duration::from_secs);
        return Err(Fetch::Retry { why: "Anthropic is limiting how often usage can be read".into(), after });
    }
    if !response.status().is_success() {
        return Err(Fetch::Retry { why: format!("Usage limits unavailable ({status})"), after: None });
    }
    let body: Value = response
        .json()
        .await
        .map_err(|_| Fetch::Retry { why: "Unexpected answer from Anthropic".into(), after: None })?;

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
    let fetched_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Ok(PlanUsage { plan, limits, fetched_at, stale: false, note: None })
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
