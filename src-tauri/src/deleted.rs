//! Notes that were deleted, and stay deleted.
//!
//! The memory is kept in step by copying what is missing, so a note that is
//! only removed comes back from the next computer. A deletion is therefore
//! an event in the journal (`kind` "delete": the note, the time, and a hash
//! of what it said), and the journals reach every computer. A copy that is
//! not newer than the deletion goes to `.history`, nothing is erased; a note
//! written again later wins. A computer with an older version of the app
//! knows nothing of this and keeps its copy, but it is not taken back here.
//!
//! A purge (`by` "purge") is for what must be gone: the file, its kept
//! versions and the words of the journals about it are erased everywhere.
//! It carries a mark of every version it erased. A copy that is none of them
//! has words nobody else has seen: it goes to the vault instead.
//!
//! A note that was merged into another one (`by` "merged", `into`) may say
//! something here that the computer that merged them never saw. Such a copy is
//! not put away: it stays until a review has made it part of the other note.
//!
//! Each computer remembers what it did with each deletion (`.deletions.json`,
//! not synced), so every one is followed once. A note that is there again
//! afterwards was written again, whatever the clocks say, and the journal
//! tells the other computers so (`kind` "alive").
//!
//! What another computer asks for is not followed when it is more than a
//! person would delete: it is held until the user has looked at it.
//!
//! A note that somebody deletes in the folder itself counts too, as long as
//! the app was running and had seen it there.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::{brief, journal, memops, vault};

/// A file that is gone for less than this may be on its way back: some
/// editors save by deleting first.
const SURE: Duration = Duration::from_secs(20);
const DAY: u64 = 24 * 60 * 60 * 1000;
/// More notes than this gone at once is an accident, not a wish.
const MANY: usize = 10;
/// Other computers may have this many notes erased in a day, unasked.
const MANY_PURGES: usize = 3;
/// A purge names this many versions at most.
const MAX_MARKS: usize = 300;
const FATE: &str = ".deletions.json";

/// Whether so many of the notes are gone at once that somebody must be
/// asked: the same measure for every way a note can go.
fn too_many(gone: usize, of: usize) -> bool {
    gone > MANY || (gone > 3 && gone * 5 > of) || (gone > 1 && gone * 2 > of)
}

/// A note that may be deleted, and not one of the memory's own files.
pub(crate) fn deletable(note: &str) -> bool {
    vault::sealed(note) || note.ends_with(".md") && !crate::brain::reserved(note)
}

fn changed_at(path: &Path) -> u64 {
    fs::metadata(path).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0)
}

// ---- what the journals say -----------------------------------------------------------------

/// A deletion, as the journal has it.
#[derive(Clone, Debug)]
struct Tomb {
    key: String,
    note: String,
    /// Up to when a copy of the note is the one that was deleted.
    until: u64,
    by: String,
    computer: String,
    /// It is in a journal this computer wrote itself.
    mine: bool,
    marks: Vec<String>,
    salt: Option<String>,
    /// The note went to the vault as a whole.
    sealed: bool,
    /// What the deleted version said, unless it was erased.
    hash: String,
    /// The note it became part of.
    into: String,
    /// It was written again since, says a computer that had followed this.
    void: bool,
}

impl Tomb {
    /// It asks to erase, not only to put away.
    fn erases(&self) -> bool {
        self.by == "purge" || self.by == "protect"
    }

    /// It is about the note itself, not only about what it said before.
    fn buries(&self) -> bool {
        self.by != "protect"
    }

    /// Whether the computer that merged this note had this version of it.
    fn saw(&self, bytes: &[u8]) -> bool {
        blake3::hash(bytes).to_hex().as_str() == self.hash || self.knows(None, bytes) == Some(true)
    }

    /// Whether following it would take something away here.
    fn takes(&self, memory: &Path) -> bool {
        let path = memory.join(&self.note);
        // Written again since: only the very version that was deleted goes.
        let old = || !self.void || self.erases() || fs::read(&path).is_ok_and(|b| blake3::hash(&b).to_hex().as_str() == self.hash);
        let there = self.buries() && path.is_file() && (self.sealed || changed_at(&path) <= self.until) && old();
        there || (self.erases() && !memops::versions(memory, &self.note).is_empty())
    }

    /// Whether it erased this version. None: only the open vault can tell.
    fn knows(&self, vault: Option<&vault::Vault>, bytes: &[u8]) -> Option<bool> {
        if self.marks.is_empty() {
            return Some(false);
        }
        let key = match &self.salt {
            Some(salt) => salted(salt),
            None => vault?.marks_key(),
        };
        Some(self.marks.contains(&mark(&key, bytes)))
    }
}

/// A mark of a version: it can only be checked against a text one has.
fn mark(key: &[u8; 32], bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes).replace("\r\n", "\n");
    blake3::keyed_hash(key, text.trim_end().as_bytes()).to_hex()[..32].to_string()
}

fn salted(salt: &str) -> [u8; 32] {
    blake3::derive_key("Claude Terminal: marks of an erased note", salt.as_bytes())
}

/// `mine`: the journals this computer wrote itself.
fn tombs(memory: &Path, mine: &[String]) -> Vec<Tomb> {
    let told = journal::told(memory);
    let words = |v: &Value| v.as_array().into_iter().flatten().filter_map(|k| k.as_str().map(str::to_string)).collect::<Vec<_>>();
    // What the merges say themselves, for deletions that do not name the other note.
    let merged = |note: &str| told.iter().filter(|(_, e)| e["kind"] == "merge" && e["merged"].as_array().is_some_and(|m| m.iter().any(|n| n == note))).find_map(|(_, e)| e["note"].as_str()).unwrap_or("").to_string();
    let void: HashSet<String> = told.iter().filter(|(_, e)| e["kind"] == "alive").flat_map(|(_, e)| words(&e["keys"])).collect();
    told.iter()
        .filter(|(_, e)| e["kind"] == "delete")
        .filter_map(|(rel, e)| {
            let (note, key) = (e["note"].as_str()?, e["key"].as_str()?);
            // Another computer may say anything: only what is a note here.
            crate::brain::note_path(memory, note)?;
            let by = e["by"].as_str().unwrap_or("").to_string();
            (deletable(note) || by == "protect").then(|| Tomb {
                key: key.into(),
                note: note.into(),
                until: e["time"].as_u64().unwrap_or(0),
                computer: e["computer"].as_str().unwrap_or("").chars().take(60).collect(),
                mine: mine.contains(rel),
                marks: words(&e["marks"]),
                salt: e["salt"].as_str().map(str::to_string),
                sealed: e["sealed"] == true,
                hash: e["hash"].as_str().unwrap_or("").into(),
                into: if by == "merged" { e["into"].as_str().map(str::to_string).unwrap_or_else(|| merged(note)) } else { String::new() },
                void: void.contains(key),
                by,
            })
        })
        .collect()
}

/// A batch of deletions that waits for the user. It stays as it is: what
/// comes later is another batch.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Batch {
    id: String,
    kind: String,
    from: String,
    notes: Vec<String>,
    time: u64,
    keys: Vec<String>,
}

impl Batch {
    /// What the user was shown, in short: an answer is only good for that.
    fn digest(&self) -> String {
        blake3::hash(json!([self.id, self.kind, self.from, self.notes, self.keys]).to_string().as_bytes()).to_hex()[..16].to_string()
    }
}

/// What this computer did with the deletions it knows of.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Fate {
    /// Followed, each with the time up to which copies were the deleted ones.
    settled: BTreeMap<String, u64>,
    held: Vec<Batch>,
    /// The user's answers about what was held.
    allowed: BTreeSet<String>,
    rejected: BTreeSet<String>,
    /// What other computers had removed here in the last day without being
    /// asked about: when, which note, and whether it was erased.
    removed: Vec<(u64, String, bool)>,
}

