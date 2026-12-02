//! The notification centre: a short list of dated entries about things that
//! happened in the background (a sync finished, a computer needs to sync, a
//! conflict was kept), kept across restarts.
//!
//! Anything can post to it: Rust code with `post`, the interface with the
//! `notices_post` command. Entries are newest first, at most `KEEP` of them.
//! Posting again with the same `tag` replaces the earlier entry instead of
//! adding a second one, so a state that is announced every round stays one line.

use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

/// Entries kept; the oldest go first.
const KEEP: usize = 200;
const FILE: &str = "notices.json";
const TITLE_MAX: usize = 140;
const BODY_MAX: usize = 800;

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub id: u64,
    /// When it was posted (milliseconds).
    pub at: u64,
    /// What kind of thing it is ("sync-done", "needs-sync", "conflict", ...).
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub body: String,
    /// The project folder on this computer it is about, if any.
    #[serde(default)]
    pub project: String,
    /// What clicking it does: "project", "sync", "apply", "settings" or "".
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub read: bool,
    /// Posting again with this tag replaces the earlier entry.
    #[serde(default)]
    pub tag: String,
}

/// What a poster gives: the rest is filled in.
#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub kind: String,
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub project: String,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub tag: String,
}

#[derive(Default)]
struct Store {
    dir: PathBuf,
    items: Vec<Notice>,
    next: u64,
    app: Option<AppHandle>,
}

