mod account;
mod agents;
mod bili;
mod brain;
mod braingraph;
mod consolidate;
mod merge;
mod sources;
mod together;
mod vault;
mod brief;
mod bundle;
mod chat;
mod chats;
mod claude_settings;
mod chatsync;
mod commands;
mod complete;
mod deleted;
mod digest;
mod dropped;
mod edits;
mod export;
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
mod journal;
mod link;
mod memops;
mod pending;
mod unfinished;
mod live;
mod notify;
mod plans;
mod questions;
mod web;
mod privacy;
mod pty;
mod recall;
mod rehome;
mod runner;
mod sessions;
#[cfg(windows)]
mod sound_name;
mod setup;
mod storage;
mod subagents;
mod trace;
mod tray;
mod updater;
mod usage;

use tauri::webview::PageLoadEvent;
use tauri::{Emitter, Manager, RunEvent};

/// Native "choose a folder" dialog, for the project Claude works in unless
/// `title` says something else.
#[tauri::command]
async fn pick_folder(start: Option<String>, title: Option<String>) -> Option<String> {
    let mut dialog = rfd::AsyncFileDialog::new().set_title(title.as_deref().unwrap_or("Choose a project folder"));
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
                chats::init(&dir);
                edits::init(&dir);
                journal::init(&dir);
                rehome::init(&dir);
                filesync::init(dir.clone());
                agents::init(app.handle(), &dir);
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
                // The volume mixer shows our name, not WebView2's.
                #[cfg(windows)]
                sound_name::spawn(&window);
                dropped::enable(&window);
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
            // The game window just closes.
            if window.label() != "main" {
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if let Some(game) = window.app_handle().get_webview_window(runner::LABEL) {
                    let _ = game.close();
                }
                api.prevent_close();
                let _ = window.emit("close-requested", ());
            }
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == PageLoadEvent::Started {
                webview.state::<pty::PtyState>().kill_all();
                web::close_all(webview.app_handle());
            }
        })
        .invoke_handler({
            let commands: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> = Box::new(tauri::generate_handler![
            pty::pty_spawn,
            pty::shell_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            web::web_open,
            web::web_place,
            web::web_do,
            web::web_close,
            pick_folder,
            default_cwd,
            chats::chats_dir,
            rehome::chat_project_plan,
            rehome::chat_project_make,
            usage::project_usage,
            bili::bili_status,
            commands::list_commands,
            complete::claude_commands,
            complete::mention_files,
            dropped::describe_paths,
            dropped::save_dropped,
            files::read_file,
            edits::editor_folder,
            edits::editor_open,
            edits::editor_bytes,
            edits::editor_stat,
            edits::editor_save,
            edits::editor_history,
            edits::editor_version,
            edits::editor_diff,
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
            subagents::subagents_list,
            trace::agent_trace,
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
            runner::runner_window,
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
            learn::learn_past_state,
            privacy::learn_private,
            privacy::learn_private_set,
            privacy::brain_privacy_scan,
            deleted::brain_delete,
            deleted::brain_purge,
            deleted::brain_held,
            pending::brain_pending,
            pending::brain_pending_resolve,
            deleted::brain_held_resolve,
            vault::vault_status,
            vault::vault_create,
            vault::vault_unlock,
            vault::vault_lock,
            vault::vault_change_passphrase,
            vault::vault_protect,
            vault::vault_unprotect,
            learn::learn_model,
            learn::learn_estimate,
            learn::learn_everything_plan,
            learn::learn_everything,
            learn::learn_import_export,
            learn::brain_consolidate,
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
            questions::questions_load,
            questions::questions_change,
            together::brain_sync,
            together::brain_join_status,
            braingraph::brain_graph,
            braingraph::brain_note,
            braingraph::brain_history,
            toolsync::toolsync_check,
            toolsync::toolsync_install,
            toolsync::toolsync_forget,
            toolsync::toolsync_setup_dir,
            storage::storage_info,
            storage::storage_move,
            agents::agents_status,
            agents::agent_install_plan,
            agents::agent_install,
            agents::agent_login,
            agents::agent_login_cancel,
            agents::agent_logout,
            agents::agent_connect,
            agents::agent_usage,
            agents::agent_runs,
            agents::agent_run_since,
            agents::agent_stop,
            agents::agent_answer,
            ]);
            // The web pages shown in a pane are not the app: they get no commands.
            move |invoke| {
                if invoke.message.webview_ref().label().starts_with("web-") {
                    invoke.resolver.reject("Not available to web pages.");
                    return true;
                }
                commands(invoke)
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Claude Terminal")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<pty::PtyState>().kill_all();
                agents::stop_all(app);
            }
        });
}
