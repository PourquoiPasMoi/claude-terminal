//! Built-in updates from GitHub Releases.
//!
//! The app reads `latest.json` from the newest release (about 1 KB). An update
//! is only installed if its installer is signed with the project's private key
//! (checked against the public key in tauri.conf.json), so nobody else can
//! push an update.

use std::sync::Mutex;

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::pty::PtyState;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    current: String,
    notes: Option<String>,
    date: Option<String>,
}

/// Update found by the last check, kept so "install" does not ask GitHub again.
#[derive(Default)]
pub struct Pending(Mutex<Option<Update>>);

fn friendly(e: tauri_plugin_updater::Error) -> String {
    let text = e.to_string();
    let lower = text.to_ascii_lowercase();
    if lower.contains("signature") {
        "The update's signature did not match, so it was not installed.".into()
    } else if ["network", "connect", "dns", "request", "timed out"]
        .iter()
        .any(|w| lower.contains(w))
    {
        "Could not reach GitHub. Check your connection and try again.".into()
    } else {
        format!("Update failed: {text}")
    }
}

#[tauri::command]
pub fn app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

/// Ask GitHub whether a newer version exists.
#[tauri::command]
pub async fn update_check(app: AppHandle, pending: State<'_, Pending>) -> Result<Option<UpdateInfo>, String> {
    let update = app.updater().map_err(friendly)?.check().await.map_err(friendly)?;
    let info = update.as_ref().map(|u| UpdateInfo {
        version: u.version.clone(),
        current: u.current_version.clone(),
        notes: u.body.clone(),
        date: u.date.map(|d| d.to_string()),
    });
    *pending.0.lock().map_err(|_| "poisoned")? = update;
    Ok(info)
}

/// Download, verify and install the update, then restart. Progress goes to
/// `on_progress` as `{ received, total }` and finally `{ stage: "installing" }`.
#[tauri::command]
pub async fn update_install(
    app: AppHandle,
    pending: State<'_, Pending>,
    on_progress: Channel<serde_json::Value>,
) -> Result<(), String> {
    let stored = pending.0.lock().map_err(|_| "poisoned")?.take();
    let update = match stored {
        Some(update) => update,
        None => app
            .updater()
            .map_err(friendly)?
            .check()
            .await
            .map_err(friendly)?
            .ok_or("You already have the latest version.")?,
    };

    let mut received = 0u64;
    let progress = on_progress.clone();
    let bytes = update
        .download(
            move |chunk, total| {
                received += chunk as u64;
                let _ = progress.send(serde_json::json!({ "received": received, "total": total }));
            },
            || {},
        )
        .await
        .map_err(friendly)?;

    let _ = on_progress.send(serde_json::json!({ "stage": "installing" }));
    // End the Claude sessions cleanly before the installer replaces the exe.
    app.state::<PtyState>().kill_all();
    update.install(bytes).map_err(friendly)?;
    app.restart();
}
