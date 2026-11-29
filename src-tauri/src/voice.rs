//! Spoken replies through Voicebox (https://github.com/jamiepine/voicebox, MIT).
//!
//! Voicebox is a separate desktop app that runs the small speech models and
//! serves them on 127.0.0.1:17493. This module installs it when the user asks
//! to, checks that it runs, and asks it for speech. The page plays the audio
//! itself, so the orb can move with it.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tauri::ipc::{Channel, Response};
use tauri::State;

const BASE: &str = "http://127.0.0.1:17493";
const CLIENT_ID: &str = "claude-terminal";
const RELEASES: &str = "https://api.github.com/repos/jamiepine/voicebox/releases/latest";
/// The small models: speech (82M) and transcription (base).
const MODELS: [&str; 2] = ["kokoro", "whisper-base"];

/// What Voicebox's own autoplay was set to before this app switched it off.
#[derive(Default)]
pub struct Voice {
    autoplay: Mutex<Option<bool>>,
}

fn client(timeout: u64) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(timeout))
        .build()
        .map_err(|e| e.to_string())
}

fn local(client: &reqwest::Client, method: reqwest::Method, path: &str) -> reqwest::RequestBuilder {
    client
        .request(method, format!("{BASE}{path}"))
        .header("X-Voicebox-Client-Id", CLIENT_ID)
}

async fn get_json(path: &str) -> Result<Value, String> {
    let c = client(8)?;
    let res = local(&c, reqwest::Method::GET, path).send().await.map_err(|_| "Voicebox is not running".to_string())?;
    if !res.status().is_success() {
        return Err(format!("Voicebox answered {} for {path}", res.status()));
    }
    res.json::<Value>().await.map_err(|e| e.to_string())
}

async fn send_json(method: reqwest::Method, path: &str, body: &Value) -> Result<Value, String> {
    let c = client(20)?;
    let mut req = local(&c, method, path);
    if !body.is_null() {
        req = req.json(body);
    }
    let res = req.send().await.map_err(|_| "Voicebox is not running".to_string())?;
    let status = res.status();
    let text = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Voicebox answered {status} for {path}: {}", text.chars().take(160).collect::<String>()));
    }
    Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
}

async fn running() -> bool {
    get_json("/health").await.is_ok()
}

/// Where the Voicebox program is installed, when it is.
fn installed_exe() -> Option<PathBuf> {
    let mut places: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        for var in ["ProgramFiles", "LOCALAPPDATA"] {
            if let Ok(dir) = std::env::var(var) {
                places.push(PathBuf::from(&dir).join("Voicebox").join("voicebox.exe"));
                places.push(PathBuf::from(&dir).join("Programs").join("Voicebox").join("voicebox.exe"));
            }
        }
    }
    #[cfg(target_os = "macos")]
    places.push(PathBuf::from("/Applications/Voicebox.app"));
    places.into_iter().find(|p| p.exists())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelState {
    name: String,
    downloaded: bool,
    downloading: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStatus {
    /// This system can run the installer from here (Windows).
    can_install: bool,
    installed: bool,
    running: bool,
    models: Vec<ModelState>,
    /// Names of the voice profiles Voicebox has.
    profiles: Vec<String>,
}

async fn model_states() -> Vec<ModelState> {
    let Ok(status) = get_json("/models/status").await else { return Vec::new() };
    let list = status.get("models").and_then(Value::as_array).cloned().unwrap_or_default();
    MODELS
        .iter()
        .map(|name| {
            let found = list.iter().find(|m| m.get("model_name").and_then(Value::as_str) == Some(name));
            ModelState {
                name: (*name).to_string(),
                downloaded: found.and_then(|m| m.get("downloaded")).and_then(Value::as_bool).unwrap_or(false),
                downloading: found.and_then(|m| m.get("downloading")).and_then(Value::as_bool).unwrap_or(false),
            }
        })
        .collect()
}

async fn profile_names() -> Vec<String> {
    get_json("/profiles")
        .await
        .ok()
        .and_then(|v| v.as_array().cloned())
        .map(|list| list.iter().filter_map(|p| p.get("name").and_then(Value::as_str).map(str::to_string)).collect())
        .unwrap_or_default()
}

#[tauri::command(async)]
pub async fn voice_status() -> VoiceStatus {
    let up = running().await;
    VoiceStatus {
        can_install: cfg!(windows),
        installed: installed_exe().is_some() || up,
        running: up,
        models: if up { model_states().await } else { Vec::new() },
        profiles: if up { profile_names().await } else { Vec::new() },
    }
}

// ---- install -----------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallInfo {
    version: String,
    name: String,
    url: String,
    size: u64,
}

