//! One memory on several computers, without losing what any of them wrote.
//!
//! For each connected computer this one remembers every note as both last
//! had it (`.base`). A note that changed on one side only is copied. One
//! that changed on both is merged by lines (`merge.rs`); when the same lines
//! were changed in two ways, both versions are kept, the other one in
//! `.conflicts`, until a review makes one note of them. A merge is told in
//! the journal with the versions it came from, so that a third computer
//! takes it instead of merging again. Nothing is ever written over a version
//! that the writer has not seen.
//!
//! Protected notes travel sealed; they are only merged where the vault is
//! open. INDEX.md is put together line by line from both sides.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::brain::{large, note_path, notes, same_name, store_note};
use crate::journal::{self, now_ms};
use crate::link::Link;
use crate::netsync::{enc, get, paired, Peer};
use crate::{deleted, memops, merge, privacy, vault};

const BASE: &str = ".base";
const CONFLICTS: &str = ".conflicts";
const EMPTIED: &str = "is empty here but not on the other computer: that is not passed on. Delete the note if it is meant to go";
/// What `/brain/put` answers when the note is not what the sender thinks.
pub(crate) const CHANGED: &str = "changed";

pub(crate) fn hash(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

fn modified_at(path: &Path) -> u64 {
    fs::metadata(path).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn set_modified(path: &Path, at: u64) {
    let _ = fs::File::options().write(true).open(path).and_then(|f| f.set_modified(journal::file_time(at)));
}

/// The hash of a note's file, read again only when the file changed.
fn hash_at(path: &Path, size: u64, modified: u64) -> Option<String> {
    type Known = HashMap<PathBuf, (u64, u64, String)>;
    static KNOWN: Mutex<Option<Known>> = Mutex::new(None);
    let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    let known = known.get_or_insert_default();
    // What was written this very moment can be written again within its time stamp.
    let settled = now_ms().saturating_sub(modified) > 5000;
    if let Some((_, _, hash)) = known.get(path).filter(|(s, m, _)| (*s, *m) == (size, modified) && settled) {
        return Some(hash.clone());
    }
    let now = hash(&fs::read(path).ok()?);
    known.insert(path.to_path_buf(), (size, modified, now.clone()));
    Some(now)
}

/// Nothing in it: emptied by hand, or by a power failure, which can leave a
/// file of the right length that was never written.
fn empty(bytes: &[u8]) -> bool {
    bytes.iter().all(|b| b.is_ascii_whitespace() || *b == 0)
}

// ---- the other computer --------------------------------------------------------------------

/// A computer to keep the memory in step with.
pub(crate) trait Other {
    fn list(&self) -> Result<Vec<Value>, String>;
    /// A note, or a journal from a byte on.
    fn file(&self, rel: &str, from: u64) -> Result<Vec<u8>, String>;
    /// Hand a note over. `was`: the hash of what it has there ("" for no such
    /// note, None for a computer that does not know of hashes). False when it
    /// is not that any more.
    fn put(&self, rel: &str, bytes: &[u8], modified: u64, was: Option<&str>) -> Result<bool, String>;
    /// Whether it had this version of a note once.
    fn had(&self, rel: &str, hash: &str) -> bool;
}

struct Linked {
    link: Arc<Link>,
    peer: Peer,
}

impl Linked {
    fn bytes(&self, path: &str) -> Result<Vec<u8>, String> {
        tauri::async_runtime::block_on(async { get(&self.link, &self.peer, path).await?.bytes().await.map(|b| b.to_vec()) })
    }
}

impl Other for Linked {
    fn list(&self) -> Result<Vec<Value>, String> {
        Ok(serde_json::from_slice(&self.bytes("/brain/list?journal=1&hash=1")?).unwrap_or_default())
    }
    fn file(&self, rel: &str, from: u64) -> Result<Vec<u8>, String> {
        self.bytes(&format!("/brain/file?path={}&from={from}", enc(rel)))
    }
    fn put(&self, rel: &str, bytes: &[u8], modified: u64, was: Option<&str>) -> Result<bool, String> {
        let was = was.map(|w| format!("&was={}", if w.is_empty() { "none" } else { w })).unwrap_or_default();
        let path = format!("/brain/put?path={}&modified={modified}{was}", enc(rel));
        let answer = tauri::async_runtime::block_on(async { self.link.request(self.peer.id(), &path, bytes).await?.text().await })?;
        Ok(answer != CHANGED)
    }
    fn had(&self, rel: &str, hash: &str) -> bool {
        self.bytes(&format!("/brain/had?path={}&hash={hash}", enc(rel))).is_ok_and(|b| b == b"yes")
    }
}

// ---- what this computer answers ----------------------------------------------------------------

/// Every note here as another computer sees it. One that is too large to
/// be kept in step is named, so that nobody takes it for deleted.
pub(crate) fn told(memory: &Path, hashes: bool) -> Vec<Value> {
    notes(memory)
        .into_iter()
        .map(|(rel, size, modified)| {
            let mut note = json!({ "path": rel, "size": size, "modified": modified });
            if let Some(hash) = hashes.then(|| hash_at(&memory.join(&rel), size, modified)).flatten() {
                note["hash"] = hash.into();
            }
            note
        })
        .chain(large(memory).into_iter().filter(|_| hashes).map(|(rel, size, modified)| json!({ "path": rel, "size": size, "modified": modified, "large": true })))
        .collect()
}

/// Whether this version of a note lies in the history here.
pub(crate) fn had(memory: &Path, rel: &str, wanted: &str) -> bool {
    note_path(memory, rel).is_some() && fs::read_dir(memory.join(".history").join(rel)).into_iter().flatten().flatten().any(|e| fs::read(e.path()).is_ok_and(|b| hash(&b) == wanted))
}

/// Take a note another computer hands over. False when the note here is not
/// the one it was made from.
pub(crate) fn take(memory: &Path, rel: &str, bytes: &[u8], modified: u64, was: Option<&str>) -> Result<bool, String> {
    if vault::is_keys(rel) {
        return vault::adopt(memory, bytes).map(|_| true);
    }
    let path = note_path(memory, rel).filter(|_| same_name(memory, rel)).ok_or("bad note path")?;
    let there = fs::read(&path).ok();
    if empty(bytes) && there.as_deref().is_some_and(|b| !empty(b)) {
        return Ok(false);
    }
    let open = vault::open(memory).filter(|_| vault::sealed(rel));
    if there.is_some() && open.as_ref().is_some_and(|v| v.outdated(rel, bytes)) {
        // An older version than one seen here: kept, but not used.
        keep_once(memory, rel, bytes)?;
        return Ok(false);
    }
    let Some(was) = was else {
        // An older version of the app: the newer file counts.
        if !path.is_file() || journal::sane(modified) > modified_at(&path) + 2000 {
            store(memory, rel, bytes, modified)?;
        }
        return Ok(true);
    };
    let here = there.map(|b| hash(&b));
    if here.as_deref().unwrap_or("none") != was {
        return Ok(here == Some(hash(bytes)));
    }
    store(memory, rel, bytes, modified)?;
    if let Some(vault) = open {
        vault.saw(rel);
    }
    Ok(true)
}

/// Keep a version as an old one, unless it is among them already.
fn keep_once(memory: &Path, rel: &str, bytes: &[u8]) -> Result<(), String> {
    if had(memory, rel, &hash(bytes)) { Ok(()) } else { memops::keep_text(memory, rel, bytes) }
}

/// Write a note of another computer. The version here goes to the history,
/// unless that is what had to be erased.
fn store(memory: &Path, rel: &str, bytes: &[u8], modified: u64) -> Result<(), String> {
    let here = memory.join(rel);
    if rel == privacy::PRIVATE && here.is_file() {
        let whole = privacy::merged(&fs::read(&here).map_err(|e| e.to_string())?, bytes)?;
        return store_note(memory, rel, &whole, modified, false);
    }
    store_note(memory, rel, bytes, modified, modified_at(&here) > deleted::Deletions::load(memory).erased(rel))
}

// ---- what both last had --------------------------------------------------------------------------

/// The notes as this computer and another one last both had them: hashes in
/// one file, and the texts beside it.
struct Shared {
    dir: PathBuf,
    file: PathBuf,
    hashes: HashMap<String, String>,
    changed: bool,
}

/// A computer's folder in `.base` and `.conflicts`.
fn folder_of(peer: &str) -> String {
    hash(peer.as_bytes())[..16].to_string()
}

impl Shared {
    fn load(memory: &Path, peer: &str) -> Shared {
        let dir = memory.join(BASE).join(folder_of(peer));
        let file = dir.with_extension("json");
        let hashes = fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Shared { dir, file, hashes, changed: false }
    }

    fn hash(&self, rel: &str) -> Option<&str> {
        self.hashes.get(rel).map(String::as_str)
    }

    /// The bytes, when they are still there and are what the hash says.
    fn bytes(&self, rel: &str) -> Option<Vec<u8>> {
        fs::read(self.dir.join(rel)).ok().filter(|b| self.hash(rel) == Some(hash(b).as_str()))
    }

    fn set(&mut self, rel: &str, bytes: &[u8], modified: u64) {
        let now = hash(bytes);
        if self.hash(rel) == Some(now.as_str()) {
            return;
        }
        let path = self.dir.join(rel);
        if let Err(e) = memops::write_whole(&path, bytes) {
            eprintln!("{rel}: {e}");
            let _ = fs::remove_file(&path);
        }
        // The time of the version: what is erased up to a time goes by it.
        set_modified(&path, modified);
        self.hashes.insert(rel.to_string(), now);
        self.changed = true;
    }

    fn save(&self) {
        if self.changed {
            if let Err(e) = serde_json::to_vec(&self.hashes).map_err(|e| e.to_string()).and_then(|b| memops::write_whole(&self.file, &b)) {
                eprintln!("{BASE}: {e}");
            }
        }
    }
}

/// Erase the copies kept here of a note as it was up to `until`. While this
/// computer still has such a version itself it is waiting for the next one,
/// and what both had is needed to merge them.
pub(crate) fn forget(memory: &Path, note: &str, until: u64) {
    let path = memory.join(note);
    let waiting = path.is_file() && modified_at(&path) <= until;
    for (kind, keep) in [(BASE, waiting), (CONFLICTS, false)] {
        for dir in fs::read_dir(memory.join(kind)).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir() && !keep) {
            let copy = dir.join(note);
            if copy.is_file() && modified_at(&copy) <= until {
                let _ = fs::remove_file(copy);
            }
        }
    }
}

// ---- versions that wait for a review --------------------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Waits {
    /// The computer the other version is from.
    computer: String,
    since: u64,
    /// It is a note of its own here, to become part of this one.
    #[serde(skip_serializing_if = "String::is_empty")]
    into: String,
}

