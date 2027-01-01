//! Where every piece of the memory came from.
//!
//! Each computer appends to its own file, `journal/<computer>.jsonl` in the
//! memory folder, so two computers never write the same one: what was
//! learned from which conversation, the notes sessions saved themselves, and
//! which notes were read. The name also has a random part, new whenever the
//! file is not there any more: a journal that was lost is never begun again
//! under the name the other computers know it by. The files are carried to the other computers (see
//! `brain_sync`), and the Brain view is drawn from all of them.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

pub(crate) const FOLDER: &str = "journal";
/// Clocks differ by this much without anybody noticing.
const SKEW: u64 = 2 * 60 * 1000;

/// Appending here and adding what another computer sent never mix.
static WRITING: Mutex<()> = Mutex::new(());

pub(crate) fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// A time another computer gave, which is never later than now: its clock
/// may be wrong, and what it sends may be anything.
pub(crate) fn sane(ms: u64) -> u64 {
    ms.min(now_ms() + SKEW)
}

/// The same as a time of a file. What a computer sends never goes into the
/// arithmetic of times as it is.
pub(crate) fn file_time(ms: u64) -> std::time::SystemTime {
    std::time::UNIX_EPOCH + std::time::Duration::from_millis(sane(ms))
}

fn stem_of(computer: &str) -> String {
    let name: String = computer.trim().chars().map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).collect();
    if name.is_empty() { "computer".into() } else { name }
}

fn fresh(computer: &str) -> String {
    format!("{FOLDER}/{}-{}.jsonl", stem_of(computer), crate::vault::hex(&crate::vault::random::<4>()))
}

/// What this installation wrote itself. It is kept with the app's own data
/// and not in the memory folder: a name proves nothing, any computer can send
/// a journal that is called like this one's.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Own {
    /// The one that is added to.
    now: String,
    /// Every one written here.
    mine: Vec<String>,
}

static DATA: OnceLock<PathBuf> = OnceLock::new();

/// Where the app keeps its data.
pub(crate) fn init(data: &Path) {
    let _ = DATA.set(data.join("journals"));
}

/// The record about this memory folder on this computer.
fn record_of(memory: &Path) -> Option<PathBuf> {
    #[cfg(test)]
    let data = Some(std::env::temp_dir().join(format!("ct-journals-{}", std::process::id())));
    #[cfg(not(test))]
    let data = DATA.get().cloned();
    let place = fs::canonicalize(memory).unwrap_or_else(|_| memory.to_path_buf());
    let name = blake3::hash(format!("{}|{}", crate::netsync::netsync_hostname(), place.display()).as_bytes()).to_hex()[..16].to_string();
    Some(data?.join(format!("{name}.json")))
}

fn own(memory: &Path) -> Own {
    let kept = record_of(memory).and_then(|p| fs::read(p).ok()).and_then(|b| serde_json::from_slice::<Own>(&b).ok()).unwrap_or_default();
    let mut own = kept.clone();
    // One that is gone is not this computer's any more, also when a file of
    // that name comes back from another one.
    own.mine.retain(|rel| memory.join(rel).is_file());
    if own != kept {
        if let Err(e) = keep_own(memory, &own) {
            eprintln!("journal: {e}");
        }
    }
    own
}

fn keep_own(memory: &Path, own: &Own) -> Result<(), String> {
    let path = record_of(memory).ok_or("the app's data folder is not known")?;
    crate::memops::write_whole(&path, &serde_json::to_vec(own).map_err(|e| e.to_string())?)
}

/// The journals this computer wrote itself.
pub(crate) fn mine(memory: &Path) -> Vec<String> {
    let _one = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    own(memory).mine
}

/// A journal's full path, when `rel` names one and nothing else.
pub(crate) fn path_of(memory: &Path, rel: &str) -> Option<PathBuf> {
    let name = rel.strip_prefix(FOLDER)?.strip_prefix('/')?;
    let stem = name.strip_suffix(".jsonl")?;
    (!stem.is_empty() && crate::brain::plain_part(name) && crate::brain::plain_part(stem)).then(|| memory.join(FOLDER).join(name))
}

/// Every computer's journal here: relative path and size.
pub(crate) fn files(memory: &Path) -> Vec<(String, u64)> {
    let mut out: Vec<(String, u64)> = fs::read_dir(memory.join(FOLDER))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let rel = format!("{FOLDER}/{}", e.file_name().to_string_lossy());
            path_of(memory, &rel)?;
            Some((rel, e.metadata().ok().filter(|m| m.is_file())?.len()))
        })
        .collect();
    out.sort();
    out
}