async fn newest_installer() -> Result<InstallInfo, String> {
    let c = client(15)?;
    let res = c
        .get(RELEASES)
        .header("User-Agent", "claude-terminal")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("Could not reach GitHub: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("GitHub answered {}", res.status()));
    }
    let release: Value = res.json().await.map_err(|e| e.to_string())?;
    let assets = release.get("assets").and_then(Value::as_array).cloned().unwrap_or_default();
    let asset = assets
        .iter()
        .find(|a| {
            let name = a.get("name").and_then(Value::as_str).unwrap_or("");
            name.ends_with(".msi") && name.contains("x64")
        })
        .ok_or("The newest Voicebox release has no Windows installer.")?;
    Ok(InstallInfo {
        version: release.get("tag_name").and_then(Value::as_str).unwrap_or("").to_string(),
        name: asset.get("name").and_then(Value::as_str).unwrap_or("").to_string(),
        url: asset.get("browser_download_url").and_then(Value::as_str).unwrap_or("").to_string(),
        size: asset.get("size").and_then(Value::as_u64).unwrap_or(0),
    })
}

/// What would be downloaded (so the page can show the size before asking).
#[tauri::command(async)]
pub async fn voice_install_info() -> Result<InstallInfo, String> {
    if !cfg!(windows) {
        return Err("The one-click install is for Windows. Download Voicebox from voicebox.sh.".into());
    }
    newest_installer().await
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// download, install, start, models, profile, done
    stage: &'static str,
    received: u64,
    total: u64,
    note: String,
}

fn say(on: &Channel<Progress>, stage: &'static str, received: u64, total: u64, note: &str) {
    let _ = on.send(Progress { stage, received, total, note: note.to_string() });
}

async fn download(info: &InstallInfo, on: &Channel<Progress>) -> Result<PathBuf, String> {
    let dir = std::env::temp_dir().join("claude-terminal-voicebox");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join(&info.name);
    let c = client(60 * 60)?;
    let mut res = c
        .get(&info.url)
        .header("User-Agent", "claude-terminal")
        .send()
        .await
        .map_err(|e| format!("The download failed: {e}"))?;
    if !res.status().is_success() {
        return Err(format!("The download failed: {}", res.status()));
    }
    let total = res.content_length().unwrap_or(info.size);
    let part = file.with_extension("part");
    let mut out = std::fs::File::create(&part).map_err(|e| e.to_string())?;
    let mut received = 0u64;
    let mut last = 0u64;
    while let Some(chunk) = res.chunk().await.map_err(|e| format!("The download stopped: {e}"))? {
        std::io::Write::write_all(&mut out, &chunk).map_err(|e| e.to_string())?;
        received += chunk.len() as u64;
        if received - last > 1024 * 1024 {
            last = received;
            say(on, "download", received, total, "");
        }
    }
    drop(out);
    if total > 0 && received != total {
        let _ = std::fs::remove_file(&part);
        return Err("The download was cut short. Try again.".into());
    }
    std::fs::rename(&part, &file).map_err(|e| e.to_string())?;
    say(on, "download", received, total, "");
    Ok(file)
}

