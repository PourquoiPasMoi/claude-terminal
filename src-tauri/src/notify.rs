//! Getting the user's attention while the window is in the background: a
//! Windows toast notification and a flashing taskbar button. Clicking the
//! toast brings the window back.

use tauri::{AppHandle, Manager, UserAttentionType};

/// Escape text for the toast's XML.
#[cfg(windows)]
fn xml(text: &str) -> String {
    text.chars()
        .take(300)
        .map(|c| match c {
            '&' => "&amp;".to_string(),
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            '"' => "&quot;".to_string(),
            '\'' => "&apos;".to_string(),
            c if (c as u32) < 0x20 && c != '\n' => " ".to_string(),
            c => c.to_string(),
        })
        .collect()
}

#[cfg(windows)]
fn toast(app: &AppHandle, title: &str, body: &str, sound: bool) -> windows::core::Result<()> {
    use windows::core::HSTRING;
    use windows::Data::Xml::Dom::XmlDocument;
    use windows::Foundation::TypedEventHandler;
    use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

    let audio = if sound { "" } else { r#"<audio silent="true"/>"# };
    let content = format!(
        r#"<toast><visual><binding template="ToastGeneric"><text>{}</text><text>{}</text></binding></visual>{audio}</toast>"#,
        xml(title),
        xml(body)
    );
    let doc = XmlDocument::new()?;
    doc.LoadXml(&HSTRING::from(content))?;
    let notification = ToastNotification::CreateToastNotification(&doc)?;
    let handle = app.clone();
    notification.Activated(&TypedEventHandler::new(move |_, _| {
        if let Some(window) = handle.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        Ok(())
    }))?;
    // The id the installer gives the Start menu shortcut (the bundle identifier).
    let id = HSTRING::from(app.config().identifier.as_str());
    ToastNotificationManager::CreateToastNotifierWithId(&id)?.Show(&notification)?;
    // Keep the last few alive so their click handler still runs.
    RECENT.with(|recent| {
        let mut recent = recent.borrow_mut();
        recent.push(notification);
        if recent.len() > 8 {
            recent.remove(0);
        }
    });
    Ok(())
}

#[cfg(windows)]
thread_local! {
    static RECENT: std::cell::RefCell<Vec<windows::UI::Notifications::ToastNotification>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

/// Show a toast (when `toast` is set) and flash the taskbar button.
#[tauri::command]
pub fn attention(app: AppHandle, title: String, body: String, toast: bool, sound: bool) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.request_user_attention(Some(UserAttentionType::Informational));
    }
    #[cfg(windows)]
    if toast {
        self::toast(&app, &title, &body, sound).map_err(|e| e.to_string())?;
    }
    #[cfg(not(windows))]
    let _ = (title, body, toast, sound);
    Ok(())
}
