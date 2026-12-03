//! The tray icon with its menu, starting with Windows, and starting hidden
//! in the tray when Windows launches the app.

use std::process::Command;

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime, Wry};

const RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
const RUN_VALUE: &str = "Claude Terminal";

/// The argument the Windows start-up entry passes when the app should
/// start hidden in the tray.
pub const MINIMIZED_ARG: &str = "--minimized";

/// Menu items whose state the UI changes.
pub struct TrayItems {
    mute: CheckMenuItem<Wry>,
}

pub fn show_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn toggle_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main") {
        let visible = window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false);
        if visible {
            let _ = window.hide();
        } else {
            show_window(app);
        }
    }
}

pub fn create(app: &AppHandle<Wry>) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show Claude Terminal", true, None::<&str>)?;
    let new = MenuItem::with_id(app, "new", "New session", true, None::<&str>)?;
    let dashboard = MenuItem::with_id(app, "dashboard", "Dashboard", true, None::<&str>)?;
    let prompts = MenuItem::with_id(app, "prompts", "Saved prompts", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "Settings", true, None::<&str>)?;
    let mute = CheckMenuItem::with_id(app, "mute", "Mute sounds", true, false, None::<&str>)?;
    let updates = MenuItem::with_id(app, "updates", "Check for updates", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &show,
            &PredefinedMenuItem::separator(app)?,
            &new,
            &dashboard,
            &prompts,
            &settings,
            &PredefinedMenuItem::separator(app)?,
            &mute,
            &updates,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("Claude Terminal")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_window(app),
            // The window decides: it asks first when Claude is still working.
            "quit" => {
                show_window(app);
                let _ = app.emit("tray", "quit".to_string());
            }
            other => {
                // Everything else is done by the window: bring it up and tell it.
                if other != "mute" {
                    show_window(app);
                }
                let _ = app.emit("tray", other.to_string());
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    app.manage(TrayItems { mute });
    Ok(())
}

/// Hover text of the tray icon (what Claude is doing), and the mute tick.
#[tauri::command]
pub fn tray_state(app: AppHandle, tooltip: String, muted: bool) {
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(tooltip.chars().take(120).collect::<String>()));
    }
    if let Some(items) = app.try_state::<TrayItems>() {
        let _ = items.mute.set_checked(muted);
    }
}

fn reg(args: &[&str]) -> std::io::Result<std::process::Output> {
    let mut command = Command::new("reg");
    command.args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    command.output()
}

/// macOS: the LaunchAgent that opens the app when you log in.
#[cfg(target_os = "macos")]
fn launch_agent() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join("Library/LaunchAgents/dev.claudeterminal.app.plist"))
}

/// Whether the app starts with the system, and whether it then starts hidden.
#[tauri::command]
pub fn autostart_get() -> (bool, bool) {
    #[cfg(target_os = "macos")]
    {
        match launch_agent().and_then(|p| std::fs::read_to_string(p).ok()) {
            Some(text) => (true, text.contains(MINIMIZED_ARG)),
            None => (false, false),
        }
    }
    #[cfg(not(target_os = "macos"))]
    match reg(&["query", RUN_KEY, "/v", RUN_VALUE]) {
        Ok(out) if out.status.success() => {
            let text = String::from_utf8_lossy(&out.stdout);
            (true, text.contains(MINIMIZED_ARG))
        }
        _ => (false, false),
    }
}

/// Start with the system (or not); `minimized` starts it hidden in the tray.
#[tauri::command]
pub fn autostart_set(enabled: bool, minimized: bool) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    {
        let path = launch_agent().ok_or("No home folder")?;
        if !enabled {
            let _ = std::fs::remove_file(&path);
            return Ok(());
        }
        let extra = if minimized { format!("<string>{MINIMIZED_ARG}</string>") } else { String::new() };
        let plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.claudeterminal.app</string>
  <key>ProgramArguments</key><array><string>{}</string>{extra}</array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
"#,
            exe.display()
        );
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        std::fs::write(&path, plist).map_err(|e| format!("Cannot change the start-up setting: {e}"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        if !enabled {
            let _ = reg(&["delete", RUN_KEY, "/v", RUN_VALUE, "/f"]);
            return Ok(());
        }
        let mut data = format!("\"{}\"", exe.display());
        if minimized {
            data.push(' ');
            data.push_str(MINIMIZED_ARG);
        }
        let out = reg(&["add", RUN_KEY, "/v", RUN_VALUE, "/t", "REG_SZ", "/d", &data, "/f"])
            .map_err(|e| format!("Cannot change the start-up setting: {e}"))?;
        if !out.status.success() {
            return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
        }
        Ok(())
    }
}

/// Quit for real (after the window has checked nothing is running).
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

/// Close the app and start it again (used after switching the design).
#[tauri::command]
pub fn restart_app(app: AppHandle) {
    app.restart();
}

/// Whether the window is on screen (not hidden in the tray).
#[tauri::command]
pub fn window_shown(app: AppHandle) -> bool {
    app.get_webview_window("main").map(|w| w.is_visible().unwrap_or(true)).unwrap_or(true)
}

/// Hide the window to the tray (used for "close to tray").
#[tauri::command]
pub fn hide_to_tray(app: AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}
