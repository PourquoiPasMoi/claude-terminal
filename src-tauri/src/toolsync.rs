//! Tool sync: the MCP servers, skills and plugins Claude Code has on one
//! computer are set up on the others, through network sync.
//!
//! - Each computer describes what it has (`/tools` on the sync server): its
//!   user MCP servers with how their program was installed there (npm, uv,
//!   pipx, Homebrew, a runner such as npx or uvx, or by hand), its skill
//!   folders and its plugins with their marketplace.
//! - The other computer compares that with what it has, and installs what is
//!   missing the way that fits its own system (Windows or macOS): the
//!   program first if needed, then `claude mcp add-json`, `claude plugin
//!   install`, or a copy of the skill folder.
//! - What was installed this way is marked in a small ledger, so something
//!   removed by hand later is not put back on its own.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager, State};

use crate::netsync::{enc, get, os_name, peer_and_code, safe, NetSync};
#[cfg(not(windows))]
use crate::pty::adopt_shell_path;
use crate::pty::resolve_program;
use crate::usage::claude_dir;

/// Skill folders that Claude manages itself (synced from claude.ai).
const SKIP_SKILLS: &[&str] = &["synced"];
/// A failed install is tried again on its own only after this long.
const RETRY_AFTER: Duration = Duration::from_secs(6 * 3600);

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

/// Where Claude is started to set something up by hand (ASK CLAUDE): a
/// folder of the app's own, so it is not the home folder (which Claude
/// asks to trust again every time) and nothing else is in reach.
fn setup_dir() -> String {
    let dir = home().unwrap_or_default().join(".claude-terminal").join("tool-setup");
    let _ = fs::create_dir_all(&dir);
    let path = dir.to_string_lossy().into_owned();
    trust_folder(&path);
    path
}

/// The folder ASK CLAUDE starts Claude in (made and trusted if needed).
#[tauri::command]
pub fn toolsync_setup_dir() -> String {
    setup_dir()
}

/// Mark the app's own setup folder as trusted in Claude Code's config, so
/// Claude starts there without the "Do you trust this folder?" question
/// (whose default answer, "No, exit", ends the session on Enter).
fn trust_folder(path: &str) {
    let Some(file) = claude_json() else { return };
    let mut config = read_json(&file);
    let Some(root) = config.as_object_mut() else { return };
    let projects = root.entry("projects").or_insert_with(|| json!({}));
    let Some(projects) = projects.as_object_mut() else { return };
    // Claude Code keys projects by path with forward slashes, also on Windows.
    let key = path.replace('\\', "/");
    let entry = projects.entry(key).or_insert_with(|| json!({ "allowedTools": [] }));
    if entry.get("hasTrustDialogAccepted").and_then(Value::as_bool) == Some(true) {
        return;
    }
    if let Some(e) = entry.as_object_mut() {
        e.insert("hasTrustDialogAccepted".into(), json!(true));
    }
    // Written aside and renamed, so a Claude reading it never sees half a file.
    let tmp = file.with_extension("json.ct-tmp");
    if let Ok(bytes) = serde_json::to_vec_pretty(&config) {
        if fs::write(&tmp, bytes).is_ok() && fs::rename(&tmp, &file).is_err() {
            let _ = fs::remove_file(&tmp);
        }
    }
}

/// Claude Code's user config file (user MCP servers live there).
fn claude_json() -> Option<PathBuf> {
    match std::env::var_os("CLAUDE_CONFIG_DIR") {
        Some(dir) => Some(PathBuf::from(dir).join(".claude.json")),
        None => home().map(|h| h.join(".claude.json")),
    }
}