#[cfg(windows)]
fn run_installer(msi: PathBuf) -> Result<(), String> {
    let status = std::process::Command::new("msiexec")
        .args(["/i"])
        .arg(&msi)
        .args(["/passive", "/norestart"])
        .status()
        .map_err(|e| format!("Could not start the installer: {e}"))?;
    // 3010 = installed, restart suggested.
    match status.code() {
        Some(0) | Some(3010) => Ok(()),
        Some(1602) | Some(1223) => Err("The installation was cancelled.".into()),
        other => Err(format!("The installer stopped with code {}.", other.map(|c| c.to_string()).unwrap_or_else(|| "?".into()))),
    }
}

#[cfg(not(windows))]
fn run_installer(_msi: PathBuf) -> Result<(), String> {
    Err("The one-click install is for Windows. Download Voicebox from voicebox.sh.".into())
}

fn launch_app() -> Result<(), String> {
    let exe = installed_exe().ok_or("Voicebox is not installed.")?;
    #[cfg(windows)]
    {
        std::process::Command::new(exe).spawn().map_err(|e| format!("Could not start Voicebox: {e}"))?;
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(exe).spawn().map_err(|e| format!("Could not start Voicebox: {e}"))?;
        Ok(())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = exe;
        Err("Start Voicebox yourself.".into())
    }
}

