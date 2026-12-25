//! The small game window: frameless, above everything, put where you like.

use tauri::window::Color;
use tauri::{AppHandle, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder};

pub const LABEL: &str = "runner";

/// Open it where it was last (`x`, `y`), or bring it forward when it is open.
#[tauri::command]
pub async fn runner_window(app: AppHandle, x: Option<i32>, y: Option<i32>) -> Result<(), String> {
    let text = |err: tauri::Error| err.to_string();
    if let Some(window) = app.get_webview_window(LABEL) {
        window.show().map_err(text)?;
        return window.set_focus().map_err(text);
    }
    let window = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::App("runner.html".into()))
        .title("Claude Terminal")
        .inner_size(420.0, 220.0)
        .decorations(false)
        .always_on_top(true)
        .resizable(false)
        .maximizable(false)
        .background_color(Color(20, 20, 20, 255))
        .visible(false)
        .center()
        .build()
        .map_err(text)?;
    // The saved place counts only while a screen is still there.
    if let (Some(x), Some(y)) = (x, y) {
        let on_screen = window.available_monitors().map_err(text)?.iter().any(|m| {
            let (at, size) = (m.position(), m.size());
            x >= at.x - 40 && y >= at.y && x < at.x + size.width as i32 - 40 && y < at.y + size.height as i32 - 40
        });
        if on_screen {
            window.set_position(PhysicalPosition::new(x, y)).map_err(text)?;
        }
    }
    window.show().map_err(text)?;
    window.set_focus().map_err(text)
}
