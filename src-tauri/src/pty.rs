//! Pseudo-terminal sessions. Each session runs one program (Claude by default)
//! inside a real PTY (ConPTY on Windows) and streams its raw output to the UI.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::Duration;

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Manager, State};

use crate::hooks::HookServer;

struct Session {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Default)]
pub struct PtyState {
    sessions: Mutex<HashMap<u32, Session>>,
    next_id: AtomicU32,
}

impl PtyState {
    pub fn kill_all(&self) {
        if let Ok(mut sessions) = self.sessions.lock() {
            for (_, session) in sessions.iter_mut() {
                let _ = session.killer.kill();
            }
            sessions.clear();
        }
    }
}

/// Apps started from the Dock or Finder get a bare PATH, without Homebrew,
/// npm or ~/.local/bin, so `claude` would not be found. Read the PATH a
/// login shell sets up and use it for this process (and Claude's sessions).
pub fn adopt_shell_path() {
    if cfg!(windows) {
        return;
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    let mut path = std::process::Command::new(&shell)
        .args(["-ilc", "printf '__PATH__%s__PATH__' \"$PATH\""])
        .output()
        .ok()
        .and_then(|out| {
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            let start = text.find("__PATH__")? + 8;
            let end = text[start..].find("__PATH__")? + start;
            Some(text[start..end].to_string())
        })
        .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default());
    // Common places for the Claude CLI, in case the shell did not say.
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        for dir in [
            home.join(".local/bin"),
            home.join(".claude/local"),
            home.join(".npm-global/bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ] {
            let dir = dir.to_string_lossy().into_owned();
            if !path.split(':').any(|p| p == dir) {
                path.push(':');
                path.push_str(&dir);
            }
        }
    }
    std::env::set_var("PATH", path);
}

/// Find a program on PATH. On Windows only real launchers count
/// (.exe/.cmd/.bat): npm also drops an extension-less shell script next to
/// `claude.cmd`, and that one cannot be started directly.
pub(crate) fn resolve_program(name: &str) -> Option<PathBuf> {
    let direct = Path::new(name);
    if direct.components().count() > 1 {
        return direct.is_file().then(|| direct.to_path_buf());
    }
    let extensions: &[&str] = if cfg!(windows) {
        if direct.extension().is_some() {
            &[""]
        } else {
            &[".exe", ".cmd", ".bat"]
        }
    } else {
        &[""]
    };
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for ext in extensions {
            let candidate = dir.join(format!("{name}{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn is_claude(program: &Path) -> bool {
    program
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("claude"))
        .unwrap_or(false)
}

/// Start a program in a new PTY. Output arrives on `on_data` as raw bytes;
/// when the program ends one JSON message `{"exit": <code>}` follows.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn pty_spawn(
    app: AppHandle,
    state: State<'_, PtyState>,
    hooks: State<'_, HookServer>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    program: Option<String>,
    args: Option<Vec<String>>,
    focus: Option<bool>,
    on_data: Channel<InvokeResponseBody>,
) -> Result<u32, String> {
    let name = program.unwrap_or_else(|| "claude".to_string());
    let resolved = resolve_program(&name).ok_or_else(|| {
        format!("Could not find \"{name}\" on PATH. Is the Claude CLI installed?")
    })?;

    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;

    let ext = resolved
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut cmd = if ext == "cmd" || ext == "bat" {
        let mut c = CommandBuilder::new("cmd.exe");
        c.arg("/c");
        c.arg(&resolved);
        c
    } else {
        CommandBuilder::new(&resolved)
    };

    if is_claude(&resolved) {
        // Extra settings file that only adds the activity hooks for this
        // session. The user's own Claude settings are left untouched.
        let focus = focus.unwrap_or(false);
        // Focus view only works with the fullscreen (alt-screen) renderer.
        if focus {
            cmd.env("CLAUDE_CODE_NO_FLICKER", "1");
        }
        // One Claude across the computers, and the other agents connected
        // to the app: its MCP tools.
        if crate::brain::enabled(&app) || crate::agents::any_connected(&app) {
            match hooks.write_mcp_config(id) {
                Ok(path) => {
                    cmd.arg("--mcp-config");
                    cmd.arg(path);
                }
                Err(err) => eprintln!("[pty] could not write the MCP config: {err}"),
            }
        }
        match hooks.write_settings(id, focus) {
            Ok(path) => {
                cmd.arg("--settings");
                cmd.arg(path);
            }
            Err(err) => eprintln!("[pty] could not write hook settings: {err}"),
        }
    }
    // Extra arguments, e.g. `--resume <session id>` to reopen a conversation.
    let args = args.unwrap_or_default();
    for arg in args {
        cmd.arg(arg);
    }

    let dir = cwd.map(PathBuf::from).filter(|p| p.is_dir());
    // Files of a folder opened in a terminal may be edited in the app.
    if let Some(dir) = &dir {
        crate::edits::pane_opened(id, dir);
    }
    let dir = dir
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from));
    crate::agents::pane_opened(&app, id, dir.as_deref());
    if let Some(dir) = dir {
        cmd.cwd(dir);
    }
    run_in_pty(app, &state, id, cmd, cols, rows, on_data, &resolved.display().to_string())
}