impl Fate {
    fn load(memory: &Path) -> Fate {
        fs::read(memory.join(FATE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn save(&self, memory: &Path) -> Result<(), String> {
        memops::write_whole(&memory.join(FATE), &serde_json::to_vec(self).map_err(|e| e.to_string())?)
    }

    fn holds(&self, key: &str) -> bool {
        self.held.iter().any(|b| b.keys.iter().any(|k| k == key))
    }

    /// Keep deletions for the user to decide on, those of each computer and
    /// kind as one batch.
    fn hold(&mut self, tombs: &[&Tomb]) {
        let mut new: Vec<Batch> = Vec::new();
        for t in tombs.iter().filter(|t| !self.holds(&t.key)) {
            let kind = if t.erases() { "purge" } else { "delete" };
            let at = new.iter().position(|b| b.kind == kind && b.from == t.computer).unwrap_or_else(|| {
                let id = vault::hex(&vault::random::<8>());
                new.push(Batch { id, kind: kind.into(), from: t.computer.clone(), time: journal::now_ms(), ..Batch::default() });
                new.len() - 1
            });
            new[at].keys.push(t.key.clone());
            if !new[at].notes.contains(&t.note) {
                new[at].notes.push(t.note.clone());
            }
        }
        self.held.extend(new);
    }
}

/// This computer did this itself: there is nothing left to follow.
fn done_here(memory: &Path, event: &Value) {
    let mut fate = Fate::load(memory);
    fate.settled.insert(journal::key_of(event), journal::sane(event["time"].as_u64().unwrap_or(0)));
    if let Err(e) = fate.save(memory) {
        eprintln!("{FATE}: {e}");
    }
}

/// What the sync goes by.
#[derive(Default)]
pub(crate) struct Deletions {
    /// Up to when a copy of each note is a deleted one.
    graves: HashMap<String, u64>,
    /// Up to when what each note said may not be kept.
    traces: HashMap<String, u64>,
    /// Notes whose deletion waits, for the user or for the vault: until then
    /// they stay as they are, and nothing of them leaves this computer.
    waiting: HashSet<String>,
}

impl Deletions {
    pub(crate) fn load(memory: &Path) -> Deletions {
        let (mut out, fate) = (Deletions::default(), Fate::load(memory));
        for t in tombs(memory, &[]) {
            if fate.rejected.contains(&t.key) {
                continue;
            }
            if fate.holds(&t.key) {
                out.waiting.insert(t.note);
                continue;
            }
            let settled = fate.settled.get(&t.key);
            let until = settled.copied().unwrap_or(t.until).min(t.until);
            let late = |map: &mut HashMap<String, u64>| {
                let at = map.entry(t.note.clone()).or_insert(0);
                *at = until.max(*at);
            };
            if t.erases() {
                late(&mut out.traces);
            }
            if t.buries() && !t.void {
                late(&mut out.graves);
                if settled.is_none() && ["purge", "merged"].contains(&t.by.as_str()) && memory.join(&t.note).is_file() {
                    out.waiting.insert(t.note);
                }
            }
        }
        out
    }

    /// Whether a copy of a note that was last changed at `modified` is one
    /// that was deleted, or must stay where it is for now.
    pub(crate) fn dead(&self, note: &str, modified: u64) -> bool {
        self.waits(note) || self.graves.get(note).is_some_and(|at| modified <= *at)
    }

    /// Whether it was deleted at some time, and nothing says it came back.
    pub(crate) fn knows(&self, note: &str) -> bool {
        self.waits(note) || self.graves.contains_key(note)
    }

    pub(crate) fn waits(&self, note: &str) -> bool {
        self.waiting.contains(note)
    }

    /// Up to when what a note said was erased (0: it was not).
    pub(crate) fn erased(&self, note: &str) -> u64 {
        self.traces.get(note).copied().unwrap_or(0)
    }
}

// ---- deleting here ------------------------------------------------------------------------------

/// Move a note to `.history` and take its line out of the index. `merged`:
/// it lives on in another note, and is kept longer.
fn put_away(memory: &Path, note: &str, merged: bool) -> Result<(), String> {
    if merged { memops::keep_merged(memory, note) } else { memops::keep_old(memory, note) }?;
    fs::remove_file(memory.join(note)).map_err(|e| format!("{note}: {e}"))?;
    memops::unlist(memory, note)
}

/// The event of a deletion. Its time is never before the note's own, which
/// may come from a computer whose clock is ahead.
fn event(computer: &str, note: &str, bytes: &[u8], modified: u64, by: &str) -> Value {
    json!({ "time": journal::now_ms().max(modified), "kind": "delete", "computer": computer, "project": "", "cwd": "", "session": "", "note": note, "hash": blake3::hash(bytes).to_hex().to_string(), "by": by, "changes": [] })
}

/// Delete a note here, and say what the journal must keep so that the other
/// computers follow. `by`: who or what did it.
pub(crate) fn delete(memory: &Path, computer: &str, note: &str, by: &str) -> Result<Value, String> {
    remove(memory, computer, note, by, "")
}

/// The same for a note that is part of `into` now. The event says which
/// versions of it were known here, so that no computer puts away another one.
pub(crate) fn merged(memory: &Path, computer: &str, note: &str, into: &str) -> Result<Value, String> {
    remove(memory, computer, note, "merged", into)
}

fn remove(memory: &Path, computer: &str, note: &str, by: &str, into: &str) -> Result<Value, String> {
    if !deletable(note) {
        return Err(format!("{note} belongs to the memory itself and cannot be deleted."));
    }
    let _one = SETTLING.lock().unwrap_or_else(|e| e.into_inner());
    let path = memory.join(note);
    let bytes = fs::read(&path).map_err(|e| format!("{note}: {e}"))?;
    let mut event = event(computer, note, &bytes, changed_at(&path), by);
    if by == "merged" {
        let salt = vault::hex(&vault::random::<16>());
        let marks: BTreeSet<String> = memops::versions(memory, note).into_iter().filter_map(|p| fs::read(p).ok()).chain([bytes]).map(|b| mark(&salted(&salt), &b)).take(MAX_MARKS).collect();
        (event["into"], event["salt"], event["marks"]) = (into.into(), salt.into(), json!(marks));
    }
    unseen(note);
    put_away(memory, note, by == "merged")?;
    done_here(memory, &event);
    Ok(event)
}

/// Delete a note on every computer.
pub(crate) fn delete_note(app: &AppHandle, memory: &Path, note: &str, by: &str) -> Result<(), String> {
    let computer = crate::netsync::paired(app).0;
    let event = delete(memory, &computer, note, by)?;
    journal::record(app, memory, &computer, event);
    brief::keep(memory);
    Ok(())
}

// ---- following the other computers ----------------------------------------------------------------

/// Putting away and purging go one after the other.
static SETTLING: Mutex<()> = Mutex::new(());

/// What came of a look at the deletions.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Settled {
    /// Notes that went.
    pub gone: Vec<String>,
    /// Something new waits for the user.
    pub held: bool,
}

enum Done {
    Followed,
    /// Its words can only be saved once the vault is open, or the note they
    /// belong in is here.
    Later,
    /// It waits for a review to make it part of another note.
    Folded,
    /// There is no vault to save them in.
    Ask,
}

/// What a file says, without the line that points to the vault.
fn words_of(note: &str, bytes: &[u8]) -> String {
    let pointer = vault::pointer(note);
    String::from_utf8_lossy(bytes).replace("\r\n", "\n").lines().filter(|l| l.trim() != pointer).collect::<Vec<_>>().join("\n")
}

/// How a note that went to the vault as a whole on another computer stands
/// here. Nobody needs to be asked when nothing can be lost: this copy is the
/// very version that was protected, and the vault here has what it says.
#[derive(PartialEq)]
enum Protected {
    Safe,
    /// The vault is closed, or its note has not come yet.
    Wait,
    /// It says something else, or its note never came.
    Unsure,
}

fn protected(memory: &Path, t: &Tomb, vault: Option<&vault::Vault>) -> Protected {
    let Ok(bytes) = fs::read(memory.join(&t.note)) else { return Protected::Unsure };
    let Some(vault) = vault else { return Protected::Wait };
    if t.knows(Some(vault), &bytes) != Some(true) {
        return Protected::Unsure;
    }
    if vault.find(&t.note).is_some_and(|(_, n)| crate::merge::holds(&n.text, &words_of(&t.note, &bytes))) {
        return Protected::Safe;
    }
    if t.until + DAY > journal::now_ms() { Protected::Wait } else { Protected::Unsure }
}

/// A note that was merged into another one somewhere else, and says
/// something here that was not known there. What it says must be in the other
/// note before it goes.
fn fold(memory: &Path, t: &Tomb, tombs: &[Tomb], vault: Option<&vault::Vault>, bytes: &[u8]) -> Result<Done, String> {
    // That one may have become part of another since.
    let (mut into, mut met) = (t.into.as_str(), HashSet::from([t.note.as_str()]));
    while !into.is_empty() && !memory.join(into).is_file() {
        // It is gone, or this goes around in a circle: then this note stays.
        let Some(next) = tombs.iter().filter(|o| o.note == into && o.buries() && !o.void).max_by_key(|o| o.until) else { break };
        into = if met.insert(into) { &next.into } else { "" };
    }
    // And nothing gets into what is known of the user this way.
    if into.is_empty() || into == t.note || memops::only_grows(into) || vault::sealed(into) != vault::sealed(&t.note) || !deletable(into) {
        return Ok(Done::Followed);
    }
    if !memory.join(into).is_file() {
        // It comes with the next round. When it does not, this note stays.
        return Ok(if t.until + DAY > journal::now_ms() { Done::Later } else { Done::Followed });
    }
    if vault::sealed(&t.note) {
        let Some(vault) = vault else { return Ok(Done::Later) };
        let (own, whole) = (vault.read(&t.note)?, vault.read(into)?);
        vault.take_in(&whole.path, &own.text)?;
        return put_away(memory, &t.note, true).map(|()| Done::Followed);
    }
    if memops::read(&memory.join(into)).is_some_and(|x| crate::merge::holds(&x, &words_of(&t.note, bytes))) {
        return put_away(memory, &t.note, true).map(|()| Done::Followed);
    }
    crate::together::fold(memory, &t.note, into, &t.computer);
    Ok(Done::Folded)
}

/// What a note says was made part of another one: now it may go. Not when it
/// was changed in the meantime.
pub(crate) fn folded(memory: &Path, note: &str, bytes: &[u8]) -> Result<(), String> {
    let _one = SETTLING.lock().unwrap_or_else(|e| e.into_inner());
    if fs::read(memory.join(note)).ok().as_deref() != Some(bytes) {
        return Ok(());
    }
    unseen(note);
    put_away(memory, note, true)?;
    crate::together::unfold(memory, note);
    Ok(())
}

/// Follow one deletion.
fn follow_one(memory: &Path, t: &Tomb, tombs: &[Tomb], vault: Option<&vault::Vault>, allowed: bool) -> Result<Done, String> {
    let path = memory.join(&t.note);
    if !t.buries() || !path.is_file() {
        return Ok(Done::Followed);
    }
    let newer = changed_at(&path) > t.until;
    if t.by != "purge" {
        if newer {
            return Ok(Done::Followed);
        }
        if t.by == "merged" && memops::only_grows(&t.into) {
            return Ok(Done::Followed);
        }
        if t.by == "merged" || t.by == "unprotect" {
            let bytes = fs::read(&path).map_err(|e| format!("{}: {e}", t.note))?;
            if !t.saw(&bytes) {
                return fold(memory, t, tombs, vault, &bytes);
            }
        }
        return put_away(memory, &t.note, t.by == "merged").map(|()| Done::Followed);
    }
    let bytes = fs::read(&path).map_err(|e| format!("{}: {e}", t.note))?;
    let known = t.knows(vault, &bytes);
    if known == Some(false) && t.void {
        return Ok(Done::Followed);
    }
    if t.sealed && !t.mine && vault.is_none() {
        return Ok(Done::Later);
    }
    // A note that went to the vault must be in there, whoever says so.
    let there = || vault.and_then(|v| v.find(&t.note)).is_some_and(|(_, n)| crate::merge::holds(&n.text, &words_of(&t.note, &bytes)));
    if known != Some(true) || (t.sealed && !there()) {
        // Written since, or a sealed note, which is safe as it is: it stays.
        if (newer && !t.sealed) || vault::sealed(&t.note) {
            return Ok(Done::Followed);
        }
        match vault {
            Some(vault) => {
                vault.take_in(&t.note, &words_of(&t.note, &bytes))?;
            }
            None if t.sealed || memory.join(vault::KEYS).exists() => return Ok(Done::Later),
            None if allowed => {}
            None => return Ok(Done::Ask),
        }
    }
    fs::remove_file(&path).map_err(|e| format!("{}: {e}", t.note))?;
    Ok(Done::Followed)
}

/// Do here what was deleted on any computer. `tell` keeps an event in this
/// computer's journal.
pub(crate) fn settle(memory: &Path, computer: &str, tell: &mut dyn FnMut(Value)) -> Settled {
    let _one = SETTLING.lock().unwrap_or_else(|e| e.into_inner());
    let (tombs, mut out) = (tombs(memory, &journal::mine(memory)), Settled::default());
    if tombs.is_empty() {
        return out;
    }
    let mut fate = Fate::load(memory);
    let before = fate.clone();
    let now = journal::now_ms();
    fate.removed.retain(|(at, ..)| now.saturating_sub(*at) < DAY);
    // The index keeps its time: what another computer wrote into its own since
    // must still count as newer than this copy.
    let index = memory.join(memops::INDEX);
    let time = fs::metadata(&index).and_then(|m| m.modified()).ok();
    let said = memops::read(&index);
    let vault = vault::open(memory);
    let (mut todo, mut asked): (Vec<&Tomb>, Vec<&Tomb>) = (Vec::new(), Vec::new());
    // Not counted: their notes are in the vault.
    let mut safe: HashSet<&str> = HashSet::new();
    for t in &tombs {
        if fate.settled.contains_key(&t.key) || fate.rejected.contains(&t.key) || fate.holds(&t.key) {
            continue;
        }
        if !t.takes(memory) {
            fate.settled.insert(t.key.clone(), t.until);
        } else if t.mine || fate.allowed.contains(&t.key) {
            todo.push(t);
        } else if t.sealed && t.by == "purge" && memory.join(&t.note).is_file() {
            match protected(memory, t, vault.as_ref()) {
                Protected::Safe => {
                    safe.insert(&t.key);
                    todo.push(t);
                }
                Protected::Wait => {}
                Protected::Unsure => asked.push(t),
            }
        } else {
            asked.push(t);
        }
    }
    // All that the others ask for together, with what they had removed today
    // and what still waits for an answer.
    let waiting = |purges: bool| fate.held.iter().filter(move |b| !purges || b.kind == "purge").flat_map(|b| b.notes.iter().map(String::as_str));
    let notes: HashSet<&str> = waiting(false).chain(asked.iter().filter(|t| t.buries()).map(|t| t.note.as_str())).chain(fate.removed.iter().map(|(_, n, _)| n.as_str())).collect();
    let erased: HashSet<&str> = waiting(true).chain(asked.iter().filter(|t| t.erases()).map(|t| t.note.as_str())).chain(fate.removed.iter().filter(|(.., e)| *e).map(|(_, n, _)| n.as_str())).collect();
    let total = crate::brain::notes(memory).len() + fate.removed.len();
    if !asked.is_empty() && (too_many(notes.len(), total) || erased.len() > MANY_PURGES) {
        fate.hold(&asked);
        out.held = true;
    } else {
        todo.extend(asked);
    }
    let (mut ask, mut waits): (Vec<&Tomb>, HashSet<&str>) = (Vec::new(), HashSet::new());
    for t in todo {
        let there = memory.join(&t.note).is_file();
        match follow_one(memory, t, &tombs, vault.as_ref(), fate.allowed.contains(&t.key)) {
            Ok(Done::Followed) => {
                fate.settled.insert(t.key.clone(), t.until);
                // What the user agreed to says nothing about the next one.
                if !t.mine && !fate.allowed.contains(&t.key) && !safe.contains(t.key.as_str()) {
                    fate.removed.push((now, t.note.clone(), t.erases()));
                }
                if there && !memory.join(&t.note).is_file() {
                    out.gone.push(t.note.clone());
                }
            }
            Ok(Done::Later) => {}
            Ok(Done::Folded) => drop(waits.insert(&t.note)),
            Ok(Done::Ask) => ask.push(t),
            Err(e) => eprintln!("{e}"),
        }
    }
    if !ask.is_empty() {
        fate.hold(&ask);
        out.held = true;
    }
    // Changed again since, or gone another way: nothing is made of it.
    for note in crate::together::folds(memory).into_iter().filter(|n| !waits.contains(n.as_str())) {
        crate::together::unfold(memory, &note);
    }
    // Each time: an older journal or index may have come in since.
    for t in tombs.iter().filter(|t| t.erases() && !fate.rejected.contains(&t.key)) {
        let Some(until) = fate.settled.get(&t.key) else { continue };
        let listed = if t.buries() && !memory.join(&t.note).exists() { memops::unlist(memory, &t.note) } else { Ok(()) };
        if let Err(e) = listed.and_then(|()| erase(memory, &t.note, (*until).min(t.until))) {
            eprintln!("{}: {e}", t.note);
        }
    }
    // A note that is there after its deletion was followed was written again.
    let mut alive: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for t in tombs.iter().filter(|t| t.buries() && !t.void && (before.settled.contains_key(&t.key) || fate.rejected.contains(&t.key)) && memory.join(&t.note).is_file()) {
        alive.entry(&t.note).or_default().push(&t.key);
    }
    for (note, keys) in alive {
        tell(json!({ "time": now, "kind": "alive", "computer": computer, "note": note, "keys": keys, "changes": [] }));
    }
    if let Some(time) = time.filter(|_| memops::read(&index) != said) {
        let _ = fs::File::options().write(true).open(&index).and_then(|f| f.set_modified(time));
    }
    if fate != before {
        if let Err(e) = fate.save(memory) {
            eprintln!("{FATE}: {e}");
        }
    }
    out
}

/// Erase what is kept of a note's older versions up to `until`.
fn erase(memory: &Path, note: &str, until: u64) -> Result<(usize, usize), String> {
    crate::together::forget(memory, note, until);
    Ok((memops::forget(memory, note, until)?, journal::blank(memory, note, until)?))
}

/// Put `text` in place of a note (or leave it as it is) and erase every
/// older copy of it, here and on the other computers. The note stays.
pub(crate) fn scrub(memory: &Path, computer: &str, note: &str, text: Option<&str>, tell: &mut dyn FnMut(Value)) -> Result<(), String> {
    let _one = SETTLING.lock().unwrap_or_else(|e| e.into_inner());
    let path = memory.join(note);
    // What was seen of it before must not come back from memory either.
    unseen(note);
    let mut event = event(computer, note, b"", changed_at(&path), "protect");
    event["hash"] = "".into();
    let until = event["time"].as_u64().unwrap_or(0);
    if let Some(text) = text {
        memops::write_plain(memory, note, text)?;
    }
    done_here(memory, &event);
    tell(event);
    // Newer than the event: this version stays, also where the event is taken for a deletion.
    if path.is_file() {
        fs::File::options().write(true).open(&path).and_then(|f| f.set_modified(UNIX_EPOCH + Duration::from_millis(until + 1))).map_err(|e| format!("{note}: {e}"))?;
    }
    erase(memory, note, until).map(|_| ())
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Purged {
    note: String,
    /// Kept versions that were erased.
    history_removed: usize,
    journal_lines_blanked: usize,
}

/// `tell` keeps the event in the journal. It is kept first: what cannot be
/// erased now is tried again every minute, here and on the other computers.
/// `sealed`: all of it is in the vault now.
pub(crate) fn purge(memory: &Path, computer: &str, id: &str, sealed: bool, tell: impl FnOnce(Value)) -> Result<Purged, String> {
    let path = crate::brain::note_path(memory, id).ok_or("Not a note of the memory.")?;
    let asked = crate::brain::note_id(memory, &path);
    // As it is called on disk: "Foo.md" and "foo.md" can be one file.
    let note = crate::brain::notes(memory).into_iter().map(|(n, ..)| n).find(|n| *n == asked || (path.is_file() && n.eq_ignore_ascii_case(&asked))).unwrap_or(asked);
    if !deletable(&note) {
        return Err(format!("{note} belongs to the memory itself and cannot be deleted."));
    }
    let _one = SETTLING.lock().unwrap_or_else(|e| e.into_inner());
    let path = memory.join(&note);
    let known = path.is_file() || memory.join(".history").join(&note).is_dir() || journal::events(memory).iter().any(|e| journal::notes_of(e).contains(&note.as_str()));
    if !known {
        return Err(format!("There is no note {note}, and there never was."));
    }
    unseen(&note);
    let mut event = event(computer, &note, b"", changed_at(&path), "purge");
    // Not a plain hash of what it said: that could be used to try guesses.
    event["hash"] = "".into();
    let key = match vault::open(memory).filter(|_| !vault::sealed(&note)) {
        Some(vault) => vault.marks_key(),
        None => {
            let salt = vault::hex(&vault::random::<16>());
            event["salt"] = salt.clone().into();
            salted(&salt)
        }
    };
    let marks: BTreeSet<String> = std::iter::once(path.clone()).chain(memops::versions(memory, &note)).filter_map(|p| fs::read(p).ok()).map(|b| mark(&key, &b)).take(MAX_MARKS).collect();
    event["marks"] = json!(marks);
    if sealed {
        event["sealed"] = true.into();
    }
    let until = event["time"].as_u64().unwrap_or(0);
    done_here(memory, &event);
    tell(event);
    if path.is_file() {
        fs::remove_file(&path).map_err(|e| format!("{note}: {e}"))?;
    }
    memops::unlist(memory, &note)?;
    crate::pending::forget(memory, &note);
    let (history_removed, journal_lines_blanked) = erase(memory, &note, until)?;
    Ok(Purged { note, history_removed, journal_lines_blanked })
}

/// Erase a note for good, with its kept versions and what the journals say
/// of it, on every computer that has this version of the app.
#[tauri::command(async)]
pub fn brain_purge(app: AppHandle, id: String) -> Result<Purged, String> {
    let memory = crate::brain::dir(&app);
    let computer = crate::netsync::paired(&app).0;
    let done = purge(&memory, &computer, &id, false, |event| journal::record(&app, &memory, &computer, event));
    brief::keep(&memory);
    done
}

// ---- what waits for the user ---------------------------------------------------------------------

/// Deletions another computer asked for that are not followed yet.
#[derive(Debug, PartialEq, Serialize)]
pub struct HeldBatch {
    id: String,
    /// "delete" (kept in the history for 30 days) or "purge" (erased).
    kind: String,
    /// The computer it came from.
    from: String,
    notes: Vec<String>,
    time: u64,
    /// To be given back with the answer.
    digest: String,
}

fn held(memory: &Path) -> Vec<HeldBatch> {
    Fate::load(memory).held.into_iter().map(|b| HeldBatch { digest: b.digest(), id: b.id, kind: b.kind, from: b.from, notes: b.notes, time: b.time }).collect()
}

fn answer(memory: &Path, id: &str, apply: bool, digest: &str) -> Result<(), String> {
    let _one = SETTLING.lock().unwrap_or_else(|e| e.into_inner());
    let mut fate = Fate::load(memory);
    let at = fate.held.iter().position(|b| b.id == id).ok_or("This was decided already.")?;
    if fate.held[at].digest() != digest {
        return Err("This is not the list that was shown. Look at it again.".into());
    }
    let batch = fate.held.remove(at);
    if apply { &mut fate.allowed } else { &mut fate.rejected }.extend(batch.keys);
    fate.save(memory)
}

/// The deletions that wait for the user.
#[tauri::command(async)]
pub fn brain_held(app: AppHandle) -> Vec<HeldBatch> {
    held(&crate::brain::dir(&app))
}

/// Follow a batch that was held, or keep its notes here and give them back
/// to the other computers. `digest`: as `brain_held` gave it, so that the
/// answer is about the notes the user saw.
#[tauri::command(async)]
pub fn brain_held_resolve(app: AppHandle, id: String, apply: bool, digest: String) -> Result<(), String> {
    let memory = crate::brain::dir(&app);
    answer(&memory, &id, apply, &digest)?;
    follow(&app, &memory);
    brief::keep(&memory);
    Ok(())
}

// ---- notes deleted in the folder itself --------------------------------------------------

struct Seen {
    modified: u64,
    size: u64,
    bytes: Vec<u8>,
}

/// What the folder held when it was last looked at.
struct Look {
    memory: PathBuf,
    notes: HashMap<String, Seen>,
    /// Notes that are missing, and since when.
    gone: HashMap<String, Instant>,
}

static LOOK: Mutex<Option<Look>> = Mutex::new(None);

/// This computer changes this note itself: nobody deleted it by hand.
fn unseen(note: &str) {
    if let Some(look) = LOOK.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        look.notes.remove(note);
        look.gone.remove(note);
    }
}

impl Look {
    fn new(memory: &Path) -> Self {
        let mut look = Look { memory: memory.to_path_buf(), notes: HashMap::new(), gone: HashMap::new() };
        look.learn(crate::brain::notes(memory));
        look
    }

    /// Remember the notes that are new or changed.
    fn learn(&mut self, now: Vec<(String, u64, u64)>) {
        for (note, size, modified) in now.into_iter().filter(|(n, ..)| deletable(n)) {
            if self.notes.get(&note).is_some_and(|s| s.modified == modified && s.size == size) {
                continue;
            }
            if let Ok(bytes) = fs::read(self.memory.join(&note)) {
                self.notes.insert(note, Seen { modified, size, bytes });
            }
        }
    }

    /// Compare with the folder. Gives the notes that are gone for good.
    fn again(&mut self, sure: Duration) -> Vec<(String, Seen)> {
        // The drive is away, or the folder was moved: nobody deleted anything.
        if !self.memory.join(memops::INDEX).is_file() {
            return Vec::new();
        }
        let now = crate::brain::notes(&self.memory);
        let there: HashSet<&str> = now.iter().map(|(n, ..)| n.as_str()).collect();
        // One that is too large to be listed, or cannot be read, is still there.
        let memory = self.memory.clone();
        let gone = |note: &str| fs::symlink_metadata(memory.join(note)).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound);
        self.gone.retain(|n, _| gone(n));
        for note in self.notes.keys().filter(|n| !there.contains(n.as_str()) && gone(n)) {
            self.gone.entry(note.clone()).or_insert_with(Instant::now);
        }
        let missing = self.gone.len();
        if too_many(missing, self.notes.len()) {
            eprintln!("memory: {missing} notes are gone at once, which is not taken as a wish");
            for (note, _) in self.gone.drain() {
                self.notes.remove(&note);
            }
        }
        let sure: Vec<String> = self.gone.iter().filter(|(_, since)| since.elapsed() >= sure).map(|(n, _)| n.clone()).collect();
        self.learn(now);
        sure.into_iter()
            .filter_map(|note| {
                self.gone.remove(&note);
                self.notes.remove(&note).map(|seen| (note, seen))
            })
            .collect()
    }
}

/// Look at the folder again. Notes that somebody deleted there are kept in
/// `.history` as they were, and their deletion is told to the other computers.
pub(crate) fn look(app: &AppHandle, memory: &Path) {
    let gone = {
        let mut look = LOOK.lock().unwrap_or_else(|e| e.into_inner());
        match look.as_mut().filter(|l| l.memory == memory) {
            Some(look) => look.again(SURE),
            None => {
                *look = Some(Look::new(memory));
                Vec::new()
            }
        }
    };
    if gone.is_empty() {
        return;
    }
    let computer = crate::netsync::paired(app).0;
    for (note, seen) in gone {
        if let Err(e) = memops::keep_text(memory, &note, &seen.bytes).and_then(|()| memops::unlist(memory, &note)) {
            eprintln!("{note}: {e}");
        }
        let event = event(&computer, &note, &seen.bytes, seen.modified, "folder");
        done_here(memory, &event);
        journal::record(app, memory, &computer, event);
    }
}

/// Whether a note was here a moment ago and is missing now: until it is
/// clear that it was deleted, it is not taken from another computer.
pub(crate) fn missing(app: &AppHandle, memory: &Path) -> HashSet<String> {
    look(app, memory);
    LOOK.lock().unwrap_or_else(|e| e.into_inner()).as_ref().filter(|l| l.memory == memory).map(|l| l.gone.keys().cloned().collect()).unwrap_or_default()
}

/// Do what other computers deleted, and tell the page.
pub(crate) fn follow(app: &AppHandle, memory: &Path) {
    let computer = crate::netsync::paired(app).0;
    let done = settle(memory, &computer, &mut |event| {
        if let Err(e) = journal::append(memory, &computer, &event) {
            eprintln!("journal: {e}");
        }
    });
    for note in done.gone {
        unseen(&note);
        let _ = app.emit("brain-activity", json!({ "time": journal::now_ms(), "kind": "delete", "note": note }));
    }
    if done.held {
        let _ = app.emit("brain-activity", json!({ "time": journal::now_ms(), "kind": "held", "note": "" }));
    }
}

/// Delete a note of the memory, here and on the other computers. It stays
/// in `.history` for 30 days.
#[tauri::command(async)]
pub fn brain_delete(app: AppHandle, id: String) -> Result<(), String> {
    let memory = crate::brain::dir(&app);
    let path = crate::brain::note_path(&memory, &id).ok_or("Not a note of the memory.")?;
    delete_note(&app, &memory, &crate::brain::note_id(&memory, &path), "user")
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Memory(PathBuf);

    impl Memory {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ct-deleted-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            let m = Memory(dir);
            m.put("INDEX.md", "# Index\n\n## Lessons\n- [a](lessons/a.md) — first\n- [b](lessons/b.md) — second\n", 1000);
            for n in ["a", "b", "c", "d"] {
                m.put(&format!("lessons/{n}.md"), &format!("# {n}\n"), 1000);
            }
            m
        }
        fn put(&self, note: &str, text: &str, modified: u64) {
            crate::brain::store_note(&self.0, note, text.as_bytes(), modified, true).unwrap();
        }
        fn follow(&self, me: &str) -> Settled {
            settle(&self.0, me, &mut |e| journal::append(&self.0, me, &e).unwrap())
        }
        /// What went.
        fn gone(&self, me: &str) -> Vec<String> {
            self.follow(me).gone
        }
        fn has(&self, note: &str) -> bool {
            self.0.join(note).is_file()
        }
        fn kept(&self, note: &str) -> Vec<String> {
            fs::read_dir(self.0.join(".history").join(note)).into_iter().flatten().flatten().map(|e| fs::read_to_string(e.path()).unwrap()).collect()
        }
    }