fn read_json(path: &Path) -> Value {
    fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// File name without extension, lower case: "npx.cmd" -> "npx".
fn stem(program: &str) -> String {
    Path::new(program)
        .file_stem()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_else(|| program.to_lowercase())
}

fn looks_absolute(arg: &str) -> bool {
    let b = arg.as_bytes();
    arg.starts_with('/') || arg.starts_with("~/") || (b.len() > 2 && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
}

// ---- what this computer has -------------------------------------------------------

/// Programs that fetch and run a package themselves: only the program is needed.
const RUNNERS: &[&str] = &["npx", "uvx", "bunx", "bun", "deno", "docker", "node", "python", "python3", "py", "uv", "pipx"];

/// The tool a runner comes with.
fn runner_tool(runner: &str) -> &'static str {
    match runner {
        "npx" | "node" | "npm" => "node",
        "uvx" | "uv" => "uv",
        "bunx" | "bun" => "bun",
        "deno" => "deno",
        "pipx" => "pipx",
        "docker" => "docker",
        _ => "python",
    }
}

/// A server's settings, the same on every system: Windows' `cmd /c npx ...`
/// wrapper is taken off (it is put back when installing on Windows).
fn canonical(config: &Value) -> Value {
    let mut c = config.clone();
    let command = c["command"].as_str().unwrap_or("").to_string();
    let args: Vec<Value> = c["args"].as_array().cloned().unwrap_or_default();
    if stem(&command) == "cmd" && args.first().and_then(Value::as_str).map(|a| a.eq_ignore_ascii_case("/c")).unwrap_or(false) && args.len() > 1 {
        c["command"] = args[1].clone();
        c["args"] = Value::Array(args[2..].to_vec());
    }
    if let Some(cmd) = c["command"].as_str().map(str::to_string) {
        if RUNNERS.contains(&stem(&cmd).as_str()) && !cmd.contains(['/', '\\']) {
            c["command"] = json!(stem(&cmd));
        }
    }
    c
}

/// The npm package a launcher belongs to, from its real path, or for an npm
/// shim on Windows (`name.cmd`) from what it runs.
fn npm_package(path: &str) -> Option<String> {
    let at = path.find("node_modules")? + "node_modules".len() + 1;
    let mut parts = path.get(at..)?.split(['/', '\\']).filter(|p| !p.is_empty());
    let first = parts.next()?;
    let name = if first.starts_with('@') { format!("{first}/{}", parts.next()?) } else { first.to_string() };
    (!name.starts_with('.')).then_some(name)
}

fn segment_after(path: &str, marker: &str) -> Option<String> {
    let at = path.find(marker)? + marker.len();
    path[at..].split(['/', '\\']).find(|p| !p.is_empty()).map(str::to_string)
}

/// How the program of a local (stdio) server was installed on this computer.
fn recipe(config: &Value) -> Value {
    let kind = config["type"].as_str().unwrap_or("stdio");
    if kind != "stdio" && config.get("url").is_some() {
        return json!({ "kind": "url" });
    }
    let command = config["command"].as_str().unwrap_or("");
    let name = stem(command);
    if RUNNERS.contains(&name.as_str()) {
        return json!({ "kind": "runner", "tool": runner_tool(&name) });
    }
    let Some(found) = resolve_program(command) else {
        return json!({ "kind": "manual", "note": format!("\"{command}\" is not installed on this computer either") });
    };
    let real = fs::canonicalize(&found).unwrap_or(found.clone());
    let real_text = real.to_string_lossy().replace('\\', "/");
    let shim = if cfg!(windows) && found.extension().map(|e| e != "exe").unwrap_or(false) {
        fs::read_to_string(&found).unwrap_or_default()
    } else {
        String::new()
    };
    if let Some(package) = npm_package(&real_text).or_else(|| npm_package(&shim)) {
        return json!({ "kind": "npm", "package": package, "bin": name });
    }
    if let Some(package) = segment_after(&real_text, "/uv/tools/") {
        return json!({ "kind": "uv", "package": package, "bin": name });
    }
    if let Some(package) = segment_after(&real_text, "/pipx/venvs/") {
        return json!({ "kind": "pipx", "package": package, "bin": name });
    }
    if let Some(formula) = segment_after(&real_text, "/Cellar/") {
        return json!({ "kind": "brew", "package": formula, "bin": name });
    }
    json!({ "kind": "manual", "note": format!("installed by hand at {}", real.display()), "bin": name })
}

fn local_mcp() -> Map<String, Value> {
    claude_json().map(|p| read_json(&p)).and_then(|v| v["mcpServers"].as_object().cloned()).unwrap_or_default()
}

fn skills_root() -> Option<PathBuf> {
    claude_dir().map(|d| d.join("skills"))
}

fn skill_files(dir: &Path, base: &Path, out: &mut Vec<(String, u64)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" || name == ".DS_Store" || name == "Thumbs.db" || name == "node_modules" || out.len() > 5000 {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::metadata(&path) else { continue };
        if meta.is_dir() {
            skill_files(&path, base, out);
        } else if meta.is_file() {
            let rel = path.strip_prefix(base).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            out.push((rel, meta.len()));
        }
    }
}