/// A note of which another computer has a version that could not be merged.
#[derive(Clone, Debug)]
pub(crate) struct Conflict {
    pub note: String,
    pub computer: String,
    pub since: u64,
    pub file: PathBuf,
    /// The note that is to become part of this one, when that is what waits:
    /// it was merged into it on another computer, which did not know this
    /// version of it.
    pub from: Option<String>,
    peer: String,
}

/// The list of those, beside the ones of the computers.
const FOLDS: &str = "merged";

/// Ask for a review to make the note `from` a part of `into`.
pub(crate) fn fold(memory: &Path, from: &str, into: &str, computer: &str) {
    change_queue(memory, FOLDS, |q| {
        let w = q.entry(from.to_string()).or_insert(Waits { computer: computer.to_string(), since: now_ms(), into: String::new() });
        w.into = into.to_string();
    });
}

pub(crate) fn unfold(memory: &Path, from: &str) {
    change_queue(memory, FOLDS, |q| {
        q.remove(from);
    });
}

pub(crate) fn folds(memory: &Path) -> Vec<String> {
    queue_of(memory, FOLDS).into_keys().collect()
}

fn queue_of(memory: &Path, folder: &str) -> HashMap<String, Waits> {
    fs::read(memory.join(CONFLICTS).join(format!("{folder}.json"))).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn change_queue(memory: &Path, folder: &str, change: impl FnOnce(&mut HashMap<String, Waits>)) {
    let mut queue = queue_of(memory, folder);
    let before = queue.clone();
    change(&mut queue);
    if queue != before {
        let file = memory.join(CONFLICTS).join(format!("{folder}.json"));
        if let Err(e) = serde_json::to_vec(&queue).map_err(|e| e.to_string()).and_then(|b| memops::write_whole(&file, &b)) {
            eprintln!("{CONFLICTS}: {e}");
        }
    }
}

fn set_aside(memory: &Path, folder: &str, computer: &str, rel: &str, bytes: &[u8], modified: u64) -> Result<(), String> {
    let file = memory.join(CONFLICTS).join(folder).join(rel);
    if fs::read(&file).ok().as_deref() != Some(bytes) {
        memops::write_whole(&file, bytes)?;
    }
    set_modified(&file, modified);
    change_queue(memory, folder, |q| {
        q.entry(rel.to_string()).or_insert(Waits { computer: computer.to_string(), since: now_ms(), into: String::new() });
    });
    Ok(())
}

fn settled(memory: &Path, folder: &str, rel: &str) {
    let _ = fs::remove_file(memory.join(CONFLICTS).join(folder).join(rel));
    change_queue(memory, folder, |q| {
        q.remove(rel);
    });
}

/// Every version that waits, oldest first. Sealed ones wait for the vault,
/// not for a review.
pub(crate) fn conflicts(memory: &Path) -> Vec<Conflict> {
    let mut out = Vec::new();
    for dir in fs::read_dir(memory.join(CONFLICTS)).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()) {
        let peer = dir.file_name().unwrap_or_default().to_string_lossy().into_owned();
        for (note, w) in queue_of(memory, &peer) {
            let file = dir.join(&note);
            if file.is_file() && memory.join(&note).is_file() {
                out.push(Conflict { note, computer: w.computer, since: w.since, file, from: None, peer: peer.clone() });
            }
        }
    }
    for (from, w) in queue_of(memory, FOLDS) {
        let file = memory.join(&from);
        if file.is_file() && !memops::only_grows(&w.into) && memory.join(&w.into).is_file() && note_path(memory, &w.into).is_some() {
            out.push(Conflict { note: w.into, computer: w.computer, since: w.since, file, from: Some(from), peer: FOLDS.into() });
        }
    }
    out.sort_by(|a, b| (a.since, &a.note).cmp(&(b.since, &b.note)));
    out
}