    impl Drop for Memory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// Carry one computer's journal to the other, as a sync does first.
    fn carry(from: &Memory, to: &Memory) {
        for (rel, _) in journal::files(&from.0) {
            fs::create_dir_all(to.0.join("journal")).unwrap();
            fs::copy(from.0.join(&rel), to.0.join(&rel)).unwrap();
        }
    }

    #[test]
    fn a_deletion_reaches_the_other_computer_and_erases_nothing() {
        let (a, b) = (Memory::new("here"), Memory::new("there"));
        b.put("lessons/a.md", "# a, as the other computer had it\n", 900);
        let event = delete(&a.0, "A", "lessons/a.md", "user").unwrap();
        assert_eq!((event["kind"].as_str(), event["note"].as_str(), event["by"].as_str()), (Some("delete"), Some("lessons/a.md"), Some("user")));
        assert_eq!(event["hash"].as_str().unwrap(), blake3::hash(b"# a\n").to_hex().to_string());
        journal::append(&a.0, "A", &event).unwrap();
        assert!(!a.has("lessons/a.md") && a.kept("lessons/a.md") == ["# a\n"]);
        assert!(!fs::read_to_string(a.0.join("INDEX.md")).unwrap().contains("lessons/a.md"));
        // What the other one still has is not taken back.
        let known = Deletions::load(&a.0);
        assert!(known.dead("lessons/a.md", 900) && !known.dead("lessons/b.md", 900));
        assert!(b.gone("B").is_empty());
        carry(&a, &b);
        assert_eq!(b.gone("B"), ["lessons/a.md"]);
        assert!(!b.has("lessons/a.md") && b.has("lessons/b.md") && b.kept("lessons/a.md").contains(&"# a, as the other computer had it\n".to_string()));
        assert_eq!((changed_at(&b.0.join("INDEX.md")), changed_at(&a.0.join("INDEX.md")) > 1000), (1000, true));
        assert!(!fs::read_to_string(b.0.join("INDEX.md")).unwrap().contains("lessons/a.md") && b.gone("B").is_empty());
        for own in ["INDEX.md", "BRIEF.md", "private.json", "lessons/none.md"] {
            assert!(delete(&a.0, "A", own, "user").is_err(), "{own}");
        }
    }