fn local_skills() -> Vec<String> {
    let Some(root) = skills_root() else { return Vec::new() };
    let mut names: Vec<String> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| fs::metadata(e.path()).map(|m| m.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.') && !SKIP_SKILLS.contains(&n.as_str()))
        .collect();
    names.sort();
    names
}

fn plugins_dir() -> Option<PathBuf> {
    claude_dir().map(|d| d.join("plugins"))
}

/// Installed user plugins ("name@marketplace").
fn local_plugins() -> Vec<String> {
    let Some(dir) = plugins_dir() else { return Vec::new() };
    let v = read_json(&dir.join("installed_plugins.json"));
    let mut out: Vec<String> = v["plugins"]
        .as_object()
        .map(|m| {
            m.iter()
                .filter(|(_, entries)| entries.as_array().map(|a| a.iter().any(|e| e["scope"] == "user")).unwrap_or(false))
                .map(|(id, _)| id.clone())
                .collect()
        })
        .unwrap_or_default();
    out.sort();
    out
}

fn known_marketplaces() -> Map<String, Value> {
    plugins_dir().map(|d| read_json(&d.join("known_marketplaces.json"))).and_then(|v| v.as_object().cloned()).unwrap_or_default()
}

/// Where a marketplace comes from, as `claude plugin` takes it.
fn marketplace_source(source: &Value) -> Option<String> {
    match source["source"].as_str()? {
        "github" => source["repo"].as_str().map(str::to_string),
        "git" | "url" => source["url"].as_str().map(str::to_string),
        "directory" | "file" => source["path"].as_str().map(str::to_string),
        _ => None,
    }
}

/// What this computer has, for the others (`/tools`).
pub(crate) fn tools_index(name: &str) -> Value {
    let mcp: Vec<Value> = local_mcp()
        .iter()
        .map(|(n, config)| {
            let c = canonical(config);
            let r = recipe(&c);
            json!({ "name": n, "config": c, "recipe": r })
        })
        .collect();
    let skills: Vec<Value> = local_skills()
        .into_iter()
        .filter_map(|n| {
            let dir = skills_root()?.join(&n);
            let mut files = Vec::new();
            skill_files(&dir, &dir, &mut files);
            Some(json!({
                "name": n,
                "files": files.iter().map(|(p, s)| json!({ "path": p, "size": s })).collect::<Vec<_>>(),
            }))
        })
        .collect();
    let markets = known_marketplaces();
    let plugins: Vec<Value> = local_plugins()
        .into_iter()
        .map(|id| {
            let market = id.split_once('@').map(|(_, m)| m.to_string()).unwrap_or_default();
            let source = markets.get(&market).and_then(|m| marketplace_source(&m["source"]));
            json!({ "id": id, "marketplace": market, "source": source })
        })
        .collect();
    json!({ "name": name, "os": os_name(), "mcp": mcp, "skills": skills, "plugins": plugins })
}

/// One file of a skill folder, for `/skill`.
pub(crate) fn skill_file(name: &str, rel: &str) -> Option<PathBuf> {
    if !safe(name) || name.contains(['/', '\\']) || SKIP_SKILLS.contains(&name) || !rel.split('/').all(safe) {
        return None;
    }
    let file = skills_root()?.join(name).join(rel);
    file.is_file().then_some(file)
}

// ---- the ledger: what sync installed ------------------------------------------------

fn ledger_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("tool-sync.json"))
}