static STORE: Mutex<Option<Store>> = Mutex::new(None);

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Text from anywhere (another computer's names and paths too) is cut to a sane size.
fn cut(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Add an entry to a list (newest first), replacing the one with the same tag,
/// and keep at most `keep`.
fn add(items: &mut Vec<Notice>, next: &mut u64, spec: Spec, at: u64, keep: usize) -> Notice {
    if !spec.tag.is_empty() {
        items.retain(|n| n.tag != spec.tag);
    }
    *next += 1;
    let notice = Notice {
        id: *next,
        at,
        kind: cut(&spec.kind, 40),
        title: cut(&spec.title, TITLE_MAX),
        body: cut(&spec.body, BODY_MAX),
        project: cut(&spec.project, 500),
        action: cut(&spec.action, 20),
        read: false,
        tag: cut(&spec.tag, 200),
    };
    items.insert(0, notice.clone());
    items.truncate(keep);
    notice
}

/// Mark entries read (`ids` empty: all of them). Returns whether anything changed.
fn mark_read(items: &mut [Notice], ids: &[u64]) -> bool {
    let mut changed = false;
    for n in items.iter_mut().filter(|n| !n.read && (ids.is_empty() || ids.contains(&n.id))) {
        n.read = true;
        changed = true;
    }
    changed
}

fn with_store<T>(f: impl FnOnce(&mut Store) -> T) -> Option<T> {
    STORE.lock().unwrap_or_else(|e| e.into_inner()).as_mut().map(f)
}

fn save(store: &Store) {
    if let Ok(bytes) = serde_json::to_vec(&store.items) {
        let _ = fs::create_dir_all(&store.dir);
        let _ = fs::write(store.dir.join(FILE), bytes);
    }
}

fn changed(store: &Store) {
    save(store);
    if let Some(app) = &store.app {
        let _ = app.emit("notices-changed", ());
    }
}

/// Load the entries. `dir`: the app's data folder.
pub(crate) fn init(dir: PathBuf, app: Option<AppHandle>) {
    let items: Vec<Notice> = fs::read(dir.join(FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let next = items.iter().map(|n| n.id).max().unwrap_or(0);
    *STORE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Store { dir, items, next, app });
}

/// Post an entry from Rust code.
pub(crate) fn post(spec: Spec) {
    with_store(|s| {
        let at = now_ms();
        add(&mut s.items, &mut s.next, spec, at, KEEP);
        changed(s);
    });
}

/// A short way to post.
pub(crate) fn say(kind: &str, title: &str, body: &str, project: &str, action: &str, tag: &str) {
    post(Spec { kind: kind.into(), title: title.into(), body: body.into(), project: project.into(), action: action.into(), tag: tag.into() });
}

#[tauri::command]
pub fn notices_list() -> Vec<Notice> {
    with_store(|s| s.items.clone()).unwrap_or_default()
}

#[tauri::command]
pub fn notices_post(spec: Spec) {
    post(spec);
}

/// Mark entries read; no ids marks every one.
#[tauri::command]
pub fn notices_read(ids: Vec<u64>) {
    with_store(|s| {
        if mark_read(&mut s.items, &ids) {
            changed(s);
        }
    });
}

#[tauri::command]
pub fn notices_clear() {
    with_store(|s| {
        s.items.clear();
        changed(s);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(kind: &str, tag: &str) -> Spec {
        Spec { kind: kind.into(), title: format!("{kind} happened"), tag: tag.into(), ..Default::default() }
    }

    #[test]
    fn entries_are_newest_first_with_rising_ids() {
        let (mut items, mut next) = (Vec::new(), 0);
        add(&mut items, &mut next, spec("a", ""), 10, KEEP);
        add(&mut items, &mut next, spec("b", ""), 20, KEEP);
        assert_eq!(items.iter().map(|n| (n.id, n.kind.as_str())).collect::<Vec<_>>(), vec![(2, "b"), (1, "a")]);
        assert!(items.iter().all(|n| !n.read));
    }

    #[test]
    fn only_the_newest_are_kept() {
        let (mut items, mut next) = (Vec::new(), 0);
        for i in 0..(KEEP + 25) {
            add(&mut items, &mut next, spec("x", ""), i as u64, KEEP);
        }
        assert_eq!(items.len(), KEEP);
        assert_eq!(items[0].id, (KEEP + 25) as u64);
        assert_eq!(items.last().unwrap().id, 26);
    }

    #[test]
    fn posting_again_with_a_tag_replaces_the_entry_and_makes_it_unread() {
        let (mut items, mut next) = (Vec::new(), 0);
        add(&mut items, &mut next, spec("needs-sync", "needs:p"), 1, KEEP);
        add(&mut items, &mut next, spec("other", ""), 2, KEEP);
        mark_read(&mut items, &[]);
        add(&mut items, &mut next, spec("needs-sync", "needs:p"), 3, KEEP);
        assert_eq!(items.len(), 2);
        assert_eq!((items[0].kind.as_str(), items[0].read, items[0].at), ("needs-sync", false, 3));
        assert!(items[1].read);
    }

    #[test]
    fn read_marks_some_or_all() {
        let (mut items, mut next) = (Vec::new(), 0);
        for _ in 0..3 {
            add(&mut items, &mut next, spec("x", ""), 1, KEEP);
        }
        assert!(mark_read(&mut items, &[2]));
        assert_eq!(items.iter().filter(|n| n.read).map(|n| n.id).collect::<Vec<_>>(), vec![2]);
        assert!(mark_read(&mut items, &[]));
        assert!(items.iter().all(|n| n.read));
        assert!(!mark_read(&mut items, &[]));
    }

    #[test]
    fn text_from_other_computers_is_cut_to_size() {
        let (mut items, mut next) = (Vec::new(), 0);
        let long = "é".repeat(5000);
        let n = add(&mut items, &mut next, Spec { kind: "k".into(), title: long.clone(), body: long, ..Default::default() }, 1, KEEP);
        assert_eq!(n.title.chars().count(), TITLE_MAX);
        assert_eq!(n.body.chars().count(), BODY_MAX);
        assert!(n.title.ends_with('…'));
    }

    #[test]
    fn entries_survive_a_restart_and_ids_keep_counting() {
        let dir = std::env::temp_dir().join(format!("ct-notices-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        init(dir.clone(), None);
        say("sync-done", "Synced", "3 files", "/p/proj", "project", "");
        say("conflict", "Kept both", "", "/p/proj", "", "c:proj");
        notices_read(vec![1]);
        init(dir.clone(), None);
        let list = notices_list();
        assert_eq!(list.iter().map(|n| (n.id, n.read)).collect::<Vec<_>>(), vec![(2, false), (1, true)]);
        say("x", "next", "", "", "", "");
        assert_eq!(notices_list()[0].id, 3);
        notices_clear();
        init(dir.clone(), None);
        assert!(notices_list().is_empty());
        let _ = fs::remove_dir_all(dir);
    }
}
