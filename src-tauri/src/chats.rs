//! Conversations that belong to no project. The CLI always needs a working
//! folder, so they all run in one of the app's own, which the rest of the app
//! (linked computers, usage, learning) does not count as a project.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

static HOME: OnceLock<PathBuf> = OnceLock::new();

pub fn init(data: &Path) {
    let _ = HOME.set(data.join("chats"));
}

/// The folder they run in, made when first asked for.
#[tauri::command]
pub fn chats_dir() -> Result<String, String> {
    let dir = HOME.get().ok_or("The app's data folder is not known.")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("Cannot make the chats folder: {e}"))?;
    Ok(dir.to_string_lossy().into_owned())
}

/// Is `dir`, one of Claude's conversation folders, the one of these chats?
pub(crate) fn is_store(dir: &Path) -> bool {
    HOME.get().is_some_and(|home| stores(home, dir))
}

/// Is `path` the folder the chats run in?
pub(crate) fn is_home(path: &str) -> bool {
    HOME.get().is_some_and(|home| crate::netsync::same_path(path, &home.to_string_lossy()))
}

fn stores(home: &Path, dir: &Path) -> bool {
    let own = crate::usage::project_dir(&home.to_string_lossy());
    match (dir.file_name(), own.as_deref().and_then(Path::file_name)) {
        (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_apps_own_folder_is_left_out() {
        let home = Path::new("/data/app/chats");
        let named = |name: &str| Path::new("/claude/projects").join(name);
        assert!(stores(home, &named("-data-app-chats")));
        assert!(!stores(home, &named("-home-me-chats")));
    }
}