    #[test]
    fn a_newer_copy_and_a_note_written_again_win() {
        let (a, b) = (Memory::new("older"), Memory::new("newer"));
        let event = delete(&a.0, "A", "lessons/a.md", "session").unwrap();
        let time = event["time"].as_u64().unwrap();
        journal::append(&a.0, "A", &event).unwrap();
        // Changed on the other computer after it was deleted here.
        b.put("lessons/a.md", "# a, with more\n", time + 5);
        carry(&a, &b);
        assert!(b.gone("B").is_empty() && b.has("lessons/a.md"));
        assert!(!Deletions::load(&a.0).dead("lessons/a.md", time + 5));
        // Written again here: it stays, and deleting it again counts again.
        a.put("lessons/a.md", "# a again\n", time + 50);
        assert!(a.gone("A").is_empty() && a.has("lessons/a.md"));
        let second = delete(&a.0, "A", "lessons/a.md", "session").unwrap();
        // The note's own time was ahead of this clock: the deletion is not before it.
        assert!(second["time"].as_u64().unwrap() >= time + 50);
        journal::append(&a.0, "A", &second).unwrap();
        carry(&a, &b);
        assert_eq!(b.gone("B"), ["lessons/a.md"]);
    }

    #[test]
    fn a_purge_leaves_no_word_of_a_note_on_either_computer() {
        let (a, b) = (Memory::new("purge-a"), Memory::new("purge-b"));
        let said = |time: u64, computer: &str| {
            json!({ "time": time, "kind": "learn", "computer": computer, "session": "s1", "summary": "Saved the whisper.", "changes": [
                { "note": "lessons/a.md", "op": "new", "added": "a WHISPER", "learned": "whisper", "why": "the whisper", "topic": "whisper", "kind": "lesson" },
                { "note": "lessons/b.md", "op": "append", "added": "stays", "learned": "stays", "why": "", "kind": "lesson" }] })
        };
        for (m, computer) in [(&a, "A"), (&b, "B")] {
            m.put("INDEX.md", "# Index\n\n## Lessons\n- [a](lessons/a.md) — whisper\n- [b](lessons/b.md) — second\n", 2000);
            m.put("lessons/a.md", "# a whisper\n", 1500);
            m.put("lessons/a.md", "# a second whisper\n", 2000);
            memops::write_whole(&m.0.join(".history/lessons/a.md/before-shorten.md"), b"whisper").unwrap();
            journal::append(&m.0, computer, &said(5, computer)).unwrap();
            journal::append(&m.0, computer, &json!({ "time": 6, "kind": "recall", "note": "lessons/b.md" })).unwrap();
        }
        carry(&b, &a);
        let sizes = journal::files(&a.0);
        let done = purge(&a.0, "A", "lessons/a.md", false, |e| {
            assert_eq!((e["kind"].as_str(), e["by"].as_str(), e["hash"].as_str()), (Some("delete"), Some("purge"), Some("")));
            journal::append(&a.0, "A", &e).unwrap();
        })
        .unwrap();
        assert_eq!(done, Purged { note: "lessons/a.md".into(), history_removed: 3, journal_lines_blanked: 2 });
        assert_eq!(serde_json::to_value(&done).unwrap(), json!({ "note": "lessons/a.md", "historyRemoved": 3, "journalLinesBlanked": 2 }));
        // The other computer's journal here kept its length, this one's only grew.
        let now = journal::files(&a.0);
        assert!(now[1] == sizes[1] && now[0].1 > sizes[0].1);
        // On the other computer: only this one's journal comes over, as a sync does it.
        let own = &journal::mine(&a.0)[0];
        fs::copy(a.0.join(own), b.0.join(own)).unwrap();
        assert_eq!(b.gone("B"), ["lessons/a.md"]);
        assert_eq!((changed_at(&b.0.join("INDEX.md")), journal::files(&b.0)[0].1), (2000, now[0].1));
        fn words(dir: &Path) -> String {
            fs::read_dir(dir).unwrap().flatten().map(|e| if e.path().is_dir() { words(&e.path()) } else { fs::read_to_string(e.path()).unwrap() }).collect()
        }
        for m in [&a, &b] {
            assert!(!words(&m.0).to_lowercase().contains("whisper"), "{}", words(&m.0));
            assert!(!m.has("lessons/a.md") && m.has("lessons/b.md"));
            let events = journal::events(&m.0);
            let learned: Vec<&Value> = events.iter().filter(|e| e["kind"] == "learn").collect();
            assert!(learned.iter().all(|e| e["purged"] == true && e["session"] == "s1" && e["changes"][1]["added"] == "stays"));
            // The same line in both journals counts once.
            assert_eq!((events.len(), learned.len()), (4, 2));
            assert!(m.gone(if std::ptr::eq(m, &a) { "A" } else { "B" }).is_empty());
        }
        // Written again later: that one stays, with its own history.
        let later = journal::now_ms() + 60_000;
        b.put("lessons/a.md", "# a, harmless\n", later);
        journal::append(&b.0, "B", &said(later, "B")).unwrap();
        assert!(b.gone("B").is_empty() && b.has("lessons/a.md") && words(&b.0.join("journal")).contains("WHISPER"));
        let none = |id: &str| purge(&a.0, "A", id, false, |_| panic!("told"));
        assert!(none("lessons/never.md").is_err() && none("INDEX.md").is_err() && none("../x.md").is_err());
        // Deleted before: what is left of it can still be purged.
        let event = delete(&a.0, "A", "lessons/b.md", "user").unwrap();
        journal::append(&a.0, "A", &event).unwrap();
        let done = purge(&a.0, "A", "lessons/b.md", false, |e| journal::append(&a.0, "A", &e).unwrap()).unwrap();
        assert!(done.history_removed == 1 && done.journal_lines_blanked == 2);
    }