async fn wait_until_running(seconds: u64) -> bool {
    for _ in 0..seconds * 2 {
        if running().await {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    false
}

/// Start Voicebox if it is installed and not running; true once it answers.
#[tauri::command(async)]
pub async fn voice_launch() -> Result<bool, String> {
    if running().await {
        return Ok(true);
    }
    launch_app()?;
    Ok(wait_until_running(60).await)
}

/// The small models, the setting that picks them, and the voice profile.
async fn set_up(name: &str, voice: &str, on: &Channel<Progress>) -> Result<(), String> {
    if !running().await {
        say(on, "start", 0, 0, "Starting Voicebox");
        launch_app()?;
        if !wait_until_running(90).await {
            return Err("Voicebox did not start. Open it once, then try again.".into());
        }
    }
    for model in MODELS {
        say(on, "models", 0, 0, &format!("Downloading the {model} model"));
        let have = model_states().await.iter().any(|m| m.name == model && m.downloaded);
        if have {
            continue;
        }
        send_json(reqwest::Method::POST, "/models/download", &json!({ "model_name": model })).await?;
        let mut waited = 0u64;
        loop {
            tokio::time::sleep(Duration::from_secs(2)).await;
            waited += 2;
            let states = model_states().await;
            let state = states.iter().find(|m| m.name == model);
            if state.map(|m| m.downloaded).unwrap_or(false) {
                break;
            }
            // 15 minutes without finishing: give up (a failed download stops "downloading" too).
            if waited > 900 || (waited > 10 && !state.map(|m| m.downloading).unwrap_or(false)) {
                return Err(format!("The {model} model did not download. Check the connection and try again."));
            }
        }
    }
    send_json(reqwest::Method::PUT, "/settings/captures", &json!({ "stt_model": "base" })).await?;
    say(on, "profile", 0, 0, "Making the voice");
    apply_profile(name, voice).await?;
    say(on, "done", 0, 0, "");
    Ok(())
}

/// Download Voicebox, install it, and set up the small voice.
#[tauri::command(async)]
pub async fn voice_install(name: String, voice: String, on_progress: Channel<Progress>) -> Result<(), String> {
    if !running().await && installed_exe().is_none() {
        let info = newest_installer().await?;
        say(&on_progress, "download", 0, info.size, "");
        let msi = download(&info, &on_progress).await?;
        say(&on_progress, "install", 0, 0, "Installing (Windows may ask for permission)");
        let path = msi.clone();
        tauri::async_runtime::spawn_blocking(move || run_installer(path)).await.map_err(|e| e.to_string())??;
        let _ = std::fs::remove_file(&msi);
    }
    set_up(&name, &voice, &on_progress).await
}

/// For an install that exists: the models and the voice, without downloading Voicebox.
#[tauri::command(async)]
pub async fn voice_setup(name: String, voice: String, on_progress: Channel<Progress>) -> Result<(), String> {
    set_up(&name, &voice, &on_progress).await
}

// ---- voices ------------------------------------------------------------------

#[derive(Serialize)]
pub struct VoiceChoice {
    id: String,
    name: String,
    gender: String,
    language: String,
}

#[tauri::command(async)]
pub async fn voice_voices() -> Result<Vec<VoiceChoice>, String> {
    let body = get_json("/profiles/presets/kokoro").await?;
    let list = body.get("voices").and_then(Value::as_array).cloned().unwrap_or_default();
    let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    Ok(list
        .iter()
        .map(|v| VoiceChoice { id: text(v, "voice_id"), name: text(v, "name"), gender: text(v, "gender"), language: text(v, "language") })
        .collect())
}

/// Make sure a Kokoro profile called `name` uses `voice`. Changing a profile's
/// voice does not stick with an update, so a different one is made again.
async fn apply_profile(name: &str, voice: &str) -> Result<(), String> {
    let profiles = get_json("/profiles").await?;
    let list = profiles.as_array().cloned().unwrap_or_default();
    let same = |p: &Value| p.get("name").and_then(Value::as_str).map(|n| n.eq_ignore_ascii_case(name)).unwrap_or(false);
    if let Some(found) = list.iter().find(|p| same(p)) {
        let current = found.get("preset_voice_id").and_then(Value::as_str).unwrap_or("");
        let engine = found.get("preset_engine").and_then(Value::as_str).unwrap_or("");
        if current == voice && engine == "kokoro" {
            return Ok(());
        }
        let id = found.get("id").and_then(Value::as_str).unwrap_or("");
        send_json(reqwest::Method::DELETE, &format!("/profiles/{id}"), &Value::Null).await?;
    }
    let lang = voices_language(voice);
    send_json(
        reqwest::Method::POST,
        "/profiles",
        &json!({
            "name": name,
            "language": lang,
            "voice_type": "preset",
            "preset_engine": "kokoro",
            "preset_voice_id": voice,
            "default_engine": "kokoro",
        }),
    )
    .await?;
    Ok(())
}

/// Kokoro voice ids start with the language: a=American, b=British English, e=Spanish...
fn voices_language(voice: &str) -> &'static str {
    match voice.chars().next() {
        Some('e') => "es",
        Some('f') => "fr",
        Some('h') => "hi",
        Some('i') => "it",
        Some('j') => "ja",
        Some('p') => "pt",
        Some('z') => "zh",
        _ => "en",
    }
}

#[tauri::command(async)]
pub async fn voice_apply(name: String, voice: String) -> Result<(), String> {
    apply_profile(name.trim(), &voice).await
}

// ---- speaking ----------------------------------------------------------------

/// The id of the Voicebox profile with this name.
async fn profile_id(name: &str) -> Result<String, String> {
    let profiles = get_json("/profiles").await?;
    profiles
        .as_array()
        .and_then(|list| {
            list.iter().find(|p| p.get("name").and_then(Value::as_str).map(|n| n.eq_ignore_ascii_case(name)).unwrap_or(false))
        })
        .and_then(|p| p.get("id").and_then(Value::as_str))
        .map(str::to_string)
        .ok_or_else(|| format!("Voicebox has no voice called {name}"))
}

/// Turn text into speech; returns the WAV bytes.
///
/// Uses /generate/stream, not /speak: /speak also tells the Voicebox app to
/// play the speech itself, so every reply was heard twice, out of step. The
/// stream route answers with the audio in one request, with no waiting for a
/// saved file.
async fn speak(text: &str, profile: &str) -> Result<Vec<u8>, String> {
    let id = profile_id(profile).await?;
    let c = client(60)?;
    let res = local(&c, reqwest::Method::POST, "/generate/stream")
        .json(&json!({ "text": text, "profile_id": id, "engine": "kokoro" }))
        .send()
        .await
        .map_err(|_| "Voicebox is not running".to_string())?;
    let status = res.status();
    let bytes = res.bytes().await.map_err(|e| e.to_string())?.to_vec();
    if !status.is_success() {
        let why = String::from_utf8_lossy(&bytes).chars().take(160).collect::<String>();
        return Err(format!("Voicebox could not make the speech ({status}): {why}"));
    }
    Ok(bytes)
}

/// When the models were last warmed up.
static WARMED: tokio::sync::Mutex<Option<std::time::Instant>> = tokio::sync::Mutex::const_new(None);

/// Half a second of silence as a 16 kHz WAV, for the warm-up.
fn silent_wav() -> Vec<u8> {
    let samples = 8000u32;
    let mut w = Vec::with_capacity(44 + samples as usize * 2);
    w.extend_from_slice(b"RIFF");
    w.extend_from_slice(&(36 + samples * 2).to_le_bytes());
    w.extend_from_slice(b"WAVEfmt ");
    w.extend_from_slice(&16u32.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&1u16.to_le_bytes());
    w.extend_from_slice(&16000u32.to_le_bytes());
    w.extend_from_slice(&32000u32.to_le_bytes());
    w.extend_from_slice(&2u16.to_le_bytes());
    w.extend_from_slice(&16u16.to_le_bytes());
    w.extend_from_slice(b"data");
    w.extend_from_slice(&(samples * 2).to_le_bytes());
    w.resize(44 + samples as usize * 2, 0);
    w
}

/// Get the speech and transcription models ready, so the first reply or the
/// first thing you say is not held up. Loading is not enough on a graphics
/// card: the first real use there takes half a minute while it starts up, so
/// this also makes one tiny bit of speech and transcribes half a second of
/// silence. Done at most every ten minutes; calls meanwhile return at once.
#[tauri::command(async)]
pub async fn voice_warm(profile: Option<String>) -> Result<(), String> {
    let Ok(mut warmed) = WARMED.try_lock() else { return Ok(()) };
    if warmed.is_some_and(|at| at.elapsed() < Duration::from_secs(600)) {
        return Ok(());
    }
    for model in MODELS {
        send_json(reqwest::Method::POST, "/models/load", &json!({ "model_name": model })).await?;
    }
    transcribe(silent_wav(), Some("en")).await?;
    if let Some(name) = profile.filter(|p| !p.trim().is_empty()) {
        speak("Hello.", name.trim()).await?;
    }
    *warmed = Some(std::time::Instant::now());
    Ok(())
}

#[tauri::command(async)]
pub async fn voice_speak(text: String, profile: String, voice: Option<String>) -> Result<Response, String> {
    match speak(&text, &profile).await {
        Ok(bytes) => Ok(Response::new(bytes)),
        // A computer where the voice was never set up (Voicebox installed
        // by hand, or set up on the other computer only): make it, then speak.
        Err(e) if e.starts_with("Voicebox has no voice called") => {
            let voice = voice.filter(|v| !v.trim().is_empty()).ok_or(e)?;
            apply_profile(profile.trim(), &voice).await?;
            speak(&text, &profile).await.map(Response::new)
        }
        Err(e) => Err(e),
    }
}

// ---- listening -----------------------------------------------------------------

/// What was said in a WAV recording, as text (Whisper Base in Voicebox).
async fn transcribe(wav: Vec<u8>, language: Option<&str>) -> Result<String, String> {
    let part = reqwest::multipart::Part::bytes(wav)
        .file_name("speech.wav")
        .mime_str("audio/wav")
        .map_err(|e| e.to_string())?;
    let mut form = reqwest::multipart::Form::new().part("file", part).text("model", "base");
    // Left to guess, Whisper takes short English phrases for Portuguese and the like.
    if let Some(lang) = language.filter(|l| !l.is_empty() && *l != "auto") {
        form = form.text("language", lang.to_string());
    }
    // The first use loads the model, which can take a while.
    let c = client(90)?;
    let res = local(&c, reqwest::Method::POST, "/transcribe")
        .multipart(form)
        .send()
        .await
        .map_err(|_| "Voicebox is not running".to_string())?;
    let status = res.status();
    let body = res.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!("Voicebox answered {status} for the recording: {}", body.chars().take(160).collect::<String>()));
    }
    let value: Value = serde_json::from_str(&body).map_err(|e| e.to_string())?;
    Ok(value.get("text").and_then(Value::as_str).unwrap_or("").trim().to_string())
}

