//! Which conversations are open right now in some `claude` process: this
//! app, another terminal or the Claude app. Claude Code writes
//! `~/.claude/sessions/<pid>.json` (with the conversation's `sessionId`) for
//! every running session; files whose process has exited are ignored.

use std::collections::HashSet;
use std::process::Command;

use serde_json::Value;

use crate::usage::claude_dir;

/// Process ids that are running now, out of `pids`.
fn alive(pids: &[u32]) -> HashSet<u32> {
    if pids.is_empty() {
        return HashSet::new();
    }
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut command = if cfg!(windows) {
        let mut c = Command::new("tasklist");
        c.args(["/FO", "CSV", "/NH"]);
        c
    } else {
        // Every process: `ps -p` fails outright on one out-of-range id.
        let mut c = Command::new("ps");
        c.args(["-A", "-o", "pid="]);
        c
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let Ok(out) = command.output() else {
        return HashSet::new();
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let running: HashSet<u32> = if cfg!(windows) {
        // "image.exe","1234","Console","1","12,345 K"
        text.lines()
            .filter_map(|line| line.split("\",\"").nth(1)?.parse().ok())
            .collect()
    } else {
        text.split_whitespace().filter_map(|p| p.parse().ok()).collect()
    };
    pids.iter().copied().filter(|p| running.contains(p)).collect()
}

/// Ids of the conversations open in a running `claude` process. Runs off the
/// main thread: it starts `ps` / `tasklist`, which takes long enough to
/// freeze the window (and delay typed characters) when done there.
#[tauri::command(async)]
pub fn open_sessions() -> Vec<String> {
    let Some(dir) = claude_dir().map(|d| d.join("sessions")) else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let recorded: Vec<(u32, String)> = entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| {
            let value: Value = serde_json::from_slice(&std::fs::read(e.path()).ok()?).ok()?;
            let pid = u32::try_from(value.get("pid")?.as_u64()?).ok()?;
            let id = value.get("sessionId")?.as_str()?.to_string();
            Some((pid, id))
        })
        .collect();
    let pids: Vec<u32> = recorded.iter().map(|(pid, _)| *pid).collect();
    let running = alive(&pids);
    recorded
        .into_iter()
        .filter(|(pid, _)| running.contains(pid))
        .map(|(_, id)| id)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_process_is_alive_and_a_made_up_one_is_not() {
        let me = std::process::id();
        let running = alive(&[me, 4_000_000_000]);
        assert!(running.contains(&me));
        assert!(!running.contains(&4_000_000_000));
    }

    #[test]
    fn lists_open_sessions_without_failing() {
        println!("open: {:?}", open_sessions());
    }
}