    fn say(m: &Memory, computer: &str, event: &Value) {
        journal::append(&m.0, computer, event).unwrap();
    }

    fn lots(name: &str) -> Memory {
        let m = Memory::new(name);
        for n in 0..56 {
            m.put(&format!("projects/p{n}.md"), &format!("# p{n}\n"), 1000);
            m.put(&format!("projects/p{n}.md"), &format!("# p{n} now\n"), 2000);
        }
        m
    }

    #[test]
    fn sixty_purges_of_another_computer_wait_for_the_user() {
        let (a, b) = (Memory::new("flood-a"), lots("flood-b"));
        for n in 0..56 {
            say(&a, "A", &json!({ "time": 3000 + n, "kind": "delete", "computer": "A", "note": format!("projects/p{n}.md"), "hash": "", "by": "purge", "changes": [] }));
        }
        carry(&a, &b);
        assert_eq!(b.follow("B"), Settled { gone: vec![], held: true });
        let whole = |b: &Memory| (0..56).all(|n| b.has(&format!("projects/p{n}.md")) && b.kept(&format!("projects/p{n}.md")).len() == 1);
        assert!(whole(&b));
        let batches = held(&b.0);
        assert_eq!((batches.len(), batches[0].kind.as_str(), batches[0].from.as_str(), batches[0].notes.len()), (1, "purge", "A", 56));
        let shape = serde_json::to_value(&batches[0]).unwrap();
        assert_eq!(shape.as_object().unwrap().keys().map(String::as_str).collect::<Vec<_>>(), ["id", "kind", "from", "notes", "time", "digest"]);
        // Asked once; meanwhile the notes neither come nor go.
        assert_eq!(b.follow("B"), Settled::default());
        assert!(Deletions::load(&b.0).waits("projects/p3.md") && !Deletions::load(&b.0).waits("lessons/a.md"));
        // Said no: they stay for good, and the other computer hears of it.
        assert!(answer(&b.0, &batches[0].id, false, "").is_err());
        answer(&b.0, &batches[0].id, false, &batches[0].digest).unwrap();
        assert!(answer(&b.0, &batches[0].id, true, &batches[0].digest).is_err());
        assert_eq!((b.follow("B"), held(&b.0).len(), whole(&b)), (Settled::default(), 0, true));
        assert!(!Deletions::load(&b.0).dead("projects/p3.md", 2000));
        carry(&b, &a);
        a.gone("A");
        assert!(!Deletions::load(&a.0).dead("projects/p3.md", 2000));
    }

