//! Where conversations are stored. Claude Code always writes them to
//! `~/.claude/projects`; to keep them elsewhere (an external drive, say)
//! that folder is moved there and replaced by a link (a junction on
//! Windows, a symlink on macOS), so Claude Code, this app and the Claude
//! desktop app all keep finding them.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::usage::claude_dir;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInfo {
    /// `~/.claude/projects`.
    link: String,
    /// Where the conversations really are.
    target: String,
    /// They live somewhere else than the default place.
    moved: bool,
    /// The place they are kept is reachable (an external drive is plugged in).
    available: bool,
    bytes: u64,
}

fn projects() -> Result<PathBuf, String> {
    claude_dir().map(|d| d.join("projects")).ok_or_else(|| "No home folder".to_string())
}

fn size_of(dir: &Path) -> (u64, u64) {
    let mut bytes = 0;
    let mut files = 0;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            match entry.metadata() {
                Ok(m) if m.is_dir() => {
                    let (b, f) = size_of(&path);
                    bytes += b;
                    files += f;
                }
                Ok(m) => {
                    bytes += m.len();
                    files += 1;
                }
                Err(_) => {}
            }
        }
    }
    (bytes, files)
}

fn is_link(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(m) => {
            if m.file_type().is_symlink() {
                return true;
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                // FILE_ATTRIBUTE_REPARSE_POINT: a junction.
                return m.file_attributes() & 0x400 != 0;
            }
            #[allow(unreachable_code)]
            false
        }
        Err(_) => false,
    }
}

#[tauri::command(async)]
pub fn storage_info() -> Result<StorageInfo, String> {
    let link = projects()?;
    let moved = is_link(&link);
    let target = if moved { fs::read_link(&link).unwrap_or_else(|_| link.clone()) } else { link.clone() };
    let available = target.is_dir();
    let (bytes, _) = if available { size_of(&target) } else { (0, 0) };
    Ok(StorageInfo {
        link: link.to_string_lossy().into_owned(),
        target: target.to_string_lossy().trim_start_matches(r"\\?\").to_string(),
        moved,
        available,
        bytes,
    })
}

fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)?.flatten() {
        let src = entry.path();
        let dst = to.join(entry.file_name());
        if entry.metadata()?.is_dir() {
            copy_tree(&src, &dst)?;
        } else {
            fs::copy(&src, &dst)?;
        }
    }
    Ok(())
}

fn make_link(link: &Path, target: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let out = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .creation_flags(0x0800_0000)
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stdout).trim().to_string());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        std::os::unix::fs::symlink(target, link).map_err(|e| e.to_string())
    }
}

/// Move the conversations to `folder` (they go into `folder/claude-projects`),
/// or back to the default place when `folder` is empty.
#[tauri::command(async)]
pub fn storage_move(folder: String) -> Result<String, String> {
    let link = projects()?;
    let moved = is_link(&link);
    let current = if moved { fs::read_link(&link).map_err(|e| e.to_string())? } else { link.clone() };
    let back = folder.trim().is_empty();
    let target = if back { link.clone() } else { PathBuf::from(folder.trim()).join("claude-projects") };
    if !back && !PathBuf::from(folder.trim()).is_dir() {
        return Err("That folder does not exist (is the drive plugged in?).".into());
    }
    if target == current {
        return Ok(target.to_string_lossy().into_owned());
    }
    if !current.is_dir() {
        return Err(format!("The conversations are not reachable at {} (is the drive plugged in?).", current.display()));
    }
    let (bytes, files) = size_of(&current);

    // 1. Copy everything to the new place (into a temporary name when going back).
    let staging = if back {
        link.with_file_name(format!("projects.moving-{}", stamp()))
    } else {
        target.clone()
    };
    if staging.exists() && fs::read_dir(&staging).map(|mut d| d.next().is_some()).unwrap_or(false) {
        return Err(format!("{} already exists and is not empty.", staging.display()));
    }
    copy_tree(&current, &staging).map_err(|e| format!("Copying failed: {e}"))?;
    let (copied, copied_files) = size_of(&staging);
    if copied < bytes || copied_files < files {
        let _ = fs::remove_dir_all(&staging);
        return Err("The copy came out incomplete; nothing was changed.".into());
    }

    // 2. Swap: the old place goes away, the link (or the real folder) takes its spot.
    if moved {
        fs::remove_dir(&link)
            .or_else(|_| fs::remove_file(&link))
            .map_err(|e| format!("Cannot replace the old link: {e}"))?;
    } else {
        let old = link.with_file_name(format!("projects.old-{}", stamp()));
        if let Err(e) = fs::rename(&link, &old) {
            if !back {
                let _ = fs::remove_dir_all(&staging);
            }
            return Err(format!(
                "Claude is still using the conversations folder ({e}). Close every Claude session, in this app and elsewhere (the CLI, the Claude app), then try again."
            ));
        }
        // The copy is verified: the old folder can go.
        let _ = fs::remove_dir_all(&old);
    }
    if back {
        fs::rename(&staging, &link).map_err(|e| format!("Cannot move the conversations back: {e}"))?;
    } else {
        make_link(&link, &target)?;
    }
    // 3. The old place, if it was elsewhere, can go too.
    if moved && current != target {
        let _ = fs::remove_dir_all(&current);
    }
    Ok(target.to_string_lossy().into_owned())
}

fn stamp() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}