/// The user's own command line: PowerShell on Windows (7 when installed),
/// the login shell elsewhere.
fn shell_command() -> (CommandBuilder, String) {
    #[cfg(windows)]
    {
        for name in ["pwsh", "powershell"] {
            if let Some(path) = resolve_program(name) {
                let mut cmd = CommandBuilder::new(&path);
                cmd.arg("-NoLogo");
                return (cmd, path.display().to_string());
            }
        }
        let name = std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".to_string());
        (CommandBuilder::new(&name), name)
    }
    #[cfg(not(windows))]
    {
        let name = std::env::var("SHELL")
            .ok()
            .filter(|s| Path::new(s).is_file())
            .or_else(|| ["/bin/zsh", "/bin/bash"].iter().find(|s| Path::new(s).is_file()).map(|s| s.to_string()))
            .unwrap_or_else(|| "/bin/sh".to_string());
        let mut cmd = CommandBuilder::new(&name);
        cmd.arg("-l");
        (cmd, name)
    }
}

/// Start a command line of the user's own in a new PTY, in `cwd`. It is
/// written to, resized and ended like any other session.
#[tauri::command(async)]
pub fn shell_spawn(
    app: AppHandle,
    state: State<'_, PtyState>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
    on_data: Channel<InvokeResponseBody>,
) -> Result<u32, String> {
    let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (mut cmd, name) = shell_command();
    let dir = cwd
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from));
    if let Some(dir) = dir {
        cmd.cwd(dir);
    }
    run_in_pty(app, &state, id, cmd, cols, rows, on_data, &name)
}

/// Open a PTY, start `cmd` in it and pass its output to the UI.
#[allow(clippy::too_many_arguments)]
fn run_in_pty(
    app: AppHandle,
    state: &PtyState,
    id: u32,
    mut cmd: CommandBuilder,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
    name: &str,
) -> Result<u32, String> {
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "ClaudeTerminal");

    let pair = native_pty_system()
        .openpty(PtySize {
            rows: rows.max(2),
            cols: cols.max(2),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("Could not open a terminal: {e}"))?;

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("Could not start {name}: {e}"))?;
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("Could not read from the terminal: {e}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("Could not write to the terminal: {e}"))?;
    let killer = child.clone_killer();

    state
        .sessions
        .lock()
        .map_err(|_| "terminal state is poisoned".to_string())?
        .insert(
            id,
            Session {
                writer,
                master: pair.master,
                killer,
            },
        );

    // Reader: PTY output -> UI.
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let data_channel = on_data.clone();
    thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if data_channel
                        .send(InvokeResponseBody::Raw(buf[..n].to_vec()))
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
        let _ = done_tx.send(());
    });

    // Waiter: when the program ends, close the PTY (which ends the reader),
    // let the last output through, then tell the UI.
    thread::spawn(move || {
        let code = child.wait().map(|s| s.exit_code()).unwrap_or(1);
        let session = app
            .state::<PtyState>()
            .sessions
            .lock()
            .ok()
            .and_then(|mut s| s.remove(&id));
        drop(session);
        let _ = done_rx.recv_timeout(Duration::from_secs(2));
        let _ = on_data.send(InvokeResponseBody::Json(format!("{{\"exit\":{code}}}")));
    });

    Ok(id)
}

#[tauri::command]
pub fn pty_write(state: State<'_, PtyState>, id: u32, data: String) -> Result<(), String> {
    let mut sessions = state.sessions.lock().map_err(|_| "poisoned".to_string())?;
    if let Some(session) = sessions.get_mut(&id) {
        session
            .writer
            .write_all(data.as_bytes())
            .and_then(|_| session.writer.flush())
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn pty_resize(state: State<'_, PtyState>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let sessions = state.sessions.lock().map_err(|_| "poisoned".to_string())?;
    if let Some(session) = sessions.get(&id) {
        session
            .master
            .resize(PtySize {
                rows: rows.max(2),
                cols: cols.max(2),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn pty_kill(state: State<'_, PtyState>, id: u32) -> Result<(), String> {
    let mut sessions = state.sessions.lock().map_err(|_| "poisoned".to_string())?;
    if let Some(session) = sessions.get_mut(&id) {
        let _ = session.killer.kill();
    }
    Ok(())
}
