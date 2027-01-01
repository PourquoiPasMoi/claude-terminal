//! What is never learned from, and what should be in the vault.
//!
//! The private list is `private.json` in the memory folder, so it holds on
//! every connected computer: project folders and single conversations that
//! are never digested, counted or sent. One that cannot be read counts as
//! "everything": nothing is learned until it can be read again. Each entry
//! has the time it was put on or taken off, so that two computers can put
//! their lists together and neither loses one.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use crate::learn::{project_key, project_name};
use crate::{journal, memops};

pub(crate) const PRIVATE: &str = "private.json";
const UNREADABLE: &str = "private.json in the memory folder cannot be read. Nothing is learned until it can.";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Private {
    /// Project folders, as full paths.
    pub projects: Vec<String>,
    /// Conversation ids.
    pub sessions: Vec<String>,
    /// When each entry was put on the list or taken off it.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    decided: BTreeMap<String, Decided>,
    /// The list could not be read.
    #[serde(skip)]
    everything: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Decided {
    /// The project's folder or the conversation, as it was given.
    what: String,
    on: bool,
    at: u64,
}

fn mark_of(project: bool, what: &str) -> String {
    if project { format!("project:{}", project_key(what)) } else { format!("session:{what}") }
}

/// Two lists as one: every entry of both, each as it was last decided. Of
/// two decisions at once, private counts. An error when one cannot be read:
/// then neither may take the place of the other.
pub(crate) fn merged(a: &[u8], b: &[u8]) -> Result<Vec<u8>, String> {
    let read = |bytes: &[u8]| serde_json::from_slice::<Private>(bytes).map(Private::whole).map_err(|e| format!("cannot be read: {e}"));
    let (mut out, other) = (read(a)?, read(b)?);
    for (mark, theirs) in other {
        let newer = out.get(&mark).is_none_or(|ours| (theirs.at, theirs.on, &theirs.what) > (ours.at, ours.on, &ours.what));
        if newer {
            out.insert(mark, theirs);
        }
    }
    serde_json::to_vec_pretty(&Private::of(out)).map_err(|e| e.to_string())
}

impl Private {
    /// Every entry with its decision. Those of an older version of the app
    /// have none: on the list, since ever.
    fn whole(self) -> BTreeMap<String, Decided> {
        let mut out = self.decided;
        for d in out.values_mut() {
            d.at = journal::sane(d.at);
        }
        for (project, what) in self.projects.into_iter().map(|p| (true, p)).chain(self.sessions.into_iter().map(|s| (false, s))) {
            let d = out.entry(mark_of(project, &what)).or_insert(Decided { what, on: true, at: 0 });
            d.on = true;
        }
        out
    }

    fn of(decided: BTreeMap<String, Decided>) -> Private {
        let list = |kind: &str| decided.iter().filter(|(mark, d)| d.on && mark.starts_with(kind)).map(|(_, d)| d.what.clone()).collect();
        Private { projects: list("project:"), sessions: list("session:"), decided, everything: false }
    }

    pub(crate) fn load(memory: &Path) -> Private {
        let path = memory.join(PRIVATE);
        match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
                eprintln!("{PRIVATE}: {e}");
                Private { everything: true, ..Private::default() }
            }),
            Err(e) => Private { everything: e.kind() != std::io::ErrorKind::NotFound, ..Private::default() },
        }
    }

    /// Whether a conversation held in `cwd` is private: it is on the list,
    /// or its folder is, or lies in one that is. A folder that is not on
    /// this computer is known by its name.
    pub(crate) fn covers(&self, cwd: &str, session: &str) -> bool {
        if self.everything || self.sessions.iter().any(|s| s == session) {
            return true;
        }
        let cwd = &crate::export::evened(cwd);
        let key = project_key(cwd);
        self.projects.iter().any(|p| {
            let p = &crate::export::evened(p);
            let own = project_key(p);
            key == own || key.starts_with(&format!("{own}/")) || (!Path::new(p).is_dir() && project_name(p).eq_ignore_ascii_case(&project_name(cwd)))
        })
    }

    fn change(&mut self, project: Option<&str>, session: Option<&str>, on: bool) {
        let mut all = std::mem::take(self).whole();
        for (is_project, what) in [(true, project), (false, session)] {
            if let Some(what) = what.map(str::trim).filter(|w| !w.is_empty()) {
                let mark = mark_of(is_project, what);
                // Later than what it takes back, whatever the clock says.
                let at = journal::now_ms().max(all.get(&mark).map(|d| d.at + 1).unwrap_or(0));
                all.insert(mark, Decided { what: what.to_string(), on, at });
            }
        }
        *self = Private::of(all);
    }
}