/// The page sends the recording as the raw request body (a WAV file) and the
/// language in the `x-language` header ("auto" lets Whisper guess).
#[tauri::command(async)]
pub async fn voice_transcribe(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let language = request.headers().get("x-language").and_then(|v| v.to_str().ok()).map(str::to_string);
    let wav = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("expected the recording as raw bytes".into()),
    };
    if wav.len() < 44 {
        return Err("the recording is empty".into());
    }
    transcribe(wav, language.as_deref()).await
}

async fn set_autoplay(on: bool) -> Result<(), String> {
    send_json(reqwest::Method::PUT, "/settings/generation", &json!({ "autoplay_on_generate": on })).await.map(|_| ())
}

/// While this app is the speaker, Voicebox's own playback is off, so replies
/// are not heard twice. Turning it off here puts Voicebox's setting back.
#[tauri::command(async)]
pub async fn voice_quiet(state: State<'_, Voice>, quiet: bool) -> Result<(), String> {
    if quiet {
        if state.autoplay.lock().map_err(|e| e.to_string())?.is_some() {
            return Ok(());
        }
        let now = get_json("/settings/generation").await?;
        let was = now.get("autoplay_on_generate").and_then(Value::as_bool).unwrap_or(true);
        set_autoplay(false).await?;
        *state.autoplay.lock().map_err(|e| e.to_string())? = Some(was);
    } else {
        let was = state.autoplay.lock().map_err(|e| e.to_string())?.take();
        if let Some(was) = was {
            set_autoplay(was).await?;
        }
    }
    Ok(())
}

