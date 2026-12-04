mod account;
mod bili;
mod brain;
mod bundle;
mod chat;
mod claude_settings;
mod chatsync;
mod commands;
mod files;
mod filesync;
mod git;
mod github;
mod hooks;
mod netsync;
mod notices;
mod projectmap;
mod toolsync;
mod learn;
mod link;
mod live;
mod notify;
mod plans;
mod pty;
mod sessions;
mod setup;
mod storage;
mod tray;
mod updater;
mod usage;

use tauri::webview::PageLoadEvent;
use tauri::{Emitter, Manager, RunEvent};

/// Native "choose a folder" dialog for picking the project Claude works in.
#[tauri::command]
async fn pick_folder(start: Option<String>) -> Option<String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_title("Choose a project folder");
    if let Some(start) = start.filter(|s| std::path::Path::new(s).is_dir()) {
        dialog = dialog.set_directory(start);
    }
    dialog
        .pick_folder()
        .await
        .map(|handle| handle.path().to_string_lossy().into_owned())
}

/// Folder to start in: first command-line argument if it is a folder
/// (so "Open with Claude Terminal" can work later), otherwise the home folder.
#[tauri::command]
fn default_cwd() -> String {
    std::env::args()
        .nth(1)
        .filter(|a| std::path::Path::new(a).is_dir())
        .or_else(|| std::env::var("USERPROFILE").ok())
        .or_else(|| std::env::var("HOME").ok())
        .unwrap_or_else(|| ".".to_string())
}

pub fn run() {
    pty::adopt_shell_path();
    tauri::Builder::default()
        // Starting the app again (or Windows starting it) brings up the one
        // already running instead of a second copy.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| tray::show_window(app)))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(pty::PtyState::default())
        .manage(usage::UsageCache::default())
        .manage(github::GitHubState::default())
        .manage(sessions::SessionCache::default())
        .manage(sessions::SearchCache::default())
        .manage(netsync::NetSync::default())
        .manage(brain::Brain::default())
        .manage(plans::PlanMode::default())
        .manage(updater::Pending::default())
        .setup(|app| {
            if let Ok(dir) = app.path().app_data_dir() {
                filesync::init(dir.clone());
                notices::init(dir, Some(app.handle().clone()));
            }
            let server = hooks::start(app.handle().clone())?;
            app.manage(server);
            if let Err(err) = tray::create(app.handle()) {
                eprintln!("tray icon: {err}");
            }
            // The window starts hidden; show it unless Windows started the
            // app with "start in the tray".
            let minimized = std::env::args().any(|a| a == tray::MINIMIZED_ARG);
            if let Some(window) = app.get_webview_window("main") {
                if !minimized {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            Ok(())
        })
        // A (re)loading page has lost track of its sessions: end them so no
        // Claude process is left running without a window.
        // Closing the window (the X, Alt+F4, the taskbar) is handled by the
        // page: it hides to the tray or asks before quitting.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.emit("close-requested", ());
            }
        })
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Started {
                webview.state::<pty::PtyState>().kill_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pick_folder,
            default_cwd,
            usage::project_usage,
            bili::bili_status,
            commands::list_commands,
            files::read_file,
            projectmap::map_scan,
            projectmap::map_load,
            projectmap::map_save,
            files::reveal_file,
            files::save_image,
            files::save_text,
            files::open_path,
            files::open_terminal,
            git::git_status,
            git::git_diff,
            git::git_commit,
            git::git_discard,
            notify::attention,
            sessions::search_sessions,
            chat::chat_since,
            chat::chat_before,
            chat::vision_since,
            usage::usage_history,
            usage::session_time,
            github::github_accounts,
            github::github_repo,
            github::github_tree,
            github::github_file,
            github::github_readme,
            github::github_render,
            github::open_url,
            git::git_tree,
            git::git_overview,
            usage::project_stats,
            sessions::list_dir,
            sessions::list_sessions,
            live::open_sessions,
            claude_settings::outside_reads_blocked,
            claude_settings::allow_outside_reads,
            sessions::read_session,
            sessions::delete_session,
            account::plan_usage,
            account::context_info,
            updater::app_version,
            updater::update_check,
            updater::update_install,
            updater::open_releases,
            tray::tray_state,
            tray::autostart_get,
            tray::autostart_set,
            tray::hide_to_tray,
            tray::quit_app,
            tray::restart_app,
            tray::window_shown,
            netsync::netsync_hostname,
            netsync::netsync_start,
            netsync::netsync_stop,
            netsync::netsync_peers,
            netsync::netsync_remote_index,
            netsync::usage_peers,
            netsync::netsync_fetch,
            netsync::netsync_tree,
            bundle::netsync_get_project,
            bundle::netsync_stop_copy,
            netsync::link_pair,
            netsync::link_pair_answer,
            netsync::link_forget,
            netsync::link_invite_start,
            netsync::link_invite_stop,
            netsync::link_invite_join,
            learn::learn_configure,
            learn::learn_run,
            learn::learn_past_count,
            learn::learn_past,
            learn::learn_past_on,
            filesync::filesync_list,
            filesync::filesync_set,
            filesync::filesync_allow,
            filesync::filesync_dismiss,
            filesync::filesync_backups,
            filesync::filesync_run,
            filesync::filesync_configure,
            filesync::project_sync_now,
            notices::notices_list,
            notices::notices_post,
            notices::notices_read,
            notices::notices_clear,
            setup::project_setup_plan,
            setup::project_setup,
            netsync::netsync_sync,
            netsync::netsync_allow_firewall,
            brain::brain_configure,
            plans::plan_load,
            plans::plan_change,
            plans::plan_configure,
            brain::brain_sync,
            toolsync::toolsync_check,
            toolsync::toolsync_install,
            toolsync::toolsync_forget,
            toolsync::toolsync_setup_dir,
            storage::storage_info,
            storage::storage_move,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Claude Terminal")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<pty::PtyState>().kill_all();
            }
        });
}