/// One text was made of both versions: what was seen of the other computer
/// is now what both had.
pub(crate) fn resolve(memory: &Path, c: &Conflict, theirs: &[u8]) {
    if let Some(from) = &c.from {
        if let Err(e) = deleted::folded(memory, from, theirs) {
            eprintln!("{from}: {e}");
        }
        return;
    }
    let mut shared = Shared { dir: memory.join(BASE).join(&c.peer), file: memory.join(BASE).join(format!("{}.json", c.peer)), hashes: HashMap::new(), changed: false };
    shared.hashes = fs::read(&shared.file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    shared.set(&c.note, theirs, modified_at(&c.file));
    shared.save();
    settled(memory, &c.peer, &c.note);
}

// ---- one round -------------------------------------------------------------------------------------

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BrainSyncReport {
    pub(crate) pulled: usize,
    pub(crate) pushed: usize,
    /// Notes changed on both sides that were put together.
    pub(crate) merged: usize,
    /// Notes that wait for a review, or for the vault.
    pub(crate) queued: usize,
    pub(crate) errors: Vec<String>,
}

/// The versions each merged version was made of.
fn parents(events: &[Value]) -> HashMap<String, Vec<String>> {
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for e in events.iter().filter(|e| e["kind"] == "merge") {
        if let Some(made) = e["hash"].as_str().filter(|h| !h.is_empty()) {
            out.entry(made.into()).or_default().extend(e["parents"].as_array().into_iter().flatten().filter_map(|p| p.as_str().map(str::to_string)));
        }
    }
    out
}

/// Whether version `new` was made from `old`.
fn descends(parents: &HashMap<String, Vec<String>>, new: &str, old: &str) -> bool {
    let (mut open, mut met) = (vec![new], HashSet::new());
    while let Some(at) = open.pop() {
        for p in parents.get(at).into_iter().flatten() {
            if p == old {
                return true;
            }
            if met.insert(p.as_str()) {
                open.push(p);
            }
        }
    }
    false
}

/// What the journal keeps of a merge.
pub(crate) fn merged_event(computer: &str, note: &str, made: &[u8], parents: [String; 2], summary: &str) -> Value {
    let change = if vault::sealed(note) { vault::changed(note, "merge") } else { json!({ "note": note, "op": "merge", "added": "", "learned": summary, "why": "", "kind": "merge" }) };
    json!({ "time": now_ms(), "kind": "merge", "computer": computer, "project": "", "cwd": "", "session": "", "summary": summary, "note": note, "hash": hash(made), "parents": parents, "changes": [change] })
}

/// Text with one kind of line end: Windows ones only when both sides have them.
fn bytes_of(text: &str, a: &[u8], b: &[u8]) -> Vec<u8> {
    let crlf = |t: &[u8]| t.windows(2).any(|w| w == b"\r\n");
    if crlf(a) && crlf(b) { text.replace('\n', "\r\n") } else { text.to_string() }.into_bytes()
}

fn text_of(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).replace("\r\n", "\n")
}

/// A version of a note: its bytes and when it was changed.
struct Version<'a> {
    bytes: &'a [u8],
    modified: u64,
}

impl Version<'_> {
    /// The order both computers agree on: the newer one first.
    fn newer(&self, other: &Version) -> bool {
        (self.modified, hash(self.bytes)) > (other.modified, hash(other.bytes))
    }
}

/// One version of an ordinary note out of two. None: that takes a review.
/// `erased`: what was said up to then and is private must not come back.
fn join(base: Option<&[u8]>, a: &Version, b: &Version, erased: u64) -> Option<Vec<u8>> {
    let (x, y) = (text_of(a.bytes), text_of(b.bytes));
    if x == y {
        return Some(bytes_of(&x, a.bytes, b.bytes));
    }
    if let Some(base) = base {
        return merge::three(&text_of(base), &x, &y).map(|t| bytes_of(&t, a.bytes, b.bytes));
    }
    let clean = |v: &Version, text: String, other: &str| {
        let known: HashSet<&str> = other.lines().collect();
        if v.modified > erased { text } else { text.lines().filter(|l| known.contains(l) || memops::private(l).is_none()).map(|l| format!("{l}\n")).collect() }
    };
    let (x, y) = (clean(a, x.clone(), &y), clean(b, y.clone(), &x));
    let whole = if merge::holds(&x, &y) { x } else if merge::holds(&y, &x) { y } else { return None };
    Some(bytes_of(&whole, a.bytes, b.bytes))
}

/// The same for a sealed note, which never waits for a review: where the
/// lines contradict each other, both stay. None: it cannot be opened here.
fn join_sealed(vault: Option<&vault::Vault>, rel: &str, base: Option<&[u8]>, a: &Version, b: &Version) -> Option<Vec<u8>> {
    let vault = vault?;
    let (x, y) = (vault.unseal(rel, a.bytes).ok()?, vault.unseal(rel, b.bytes).ok()?);
    if x.says(&y) {
        // Sealed twice: the same of the two everywhere, and never an older one.
        return Some(if (x.revision, hash(b.bytes)) > (y.revision, hash(a.bytes)) { a.bytes } else { b.bytes }.to_vec());
    }
    let base = base.and_then(|o| vault.unseal(rel, o).ok());
    let (new, old) = if a.newer(b) { (&x, &y) } else { (&y, &x) };
    let text = base.and_then(|o| merge::three(&o.text, &x.text, &y.text)).unwrap_or_else(|| merge::both(&new.text, &old.text));
    let whole = vault::Secret { text, revision: x.revision.max(y.revision).saturating_add(1), ..new.clone() };
    if whole.says(&x) && x.revision >= y.revision {
        return Some(a.bytes.to_vec());
    }
    if whole.says(&y) && y.revision >= x.revision { Some(b.bytes.to_vec()) } else { vault.seal(rel, &whole).ok() }
}

/// One computer's side of a round.
pub(crate) struct Round<'a> {
    pub memory: &'a Path,
    pub me: &'a str,
    /// The other computer: what it is known by, and what it is called.
    pub peer: &'a str,
    pub name: &'a str,
    pub other: &'a dyn Other,
    /// Notes that are missing here for a moment.
    pub missing: &'a HashSet<String>,
}

/// Keep the memory in step with one computer. `follow` does what its
/// journals ask for; `tell` keeps an event in this computer's journal.
pub(crate) fn round(r: &Round, follow: &mut dyn FnMut(), tell: &mut dyn FnMut(Value), report: &mut BrainSyncReport) -> Result<(), String> {
    let (journals, theirs): (Vec<Value>, Vec<Value>) = r.other.list()?.into_iter().partition(|n| n["journal"] == true);
    // Nothing is done with a name that is not one for a note here.
    let theirs: Vec<Value> = theirs.into_iter().filter(|n| n["path"].as_str().is_some_and(|rel| note_path(r.memory, rel).is_some())).collect();
    pull_journals(r, &journals, &mut report.errors);
    follow();
    let (deletions, parents) = (deleted::Deletions::load(r.memory), parents(&journal::events(r.memory)));
    let text = |n: &Value, key: &str| n[key].as_str().unwrap_or("").to_string();
    // Too large on either side: left alone on both, and said.
    let mut oversized: HashSet<String> = HashSet::new();
    for (rel, place) in large(r.memory).into_iter().map(|(rel, ..)| (rel, r.me)).chain(theirs.iter().filter(|n| n["large"] == true).map(|n| (text(n, "path"), r.name))) {
        report.errors.push(format!("{rel} on {place} is larger than {} MB and is not kept in step.", crate::brain::MAX_NOTE / 1024 / 1024));
        oversized.insert(rel);
    }
    let theirs: HashMap<String, (u64, Option<String>)> = theirs.iter().filter(|n| n["path"].is_string() && n["large"] != true).map(|n| (text(n, "path"), (journal::sane(n["modified"].as_u64().unwrap_or(0)), n["hash"].as_str().map(str::to_string)))).collect();
    // A computer with an older version of the app says no hashes.
    let knows = theirs.is_empty() || theirs.values().any(|(_, h)| h.is_some());
    let mut shared = Shared::load(r.memory, r.peer);
    // The keys first: a sealed note is of no use without them.
    let mut keys: Vec<&String> = theirs.keys().filter(|rel| vault::is_keys(rel)).collect();
    keys.sort();
    for rel in keys {
        let here = fs::read(r.memory.join(rel)).ok().map(|b| hash(&b));
        if here.is_none() || here != theirs[rel].1 {
            if let Err(e) = r.other.file(rel, 0).and_then(|b| vault::adopt(r.memory, &b)) {
                report.errors.push(format!("{rel}: {e}"));
            }
        }
    }
    let mine: HashMap<String, (u64, u64)> = notes(r.memory).into_iter().map(|(rel, size, modified)| (rel, (size, modified))).collect();
    let open = vault::open(r.memory);
    let mut all: Vec<&String> = mine.keys().chain(theirs.keys().filter(|t| !mine.contains_key(*t))).collect();
    // The index last: which lines it has depends on the notes.
    all.sort_by_key(|rel| (*rel == memops::INDEX, rel.to_string()));
    for rel in all {
        let there = theirs.get(rel);
        if (!knows && vault::sealed(rel)) || oversized.contains(rel) || deletions.waits(rel) {
            continue;
        }
        let one = One { r, rel, deletions: &deletions, parents: &parents, vault: open.as_ref() };
        let done = if vault::is_keys(rel) {
            one.keys(there)
        } else if knows {
            one.step(mine.get(rel).copied(), there, &mut shared, tell, report)
        } else {
            one.newest(mine.get(rel).map(|m| m.1), there.map(|t| t.0), report)
        };
        if let Err(e) = done {
            report.errors.push(format!("{rel}: {e}"));
        }
    }
    shared.save();
    Ok(())
}