/// Called when the app quits: put Voicebox's own playback back.
pub fn restore(state: &Voice) {
    let was = state.autoplay.lock().ok().and_then(|mut g| g.take());
    if let Some(was) = was {
        let _ = tauri::async_runtime::block_on(set_autoplay(was));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Against a running Voicebox: `cargo test live -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn live_speak_profile_and_autoplay() {
        tauri::async_runtime::block_on(async {
            assert!(running().await, "Voicebox must be running");
            let wav = speak("Testing one two.", "Lou").await.expect("speak");
            assert_eq!(&wav[..4], b"RIFF");
            println!("speech: {} bytes", wav.len());
            voice_warm(Some("Lou".into())).await.expect("warm");
            let heard = transcribe(wav, Some("en")).await.expect("transcribe");
            println!("heard: {heard}");
            assert!(heard.to_lowercase().contains("testing"), "heard {heard:?}");

            // A throwaway profile, never the user's own.
            apply_profile("ZzTempVoice", "af_heart").await.expect("create");
            apply_profile("ZzTempVoice", "bf_alice").await.expect("change");
            let list = get_json("/profiles").await.unwrap();
            let mine = list.as_array().unwrap().iter().find(|p| p["name"] == "ZzTempVoice").unwrap().clone();
            assert_eq!(mine["preset_voice_id"], "bf_alice");
            let id = mine["id"].as_str().unwrap();
            send_json(reqwest::Method::DELETE, &format!("/profiles/{id}"), &Value::Null).await.expect("delete");

            let state = Voice::default();
            let before = get_json("/settings/generation").await.unwrap()["autoplay_on_generate"].as_bool().unwrap();
            *state.autoplay.lock().unwrap() = Some(before);
            set_autoplay(false).await.expect("off");
            assert_eq!(get_json("/settings/generation").await.unwrap()["autoplay_on_generate"], false);
            let was = state.autoplay.lock().unwrap().take().unwrap();
            set_autoplay(was).await.expect("restore");
            assert_eq!(get_json("/settings/generation").await.unwrap()["autoplay_on_generate"].as_bool().unwrap(), before);
        });
    }

    #[test]
    fn language_from_voice_id() {
        assert_eq!(voices_language("bf_emma"), "en");
        assert_eq!(voices_language("ff_siwis"), "fr");
        assert_eq!(voices_language("zm_yunxi"), "zh");
    }
}
