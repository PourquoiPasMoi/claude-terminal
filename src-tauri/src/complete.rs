//! What the prompt box offers after "/" and "@": the commands Claude Code
//! knows in a folder (asked from the CLI itself) and the folder's files.

use std::collections::BTreeSet;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

use crate::pty::resolve_program;

#[derive(Serialize)]
pub struct SlashCommand {
    name: String,
    description: String,
    /// The arguments it takes, as the CLI words it ("<path>"), if any.
    hint: String,
    /// "claude", "project", "user", "plugin", "mcp" or "synced".
    origin: &'static str,
    aliases: Vec<String>,
}

#[derive(Serialize, Default)]
pub struct CommandList {
    commands: Vec<SlashCommand>,
    agents: Vec<String>,
}

fn text(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn command_of(value: &Value) -> Option<SlashCommand> {
    let name = text(value, "name");
    // Internal entries the CLI never shows.
    if name.is_empty() || name.starts_with("__") {
        return None;
    }
    let mut description = text(value, "description");
    let ending = text(value, "descriptionEnding");
    if !ending.is_empty() {
        if let Some(cut) = description.strip_suffix(&ending) {
            description = cut.to_string();
        }
    }
    let builtin = value.get("builtin").and_then(Value::as_bool).unwrap_or(false);
    let origin = match text(value, "source").as_str() {
        "project" | "local" => "project",
        "user" => "user",
        "synced" => "synced",
        "plugin" => "plugin",
        "mcp" => "mcp",
        _ if name.starts_with("mcp__") || description.ends_with("(MCP)") => "mcp",
        _ if builtin => "claude",
        _ if name.contains(':') => "plugin",
        _ => "claude",
    };
    // A plugin's description repeats its name in front: "(plugin) Does ...".
    if origin == "plugin" {
        if let Some((_, rest)) = description.strip_prefix('(').and_then(|d| d.split_once(") ")) {
            description = rest.to_string();
        }
    }
    let aliases = value
        .get("aliases")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    Some(SlashCommand {
        name,
        description: description.chars().take(240).collect::<String>().replace(['\n', '\r'], " "),
        hint: text(value, "argumentHint"),
        origin,
        aliases,
    })
}

/// The list inside a `control_response` or a `commands_changed` line.
fn read_line(line: &str, list: &mut CommandList) -> bool {
    let Ok(message) = serde_json::from_str::<Value>(line) else { return false };
    let body = match message.get("type").and_then(Value::as_str) {
        Some("control_response") => message.get("response").and_then(|r| r.get("response")),
        Some("system") if message.get("subtype").and_then(Value::as_str) == Some("commands_changed") => Some(&message),
        _ => None,
    };
    let Some(body) = body else { return false };
    let Some(commands) = body.get("commands").and_then(Value::as_array) else { return false };
    list.commands = commands.iter().filter_map(command_of).collect();
    if let Some(agents) = body.get("agents").and_then(Value::as_array) {
        list.agents = agents.iter().map(|a| text(a, "name")).filter(|n| !n.is_empty()).collect();
    }
    true
}

/// A settings file that turns hooks off: asking for a list must not run the
/// user's own start-up hooks.
fn quiet_settings() -> Result<PathBuf, String> {
    let dir = std::env::temp_dir().join("claude-terminal");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join("list-commands.json");
    fs::write(&file, r#"{"disableAllHooks":true}"#).map_err(|e| e.to_string())?;
    Ok(file)
}

/// Ask the installed CLI what it offers in `cwd`, without sending anything to
/// a model. With `mcp` its MCP servers are started too, for their prompts.
fn ask_cli(cwd: &Path, mcp: bool) -> Result<CommandList, String> {
    let program = resolve_program("claude").ok_or("claude is not installed")?;
    let mut command = Command::new(program);
    command
        .args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"])
        .arg("--settings")
        .arg(quiet_settings()?);
    if !mcp {
        command.arg("--strict-mcp-config");
    }
    command
        .current_dir(cwd)
        .env_remove("CLAUDECODE")
        .env_remove("CLAUDE_CODE_ENTRYPOINT")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().map_err(|e| format!("Cannot start claude: {e}"))?;
    let out = child.stdout.take().ok_or("no output")?;
    let (send, lines) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                break;
            }
        }
    });
    let mut stdin = child.stdin.take().ok_or("no input")?;
    let asked = writeln!(stdin, r#"{{"type":"control_request","request_id":"list","request":{{"subtype":"initialize"}}}}"#)
        .and_then(|_| stdin.flush());

    let mut list = CommandList::default();
    let mut found = false;
    let end = Instant::now() + Duration::from_secs(if mcp { 12 } else { 20 });
    while asked.is_ok() {
        let left = end.saturating_duration_since(Instant::now());
        // MCP servers connect one after another, each adding its prompts.
        let wait = if found { left.min(Duration::from_millis(2500)) } else { left };
        match lines.recv_timeout(wait) {
            Ok(line) => found |= read_line(&line, &mut list),
            Err(_) => break,
        }
        if found && !mcp {
            break;
        }
    }

    // End of input lets it leave by itself (and stop what it started).
    drop(stdin);
    let leaving = Instant::now() + Duration::from_secs(5);
    while matches!(child.try_wait(), Ok(None)) && Instant::now() < leaving {
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
    if found {
        Ok(list)
    } else {
        Err("claude did not list its commands".to_string())
    }
}

#[tauri::command(async)]
pub fn claude_commands(cwd: String, mcp: bool) -> Result<CommandList, String> {
    ask_cli(Path::new(&cwd), mcp)
}

// ---- files ---------------------------------------------------------------------

const SKIP: &[&str] = &[
    "node_modules", ".git", "target", "target-build", "dist", "build", "out", ".next", ".nuxt",
    ".svelte-kit", "vendor", "__pycache__", ".venv", "venv", ".codegraph", "coverage", "Pods",
    "DerivedData", ".gradle", ".turbo", ".cache", ".expo", "AppData", "$RECYCLE.BIN",
    "System Volume Information",
];
const MAX_PATHS: usize = 20_000;

#[derive(Serialize)]
pub struct MentionPath {
    /// Relative to the folder, with "/".
    path: String,
    dir: bool,
}

#[derive(Serialize)]
pub struct MentionList {
    paths: Vec<MentionPath>,
    truncated: bool,
}

/// What git would show: tracked and new files, without what is ignored.
fn git_files(root: &Path) -> Option<Vec<String>> {
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(root)
        .args(["-c", "core.quotepath=false", "ls-files", "-co", "--exclude-standard", "-z", "--", "."])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = command.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let files: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .split('\0')
        .filter(|p| !p.is_empty())
        .take(MAX_PATHS)
        .map(str::to_string)
        .collect();
    // A folder that ignores everything in it still has files to point at.
    (!files.is_empty()).then_some(files)
}

/// The files of a folder that is not a repository, nearest first.
fn walk_files(root: &Path, depth: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut queue = std::collections::VecDeque::from([(root.to_path_buf(), String::new(), 0usize)]);
    let mut seen_dirs = 0;
    while let Some((dir, prefix, level)) = queue.pop_front() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if SKIP.contains(&name.as_str()) {
                    continue;
                }
                seen_dirs += 1;
                out.push(format!("{prefix}{name}/"));
                if level < depth && seen_dirs < 2_000 && !name.starts_with('.') {
                    queue.push_back((entry.path(), format!("{prefix}{name}/"), level + 1));
                }
            } else if kind.is_file() {
                out.push(format!("{prefix}{name}"));
            }
            if out.len() >= MAX_PATHS {
                return out;
            }
        }
    }
    out
}