/// The projects and conversations that are never learned from.
#[tauri::command(async)]
pub fn learn_private(app: AppHandle) -> Result<Private, String> {
    let list = Private::load(&crate::brain::dir(&app));
    if list.everything {
        return Err(UNREADABLE.into());
    }
    Ok(list)
}

/// Put a project folder or a conversation on the private list, or take it
/// off. Gives the list as it is then.
#[tauri::command(async)]
pub fn learn_private_set(app: AppHandle, project: Option<String>, session: Option<String>, on: bool) -> Result<Private, String> {
    let list = change_list(&crate::brain::dir(&app), project.as_deref(), session.as_deref(), on)?;
    crate::learn::forget_estimate();
    Ok(list)
}

pub(crate) fn change_list(memory: &Path, project: Option<&str>, session: Option<&str>, on: bool) -> Result<Private, String> {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let mut list = Private::load(memory);
    if list.everything {
        return Err(UNREADABLE.into());
    }
    list.change(project, session, on);
    memops::write_whole(&memory.join(PRIVATE), &serde_json::to_vec_pretty(&list).map_err(|e| e.to_string())?)?;
    Ok(list)
}

/// A line that should be looked at. What it holds is not said.
#[derive(Debug, PartialEq, Serialize)]
pub struct Finding {
    note: String,
    /// "password", "key", "card", "account", "personal" (health, a state's number) or "money".
    #[serde(rename = "type")]
    kind: &'static str,
    /// Counted from 1.
    line: usize,
    /// What `vault_protect` takes with the lines, so that it takes the right
    /// ones. None: a journal, which is emptied when its note is protected.
    hash: Option<String>,
}

/// A mark of a note's text as it is now.
pub(crate) fn hash_of(memory: &Path, note: &str) -> Option<String> {
    Some(blake3::hash(&std::fs::read(memory.join(note)).ok()?).to_hex()[..16].to_string())
}

fn scan(memory: &Path) -> Vec<Finding> {
    let look = |text: &str| text.lines().find_map(memops::private);
    let mut out = Vec::new();
    for (note, ..) in crate::brain::notes(memory).into_iter().filter(|(n, ..)| n != PRIVATE && !crate::vault::inside(n)) {
        let hash = hash_of(memory, &note);
        let text = memops::read(&memory.join(&note)).unwrap_or_default();
        out.extend(text.lines().enumerate().filter_map(|(i, line)| look(line).map(|kind| Finding { note: note.clone(), kind, line: i + 1, hash: hash.clone() })));
    }
    // The journals repeat what was written into the notes.
    for (note, _) in journal::files(memory) {
        let text = memops::read(&memory.join(&note)).unwrap_or_default();
        out.extend(text.lines().enumerate().filter_map(|(i, line)| look(&said(line)).map(|kind| Finding { note: note.clone(), kind, line: i + 1, hash: None })));
    }
    out
}

/// What an event says, without its ids and times.
fn said(line: &str) -> String {
    let event: serde_json::Value = serde_json::from_str(line).unwrap_or_default();
    let changes = event["changes"].as_array().cloned().unwrap_or_default();
    let words = changes.iter().flat_map(|c| ["added", "learned", "why"].map(|k| c[k].as_str().unwrap_or("").to_string()));
    words.chain([event["summary"].as_str().unwrap_or("").to_string()]).collect::<Vec<_>>().join("\n")
}