/// Journals are only ever added to, each by its own computer: fetch what
/// the other computer's copies have beyond the ones here. One that is longer
/// there although it is this computer's own was lost here once.
fn pull_journals(r: &Round, theirs: &[Value], errors: &mut Vec<String>) {
    for entry in theirs {
        let (Some(rel), Some(size)) = (entry["path"].as_str(), entry["size"].as_u64()) else { continue };
        let Some(path) = journal::path_of(r.memory, rel) else { continue };
        let had = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        if size <= had {
            continue;
        }
        if let Err(e) = journal::catch_up(r.memory, rel, &|from| r.other.file(rel, from)) {
            errors.push(format!("{rel}: {e}"));
        }
    }
}

/// One note in a round.
struct One<'a> {
    r: &'a Round<'a>,
    rel: &'a str,
    deletions: &'a deleted::Deletions,
    parents: &'a HashMap<String, Vec<String>>,
    vault: Option<&'a vault::Vault>,
}

impl One<'_> {
    fn path(&self) -> PathBuf {
        self.r.memory.join(self.rel)
    }

    /// The version here was erased since: it does not go to the history.
    fn keeps(&self) -> bool {
        modified_at(&self.path()) > self.deletions.erased(self.rel)
    }

    /// Hand over a key file the other computer does not have as it is here.
    fn keys(&self, there: Option<&(u64, Option<String>)>) -> Result<(), String> {
        let Ok(bytes) = fs::read(self.path()) else { return Ok(()) };
        if there.and_then(|t| t.1.as_deref()) != Some(hash(&bytes).as_str()) {
            self.r.other.put(self.rel, &bytes, modified_at(&self.path()), Some("none"))?;
        }
        Ok(())
    }

    /// With an older version of the app: the newer file counts.
    fn newest(&self, here: Option<u64>, there: Option<u64>, report: &mut BrainSyncReport) -> Result<(), String> {
        // Two seconds of slack: file systems keep times differently.
        let newer = |a: u64, b: Option<u64>| b.is_none_or(|b| a > b + 2000);
        if let Some(t) = there.filter(|t| newer(*t, here)) {
            if !self.deletions.dead(self.rel, t) && !self.r.missing.contains(self.rel) {
                let bytes = self.r.other.file(self.rel, 0)?;
                let own = fs::read(self.path()).unwrap_or_default();
                if bytes != own && (own.is_empty() || !empty(&bytes)) {
                    store(self.r.memory, self.rel, &bytes, t)?;
                    report.pulled += 1;
                }
            }
        } else if let Some(h) = here.filter(|h| newer(*h, there)) {
            let bytes = fs::read(self.path()).map_err(|e| e.to_string())?;
            if there.is_some() && empty(&bytes) {
                return Err(EMPTIED.into());
            }
            self.r.other.put(self.rel, &bytes, h, None)?;
            report.pushed += 1;
        }
        Ok(())
    }

    fn step(&self, here: Option<(u64, u64)>, there: Option<&(u64, Option<String>)>, shared: &mut Shared, tell: &mut dyn FnMut(Value), report: &mut BrainSyncReport) -> Result<(), String> {
        let folder = folder_of(self.r.peer);
        let mine = here.and_then(|(size, at)| Some((hash_at(&self.path(), size, at)?, at)));
        let theirs = there.and_then(|(at, h)| Some((h.clone()?, *at)));
        let (ours, theirs) = match (mine, theirs) {
            (None, None) => return Ok(()),
            (None, Some((h, at))) => {
                // Deleted, or about to be: it is not taken back.
                if self.deletions.dead(self.rel, at) || self.r.missing.contains(self.rel) {
                    return Ok(());
                }
                return self.pull(None, &h, at, shared, report);
            }
            (Some((h, at)), None) => return self.push(&h, at, "", shared, report),
            (Some(m), Some(t)) => (m, t),
        };
        let base = shared.hash(self.rel).map(str::to_string);
        let was = |h: &str| base.as_deref() == Some(h);
        if ours.0 == theirs.0 {
            if !was(&ours.0) {
                shared.set(self.rel, &fs::read(self.path()).map_err(|e| e.to_string())?, ours.1);
            }
            settled(self.r.memory, &folder, self.rel);
            return Ok(());
        }
        if self.rel == privacy::PRIVATE {
            return self.private(&ours, &theirs, shared, report);
        }
        if was(&ours.0) || descends(self.parents, &theirs.0, &ours.0) {
            settled(self.r.memory, &folder, self.rel);
            return self.pull(Some(&ours.0), &theirs.0, theirs.1, shared, report);
        }
        if was(&theirs.0) || descends(self.parents, &ours.0, &theirs.0) {
            settled(self.r.memory, &folder, self.rel);
            return self.push(&ours.0, ours.1, &theirs.0, shared, report);
        }
        // One of them may only be behind.
        if self.rel != memops::INDEX {
            if had(self.r.memory, self.rel, &theirs.0) {
                return self.push(&ours.0, ours.1, &theirs.0, shared, report);
            }
            if self.r.other.had(self.rel, &ours.0) {
                return self.pull(Some(&ours.0), &theirs.0, theirs.1, shared, report);
            }
        }
        let bytes = self.r.other.file(self.rel, 0)?;
        let own = fs::read(self.path()).map_err(|e| e.to_string())?;
        if hash(&bytes) != theirs.0 || hash(&own) != ours.0 {
            return Ok(()); // it is being changed: next time
        }
        let (a, b) = (Version { bytes: &own, modified: ours.1 }, Version { bytes: &bytes, modified: theirs.1 });
        let known = shared.bytes(self.rel);
        let erased = self.deletions.erased(self.rel);
        if empty(&own) && !empty(&bytes) {
            return self.pull(Some(&ours.0), &theirs.0, theirs.1, shared, report);
        }
        // Lines were erased here and the other computer knows from what: it merges.
        if known.is_none() && base.is_some() && erased > 0 && ours.1 > erased && theirs.1 > erased {
            return Ok(());
        }
        let whole = if self.rel == memops::INDEX {
            let (new, old) = if a.newer(&b) { (&a, &b) } else { (&b, &a) };
            let text = merge::index(known.as_deref().map(text_of).as_deref(), &text_of(new.bytes), &text_of(old.bytes), |n| self.r.memory.join(n).is_file());
            Some(bytes_of(&text, &own, &bytes))
        } else if vault::sealed(self.rel) {
            join_sealed(self.vault, self.rel, known.as_deref(), &a, &b)
        } else if self.rel.ends_with(".md") {
            join(known.as_deref(), &a, &b, erased)
        } else {
            // Settings and the like: the newer one.
            Some(if a.newer(&b) { own.clone() } else { bytes.clone() })
        };
        let Some(whole) = whole else {
            set_aside(self.r.memory, &folder, self.r.name, self.rel, &bytes, theirs.1)?;
            report.queued += 1;
            return Ok(());
        };
        settled(self.r.memory, &folder, self.rel);
        if whole == own {
            return self.push(&ours.0, ours.1, &theirs.0, shared, report);
        }
        if whole == bytes {
            return self.pull(Some(&ours.0), &theirs.0, theirs.1, shared, report);
        }
        let now = now_ms().max(ours.1 + 1).max(theirs.1 + 1);
        store_note(self.r.memory, self.rel, &whole, now, self.keeps())?;
        self.saw();
        // What the other one wrote is in it.
        shared.set(self.rel, &bytes, theirs.1);
        report.merged += 1;
        if self.rel != memops::INDEX {
            tell(merged_event(self.r.me, self.rel, &whole, [ours.0.clone(), theirs.0.clone()], &format!("Changes made on {} and {} were put together.", self.r.me, self.r.name)));
        }
        self.push(&hash(&whole), now, &theirs.0, shared, report)
    }

    /// The list of what is private: every entry of both, each as it was last
    /// decided. One that cannot be read is left alone on both sides.
    fn private(&self, ours: &(String, u64), theirs: &(String, u64), shared: &mut Shared, report: &mut BrainSyncReport) -> Result<(), String> {
        let (own, bytes) = (fs::read(self.path()).map_err(|e| e.to_string())?, self.r.other.file(self.rel, 0)?);
        if hash(&bytes) != theirs.0 || hash(&own) != ours.0 {
            return Ok(());
        }
        let whole = privacy::merged(&own, &bytes)?;
        let now = ours.1.max(theirs.1);
        if whole != own {
            store_note(self.r.memory, self.rel, &whole, now, false)?;
            report.pulled += 1;
        }
        if whole != bytes {
            return self.push(&hash(&whole), now, &theirs.0, shared, report);
        }
        Ok(())
    }

    /// Remember which version of a sealed note is here now.
    fn saw(&self) {
        if let Some(vault) = self.vault.filter(|_| vault::sealed(self.rel)) {
            vault.saw(self.rel);
        }
    }

    fn pull(&self, ours: Option<&str>, theirs: &str, modified: u64, shared: &mut Shared, report: &mut BrainSyncReport) -> Result<(), String> {
        let bytes = self.r.other.file(self.rel, 0)?;
        // Changed on either side in the meantime: next time.
        if hash(&bytes) != theirs || fs::read(self.path()).ok().map(|b| hash(&b)).as_deref() != ours {
            return Ok(());
        }
        if let Some(ours) = ours {
            if empty(&bytes) && !empty(&fs::read(self.path()).unwrap_or_default()) {
                return Err(format!("is empty on {}: that is not taken over", self.r.name));
            }
            if self.vault.is_some_and(|v| vault::sealed(self.rel) && v.outdated(self.rel, &bytes)) {
                // An older version than one seen here: kept, but not used.
                keep_once(self.r.memory, self.rel, &bytes)?;
                return self.push(ours, modified_at(&self.path()), theirs, shared, report);
            }
        }
        store_note(self.r.memory, self.rel, &bytes, modified, self.keeps())?;
        self.saw();
        shared.set(self.rel, &bytes, modified);
        report.pulled += 1;
        Ok(())
    }

    fn push(&self, ours: &str, modified: u64, theirs: &str, shared: &mut Shared, report: &mut BrainSyncReport) -> Result<(), String> {
        let bytes = fs::read(self.path()).map_err(|e| e.to_string())?;
        if !theirs.is_empty() && empty(&bytes) {
            return Err(EMPTIED.into());
        }
        if hash(&bytes) == ours && self.r.other.put(self.rel, &bytes, modified, Some(theirs))? {
            shared.set(self.rel, &bytes, modified);
            report.pushed += 1;
        }
        Ok(())
    }
}