/// Files plus the folders that lead to them, folders marked.
fn with_folders(listed: Vec<String>) -> Vec<MentionPath> {
    let mut dirs = BTreeSet::new();
    let mut files = Vec::new();
    for path in listed {
        for (at, _) in path.match_indices('/') {
            dirs.insert(path[..at].to_string());
        }
        if !path.ends_with('/') {
            files.push(path);
        }
    }
    let mut out: Vec<MentionPath> = dirs.into_iter().map(|path| MentionPath { path, dir: true }).collect();
    out.extend(files.into_iter().map(|path| MentionPath { path, dir: false }));
    out
}

fn mention_paths(root: &Path) -> MentionList {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    // The home folder or a whole drive: only what lies right in it and one below.
    let huge = root.parent().is_none() || home.as_deref() == Some(root);
    let listed = if huge { walk_files(root, 1) } else { git_files(root).unwrap_or_else(|| walk_files(root, 8)) };
    let truncated = listed.len() >= MAX_PATHS;
    MentionList { paths: with_folders(listed), truncated }
}

#[tauri::command(async)]
pub fn mention_files(cwd: String) -> Result<MentionList, String> {
    let root = PathBuf::from(&cwd);
    if !root.is_dir() {
        return Err("no such folder".to_string());
    }
    Ok(mention_paths(&root))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_cli_list() {
        let mut list = CommandList::default();
        let line = r#"{"type":"control_response","response":{"subtype":"success","response":{"commands":[
            {"name":"probe","description":"Says it (project)","argumentHint":"[word]","source":"project","descriptionEnding":" (project)"},
            {"name":"clear","description":"Start over","builtin":true,"aliases":["reset"]},
            {"name":"tools:fix","description":"(tools) Fix it"},
            {"name":"__internal","description":""}],"agents":[{"name":"helper"}]}}}"#
            .replace('\n', "");
        assert!(read_line(&line, &mut list));
        let got: Vec<_> = list.commands.iter().map(|c| (c.name.as_str(), c.origin, c.description.as_str())).collect();
        assert_eq!(got, [("probe", "project", "Says it"), ("clear", "claude", "Start over"), ("tools:fix", "plugin", "Fix it")]);
        assert_eq!(list.commands[0].hint, "[word]");
        assert_eq!(list.agents, ["helper"]);
        assert!(!read_line(r#"{"type":"system","subtype":"init"}"#, &mut list));
    }

    #[test]
    fn folders_come_from_file_paths() {
        let out = with_folders(vec!["a/b/c.txt".into(), "a/d.txt".into(), "e/".into(), "f.txt".into()]);
        let got: Vec<_> = out.iter().map(|p| (p.path.as_str(), p.dir)).collect();
        assert_eq!(got, [("a", true), ("a/b", true), ("e", true), ("a/b/c.txt", false), ("a/d.txt", false), ("f.txt", false)]);
    }

    /// Needs the installed CLI: `cargo test -- --ignored asks_the_real_cli`.
    #[test]
    #[ignore]
    fn asks_the_real_cli() {
        let list = ask_cli(Path::new(env!("CARGO_MANIFEST_DIR")), false).expect("list");
        assert!(list.commands.iter().any(|c| c.name == "clear"));
        println!("{} commands, {} agents", list.commands.len(), list.agents.len());
    }
}
