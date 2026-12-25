//! Our name and icon in the Windows volume mixer. The page's sound is played by
//! a WebView2 process that leaves the session unnamed, so Windows lists it as
//! "Microsoft Edge WebView2". Only this app's own sessions are labelled: not
//! another app's WebView2, and not the programs started from our terminals.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use tauri::WebviewWindow;
use windows::core::{implement, Interface, Ref, Result, GUID, HSTRING};
use windows::Wdk::System::Threading::{NtQueryInformationProcess, ProcessBasicInformation};
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::Media::Audio::{
    eRender, IAudioSessionControl, IAudioSessionControl2, IAudioSessionManager2, IAudioSessionNotification,
    IAudioSessionNotification_Impl, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

const NAME: &str = "Claude Terminal";
const GROUP: GUID = GUID::from_u128(0x2f8d4a17_6b3e_4c91_9a05_d7c1e4b86f23);
/// Finds new output devices and anything the notification missed.
const EVERY: Duration = Duration::from_secs(3);

/// Our WebView2 browser process (0 until known). Asked from the webview itself:
/// after an update or restart it may be one the previous run started, so its
/// parent is not necessarily us.
static BROWSER: AtomicU32 = AtomicU32::new(0);

/// Keeps our sessions labelled for as long as the app runs. Every window shares
/// the main window's browser process.
pub fn spawn(window: &WebviewWindow) {
    let _ = window.with_webview(|webview| {
        let mut pid = 0;
        // SAFETY: on the webview's thread; the number is written before the call returns.
        if unsafe { webview.controller().CoreWebView2().and_then(|core| core.BrowserProcessId(&mut pid)) }.is_ok() {
            BROWSER.store(pid, Ordering::Relaxed);
        }
    });
    let _ = std::thread::Builder::new().name("sound-name".into()).spawn(|| {
        let Ok(exe) = std::env::current_exe() else { return };
        let icon = HSTRING::from(format!("{},0", exe.display()));
        // SAFETY: this thread's own COM start, kept for as long as it runs.
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        let mut watched = HashMap::new();
        loop {
            let _ = round(&icon, &mut watched);
            std::thread::sleep(EVERY);
        }
    });
}

/// Told by Windows about every new session of one output device: an open mixer
/// reads the name once, so it has to be there at once.
#[implement(IAudioSessionNotification)]
struct Created {
    icon: HSTRING,
}

impl IAudioSessionNotification_Impl for Created_Impl {
    fn OnSessionCreated(&self, session: Ref<IAudioSessionControl>) -> Result<()> {
        match session.as_ref() {
            Some(session) => label(session, &self.icon),
            None => Ok(()),
        }
    }
}

/// One device's notification, registered for as long as this lives.
struct Watch {
    manager: IAudioSessionManager2,
    created: IAudioSessionNotification,
}

impl Drop for Watch {
    fn drop(&mut self) {
        // SAFETY: the pair that was registered.
        let _ = unsafe { self.manager.UnregisterSessionNotification(&self.created) };
    }
}

/// Watches the output devices and labels the sessions they already have.
fn round(icon: &HSTRING, watched: &mut HashMap<String, Watch>) -> Result<()> {
    // SAFETY: plain Core Audio calls on COM objects owned here; the id is freed.
    unsafe {
        let enumerator: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        let devices = enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)?;
        let mut present = Vec::new();
        for index in 0..devices.GetCount()? {
            let Ok(device) = devices.Item(index) else { continue };
            let Ok(text) = device.GetId() else { continue };
            let id = text.to_string().unwrap_or_default();
            CoTaskMemFree(Some(text.0 as *const _));
            present.push(id.clone());
            let Ok(manager) = device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
            // Listing also arms the notification: Windows sends nothing before.
            let Ok(sessions) = manager.GetSessionEnumerator() else {
                watched.remove(&id);
                continue;
            };
            // A kept manager that stopped answering (sound service restarted) is replaced.
            if !watched.get(&id).is_some_and(|watch| watch.manager.GetSessionEnumerator().is_ok()) {
                watched.remove(&id);
                let created: IAudioSessionNotification = Created { icon: icon.clone() }.into();
                if manager.RegisterSessionNotification(&created).is_ok() {
                    watched.insert(id, Watch { manager: manager.clone(), created });
                }
            }
            for index in 0..sessions.GetCount().unwrap_or(0) {
                if let Ok(session) = sessions.GetSession(index) {
                    let _ = label(&session, icon);
                }
            }
        }
        watched.retain(|id, _| present.contains(id));
    }
    Ok(())
}

/// Names the session if it is ours and still unnamed.
fn label(session: &IAudioSessionControl, icon: &HSTRING) -> Result<()> {
    // SAFETY: calls on a live session; the returned text is freed.
    unsafe {
        let pid = session.cast::<IAudioSessionControl2>()?.GetProcessId()?;
        let browser = BROWSER.load(Ordering::Relaxed);
        // The sound comes from a child of our browser process.
        let ours = pid != 0 && (pid == std::process::id() || (browser != 0 && (pid == browser || parent(pid) == Some(browser))));
        if !ours {
            return Ok(());
        }
        let name = session.GetDisplayName()?;
        let unnamed = name.is_null() || *name.0 == 0;
        CoTaskMemFree(Some(name.0 as *const _));
        if unnamed {
            session.SetDisplayName(&HSTRING::from(NAME), std::ptr::null())?;
            session.SetIconPath(icon, std::ptr::null())?;
            // One line in the mixer, not one per process of ours.
            session.SetGroupingParam(&GROUP, std::ptr::null())?;
        }
    }
    Ok(())
}

/// The process that started this one.
fn parent(pid: u32) -> Option<u32> {
    // SAFETY: a query-only handle, closed below; the structure has the size given.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        // PROCESS_BASIC_INFORMATION: six pointer-sized fields, the last one is the parent's id.
        let mut info = [0usize; 6];
        let mut length = 0;
        let status = NtQueryInformationProcess(handle, ProcessBasicInformation, info.as_mut_ptr().cast(), std::mem::size_of_val(&info) as u32, &mut length);
        let _ = CloseHandle(handle);
        status.is_ok().then_some(info[5] as u32)
    }
}