fn load_ledger(app: &AppHandle) -> Map<String, Value> {
    ledger_path(app).map(|p| read_json(&p)).and_then(|v| v.as_object().cloned()).unwrap_or_default()
}

fn save_ledger(app: &AppHandle, ledger: &Map<String, Value>) {
    if let Some(path) = ledger_path(app) {
        if let Some(dir) = path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(path, serde_json::to_vec_pretty(ledger).unwrap_or_default());
    }
}

// ---- comparing ----------------------------------------------------------------------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ToolItem {
    /// "mcp:name", "skill:name" or "plugin:name@market".
    key: String,
    kind: String,
    name: String,
    /// here, synced, removed, ready, needs, failed.
    state: String,
    /// What installing does, or what is needed.
    note: String,
    /// For a server that needs a hand: its settings over there, secrets hidden.
    config: Option<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolReport {
    computer: String,
    os: String,
    home: String,
    items: Vec<ToolItem>,
}

/// How to install a tool (Node.js, uv...) on this system, if it can be done here.
fn tool_install(tool: &str) -> Option<(String, Vec<String>)> {
    let s = |v: &[&str]| v.iter().map(|a| a.to_string()).collect::<Vec<_>>();
    if cfg!(target_os = "macos") {
        resolve_program("brew")?;
        let formula = match tool {
            "node" => "node",
            "uv" => "uv",
            "bun" => "oven-sh/bun/bun",
            "deno" => "deno",
            "pipx" => "pipx",
            _ => return None,
        };
        Some(("brew".into(), s(&["install", formula])))
    } else if cfg!(windows) {
        resolve_program("winget")?;
        let id = match tool {
            "node" => "OpenJS.NodeJS.LTS",
            "uv" => "astral-sh.uv",
            "bun" => "Oven-sh.Bun",
            "deno" => "DenoLand.Deno",
            _ => return None,
        };
        Some((
            "winget".into(),
            s(&["install", "-e", "--id", id, "--silent", "--accept-package-agreements", "--accept-source-agreements"]),
        ))
    } else {
        None
    }
}

fn tool_label(tool: &str) -> &str {
    match tool {
        "node" => "Node.js",
        "uv" => "uv",
        "bun" => "Bun",
        "deno" => "Deno",
        "pipx" => "pipx",
        "docker" => "Docker",
        _ => "Python",
    }
}

/// The program that stands for a tool on PATH.
fn tool_present(tool: &str) -> bool {
    match tool {
        "python" => ["python3", "python", "py"].iter().any(|p| resolve_program(p).is_some()),
        "node" => resolve_program("node").is_some() && resolve_program("npm").is_some(),
        t => resolve_program(t).is_some(),
    }
}

/// Settings with env values and headers hidden (for showing and for Claude's prompt).
fn redacted(config: &Value) -> Value {
    let mut c = config.clone();
    for key in ["env", "headers"] {
        if let Some(m) = c.get_mut(key).and_then(Value::as_object_mut) {
            for v in m.values_mut() {
                *v = json!("<set on the other computer>");
            }
        }
    }
    c
}

