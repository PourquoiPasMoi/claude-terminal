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
fn resolve_program(name: &str) -> Option<PathBuf> {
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

/// Every disk root: "/" on macOS and Linux, each existing drive on Windows.
fn disk_roots() -> Vec<String> {
    if cfg!(windows) {
        (b'C'..=b'Z')
            .map(|letter| format!("{}:\\", letter as char))
            .filter(|root| Path::new(root).is_dir())
            .collect()
    } else {
        vec!["/".to_string()]
    }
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
    let skip_permissions = args.iter().any(|a| a == "--dangerously-skip-permissions");
    for arg in args {
        cmd.arg(arg);
    }
    // "Skip all permission checks" must really mean no prompts. Claude Code's
    // `blockReadsOutsideWorkingDirectories` setting still asks before every
    // read outside the project, even in this mode, and a settings file cannot
    // turn it back off. Making the whole disk a working directory does.
    // Added last because `--add-dir` takes every value that follows it.
    if skip_permissions && is_claude(&resolved) {
        let roots = disk_roots();
        if !roots.is_empty() {
            cmd.arg("--add-dir");
            for root in roots {
                cmd.arg(root);
            }
        }
    }

    let dir = cwd
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from));
    if let Some(dir) = dir {
        cmd.cwd(dir);
    }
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
        .map_err(|e| format!("Could not start {}: {e}", resolved.display()))?;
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