pub(crate) fn append(memory: &Path, computer: &str, event: &Value) -> Result<(), String> {
    let _one = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    fs::create_dir_all(memory.join(FOLDER)).map_err(|e| e.to_string())?;
    let mut own = own(memory);
    if !own.mine.contains(&own.now) || !own.now.starts_with(&format!("{FOLDER}/{}-", stem_of(computer))) {
        own.now = fresh(computer);
        own.mine.push(own.now.clone());
        // The file first: a name without one is forgotten.
        add_to(&memory.join(&own.now), b"")?;
        if let Err(e) = keep_own(memory, &own) {
            let _ = fs::remove_file(memory.join(&own.now));
            return Err(e);
        }
    }
    let path = memory.join(&own.now);
    // A line that was cut off by a power failure does not take this one with it.
    let torn = fs::read(&path).is_ok_and(|b| b.last().is_some_and(|l| *l != b'\n'));
    let line = format!("{}{event}\n", if torn { "\n" } else { "" });
    add_to(&path, line.as_bytes())
}

fn add_to(path: &Path, bytes: &[u8]) -> Result<(), String> {
    fs::OpenOptions::new().create(true).append(true).open(path).and_then(|mut f| f.write_all(bytes).and_then(|()| f.sync_data())).map_err(|e| e.to_string())
}

/// Take in what another computer has of a journal that is longer there.
/// `fetch` gives its bytes from a place on. What both have must be the same:
/// when it is not, or the journal is this computer's own, the one here goes
/// on under a name of its own and nothing of either is lost.
pub(crate) fn catch_up(memory: &Path, rel: &str, fetch: &dyn Fn(u64) -> Result<Vec<u8>, String>) -> Result<(), String> {
    let path = path_of(memory, rel).ok_or("bad journal path")?;
    let here = fs::read(&path).unwrap_or_default();
    let had = here.len() as u64;
    if !crate::brain::same_name(memory, rel) {
        return Err(format!("{rel}: a journal here has this name in other letters"));
    }
    let ours = mine(memory).iter().any(|m| m == rel);
    if had > 0 {
        let start = here[..here.len() - 1].iter().rposition(|b| *b == b'\n').map(|i| i + 1).unwrap_or(0);
        let theirs = fetch(start as u64)?;
        // Its words may have been erased on one side, its time never is.
        let first = |bytes: &[u8]| serde_json::from_slice::<Value>(bytes.split(|b| *b == b'\n').next().unwrap_or(bytes)).map(|e| (e["time"].clone(), e["kind"].clone())).ok();
        let length = here.len() - start;
        let same = here.ends_with(b"\n") && theirs.get(length - 1) == Some(&b'\n') && first(&theirs).is_some() && first(&theirs) == first(&here[start..]);
        if same && !ours {
            return extend(memory, rel, had, &theirs[length..]);
        }
        let _one = WRITING.lock().unwrap_or_else(|e| e.into_inner());
        let name = fresh(path.file_stem().and_then(|s| s.to_str()).unwrap_or("computer"));
        fs::rename(&path, memory.join(&name)).map_err(|e| format!("{rel}: {e}"))?;
        if ours {
            // What comes under the old name is the other computer's word.
            let mut own = own(memory);
            own.mine.retain(|m| m != rel);
            own.mine.push(name);
            own.now = String::new();
            keep_own(memory, &own)?;
        }
    }
    extend(memory, rel, 0, &fetch(0)?)
}

/// Add what another computer's journal has beyond the `had` bytes known here.
pub(crate) fn extend(memory: &Path, rel: &str, had: u64, bytes: &[u8]) -> Result<(), String> {
    let _one = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let path = path_of(memory, rel).ok_or("bad journal path")?;
    if bytes.last() != Some(&b'\n') || fs::metadata(&path).map(|m| m.len()).unwrap_or(0) != had {
        return Ok(()); // next time
    }
    fs::create_dir_all(memory.join(FOLDER)).map_err(|e| e.to_string())?;
    add_to(&path, bytes)
}

/// Every event of every computer, oldest first. Lines that cannot be read are skipped.
pub(crate) fn events(memory: &Path) -> Vec<Value> {
    told(memory).into_iter().map(|(_, e)| e).collect()
}