/// What installing a server here takes: steps, or why it can't be done here.
fn mcp_plan(config: &Value, recipe: &Value, from_os: &str) -> Result<(Vec<(String, Vec<String>)>, String), String> {
    let missing_path = config["args"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .chain(config["command"].as_str())
        .find(|a| looks_absolute(a) && !Path::new(a).exists());
    let kind = recipe["kind"].as_str().unwrap_or("manual");
    if let (Some(path), false) = (missing_path, kind == "url") {
        return Err(format!("it uses {path}, which is not on this computer"));
    }
    let package = recipe["package"].as_str().unwrap_or("").to_string();
    let mut steps = Vec::new();
    fn need(tool: &str, steps: &mut Vec<(String, Vec<String>)>) -> Result<(), String> {
        if tool_present(tool) {
            return Ok(());
        }
        match tool_install(tool) {
            Some(step) => {
                steps.push(step);
                Ok(())
            }
            None => Err(format!("it needs {}, which is not installed here", tool_label(tool))),
        }
    }
    let note = match kind {
        "url" => {
            let url = config["url"].as_str().unwrap_or("");
            if ["://localhost", "://127.0.0.1", "://[::1]", "://0.0.0.0"].iter().any(|h| url.contains(h)) {
                return Err(format!("it talks to a program running on the {from_os} computer itself ({url}): install that program here first"));
            }
            "add it to Claude (it runs online)".to_string()
        }
        "runner" => {
            let tool = recipe["tool"].as_str().unwrap_or("node");
            need(tool, &mut steps)?;
            if steps.is_empty() {
                "add it to Claude".into()
            } else {
                format!("install {}, then add it to Claude", tool_label(tool))
            }
        }
        "npm" => {
            need("node", &mut steps)?;
            steps.push(("npm".into(), vec!["install".into(), "-g".into(), package.clone()]));
            format!("npm install -g {package}, then add it to Claude")
        }
        "uv" => {
            need("uv", &mut steps)?;
            steps.push(("uv".into(), vec!["tool".into(), "install".into(), package.clone()]));
            format!("uv tool install {package}, then add it to Claude")
        }
        "pipx" => {
            need("pipx", &mut steps)?;
            steps.push(("pipx".into(), vec!["install".into(), package.clone()]));
            format!("pipx install {package}, then add it to Claude")
        }
        "brew" if cfg!(target_os = "macos") => {
            if resolve_program("brew").is_none() {
                return Err("it needs Homebrew, which is not installed here".into());
            }
            steps.push(("brew".into(), vec!["install".into(), package.clone()]));
            format!("brew install {package}, then add it to Claude")
        }
        "brew" => return Err(format!("it was installed with Homebrew ({package}) on the {from_os} computer")),
        _ => {
            let bin = recipe["bin"].as_str().unwrap_or("");
            if !bin.is_empty() && resolve_program(bin).is_some() {
                "its program is here already: add it to Claude".to_string()
            } else {
                return Err(recipe["note"].as_str().unwrap_or("its program was installed by hand").to_string());
            }
        }
    };
    Ok((steps, note))
}

fn plugin_note(plugin: &Value) -> Result<String, String> {
    if resolve_program("claude").is_none() {
        return Err("the Claude CLI is not on PATH".into());
    }
    let market = plugin["marketplace"].as_str().unwrap_or("");
    if known_marketplaces().contains_key(market) {
        return Ok("claude plugin install".into());
    }
    match plugin["source"].as_str() {
        Some(src) if looks_absolute(src) && !Path::new(src).exists() => Err(format!("its marketplace is a folder on the other computer ({src})")),
        Some(src) => Ok(format!("add the marketplace {src}, then claude plugin install")),
        None => Err(format!("the marketplace \"{market}\" is not known here")),
    }
}

fn compare(app: &AppHandle, remote: &Value) -> Vec<ToolItem> {
    let ledger = load_ledger(app);
    let from_os = remote["os"].as_str().unwrap_or("other");
    let mcp_here = local_mcp();
    let skills_here = local_skills();
    let plugins_here = local_plugins();
    let mut items = Vec::new();
    let mut push = |key: String, kind: &str, name: &str, present: bool, plan: Result<String, String>, config: Option<Value>| {
        let mark = ledger.get(&key);
        let marked = mark.and_then(|m| m["state"].as_str()).unwrap_or("");
        let (state, note) = if present {
            (if marked == "installed" { "synced" } else { "here" }, String::new())
        } else if marked == "installed" {
            ("removed", "removed here after sync installed it".into())
        } else if marked == "failed" {
            let at = mark.and_then(|m| m["at"].as_u64()).unwrap_or(0);
            let note = mark.and_then(|m| m["note"].as_str()).unwrap_or("").to_string();
            match plan {
                Ok(_) if now_ms().saturating_sub(at) > RETRY_AFTER.as_millis() as u64 => ("ready", note),
                _ => ("failed", note),
            }
        } else {
            match plan {
                Ok(n) => ("ready", n),
                Err(n) => ("needs", n),
            }
        };
        items.push(ToolItem { key, kind: kind.into(), name: name.into(), state: state.into(), note, config });
    };
    for server in remote["mcp"].as_array().into_iter().flatten() {
        let name = server["name"].as_str().unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let present = mcp_here.contains_key(name);
        let plan = if present { Ok(String::new()) } else { mcp_plan(&server["config"], &server["recipe"], from_os).map(|(_, n)| n) };
        let config = plan.is_err().then(|| redacted(&server["config"]));
        push(format!("mcp:{name}"), "mcp", name, present, plan, config);
    }
    for skill in remote["skills"].as_array().into_iter().flatten() {
        let name = skill["name"].as_str().unwrap_or("");
        if name.is_empty() || !safe(name) || name.contains(['/', '\\']) {
            continue;
        }
        let files = skill["files"].as_array().map(|a| a.len()).unwrap_or(0);
        let present = skills_here.iter().any(|s| s == name);
        push(format!("skill:{name}"), "skill", name, present, Ok(format!("copy its folder ({files} file(s))")), None);
    }
    for plugin in remote["plugins"].as_array().into_iter().flatten() {
        let id = plugin["id"].as_str().unwrap_or("");
        if id.is_empty() {
            continue;
        }
        let present = plugins_here.iter().any(|p| p == id);
        push(format!("plugin:{id}"), "plugin", id, present, if present { Ok(String::new()) } else { plugin_note(plugin) }, None);
    }
    items
}

async fn remote_tools(state: &State<'_, NetSync>, id: &str) -> Result<(Value, crate::netsync::Peer, String), String> {
    let (peer, code) = peer_and_code(state, id)?;
    let client = reqwest::Client::new();
    let res = get(&client, &peer, &code, "/tools")
        .await
        .map_err(|e| if e.contains("404") { format!("{} runs an older Claude Terminal: update it first.", peer.name()) } else { e })?;
    let v = res.json::<Value>().await.map_err(|e| e.to_string())?;
    Ok((v, peer, code))
}

/// What another computer has that this one has or lacks.
#[tauri::command]
pub async fn toolsync_check(app: AppHandle, state: State<'_, NetSync>, id: String) -> Result<ToolReport, String> {
    let (remote, peer, _) = remote_tools(&state, &id).await?;
    let items = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || compare(&app, &remote)
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(ToolReport {
        computer: peer.name().to_string(),
        os: peer.os().to_string(),
        home: setup_dir(),
        items,
    })
}

// ---- installing ---------------------------------------------------------------------

/// Run a program without a window; its output, or what went wrong.
fn run(program: &str, args: &[String], input: Option<&str>) -> Result<String, String> {
    let path = resolve_program(program).ok_or_else(|| format!("{program} is not installed"))?;
    let mut command = Command::new(path);
    command.args(args).stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().map_err(|e| format!("cannot run {program}: {e}"))?;
    if let (Some(text), Some(mut stdin)) = (input, child.stdin.take()) {
        let _ = stdin.write_all(text.as_bytes());
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    let text = |b: &[u8]| String::from_utf8_lossy(b).trim().to_string();
    if out.status.success() {
        Ok(text(&out.stdout))
    } else {
        let err = text(&out.stderr);
        let err = if err.is_empty() { text(&out.stdout) } else { err };
        let last = err.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").to_string();
        Err(format!("{program} {} failed: {last}", args.first().map(String::as_str).unwrap_or("")))
    }
}

/// After installing a tool, pick up the PATH it added.
fn refresh_path() {
    #[cfg(windows)]
    {
        let mut command = Command::new("powershell.exe");
        command.args([
            "-NoProfile",
            "-Command",
            "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')",
        ]);
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000);
        if let Ok(out) = command.output() {
            let fresh = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let mut path = std::env::var("PATH").unwrap_or_default();
            for dir in fresh.split(';').filter(|d| !d.is_empty()) {
                if !path.split(';').any(|p| p.eq_ignore_ascii_case(dir)) {
                    path.push(';');
                    path.push_str(dir);
                }
            }
            std::env::set_var("PATH", path);
        }
    }
    #[cfg(not(windows))]
    adopt_shell_path();
}

/// The server's settings for this system: on Windows, npx and the like are
/// started through `cmd /c`, as Claude Code asks.
fn local_config(config: &Value) -> Value {
    let mut c = config.clone();
    if cfg!(windows) {
        let command = c["command"].as_str().unwrap_or("").to_string();
        if ["npx", "bunx", "pnpx", "yarn", "pnpm"].contains(&stem(&command).as_str()) {
            let mut args = vec![json!("/c"), json!(command)];
            args.extend(c["args"].as_array().cloned().unwrap_or_default());
            c["command"] = json!("cmd");
            c["args"] = Value::Array(args);
        }
    }
    c
}

fn install_mcp(name: &str, server: &Value, from_os: &str) -> Result<(), String> {
    let (steps, _) = mcp_plan(&server["config"], &server["recipe"], from_os)?;
    for (program, args) in &steps {
        run(program, args, None)?;
        if program == "brew" || program == "winget" {
            refresh_path();
        }
    }
    let mut config = local_config(&server["config"]);
    if let Some(obj) = config.as_object_mut() {
        obj.remove("alwaysLoad");
    }
    let mut add = vec!["mcp".to_string(), "add-json".into(), "-s".into(), "user".into(), name.to_string(), "-".into()];
    if let Err(first) = run("claude", &add, Some(&config.to_string())) {
        // Older Claude Code: no stdin, the settings go as an argument.
        add.pop();
        add.push(config.to_string());
        run("claude", &add, None).map_err(|_| first)?;
    }
    if local_mcp().contains_key(name) {
        Ok(())
    } else {
        Err("Claude did not keep it".into())
    }
}

fn install_plugin(plugin: &Value) -> Result<(), String> {
    plugin_note(plugin)?;
    let id = plugin["id"].as_str().unwrap_or("");
    let market = plugin["marketplace"].as_str().unwrap_or("");
    let mut args = vec!["plugin".to_string(), "install".into()];
    if known_marketplaces().contains_key(market) {
        args.push(id.to_string());
    } else {
        let name = id.split_once('@').map(|(n, _)| n).unwrap_or(id);
        args.extend([name.to_string(), "--marketplace".into(), plugin["source"].as_str().unwrap_or("").to_string()]);
    }
    args.extend(["-s".into(), "user".into()]);
    run("claude", &args, None)?;
    if local_plugins().iter().any(|p| p == id) {
        Ok(())
    } else {
        Err("Claude did not install it (it may ask to approve a command: install it in Claude with /plugin)".into())
    }
}

async fn install_skill(peer: &crate::netsync::Peer, code: &str, skill: &Value) -> Result<(), String> {
    let name = skill["name"].as_str().unwrap_or("");
    let root = skills_root().ok_or("no Claude folder")?;
    let target = root.join(name);
    if target.exists() {
        return Ok(());
    }
    let tmp = root.join(format!(".{name}.ct-download"));
    let _ = fs::remove_dir_all(&tmp);
    let client = reqwest::Client::new();
    let result: Result<(), String> = async {
        for file in skill["files"].as_array().into_iter().flatten() {
            let Some(rel) = file["path"].as_str() else { continue };
            if !rel.split('/').all(safe) {
                continue;
            }
            let path = format!("/skill?name={}&path={}", enc(name), enc(rel));
            let bytes = get(&client, peer, code, &path).await?.bytes().await.map_err(|e| e.to_string())?;
            let dest = tmp.join(rel);
            if let Some(dir) = dest.parent() {
                fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
            fs::write(&dest, &bytes).map_err(|e| format!("{rel}: {e}"))?;
        }
        fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &target).map_err(|e| e.to_string())
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_dir_all(&tmp);
    }
    result
}

/// Install these items (keys from `toolsync_check`) from another computer,
/// mark each in the ledger, and return the new comparison.
#[tauri::command]
pub async fn toolsync_install(app: AppHandle, state: State<'_, NetSync>, id: String, keys: Vec<String>) -> Result<ToolReport, String> {
    let (remote, peer, code) = remote_tools(&state, &id).await?;
    let from_os = remote["os"].as_str().unwrap_or("other").to_string();
    let find = |list: &str, field: &str, value: &str| -> Option<Value> {
        remote[list].as_array()?.iter().find(|v| v[field].as_str() == Some(value)).cloned()
    };
    let mut marks: HashMap<String, Value> = HashMap::new();
    for key in &keys {
        let Some((kind, name)) = key.split_once(':') else { continue };
        let result = match kind {
            "mcp" => match find("mcp", "name", name) {
                Some(server) => {
                    let (name, from_os) = (name.to_string(), from_os.clone());
                    tauri::async_runtime::spawn_blocking(move || install_mcp(&name, &server, &from_os)).await.map_err(|e| e.to_string()).and_then(|r| r)
                }
                None => Err("not on the other computer any more".into()),
            },
            "skill" => match find("skills", "name", name) {
                Some(skill) => install_skill(&peer, &code, &skill).await,
                None => Err("not on the other computer any more".into()),
            },
            "plugin" => match find("plugins", "id", name) {
                Some(plugin) => tauri::async_runtime::spawn_blocking(move || install_plugin(&plugin)).await.map_err(|e| e.to_string()).and_then(|r| r),
                None => Err("not on the other computer any more".into()),
            },
            _ => continue,
        };
        let mark = match result {
            Ok(()) => json!({ "state": "installed", "from": peer.name(), "at": now_ms() }),
            Err(note) => json!({ "state": "failed", "from": peer.name(), "at": now_ms(), "note": note }),
        };
        marks.insert(key.clone(), mark);
    }
    let mut ledger = load_ledger(&app);
    ledger.extend(marks);
    save_ledger(&app, &ledger);
    let items = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        move || compare(&app, &remote)
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(ToolReport {
        computer: peer.name().to_string(),
        os: peer.os().to_string(),
        home: setup_dir(),
        items,
    })
}

/// Forget a mark (so a removed item can come back, or a failed one is tried again).
#[tauri::command]
pub fn toolsync_forget(app: AppHandle, key: String) {
    let mut ledger = load_ledger(&app);
    if ledger.remove(&key).is_some() {
        save_ledger(&app, &ledger);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unwraps_windows_cmd_wrapper() {
        let c = canonical(&json!({ "type": "stdio", "command": "cmd", "args": ["/c", "npx", "-y", "pkg"] }));
        assert_eq!(c["command"], "npx");
        assert_eq!(c["args"], json!(["-y", "pkg"]));
    }

    #[test]
    fn strips_runner_extension() {
        let c = canonical(&json!({ "command": "npx.cmd", "args": ["-y", "pkg"] }));
        assert_eq!(c["command"], "npx");
    }

    #[test]
    fn finds_npm_package_in_paths() {
        assert_eq!(npm_package("/usr/lib/node_modules/@scope/tool/bin/x.js").as_deref(), Some("@scope/tool"));
        assert_eq!(npm_package(r#""%dp0%\node_modules\server-thing\dist\cli.js" %*"#).as_deref(), Some("server-thing"));
        assert_eq!(npm_package("/opt/bin/tool"), None);
    }

    #[test]
    fn finds_tool_folders() {
        assert_eq!(segment_after("/Users/me/.local/share/uv/tools/serena/bin/serena", "/uv/tools/").as_deref(), Some("serena"));
        assert_eq!(segment_after("/opt/homebrew/Cellar/gh/2.1/bin/gh", "/Cellar/").as_deref(), Some("gh"));
    }

    #[test]
    fn url_servers_need_nothing() {
        assert_eq!(recipe(&json!({ "type": "http", "url": "https://x" }))["kind"], "url");
    }

    #[test]
    fn hides_secrets() {
        let r = redacted(&json!({ "command": "x", "env": { "TOKEN": "abc" } }));
        assert_ne!(r["env"]["TOKEN"], "abc");
    }

    #[test]
    fn absolute_paths() {
        assert!(looks_absolute("/Users/me/x.js"));
        assert!(looks_absolute(r"C:\tools\x.exe"));
        assert!(!looks_absolute("-y"));
        assert!(!looks_absolute("@scope/pkg"));
    }
}