/// Look through every note, and the journals, for what should not be there.
#[tauri::command(async)]
pub fn brain_privacy_scan(app: AppHandle) -> Vec<Finding> {
    scan(&crate::brain::dir(&app))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> std::path::PathBuf {
        let m = std::env::temp_dir().join(format!("ct-privacy-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&m);
        std::fs::create_dir_all(m.join("work/secret shop/app")).unwrap();
        m
    }

    #[test]
    fn what_is_private_is_known_by_folder_or_conversation() {
        let m = folder("list");
        let at = |p: &str| m.join(p).to_string_lossy().into_owned();
        assert_eq!(Private::load(&m), Private::default());
        let mut list = Private::default();
        list.change(Some(&at("work/secret shop")), Some("s1"), true);
        list.change(Some(&at("work/secret shop/")), Some("s1"), true);
        list.change(Some("/Users/x/Diary"), None, true);
        assert_eq!((list.projects.len(), list.sessions.len()), (2, 1));
        memops::write_whole(&m.join(PRIVATE), &serde_json::to_vec(&list).unwrap()).unwrap();
        let list = Private::load(&m);
        assert!(list.covers(&at("work/secret shop"), "x") && list.covers(&at("work/secret shop/app"), "x") && list.covers(&at("work"), "s1"));
        assert!(!list.covers(&at("work"), "x") && !list.covers(&at("work/secret shop 2"), "x"));
        assert!(list.covers("D:\\diary", "x") && !list.covers("", ""));
        let mut list = list;
        list.change(Some(&at("work/secret shop")), Some("s1"), false);
        assert!(!list.covers(&at("work/secret shop"), "s1"));
        // A list that is broken holds everything back.
        std::fs::write(m.join(PRIVATE), "{\"projects\":[").unwrap();
        assert!(Private::load(&m).covers(&at("work"), "x"));
        let _ = std::fs::remove_dir_all(&m);
    }

    #[test]
    fn a_scan_says_where_and_never_what() {
        let m = folder("scan");
        let put = |id: &str, text: &str| memops::write_whole(&m.join(id), text.as_bytes()).unwrap();
        put("projects/a.md", "# A\n\n- Login password is hunter22\n- balance $1,204 on the card ending 4821\n- a balanced layout, $5 a month\n");
        put("lessons/b.md", "# B\n- owes 300 USD\n- clean\n");
        put("journal/PC.jsonl", "{\"kind\":\"learn\",\"session\":\"4111 1111 1111 1111\",\"changes\":[]}\n{\"kind\":\"learn\",\"changes\":[{\"added\":\"- ok\\n- PIN: 4821\"}]}\n");
        let found = scan(&m);
        let told: Vec<(&str, &str, usize)> = found.iter().map(|f| (f.note.as_str(), f.kind, f.line)).collect();
        assert_eq!(told, [("lessons/b.md", "money", 2), ("projects/a.md", "password", 3), ("projects/a.md", "card", 4), ("journal/PC.jsonl", "password", 2)]);
        let shape = serde_json::to_string(&found).unwrap();
        assert!(shape.contains("\"type\":\"password\"") && !shape.contains("hunter22") && !shape.contains("4821"));
        let _ = std::fs::remove_dir_all(&m);
    }

    /// Where a copy of a real memory should be looked at (places only):
    /// CT_TEST_MEMORY=<copy> cargo test a_real_scan -- --ignored --nocapture
    #[test]
    #[ignore]
    fn a_real_scan() {
        for f in scan(Path::new(&std::env::var("CT_TEST_MEMORY").unwrap())) {
            println!("{}:{} {}", f.note, f.line, f.kind);
        }
        // And which lines would be taken for orders to the reader.
        let m = std::path::PathBuf::from(std::env::var("CT_TEST_MEMORY").unwrap());
        for (note, ..) in crate::brain::notes(&m) {
            for (i, _) in memops::read(&m.join(&note)).unwrap_or_default().lines().enumerate().filter(|(_, l)| memops::commands(l)) {
                println!("{note}:{} orders", i + 1);
            }
        }
    }
}
