//! The WEB view of a pane: a web page shown inside the app's window, in a
//! webview of its own laid over the pane. The page is an ordinary web page:
//! it gets none of the app's commands, and can only go to web addresses.

use serde::Deserialize;
use serde_json::json;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewUrl};

/// Where the page sits in the window, in the page's own (CSS) pixels.
#[derive(Deserialize, Clone, Copy)]
pub struct Place {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn label(id: u32) -> String {
    format!("web-{id}")
}

fn text(err: impl std::fmt::Display) -> String {
    err.to_string()
}

/// Web addresses only, and never the app's own pages (which can use its commands).
pub(crate) fn allowed(url: &Url) -> bool {
    match url.scheme() {
        "about" => true,
        "http" | "https" => url
            .host_str()
            .map(|host| {
                let host = host.to_ascii_lowercase();
                host != "tauri.localhost" && host != "ipc.localhost"
            })
            .unwrap_or(false),
        _ => false,
    }
}

fn parse(url: &str) -> Result<Url, String> {
    let url = Url::parse(url.trim()).map_err(|_| "That is not a web address.".to_string())?;
    if allowed(&url) {
        Ok(url)
    } else {
        Err("Only web addresses (http and https) open here.".to_string())
    }
}

fn view(app: &AppHandle, id: u32) -> Option<Webview> {
    app.get_webview(&label(id))
}

fn put(view: &Webview, place: Place) -> Result<(), String> {
    view.set_position(LogicalPosition::new(place.x, place.y)).map_err(text)?;
    view.set_size(LogicalSize::new(place.width.max(1.0), place.height.max(1.0))).map_err(text)
}

/// Show `url` in the page of pane `id`, making the page the first time.
#[tauri::command(async)]
pub fn web_open(app: AppHandle, id: u32, url: String, place: Place) -> Result<(), String> {
    let url = parse(&url)?;
    if let Some(view) = view(&app, id) {
        put(&view, place)?;
        view.show().map_err(text)?;
        return view.navigate(url).map_err(text);
    }
    let window = app.get_window("main").ok_or("The window is gone.")?;
    let loads = app.clone();
    let titles = app.clone();
    let links = app.clone();
    let builder = WebviewBuilder::new(label(id), WebviewUrl::External(url))
        .on_navigation(allowed)
        .on_page_load(move |_view, payload| {
            let loading = payload.event() == PageLoadEvent::Started;
            let _ = loads.emit_to("main", "web-page", json!({ "id": id, "url": payload.url().as_str(), "loading": loading }));
        })
        .on_document_title_changed(move |_view, title| {
            let _ = titles.emit_to("main", "web-title", json!({ "id": id, "title": title }));
        })
        // A link that asks for a new window opens here instead.
        .on_new_window(move |url, _features| {
            if allowed(&url) {
                if let Some(view) = view(&links, id) {
                    let _ = view.navigate(url);
                }
            }
            NewWindowResponse::Deny
        });
    window
        .add_child(builder, LogicalPosition::new(place.x, place.y), LogicalSize::new(place.width.max(1.0), place.height.max(1.0)))
        .map(|_| ())
        .map_err(text)
}

/// Move the page to `place`, or hide it (None) while its pane is not showing it.
#[tauri::command(async)]
pub fn web_place(app: AppHandle, id: u32, place: Option<Place>) -> Result<(), String> {
    let Some(view) = view(&app, id) else { return Ok(()) };
    match place {
        Some(place) => {
            put(&view, place)?;
            view.show().map_err(text)
        }
        None => view.hide().map_err(text),
    }
}

/// Back, forward, reload or stop.
#[tauri::command(async)]
pub fn web_do(app: AppHandle, id: u32, action: String) -> Result<(), String> {
    let Some(view) = view(&app, id) else { return Ok(()) };
    match action.as_str() {
        "back" => view.eval("window.history.back()").map_err(text),
        "forward" => view.eval("window.history.forward()").map_err(text),
        "stop" => view.eval("window.stop()").map_err(text),
        "reload" => view.reload().map_err(text),
        "focus" => view.set_focus().map_err(text),
        _ => Err(format!("Unknown action {action}")),
    }
}

#[tauri::command(async)]
pub fn web_close(app: AppHandle, id: u32) -> Result<(), String> {
    match view(&app, id) {
        Some(view) => view.close().map_err(text),
        None => Ok(()),
    }
}

/// The app's page loads again and has lost track of its panes: their pages go.
pub fn close_all(app: &AppHandle) {
    for (name, view) in app.webviews() {
        if name.starts_with("web-") {
            let _ = view.close();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_web_addresses_open() {
        assert!(parse("https://example.com/a?b=1").is_ok());
        assert!(parse(" http://localhost:5173 ").is_ok());
        assert!(parse("about:blank").is_ok());
        for bad in ["file:///C:/Windows/win.ini", "tauri://localhost", "http://tauri.localhost/", "https://IPC.localhost/x", "javascript:alert(1)", "example.com", ""] {
            assert!(parse(bad).is_err(), "{bad} should not open");
        }
    }
}
