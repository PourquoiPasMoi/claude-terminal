//! Files dropped onto the window (or chosen with "+").
//!
//! On Windows the drop reaches the page, not Tauri: WebView2's own window
//! lies over the one Tauri registers for drops. So the page is allowed to
//! take the drop, hands the file objects back to us, and we read their paths.

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request};

/// The most bytes kept for something dropped without a file behind it.
const MAX_SAVED: usize = 100 * 1024 * 1024;

#[derive(Serialize)]
pub struct Dropped {
    path: String,
    name: String,
    dir: bool,
    size: u64,
}

/// What each path is. Paths that are gone or unreadable are left out.
#[tauri::command(async)]
pub fn describe_paths(paths: Vec<String>) -> Vec<Dropped> {
    paths
        .into_iter()
        .take(200)
        .filter_map(|path| {
            let meta = fs::metadata(&path).ok()?;
            let name = PathBuf::from(&path)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.clone());
            Some(Dropped { name, dir: meta.is_dir(), size: if meta.is_dir() { 0 } else { meta.len() }, path })
        })
        .collect()
}

/// A file name that is safe to create, keeping its extension.
fn safe_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { '_' } else { c })
        .collect();
    let clean = clean.trim_matches(|c| c == ' ' || c == '.');
    if clean.is_empty() {
        return "file".to_string();
    }
    let long = clean.chars().count() > 80;
    if !long {
        return clean.to_string();
    }
    let tail: String = clean.chars().rev().take(60).collect::<Vec<_>>().into_iter().rev().collect();
    tail
}

/// Keep a dropped thing that has no file of its own (a picture dragged out of
/// a web page) next to the pasted images.
#[tauri::command]
pub fn save_dropped(request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw bytes".to_string());
    };
    if bytes.len() > MAX_SAVED {
        return Err("too large to copy (over 100 MB)".to_string());
    }
    // Percent-encoded by the page: a header cannot carry every character.
    let raw = request.headers().get("x-name").and_then(|v| v.to_str().ok()).unwrap_or("file");
    let name = safe_name(&decode(raw));
    let dir = std::env::temp_dir().join("claude-terminal").join("pasted");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let path = dir.join(format!("{stamp}-{name}"));
    fs::write(&path, bytes).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

fn decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if let Some(n) = bytes.get(i + 1..i + 3).and_then(|h| std::str::from_utf8(h).ok()).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(n);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Let the page receive dropped files, and answer it with their paths.
#[cfg(windows)]
pub fn enable(window: &tauri::WebviewWindow) {
    use tauri::Emitter;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller4, ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs2,
    };
    use webview2_com::WebMessageReceivedEventHandler;
    use windows_core::{Interface, PWSTR};

    #[derive(Serialize, Clone)]
    struct Paths {
        id: u64,
        paths: Vec<String>,
    }

    fn taken(text: PWSTR) -> String {
        webview2_com::take_pwstr(text)
    }

    let target = window.clone();
    let done = window.with_webview(move |platform| unsafe {
        let controller = platform.controller();
        if let Ok(controller) = controller.cast::<ICoreWebView2Controller4>() {
            let _ = controller.SetAllowExternalDrop(true);
        }
        let Ok(webview) = controller.CoreWebView2() else { return };
        let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            // Every message of the page passes here, Tauri's own among them.
            // Ours is a string: the handler Tauri added before this one fails
            // on anything else, and the event stops there.
            let mut text = PWSTR::null();
            if args.TryGetWebMessageAsString(&mut text).is_err() {
                return Ok(());
            }
            let Some(id) = taken(text).strip_prefix("claude-terminal:dropped:").and_then(|n| n.parse::<u64>().ok()) else {
                return Ok(());
            };
            // Only our own page may ask where files live.
            let mut source = PWSTR::null();
            args.Source(&mut source)?;
            let source = taken(source);
            if !(source.starts_with("http://tauri.localhost") || source.starts_with("https://tauri.localhost") || (cfg!(debug_assertions) && source.starts_with("http://localhost:"))) {
                return Ok(());
            }
            let objects = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>()?.AdditionalObjects()?;
            let mut count = 0;
            objects.Count(&mut count)?;
            let paths = (0..count.min(200))
                .map(|i| {
                    let path = objects.GetValueAtIndex(i).and_then(|o| o.cast::<ICoreWebView2File>()).and_then(|file| {
                        let mut path = PWSTR::null();
                        file.Path(&mut path)?;
                        Ok(taken(path))
                    });
                    path.unwrap_or_default()
                })
                .collect();
            let _ = target.emit("dropped-paths", Paths { id, paths });
            Ok(())
        }));
        let mut token = 0i64;
        let _ = webview.add_WebMessageReceived(&handler, &mut token);
    });
    if let Err(err) = done {
        eprintln!("drag and drop: {err}");
    }
}

#[cfg(not(windows))]
pub fn enable(_window: &tauri::WebviewWindow) {}

#[cfg(test)]
mod tests {
    use super::{decode, safe_name};

    #[test]
    fn names_are_made_safe() {
        assert_eq!(safe_name("a/b:c?.png"), "a_b_c_.png");
        assert_eq!(safe_name("  ..  "), "file");
        assert_eq!(safe_name(&format!("{}.pdf", "x".repeat(200))).chars().count(), 60);
        assert_eq!(decode("caf%C3%A9%20menu.pdf"), "café menu.pdf");
        assert_eq!(decode("100%"), "100%");
    }
}
