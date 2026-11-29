//! Claude Code's own user settings (`~/.claude/settings.json`) that clash
//! with "Skip all permission checks".
//!
//! `permissions.blockReadsOutsideWorkingDirectories` keeps asking before any
//! command that reads outside the project, or that Claude cannot fully
//! analyse (a heredoc, a `cd` into a computed path...), even when Claude runs
//! with `--dangerously-skip-permissions`. A `--settings` file cannot turn it
//! back off, so the only fix is to remove it from the user settings, which
//! the app does only when asked.

use std::path::PathBuf;

use serde_json::Value;

use crate::usage::claude_dir;

const KEY: &str = "blockReadsOutsideWorkingDirectories";

fn settings_path() -> Option<PathBuf> {
    claude_dir().map(|d| d.join("settings.json"))
}

fn read_settings() -> Result<Option<(PathBuf, Value)>, String> {
    let Some(path) = settings_path() else {
        return Ok(None);
    };
    let Ok(bytes) = std::fs::read(&path) else {
        return Ok(None);
    };
    let value = serde_json::from_slice(&bytes)
        .map_err(|e| format!("{} is not valid JSON: {e}", path.display()))?;
    Ok(Some((path, value)))
}

fn blocks(settings: &Value) -> bool {
    settings
        .get("permissions")
        .and_then(|p| p.get(KEY))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// True when the user settings make Claude ask before reads outside the project.
#[tauri::command]
pub fn outside_reads_blocked() -> bool {
    matches!(read_settings(), Ok(Some((_, ref settings))) if blocks(settings))
}

/// Remove that one setting, keeping everything else as it was. A copy of the
/// file as it was is kept next to it (`settings.json.bak`).
#[tauri::command]
pub fn allow_outside_reads() -> Result<(), String> {
    let Some((path, mut settings)) = read_settings()? else {
        return Ok(());
    };
    if !blocks(&settings) {
        return Ok(());
    }
    if let Some(permissions) = settings.get_mut("permissions").and_then(Value::as_object_mut) {
        permissions.remove(KEY);
    }
    let backup = path.with_extension("json.bak");
    std::fs::copy(&path, &backup).map_err(|e| format!("could not back up {}: {e}", path.display()))?;
    let mut text = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    text.push('\n');
    std::fs::write(&path, text).map_err(|e| format!("could not write {}: {e}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sees_the_block_only_when_it_is_on() {
        assert!(blocks(&json!({ "permissions": { KEY: true } })));
        assert!(!blocks(&json!({ "permissions": { KEY: false } })));
        assert!(!blocks(&json!({ "permissions": {} })));
        assert!(!blocks(&json!({})));
    }
}