    #[test]
    fn a_held_batch_is_followed_once_the_user_says_so() {
        let (a, b) = (lots("held-a"), lots("held-b"));
        for n in 0..20 {
            let event = delete(&a.0, "A", &format!("projects/p{n}.md"), "user").unwrap();
            say(&a, "A", &event);
        }
        carry(&a, &b);
        assert!(b.follow("B").held && b.has("projects/p0.md"));
        let batch = &held(&b.0)[0];
        assert_eq!((batch.kind.as_str(), batch.notes.len()), ("delete", 20));
        answer(&b.0, &batch.id, true, &batch.digest).unwrap();
        assert_eq!(b.gone("B").len(), 20);
        assert!(!b.has("projects/p0.md") && b.has("projects/p20.md") && b.kept("projects/p0.md").len() == 2 && held(&b.0).is_empty());
        // What the user agreed to does not count against the next one.
        for (n, by) in [(21, "user"), (22, "user")] {
            say(&a, "A", &delete(&a.0, "A", &format!("projects/p{n}.md"), by).unwrap());
            carry(&a, &b);
            assert_eq!(b.follow("B"), Settled { gone: vec![format!("projects/p{n}.md")], held: false });
        }
        assert!(a.follow("A") == Settled::default() && held(&a.0).is_empty());
    }

