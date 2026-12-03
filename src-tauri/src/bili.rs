//! Context figures from the "bili" context-compression proxy, when it is in use.
//!
//! bili runs a small local proxy (default port 8787) that Claude Code talks to
//! through `ANTHROPIC_BASE_URL`. The proxy folds old parts of a conversation
//! so it can grow far past the model's window, and lists every conversation it
//! sees at `/__bili/sessions` (tokens in the window, the window it manages,
//! folded blocks, tokens saved). This reads that list for one conversation.

use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use crate::usage::claude_dir;

const DEFAULT_ORIGIN: &str = "http://127.0.0.1:8787";

/// What bili is sold as holding: a billion tokens. bili does not report this
/// number; it is its nominal capacity, shown as a fixed label.
pub const NOMINAL_CAPACITY: u64 = 1_000_000_000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BiliStatus {
    /// The window bili keeps this conversation inside (0 = it did not say).
    window: u64,
    /// Tokens bili has folded away out of the live context.
    folded: u64,
    /// Number of folded blocks.
    blocks: u64,
    /// bili's nominal capacity (a constant, not read from bili).
    capacity: u64,
    /// Where it was read from, for the tooltip.
    origin: String,
}

/// "http://127.0.0.1:8787/bili/https://api.anthropic.com" -> "http://127.0.0.1:8787".
fn bili_origin(base: &str) -> Option<String> {
    let at = base.find("/bili/").or_else(|| base.strip_suffix("/bili").map(|b| b.len()))?;
    let origin = base[..at].trim_end_matches('/');
    (origin.starts_with("http://") || origin.starts_with("https://")).then(|| origin.to_string())
}

/// The proxy address Claude Code is pointed at, if it is pointed at bili.
fn configured_origin() -> Option<String> {
    if let Some(origin) = std::env::var("ANTHROPIC_BASE_URL").ok().as_deref().and_then(bili_origin) {
        return Some(origin);
    }
    let text = std::fs::read(claude_dir()?.join("settings.json")).ok()?;
    let settings: Value = serde_json::from_slice(&text).ok()?;
    let base = settings.get("env")?.get("ANTHROPIC_BASE_URL")?.as_str()?;
    bili_origin(base)
}

fn count(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_f64).filter(|n| *n > 0.0).map(|n| n as u64).unwrap_or(0)
}

/// The one conversation's entry in bili's `/__bili/sessions` answer.
fn pick(list: &Value, session: &str, origin: &str) -> Option<BiliStatus> {
    let entry = list
        .get("sessions")?
        .as_array()?
        .iter()
        .find(|s| s.get("id").and_then(Value::as_str) == Some(session))?;
    Some(BiliStatus {
        window: count(entry, "contextWindow"),
        folded: count(entry, "tokensSaved"),
        blocks: count(entry, "blocks"),
        capacity: NOMINAL_CAPACITY,
        origin: origin.to_string(),
    })
}

/// bili's figures for a conversation (the transcript's file name is its id),
/// or None when bili is not installed, not running, or has not seen it.
#[tauri::command]
pub async fn bili_status(transcript: Option<String>) -> Option<BiliStatus> {
    let session = std::path::Path::new(&transcript?).file_stem()?.to_str()?.to_string();
    let origin = configured_origin().unwrap_or_else(|| DEFAULT_ORIGIN.to_string());
    let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_millis(1200)).build().ok()?;
    let list: Value = client.get(format!("{origin}/__bili/sessions")).send().await.ok()?.json().await.ok()?;
    pick(&list, &session, &origin)
}

#[cfg(test)]
mod tests {
    use super::{bili_origin, pick};

    #[test]
    fn origin_from_base_url() {
        assert_eq!(
            bili_origin("http://127.0.0.1:8787/bili/https://api.anthropic.com").as_deref(),
            Some("http://127.0.0.1:8787")
        );
        assert_eq!(bili_origin("http://127.0.0.1:8787/bili").as_deref(), Some("http://127.0.0.1:8787"));
        assert_eq!(bili_origin("https://api.anthropic.com"), None);
    }

    #[test]
    fn finds_the_session() {
        let list: serde_json::Value = serde_json::from_str(
            r#"{"sessions":[{"id":"a|sub:x","contextWindow":1},{"id":"a","contextWindow":200000,"tokensSaved":5000,"blocks":2}]}"#,
        )
        .unwrap();
        let s = pick(&list, "a", "o").unwrap();
        assert_eq!((s.window, s.folded, s.blocks), (200000, 5000, 2));
        assert_eq!(s.capacity, 1_000_000_000);
        assert!(pick(&list, "b", "o").is_none());
    }
}