/// The same, each with the journal it is from. What two journals both have
/// counts once. A time in the future is brought down to now; a deletion
/// keeps what it is known by in `key`.
pub(crate) fn told(memory: &Path) -> Vec<(String, Value)> {
    let (mut out, mut met) = (Vec::new(), HashSet::new());
    for (rel, _) in files(memory) {
        let Ok(bytes) = fs::read(memory.join(&rel)) else { continue };
        let mut lines = Vec::new();
        for line in String::from_utf8_lossy(&bytes).lines() {
            let mark = blake3::hash(line.trim_end().as_bytes());
            if met.contains(&mark) {
                continue;
            }
            lines.push(mark);
            let Some(mut event) = serde_json::from_str::<Value>(line).ok().filter(Value::is_object) else { continue };
            if event["kind"] == "delete" {
                event["key"] = key_of(&event).into();
            }
            if let Some(time) = event["time"].as_u64() {
                event["time"] = sane(time).into();
            }
            out.push((rel.clone(), event));
        }
        met.extend(lines);
    }
    out.sort_by_key(|(_, e)| e["time"].as_u64().unwrap_or(0));
    out
}

/// What the event of a deletion is known by.
pub(crate) fn key_of(event: &Value) -> String {
    blake3::hash(format!("{}|{}|{}|{}", event["computer"], event["time"], event["note"], event["by"]).as_bytes()).to_hex()[..24].to_string()
}

/// Take what an event says about a note out of it. False when it says nothing.
fn emptied(event: &mut Value, note: &str) -> bool {
    let mut found = false;
    for c in event["changes"].as_array_mut().into_iter().flatten().filter(|c| c["note"] == note) {
        for key in ["added", "learned", "why", "topic"] {
            if c[key].as_str().is_some_and(|t| !t.is_empty()) {
                (c[key], found) = ("".into(), true);
            }
        }
    }
    // Two versions of it were merged: nor the marks of what they said.
    if event["kind"] == "merge" && event["note"] == note && event["parents"] != Value::Null {
        event.as_object_mut().map(|o| (o.remove("parents"), o.remove("hash")));
        found = true;
    }
    if found {
        // One line about the whole review: it may tell as well.
        event["summary"] = "".into();
        event["purged"] = true.into();
    }
    found
}

/// Blank what the journals here say about a note up to `until`, the copies
/// of the other computers' journals too. Each line keeps its length: the
/// computers ask each other for what comes after the bytes they have.
pub(crate) fn blank(memory: &Path, note: &str, until: u64) -> Result<usize, String> {
    let _one = WRITING.lock().unwrap_or_else(|e| e.into_inner());
    let mut blanked = 0;
    for (rel, _) in files(memory) {
        let path = memory.join(&rel);
        let bytes = fs::read(&path).map_err(|e| format!("{rel}: {e}"))?;
        let (mut out, mut changed) = (Vec::with_capacity(bytes.len()), 0);
        for line in bytes.split_inclusive(|b| *b == b'\n') {
            let text = line.strip_suffix(b"\n").unwrap_or(line);
            let event = serde_json::from_slice::<Value>(text).ok().filter(|e| e.is_object() && e["time"].as_u64().unwrap_or(0) <= until);
            let next = event.and_then(|mut e| emptied(&mut e, note).then_some(e)).map(|mut e| {
                // The mark takes a few bytes: a very short event gives up others for it.
                for key in ["transcript", "model", "digestChars", "purged"] {
                    if e.to_string().len() > text.len() {
                        e.as_object_mut().map(|o| o.remove(key));
                    }
                }
                e.to_string()
            });
            match next.filter(|n| n.len() <= text.len()) {
                Some(next) => {
                    out.extend_from_slice(next.as_bytes());
                    out.resize(out.len() + text.len() - next.len(), b' ');
                    out.extend_from_slice(&line[text.len()..]);
                    changed += 1;
                }
                None => out.extend_from_slice(line),
            }
        }
        if changed > 0 {
            crate::memops::write_whole(&path, &out).map_err(|e| format!("{rel}: {e}"))?;
            blanked += changed;
        }
    }
    Ok(blanked)
}

/// The notes an event is about.
pub(crate) fn notes_of(event: &Value) -> Vec<&str> {
    let mut out: Vec<&str> = event["changes"].as_array().into_iter().flatten().filter_map(|c| c["note"].as_str()).collect();
    out.extend(event["note"].as_str());
    out.sort_unstable();
    out.dedup();
    out
}

/// The parts of each conversation that were learned from, by session id.
pub(crate) type Learned = HashMap<String, Vec<(u64, u64)>>;