/// One memory sync round with every connected computer. What changed on one
/// side is copied, what changed on both is merged, and deletions are
/// followed. Nothing is lost on either side.
#[tauri::command]
pub async fn brain_sync(app: AppHandle) -> Result<BrainSyncReport, String> {
    if !crate::brain::enabled(&app) {
        return Ok(BrainSyncReport::default());
    }
    tauri::async_runtime::spawn_blocking(move || sync(&app)).await.map_err(|e| e.to_string())
}

pub(crate) fn sync(app: &AppHandle) -> BrainSyncReport {
    /// A round takes as long as the connection does: not two at once.
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|e| e.into_inner());
    let memory = crate::brain::dir(app);
    let (me, peers, link) = paired(app);
    let mut report = BrainSyncReport::default();
    let Some(link) = link else { return report };
    let missing = deleted::missing(app, &memory);
    for peer in peers {
        let (id, name) = (peer.id().to_string(), peer.name().to_string());
        let other = Linked { link: link.clone(), peer };
        let r = Round { memory: &memory, me: &me, peer: &id, name: &name, other: &other, missing: &missing };
        let done = round(&r, &mut || deleted::follow(app, &memory), &mut |e| journal::record(app, &memory, &me, e), &mut report);
        if let Err(e) = done {
            // An older version, or memory sharing off over there.
            if !e.contains("404") {
                report.errors.push(e);
            }
        }
    }
    if report.pulled + report.merged > 0 {
        vault::put_in_order(app, &memory);
        crate::brief::keep(&memory);
    }
    report
}

// ---- how far the computers are one ------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Joining {
    computer: String,
    /// They were in step before.
    joined: bool,
    /// Notes only the other computer has, only this one has, and both have
    /// with another text.
    only_there: usize,
    only_here: usize,
    differ: usize,
    /// It has an older version of the app: there the newer file counts.
    older: bool,
    /// Why it could not be asked ("" when it could).
    problem: String,
}

