//! File helpers for the UI: previewing files Claude touched, revealing them
//! in Explorer, and saving pasted images so Claude can be given their path.

use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};

const MAX_TEXT: usize = 400 * 1024;
const MAX_IMAGE: u64 = 12 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
    /// "text", "image" or "binary".
    kind: &'static str,
    text: String,
    /// `data:` URL for images.
    data: String,
    size: u64,
    truncated: bool,
}

pub(crate) fn image_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

pub(crate) fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(ALPHABET[(b[0] >> 2) as usize] as char);
        out.push(ALPHABET[(((b[0] & 0x03) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[(((b[1] & 0x0f) << 2) | (b[2] >> 6)) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[(b[2] & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

#[tauri::command(async)]
pub fn read_file(path: String) -> Result<FileView, String> {
    let path = Path::new(&path);
    let meta = fs::metadata(path).map_err(|e| format!("Cannot open file: {e}"))?;
    if !meta.is_file() {
        return Err("Not a file".to_string());
    }
    let size = meta.len();
    let mut view = FileView {
        kind: "binary",
        text: String::new(),
        data: String::new(),
        size,
        truncated: false,
    };

    if let Some(mime) = image_mime(path) {
        if size <= MAX_IMAGE {
            let bytes = fs::read(path).map_err(|e| e.to_string())?;
            view.kind = "image";
            view.data = format!("data:{mime};base64,{}", base64(&bytes));
        }
        return Ok(view);
    }

    let bytes = fs::read(path).map_err(|e| e.to_string())?;
    let head = &bytes[..bytes.len().min(MAX_TEXT)];
    if head.contains(&0) {
        return Ok(view);
    }
    view.kind = "text";
    view.truncated = bytes.len() > MAX_TEXT;
    view.text = String::from_utf8_lossy(head).into_owned();
    Ok(view)
}

/// Show a file in Explorer (Windows) or Finder (macOS), selected.
#[tauri::command]
pub fn reveal_file(path: String) -> Result<(), String> {
    let path = native(&path);
    if !Path::new(&path).exists() {
        return Err("File no longer exists".to_string());
    }
    #[cfg(windows)]
    let result = std::process::Command::new("explorer").arg("/select,").arg(&path).spawn();
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg("-R").arg(&path).spawn();
    #[cfg(not(any(windows, target_os = "macos")))]
    let result = std::process::Command::new("xdg-open")
        .arg(Path::new(&path).parent().unwrap_or(Path::new(&path)))
        .spawn();
    result.map(|_| ()).map_err(|e| e.to_string())
}

/// A path with the platform's own separators.
pub(crate) fn native(path: &str) -> String {
    if cfg!(windows) {
        path.replace('/', "\\")
    } else {
        path.to_string()
    }
}

/// Save an image pasted from the clipboard into the temp folder and return
/// its path. The body is the raw image bytes; `x-ext` names the extension.
#[tauri::command]
pub fn save_image(request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw image bytes".to_string());
    };
    if bytes.is_empty() {
        return Err("empty image".to_string());
    }
    let ext: String = request
        .headers()
        .get("x-ext")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("png")
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(5)
        .collect();
    let ext = if ext.is_empty() { "png".to_string() } else { ext };

    let dir = std::env::temp_dir().join("claude-terminal").join("pasted");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("image-{stamp}.{ext}"));
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

/// Ask where to save `content` (a conversation export) and write it there.
/// Returns the chosen path, or None when the dialog was cancelled.
#[tauri::command]
pub async fn save_text(name: String, content: String, kind: String) -> Result<Option<String>, String> {
    let (label, ext) = match kind.as_str() {
        "html" => ("Web page", "html"),
        _ => ("Markdown", "md"),
    };
    let mut dialog = rfd::AsyncFileDialog::new()
        .set_title("Export conversation")
        .set_file_name(&name)
        .add_filter(label, &[ext]);
    if let Some(docs) = std::env::var_os("USERPROFILE").map(|h| Path::new(&h).join("Documents")) {
        if docs.is_dir() {
            dialog = dialog.set_directory(docs);
        }
    }
    let Some(handle) = dialog.save_file().await else {
        return Ok(None);
    };
    let path = handle.path().to_path_buf();
    fs::write(&path, content).map_err(|e| format!("Cannot save the file: {e}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Open a file or folder with its default program (a folder opens in
/// Explorer or Finder).
#[tauri::command]
pub fn open_path(path: String) -> Result<(), String> {
    let path = native(&path);
    if !Path::new(&path).exists() {
        return Err("No longer exists".to_string());
    }
    #[cfg(windows)]
    let program = "explorer";
    #[cfg(target_os = "macos")]
    let program = "open";
    #[cfg(not(any(windows, target_os = "macos")))]
    let program = "xdg-open";
    std::process::Command::new(program)
        .arg(&path)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Open a terminal in a folder: Windows Terminal (or PowerShell) on
/// Windows, Terminal on macOS.
#[tauri::command]
pub fn open_terminal(dir: String) -> Result<(), String> {
    let dir = native(&dir);
    let dir = if Path::new(&dir).is_dir() {
        dir
    } else {
        Path::new(&dir)
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .ok_or("No such folder")?
    };
    #[cfg(windows)]
    {
        if std::process::Command::new("wt.exe").arg("-d").arg(&dir).spawn().is_ok() {
            return Ok(());
        }
        // A console program started from a windowed one gets its own console.
        std::process::Command::new("powershell.exe")
            .arg("-NoExit")
            .current_dir(&dir)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-a", "Terminal"])
            .arg(&dir)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        std::process::Command::new("x-terminal-emulator")
            .current_dir(&dir)
            .spawn()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
}