/// `mine`: on this computer, else on the others (a conversation that is
/// synced between computers is the same file on both, and is only learned
/// from once).
pub(crate) fn learned(events: &[Value], computer: &str, mine: bool) -> Learned {
    let mut out = Learned::new();
    for e in events.iter().filter(|e| e["kind"] == "learn" && (e["computer"] == computer) == mine) {
        if let (Some(id), Some(to)) = (e["session"].as_str(), e["toOffset"].as_u64()) {
            out.entry(id.to_string()).or_default().push((e["fromOffset"].as_u64().unwrap_or(0), to));
        }
    }
    out
}

/// How far a conversation is known from `from` on without a gap. Parts that
/// end beyond `size` are of a file that was replaced since.
pub(crate) fn reach(parts: Option<&Vec<(u64, u64)>>, from: u64, size: u64) -> u64 {
    let mut at = from;
    while let Some((_, to)) = parts.into_iter().flatten().find(|(a, b)| *a <= at && at < *b && *b <= size) {
        at = *to;
    }
    at
}

/// Where the next known part begins after `from` (`size` when none does).
pub(crate) fn gap(parts: Option<&Vec<(u64, u64)>>, from: u64, size: u64) -> u64 {
    parts.into_iter().flatten().filter(|(a, b)| *a > from && a < b && *b <= size).map(|(a, _)| *a).min().unwrap_or(size)
}

/// Keep an event, and tell the page about each note it touches.
pub(crate) fn record(app: &AppHandle, memory: &Path, computer: &str, event: Value) {
    if let Err(e) = append(memory, computer, &event) {
        eprintln!("journal: {e}");
    }
    let mut notes = notes_of(&event);
    if notes.is_empty() {
        notes.push("");
    }
    for note in notes {
        let _ = app.emit("brain-activity", json!({ "time": event["time"], "kind": event["kind"], "note": note }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_computer_has_its_own_file() {
        assert_eq!(stem_of("Demo's Mac / ../x"), "Demo-s-Mac------x");
        assert!(fresh("DEMO-PC").starts_with("journal/DEMO-PC-") && fresh("DEMO-PC") != fresh("DEMO-PC"));
        let m = Path::new("/m");
        assert!(path_of(m, "journal/a.jsonl").is_some());
        for bad in ["journal/../a.jsonl", "journal/a.md", "journal/.jsonl", "lessons/a.jsonl", "journal/x/a.jsonl", "journalx/a.jsonl"] {
            assert!(path_of(m, bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn journals_grow_and_travel() {
        let m = std::env::temp_dir().join(format!("ct-journal-{}", std::process::id()));
        let _ = fs::remove_dir_all(&m);
        append(&m, "A", &json!({ "time": 2, "kind": "learn", "computer": "A", "session": "s", "toOffset": 70, "changes": [{ "note": "lessons/x.md" }] })).unwrap();
        append(&m, "A", &json!({ "time": 1, "kind": "recall", "computer": "A", "note": "lessons/x.md" })).unwrap();
        let theirs = b"{\"time\":3,\"kind\":\"learn\",\"computer\":\"B\",\"session\":\"t\",\"toOffset\":9}\n";
        extend(&m, "journal/B.jsonl", 0, theirs).unwrap();
        // Not from where this copy ends, or not whole lines: nothing is added.
        extend(&m, "journal/B.jsonl", 0, theirs).unwrap();
        extend(&m, "journal/B.jsonl", theirs.len() as u64, b"{\"half\"").unwrap();
        let all = events(&m);
        assert_eq!(all.iter().map(|e| e["time"].as_u64().unwrap()).collect::<Vec<_>>(), [1, 2, 3]);
        assert_eq!(notes_of(&all[1]), ["lessons/x.md"]);
        assert_eq!(learned(&all, "A", true).get("s"), Some(&vec![(0, 70)]));
        assert_eq!(learned(&all, "A", false).get("t"), Some(&vec![(0, 9)]));
        let parts = vec![(50, 90), (0, 20), (20, 40)];
        assert_eq!((reach(Some(&parts), 0, 100), reach(Some(&parts), 60, 100), reach(Some(&parts), 60, 80), reach(None, 7, 9)), (40, 90, 60, 7));
        assert_eq!((gap(Some(&parts), 40, 100), gap(Some(&parts), 90, 100), gap(Some(&parts), 40, 80), gap(None, 1, 9)), (50, 100, 80, 9));
        let _ = fs::remove_dir_all(&m);
    }
}