    #[test]
    fn a_held_batch_stays_as_it_was_shown() {
        let (a, b) = (lots("grow-a"), lots("grow-b"));
        let gone = |from: usize, to: usize| {
            for n in from..to {
                say(&a, "A", &delete(&a.0, "A", &format!("projects/p{n}.md"), "user").unwrap());
            }
            carry(&a, &b);
            b.follow("B")
        };
        assert!(gone(0, 15).held);
        let first = held(&b.0).remove(0);
        assert!(gone(15, 40).held && gone(40, 41).held);
        let now = held(&b.0);
        assert_eq!(now.iter().map(|h| h.notes.len()).collect::<Vec<_>>(), [15, 25, 1]);
        assert!(now[0] == first && now[1].id != first.id && now[1].digest != first.digest);
        assert!(answer(&b.0, &now[1].id, true, &first.digest).is_err());
        answer(&b.0, &first.id, true, &first.digest).unwrap();
        assert_eq!(b.gone("B").len(), 15);
        assert!(!b.has("projects/p14.md") && b.has("projects/p15.md") && b.has("projects/p40.md") && held(&b.0).len() == 2);
    }

    #[test]
    fn many_notes_protected_at_once_leave_no_copy_on_the_other_computer() {
        let (a, b) = (lots("manyvault-a"), lots("manyvault-b"));
        let vault = vault::for_test(&a.0);
        b.put("projects/p7.md", "# p7 now\n- only here\n", 1500);
        for n in 0..8 {
            let note = format!("projects/p{n}.md");
            vault.save(&note, &format!("# p{n} now\n")).unwrap();
            purge(&a.0, "A", &note, true, |e| say(&a, "A", &e)).unwrap();
        }
        carry(&a, &b);
        // Before the vault's own files are here nothing goes, and nothing is asked.
        assert_eq!(b.follow("B"), Settled::default());
        fs::create_dir_all(b.0.join("vault")).unwrap();
        fs::copy(a.0.join(vault::KEYS), b.0.join(vault::KEYS)).unwrap();
        b.follow("B");
        assert!(b.has("projects/p0.md") && !held(&b.0).iter().any(|h| h.notes.len() > 1));
        for (rel, ..) in crate::brain::notes(&a.0).iter().filter(|(n, ..)| vault::sealed(n)) {
            fs::copy(a.0.join(rel), b.0.join(rel)).unwrap();
        }
        b.follow("B");
        for n in 0..7 {
            assert!(!b.has(&format!("projects/p{n}.md")) && b.kept(&format!("projects/p{n}.md")).is_empty(), "{n}");
        }
        // The one that says more is not lost either.
        vault::tidy(&b.0);
        let open = vault::open(&b.0).unwrap();
        assert!(!b.has("projects/p7.md") && open.find("projects/p7.md").unwrap().1.text.contains("- only here"));
        // Somebody who only says that the notes are in the vault is not believed.
        for n in 20..40 {
            let salt = "00";
            let marks = [mark(&salted(salt), format!("# p{n} now\n").as_bytes())];
            say(&a, "A", &json!({ "time": journal::now_ms(), "kind": "delete", "computer": "A", "note": format!("projects/p{n}.md"), "hash": "", "by": "purge", "sealed": true, "salt": salt, "marks": marks }));
        }
        carry(&a, &b);
        b.follow("B");
        assert!((20..40).all(|n| b.has(&format!("projects/p{n}.md"))));
    }