#[derive(Serialize)]
pub struct Queued {
    note: String,
    computer: String,
    since: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinStatus {
    computers: Vec<Joining>,
    /// Notes that wait for a review to make one of two versions.
    queued: Vec<Queued>,
    /// Protected notes that wait for the vault to be opened here.
    protected_waiting: usize,
}

fn compare(memory: &Path, peer: &str, name: &str, other: &dyn Other) -> Joining {
    let mut out = Joining { computer: name.into(), joined: !Shared::load(memory, peer).hashes.is_empty(), only_there: 0, only_here: 0, differ: 0, older: false, problem: String::new() };
    let theirs: HashMap<String, String> = match other.list() {
        Ok(list) => list.iter().filter(|n| n["journal"] != true && n["large"] != true).filter_map(|n| Some((n["path"].as_str()?.to_string(), n["hash"].as_str().unwrap_or("").to_string()))).collect(),
        Err(e) => {
            out.problem = e;
            return out;
        }
    };
    out.older = !theirs.is_empty() && theirs.values().all(String::is_empty);
    let deletions = deleted::Deletions::load(memory);
    let mine: HashMap<String, String> = told(memory, true).iter().filter(|n| n["large"] != true).map(|n| (n["path"].as_str().unwrap_or("").to_string(), n["hash"].as_str().unwrap_or("").to_string())).collect();
    out.only_there = theirs.keys().filter(|p| !mine.contains_key(*p) && !deletions.knows(p)).count();
    out.only_here = mine.keys().filter(|p| !theirs.contains_key(*p)).count();
    out.differ = mine.iter().filter(|(p, h)| theirs.get(*p).is_some_and(|t| !t.is_empty() && t != *h)).count();
    out
}

/// What is not yet the same on the connected computers, and what waits.
#[tauri::command]
pub async fn brain_join_status(app: AppHandle) -> Result<JoinStatus, String> {
    tauri::async_runtime::spawn_blocking(move || join_status(&app)).await.map_err(|e| e.to_string())
}

pub(crate) fn join_status(app: &AppHandle) -> JoinStatus {
    let memory = crate::brain::dir(app);
    let (_, peers, link) = paired(app);
    let computers = link.map(|link| peers.into_iter().map(|peer| compare(&memory, &peer.id().to_string(), &peer.name().to_string(), &Linked { link: link.clone(), peer: peer.clone() })).collect()).unwrap_or_default();
    let (sealed, plain): (Vec<Conflict>, Vec<Conflict>) = conflicts(&memory).into_iter().partition(|c| vault::sealed(&c.note));
    JoinStatus { computers, queued: plain.into_iter().map(|c| Queued { note: c.note, computer: c.computer, since: c.since }).collect(), protected_waiting: sealed.len() }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A computer: its folder, answering as the app does.
    pub(crate) struct Pc {
        pub dir: PathBuf,
        pub name: &'static str,
    }

    impl Pc {
        pub(crate) fn new(test: &str, name: &'static str) -> Pc {
            let dir = std::env::temp_dir().join(format!("ct-together-{test}-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Pc { dir, name }
        }
        pub(crate) fn put(&self, rel: &str, text: &str, age: u64) {
            memops::write_whole(&self.dir.join(rel), text.as_bytes()).unwrap();
            set_modified(&self.dir.join(rel), now_ms() - age * 1000);
        }
        pub(crate) fn text(&self, rel: &str) -> String {
            fs::read_to_string(self.dir.join(rel)).unwrap_or_default()
        }
        /// Do what the journals here ask for.
        pub(crate) fn settle(&self) -> deleted::Settled {
            deleted::settle(&self.dir, self.name, &mut |e| journal::append(&self.dir, self.name, &e).unwrap())
        }
        pub(crate) fn sync(&self, other: &Pc) -> BrainSyncReport {
            let report = self.try_sync(other);
            assert!(report.errors.is_empty(), "{:?}", report.errors);
            report
        }
        fn try_sync(&self, other: &Pc) -> BrainSyncReport {
            let mut report = BrainSyncReport::default();
            let r = Round { memory: &self.dir, me: self.name, peer: other.name, name: other.name, other, missing: &HashSet::new() };
            round(&r, &mut || drop(deleted::settle(&self.dir, self.name, &mut |e| journal::append(&self.dir, self.name, &e).unwrap())), &mut |e| journal::append(&self.dir, self.name, &e).unwrap(), &mut report).unwrap();
            report
        }
        fn everything(&self) -> Vec<(String, String)> {
            notes(&self.dir).into_iter().map(|(n, ..)| (n.clone(), hash(&fs::read(self.dir.join(n)).unwrap()))).collect()
        }
    }

    impl Drop for Pc {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    impl Other for Pc {
        fn list(&self) -> Result<Vec<Value>, String> {
            let mut list = told(&self.dir, true);
            list.extend(journal::files(&self.dir).into_iter().map(|(p, s)| json!({ "path": p, "size": s, "journal": true })));
            Ok(list)
        }
        fn file(&self, rel: &str, from: u64) -> Result<Vec<u8>, String> {
            fs::read(self.dir.join(rel)).map(|b| b[(from as usize).min(b.len())..].to_vec()).map_err(|e| e.to_string())
        }
        fn put(&self, rel: &str, bytes: &[u8], modified: u64, was: Option<&str>) -> Result<bool, String> {
            if deleted::Deletions::load(&self.dir).dead(rel, modified) {
                return Ok(false);
            }
            take(&self.dir, rel, bytes, modified, was.map(|w| if w.is_empty() { "none" } else { w }))
        }
        fn had(&self, rel: &str, hash: &str) -> bool {
            had(&self.dir, rel, hash)
        }
    }

    const NOTE: &str = "# X\n\n## Status\n- built\n- tested\n\n## Next\n- ship\n";

    /// Both in step, with one project note.
    fn pair(test: &str) -> (Pc, Pc) {
        let (a, b) = (Pc::new(test, "A"), Pc::new(test, "B"));
        a.put("INDEX.md", "# Index\n\n## Projects\n- [x](projects/x.md) — an app\n", 900);
        a.put("projects/x.md", NOTE, 900);
        a.sync(&b);
        b.sync(&a);
        assert_eq!(a.everything(), b.everything());
        (a, b)
    }

    #[test]
    fn changes_on_both_computers_are_both_kept() {
        let (a, b) = pair("both");
        a.put("projects/x.md", &NOTE.replace("- built\n", "- built twice\n"), 60);
        b.put("projects/x.md", &NOTE.replace("- ship\n", "- ship\n- write the readme\n"), 50);
        let r = a.sync(&b);
        assert_eq!((r.merged, r.pushed, r.queued), (1, 1, 0));
        let whole = "# X\n\n## Status\n- built twice\n- tested\n\n## Next\n- ship\n- write the readme\n";
        assert_eq!((a.text("projects/x.md").as_str(), b.text("projects/x.md").as_str()), (whole, whole));
        // Nothing more to do, on either side.
        let (x, y) = (a.sync(&b), b.sync(&a));
        assert_eq!((x.pulled + x.pushed + x.merged, y.pulled + y.pushed + y.merged), (0, 0));
        // An older time does not matter: only one side changed.
        b.put("projects/x.md", &whole.replace("# X", "# X one"), 800);
        a.sync(&b);
        assert!(a.text("projects/x.md").starts_with("# X one"));
    }

    #[test]
    fn a_third_computer_takes_a_merge_as_it_is() {
        let (a, b) = pair("third");
        let c = Pc::new("third", "C");
        c.sync(&a);
        c.sync(&b);
        a.put("projects/x.md", &NOTE.replace("- built\n", "- built on A\n"), 60);
        b.put("projects/x.md", &NOTE.replace("- ship\n", "- ship from B\n"), 50);
        // C has the version of A when the two are merged.
        c.sync(&a);
        a.sync(&b);
        let whole = a.text("projects/x.md");
        assert!(whole.contains("on A") && whole.contains("from B"));
        let r = c.sync(&b);
        assert_eq!((r.pulled, r.merged, r.queued), (1, 0, 0));
        assert_eq!(c.text("projects/x.md"), whole);
    }

    #[test]
    fn what_contradicts_waits_with_both_versions_kept() {
        let (a, b) = pair("conflict");
        let (one, two) = (NOTE.replace("- built\n", "- built with Rust\n"), NOTE.replace("- built\n", "- built with Go\n"));
        a.put("projects/x.md", &one, 60);
        b.put("projects/x.md", &two, 50);
        assert_eq!(a.sync(&b).queued, 1);
        assert_eq!(b.sync(&a).queued, 1);
        assert_eq!((a.text("projects/x.md"), b.text("projects/x.md")), (one.clone(), two.clone()));
        let waiting = conflicts(&a.dir);
        assert_eq!((waiting.len(), waiting[0].note.as_str(), waiting[0].computer.as_str()), (1, "projects/x.md", "B"));
        let since = waiting[0].since;
        a.sync(&b);
        assert_eq!(conflicts(&a.dir)[0].since, since);
        // A review makes one of them on A; B takes it although it has its own version.
        let made = NOTE.replace("- built\n", "- built with Rust, first with Go\n");
        a.put("projects/x.md", &made, 1);
        journal::append(&a.dir, "A", &merged_event("A", "projects/x.md", made.as_bytes(), [hash(one.as_bytes()), hash(two.as_bytes())], "")).unwrap();
        resolve(&a.dir, &waiting[0], two.as_bytes());
        let r = b.sync(&a);
        assert_eq!((r.pulled, r.queued), (1, 0));
        assert!(b.text("projects/x.md") == made && conflicts(&b.dir).is_empty());
        assert!(had(&b.dir, "projects/x.md", &hash(two.as_bytes())));
        let r = a.sync(&b);
        assert!(r.merged + r.queued + r.pushed + r.pulled == 0 && conflicts(&a.dir).is_empty());
    }

    #[test]
    fn two_memories_that_never_met_become_one() {
        let (a, b) = (Pc::new("join", "A"), Pc::new("join", "B"));
        a.put("INDEX.md", "# Index\n\n## Projects\n- [x](projects/x.md) — an app\n\n## Lessons\n- [l](lessons/l.md) — about l\n", 900);
        b.put("INDEX.md", "# Index\n\n## Projects\n- [y](projects/y.md) — another\n- [x](projects/x.md) — an app, of old\n", 9000);
        a.put("projects/x.md", NOTE, 900);
        a.put("lessons/l.md", "# L\n", 900);
        // An older version of the same note: it says nothing that is not in the other.
        b.put("projects/x.md", &NOTE.replace("- tested\n", ""), 9000);
        b.put("projects/y.md", "# Y\n", 9000);
        let before = compare(&a.dir, "B", "B", &b);
        assert_eq!((before.joined, before.only_there, before.only_here, before.differ), (false, 1, 1, 2));
        b.sync(&a);
        a.sync(&b);
        assert_eq!(a.everything(), b.everything());
        assert_eq!(a.text("projects/x.md"), NOTE);
        assert_eq!(a.text("INDEX.md"), "# Index\n\n## Projects\n- [x](projects/x.md) — an app\n- [y](projects/y.md) — another\n\n## Lessons\n- [l](lessons/l.md) — about l\n");
        let after = compare(&a.dir, "B", "B", &b);
        assert_eq!((after.joined, after.only_there + after.only_here + after.differ), (true, 0));
    }

    #[test]
    fn nothing_is_written_over_a_version_the_sender_did_not_see() {
        let (a, b) = pair("race");
        a.put("projects/x.md", &NOTE.replace("# X", "# X from A"), 60);
        let seen = hash(NOTE.as_bytes());
        b.put("projects/x.md", &NOTE.replace("- ship", "- ship soon"), 40);
        assert!(!take(&b.dir, "projects/x.md", b"# X from A\n", now_ms(), Some(&seen)).unwrap());
        assert!(!take(&b.dir, "projects/x.md", b"new", now_ms(), Some("none")).unwrap());
        assert!(b.text("projects/x.md").contains("ship soon"));
        // The same text already: nothing to do, and no complaint.
        let same = b.text("projects/x.md");
        assert!(take(&b.dir, "projects/x.md", same.as_bytes(), now_ms(), Some(&seen)).unwrap());
    }

    #[test]
    fn protected_notes_travel_sealed_and_are_merged_where_they_open() {
        let (a, b) = pair("sealed");
        let va = vault::for_test(&a.dir);
        let rel = va.save("personal/money.md", "# Money\n\n- one\n- two\n").unwrap();
        b.sync(&a);
        // Both folders are on one computer here, so B's vault opens with A's key.
        let vb = vault::open(&b.dir).unwrap();
        assert_eq!(vb.read(&rel).unwrap().text, "# Money\n\n- one\n- two\n");
        assert_eq!(fs::read(a.dir.join(&rel)).unwrap(), fs::read(b.dir.join(&rel)).unwrap());
        a.sync(&b);
        va.save("personal/money.md", "# Money\n\n- one, changed\n- two\n").unwrap();
        vb.save("personal/money.md", "# Money\n\n- one\n- two\n- three\n").unwrap();
        assert_eq!(a.sync(&b).merged, 1);
        b.sync(&a);
        assert_eq!(a.everything(), b.everything());
        assert_eq!(vb.read(&rel).unwrap().text, "# Money\n\n- one, changed\n- two\n- three\n");
        // The same text sealed twice is no conflict.
        va.save("personal/money.md", "# same\n").unwrap();
        vb.save("personal/money.md", "# same\n").unwrap();
        a.sync(&b);
        b.sync(&a);
        assert_eq!(a.everything(), b.everything());
        // Deleted on one, gone on both.
        journal::append(&a.dir, "A", &deleted::delete(&a.dir, "A", &rel, "user").unwrap()).unwrap();
        b.sync(&a);
        assert!(!b.dir.join(&rel).exists());
        // Nothing readable was written by any of this.
        let all: Vec<u8> = journal::files(&b.dir).iter().flat_map(|(f, _)| fs::read(b.dir.join(f)).unwrap()).collect();
        assert!(!String::from_utf8_lossy(&all).contains("oney"));
    }

    #[test]
    fn a_journal_that_was_lost_goes_on_and_comes_back() {
        let (a, b) = pair("lostjournal");
        let say = |pc: &Pc, text: &str| journal::append(&pc.dir, pc.name, &json!({ "time": now_ms(), "kind": "write", "computer": pc.name, "summary": text })).unwrap();
        for n in 0..6 {
            say(&a, &format!("event {n}, which is some bytes long"));
        }
        b.put("lessons/old.md", "# Old\n", 50);
        a.sync(&b);
        b.sync(&a);
        for (own, _) in journal::files(&a.dir).into_iter().filter(|(rel, _)| journal::mine(&a.dir).contains(rel)) {
            fs::remove_file(a.dir.join(own)).unwrap();
        }
        let event = deleted::delete(&a.dir, a.name, "lessons/old.md", "user").unwrap();
        journal::append(&a.dir, a.name, &event).unwrap();
        a.sync(&b);
        b.sync(&a);
        assert!(!b.dir.join("lessons/old.md").exists());
        for pc in [&a, &b] {
            let events = journal::events(&pc.dir);
            assert_eq!((0..6).filter(|n| events.iter().any(|e| e["summary"].as_str().unwrap_or("").starts_with(&format!("event {n},")))).count(), 6);
            assert!(events.iter().any(|e| e["kind"] == "delete"));
        }
        assert_eq!(journal::events(&a.dir).len(), journal::events(&b.dir).len());
    }

    #[test]
    fn two_installs_of_one_name_lose_nothing() {
        let (a, mut b) = (Pc::new("samename", "a"), Pc::new("samename", "b"));
        let call = |pc: &mut Pc| pc.name = "PC";
        call(&mut b);
        let a = { let mut a = a; call(&mut a); a };
        // As an older version left them: the same file, each with its own lines.
        for (pc, n) in [(&a, 3), (&b, 5)] {
            let lines: String = (0..n).map(|i| format!("{}\n", json!({ "time": 1000 + i, "kind": "write", "computer": "PC", "summary": format!("{} {i}", if n == 3 { "first" } else { "second" }) }))).collect();
            memops::write_whole(&pc.dir.join("journal/PC.jsonl"), lines.as_bytes()).unwrap();
        }
        for _ in 0..3 {
            for pc in [&a, &b] {
                journal::append(&pc.dir, "PC", &json!({ "time": 2000, "kind": "write", "computer": "PC", "summary": format!("{}", pc.dir.display()) })).unwrap();
            }
            a.sync(&b);
            b.sync(&a);
        }
        for pc in [&a, &b] {
            let said: HashSet<String> = journal::events(&pc.dir).iter().map(|e| e["summary"].as_str().unwrap().to_string()).collect();
            assert_eq!(said.len(), 3 + 5 + 2, "{said:?}");
        }
    }

    #[test]
    fn a_note_that_is_too_large_is_said_and_left_alone_on_both() {
        let (a, b) = pair("large");
        fs::write(a.dir.join("projects/x.md"), vec![b'x'; crate::brain::MAX_NOTE as usize + 1]).unwrap();
        for (one, other) in [(&a, &b), (&b, &a), (&a, &b)] {
            assert!(one.try_sync(other).errors.iter().any(|e| e.contains("projects/x.md on") && e.contains("is larger than 2 MB")));
        }
        assert!(b.text("projects/x.md") == NOTE && fs::metadata(a.dir.join("projects/x.md")).unwrap().len() > crate::brain::MAX_NOTE);
    }

    #[test]
    fn a_note_that_was_emptied_is_not_passed_on() {
        for lost in [Vec::new(), vec![0u8; NOTE.len()], b"\r\n \n".to_vec()] {
            let (a, b) = pair("emptied");
            fs::write(a.dir.join("projects/x.md"), &lost).unwrap();
            assert!(!a.try_sync(&b).errors.is_empty());
            b.try_sync(&a);
            assert_eq!(b.text("projects/x.md"), NOTE);
            // Nor is it taken from one that does hand it over.
            let was = hash(NOTE.as_bytes());
            assert!(!take(&b.dir, "projects/x.md", &lost, now_ms(), Some(&was)).unwrap() && !take(&b.dir, "projects/x.md", &lost, now_ms() + 9000, None).unwrap());
            // The next change of the other one heals it.
            b.put("projects/x.md", &NOTE.replace("- ship", "- ship it"), 0);
            a.sync(&b);
            assert!(a.text("projects/x.md").contains("- ship it") && b.text("projects/x.md").contains("- ship it"));
        }
    }

    #[test]
    fn two_lists_of_what_is_private_become_one() {
        let (a, b) = pair("private");
        let list = |pc: &Pc, project: &str, on: bool| privacy::change_list(&pc.dir, Some(project), None, on).unwrap();
        list(&a, "C:\\work\\diary", true);
        list(&b, "C:\\work\\letters", true);
        a.sync(&b);
        b.sync(&a);
        for pc in [&a, &b] {
            let known = privacy::Private::load(&pc.dir);
            assert!(known.covers("C:\\work\\diary", "") && known.covers("C:\\work\\letters", ""));
        }
        assert_eq!(a.text("private.json"), b.text("private.json"));
        // Taken off on one while something else is put on the other.
        list(&a, "C:\\work\\diary", false);
        list(&b, "C:\\work\\taxes", true);
        b.sync(&a);
        a.sync(&b);
        for pc in [&a, &b] {
            let known = privacy::Private::load(&pc.dir);
            assert!(!known.covers("C:\\work\\diary", "") && known.covers("C:\\work\\taxes", "") && known.covers("C:\\work\\letters", ""));
        }
        // From an older version, which has no times; and one that is broken.
        assert!(take(&b.dir, "private.json", b"{\"projects\":[\"C:\\\\work\\\\old\"],\"sessions\":[]}", now_ms() + 9000, None).unwrap());
        let known = privacy::Private::load(&b.dir);
        assert!(known.covers("C:\\work\\old", "") && known.covers("C:\\work\\taxes", ""));
        fs::write(a.dir.join("private.json"), "{").unwrap();
        assert!(!a.try_sync(&b).errors.is_empty() && !b.try_sync(&a).errors.is_empty());
        assert!(privacy::Private::load(&b.dir).covers("C:\\work\\taxes", "") && !privacy::Private::load(&b.dir).covers("C:\\x", ""));
    }

    #[test]
    fn protecting_a_note_keeps_what_the_other_computer_just_wrote() {
        let (a, b) = pair("protectedit");
        vault::for_test(&a.dir);
        a.sync(&b);
        b.put("projects/x.md", &NOTE.replace("- ship", "- ship\n- only on b"), 0);
        std::thread::sleep(std::time::Duration::from_millis(5));
        vault::protect(&a.dir, a.name, "projects/x.md", None, &mut |e| journal::append(&a.dir, a.name, &e).unwrap()).unwrap();
        for _ in 0..2 {
            b.sync(&a);
            a.sync(&b);
        }
        for pc in [&a, &b] {
            vault::tidy(&pc.dir);
        }
        assert!(!b.text("projects/x.md").contains("only on b"));
        for pc in [&a, &b] {
            assert!(vault::open(&pc.dir).unwrap().list().iter().any(|(.., n)| n.path == "projects/x.md" && n.text.contains("- only on b")), "{}", pc.name);
        }
    }

    #[test]
    fn an_older_sealed_version_does_not_come_back() {
        let (a, b) = pair("replay");
        let v = vault::for_test(&a.dir);
        let rel = v.save("personal/x.md", "# X\n- one\n").unwrap();
        let old = fs::read(a.dir.join(&rel)).unwrap();
        v.save("personal/x.md", "# X\n- one\n- two\n").unwrap();
        a.sync(&b);
        // The other computer has the old file again, as if it were new.
        fs::write(b.dir.join(&rel), &old).unwrap();
        let _ = fs::remove_dir_all(b.dir.join(".history"));
        let _ = fs::remove_dir_all(a.dir.join(".history"));
        a.sync(&b);
        assert!(v.read(&rel).unwrap().text.contains("- two") && had(&a.dir, &rel, &hash(&old)));
        assert!(!take(&a.dir, &rel, &old, now_ms(), Some(&hash(&fs::read(a.dir.join(&rel)).unwrap()))).unwrap());
        b.sync(&a);
        assert_eq!(fs::read(a.dir.join(&rel)).unwrap(), fs::read(b.dir.join(&rel)).unwrap());
        // Put there while the vault was closed: the newest one comes back.
        memops::keep_old(&a.dir, &rel).unwrap();
        fs::write(a.dir.join(&rel), &old).unwrap();
        vault::tidy(&a.dir);
        assert!(v.read(&rel).unwrap().text.contains("- two"));
    }

    #[test]
    fn lines_that_went_to_the_vault_leave_every_computer() {
        let secret = "- the password is hunter22\n";
        let (a, b) = (Pc::new("protect", "A"), Pc::new("protect", "B"));
        let text = NOTE.replace("- tested\n", secret);
        a.put("projects/x.md", &text, 900);
        b.sync(&a);
        a.sync(&b);
        // B has an edit of its own that A has not seen.
        b.put("projects/x.md", &text.replace("- ship\n", "- ship\n- from B\n"), 60);
        vault::for_test(&a.dir);
        vault::protect(&a.dir, "A", "projects/x.md", Some(&[5]), &mut |e| journal::append(&a.dir, "A", &e).unwrap()).unwrap();
        // A knows that B merges: it does not know any more from what.
        a.sync(&b);
        for _ in 0..2 {
            b.sync(&a);
            a.sync(&b);
        }
        for pc in [&a, &b] {
            let now = pc.text("projects/x.md");
            assert!(now.contains("- from B") && now.contains("vault_read") && !now.contains("hunter22"), "{}: {now}", pc.name);
        }
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            for e in fs::read_dir(dir).unwrap().flatten() {
                if e.path().is_dir() { walk(&e.path(), out) } else { out.push(e.path()) }
            }
        }
        b.settle();
        for pc in [&a, &b] {
            let mut files = Vec::new();
            walk(&pc.dir, &mut files);
            let left: Vec<_> = files.iter().filter(|f| String::from_utf8_lossy(&fs::read(f).unwrap()).contains("hunter22")).collect();
            assert!(left.is_empty(), "{left:?}");
        }
    }
}