    #[test]
    fn a_journal_called_like_this_computers_is_not_believed() {
        for known in [false, true] {
            let b = lots(if known { "forged-known" } else { "forged" });
            let say_it = |time: u64, n: usize| format!("{}\n", json!({ "time": time, "kind": "delete", "computer": "B", "note": format!("projects/p{n}.md"), "hash": "", "by": "purge" }));
            let forged: String = (0..56).map(|n| say_it(3000, n)).collect();
            let names = if known {
                // It wrote a journal itself, which was then lost, and one that is still there.
                say(&b, "B", &json!({ "time": 5, "kind": "note" }));
                let lost = journal::mine(&b.0).remove(0);
                fs::remove_file(b.0.join(&lost)).unwrap();
                say(&b, "B", &json!({ "time": 6, "kind": "note" }));
                vec![lost, journal::mine(&b.0).remove(0)]
            } else {
                vec!["journal/B.jsonl".to_string(), "journal/b.jsonl".to_string()]
            };
            for name in &names {
                let mut whole = fs::read(b.0.join(name)).unwrap_or_default();
                whole.extend_from_slice(forged.as_bytes());
                let _ = journal::catch_up(&b.0, name, &|from| Ok(whole[from as usize..].to_vec()));
            }
            b.follow("B");
            assert!((0..56).all(|n| b.has(&format!("projects/p{n}.md"))) && !held(&b.0).is_empty(), "{known}");
            // In other letters it is the same file to some computers.
            if let Some(own) = journal::mine(&b.0).first() {
                let other = own.to_uppercase().replace("JOURNAL/", "journal/").replace(".JSONL", ".jsonl");
                let before = fs::read(b.0.join(own)).unwrap();
                let _ = journal::catch_up(&b.0, &other, &|_| Ok(forged.clone().into_bytes()));
                assert_eq!(fs::read(b.0.join(own)).unwrap(), before);
            }
        }
    }

    #[test]
    fn more_than_three_purges_in_a_day_wait() {
        let (a, b) = (lots("day-a"), lots("day-b"));
        for n in 0..5 {
            purge(&a.0, "A", &format!("projects/p{n}.md"), false, |e| say(&a, "A", &e)).unwrap();
            carry(&a, &b);
            b.follow("B");
            assert_eq!(b.has(&format!("projects/p{n}.md")), n > 2, "{n}");
        }
        assert_eq!(held(&b.0).iter().map(|h| h.notes.len()).sum::<usize>(), 2);
    }

    #[test]
    fn what_another_computer_wrote_is_not_lost_when_a_note_is_protected() {
        let (a, b) = (Memory::new("unsynced-a"), Memory::new("unsynced-b"));
        let vault = vault::for_test(&a.0);
        vault.save("lessons/a.md", "# a\n").unwrap();
        purge(&a.0, "A", "lessons/a.md", true, |e| say(&a, "A", &e)).unwrap();
        purge(&a.0, "A", "lessons/b.md", true, |e| say(&a, "A", &e)).unwrap();
        // A line only this computer has; newer than the event, and not.
        b.put("lessons/a.md", "# a\n- only here\n", 1500);
        b.put("lessons/b.md", "# b\n- and here\n", journal::now_ms() + 30_000);
        carry(&a, &b);
        // There is no vault here yet: the files stay, and do not travel.
        assert_eq!(b.follow("B"), Settled::default());
        assert!(b.has("lessons/a.md") && Deletions::load(&b.0).waits("lessons/a.md") && held(&b.0).is_empty());
        fs::create_dir_all(b.0.join("vault")).unwrap();
        fs::copy(a.0.join(vault::KEYS), b.0.join(vault::KEYS)).unwrap();
        assert_eq!(b.gone("B"), ["lessons/a.md", "lessons/b.md"]);
        let open = vault::open(&b.0).unwrap();
        assert!(open.find("lessons/a.md").unwrap().1.text.contains("- only here") && open.find("lessons/b.md").unwrap().1.text.contains("- and here"));
        let plain = |dir: &str| fs::read_dir(b.0.join(dir)).into_iter().flatten().flatten().any(|e| fs::read_to_string(e.path()).is_ok_and(|t| t.contains("only here")));
        assert!(!plain("lessons") && !plain(".history/lessons/a.md"));
        assert!(b.follow("B") == Settled::default() && !Deletions::load(&b.0).waits("lessons/a.md"));
    }

    #[test]
    fn a_fast_clock_does_not_take_a_note_that_was_written_again() {
        let (a, b) = (Memory::new("clock-a"), Memory::new("clock-b"));
        let ahead = journal::now_ms() + 30 * DAY;
        say(&a, "A", &json!({ "time": ahead, "kind": "delete", "computer": "A", "note": "lessons/a.md", "hash": "", "by": "user", "changes": [] }));
        carry(&a, &b);
        assert_eq!(b.gone("B"), ["lessons/a.md"]);
        b.put("lessons/a.md", "# a again\n", journal::now_ms());
        for _ in 0..3 {
            assert!(b.gone("B").is_empty() && b.has("lessons/a.md"));
        }
        // The one with the fast clock takes it back, and a third one that
        // hears of all this at once does not take it for the old one.
        fs::remove_file(a.0.join("lessons/a.md")).unwrap();
        a.gone("A");
        carry(&b, &a);
        assert!(!Deletions::load(&a.0).dead("lessons/a.md", journal::now_ms()));
        let c = Memory::new("clock-c");
        c.put("lessons/a.md", "# a again\n", journal::now_ms());
        carry(&b, &c);
        assert!(c.gone("C").is_empty() && c.has("lessons/a.md"));
        for time in [json!(u64::MAX), json!(-5), json!("x"), json!(1e300)] {
            say(&a, "A", &json!({ "time": time, "kind": "delete", "computer": "A", "note": "lessons/d.md", "by": "purge", "marks": [5, "x"], "salt": 7 }));
        }
        carry(&a, &b);
        b.follow("B");
    }

    #[test]
    fn a_note_that_grew_too_large_is_not_taken_for_deleted() {
        let m = Memory::new("large");
        let mut look = Look::new(&m.0);
        fs::write(m.0.join("lessons/a.md"), vec![b'x'; crate::brain::MAX_NOTE as usize + 1]).unwrap();
        assert!(look.again(Duration::ZERO).is_empty() && look.gone.is_empty());
        assert_eq!(crate::brain::large(&m.0).iter().map(|l| l.0.as_str()).collect::<Vec<_>>(), ["lessons/a.md"]);
        assert!(look.again(Duration::ZERO).is_empty());
    }

    #[test]
    fn a_note_deleted_in_the_folder_is_noticed_but_an_accident_is_not() {
        let m = Memory::new("byhand");
        let mut look = Look::new(&m.0);
        assert!(look.again(Duration::ZERO).is_empty());
        fs::remove_file(m.0.join("lessons/a.md")).unwrap();
        // Not at once: it may be an editor that is saving.
        assert!(look.again(SURE).is_empty() && look.gone.contains_key("lessons/a.md"));
        m.put("lessons/a.md", "# saved\n", 2000);
        assert!(look.again(Duration::ZERO).is_empty() && look.gone.is_empty());
        fs::remove_file(m.0.join("lessons/a.md")).unwrap();
        let gone = look.again(Duration::ZERO);
        assert_eq!((gone.len(), gone[0].0.as_str(), gone[0].1.bytes.as_slice()), (1, "lessons/a.md", "# saved\n".as_bytes()));
        assert!(look.again(Duration::ZERO).is_empty());
        // Most of them at once, or the whole folder out of reach: nobody meant that.
        for n in ["b", "c"] {
            fs::remove_file(m.0.join(format!("lessons/{n}.md"))).unwrap();
        }
        assert!(look.again(Duration::ZERO).is_empty() && look.gone.is_empty());
        fs::remove_file(m.0.join("INDEX.md")).unwrap();
        fs::remove_file(m.0.join("lessons/d.md")).unwrap();
        assert!(look.again(Duration::ZERO).is_empty() && look.notes.contains_key("lessons/d.md"));
    }
}
