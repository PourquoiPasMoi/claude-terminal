//! A review that the app was closed in the middle of.
//!
//! A review writes its notes, then the journal, then which conversations it
//! went through. Closed in between, the same conversation would be reviewed
//! again, and its lines would be in the notes twice. So what a review is
//! about to do is written down first (`.learning.json` in the memory folder,
//! which stays on this computer), and finished before the next one begins.
//! What belongs in the vault is not in there: of that it only says how much
//! there was, and the conversation is read again for it.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::memops::{self, Applied, Op};
use crate::{journal, pending};

/// How far one conversation was read.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Read {
    pub id: String,
    pub past: bool,
    pub size: u64,
    pub to: u64,
    pub more: bool,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Unfinished {
    pub ops: Vec<Op>,
    /// Which conversations had something for the vault.
    pub held: Vec<usize>,
    /// What the notes were like before, by their hash.
    pub before: BTreeMap<String, String>,
    /// The review's own words, when they may be read by anyone.
    pub summary: String,
    /// The events for the journal. `done`: with what came of it, and only to
    /// be written there.
    pub events: Vec<Value>,
    pub done: bool,
    pub read: Vec<Read>,
}

fn file(memory: &Path) -> PathBuf {
    memory.join(".learning.json")
}

fn hash(memory: &Path, note: &str) -> Option<String> {
    fs::read(memory.join(note)).ok().map(|b| blake3::hash(&b).to_hex()[..32].to_string())
}

impl Unfinished {
    pub(crate) fn of(memory: &Path, ops: &[Op], summary: &str, events: Vec<Value>, read: Vec<Read>) -> Unfinished {
        let (ops, held) = memops::lasting(memory, ops);
        let before = ops.iter().filter_map(|o| Some((o.note.clone(), hash(memory, &o.note)?))).collect();
        let summary = if !held.is_empty() || summary.lines().any(|l| memops::private(l).is_some()) { String::new() } else { summary.to_string() };
        Unfinished { ops, held, before, summary, events, done: false, read }
    }

    pub(crate) fn save(&self, memory: &Path) {
        let kept = serde_json::to_vec(self).map_err(|e| e.to_string()).and_then(|b| memops::write_whole(&file(memory), &b));
        if let Err(e) = kept {
            eprintln!("learning: {e}");
        }
    }
}

/// Everything about it is saved.
pub(crate) fn clear(memory: &Path) {
    let _ = fs::remove_file(file(memory));
}

/// Finish the last review, if it was not. `fill` puts what came of it into
/// its events. Gives how far its conversations were read; `clear` comes once
/// that is saved.
pub(crate) fn finish(memory: &Path, fill: impl Fn(&mut Vec<Value>, &Applied, &str), tell: &mut dyn FnMut(Value)) -> Option<Vec<(Read, String)>> {
    let bytes = fs::read(file(memory)).ok()?;
    let Ok(mut u) = serde_json::from_slice::<Unfinished>(&bytes) else {
        clear(memory);
        return None;
    };
    if !u.done {
        let mut all = Applied { changes: Vec::new(), refused: Vec::new(), asked: Vec::new(), held: u.held.clone() };
        let mut mine: HashSet<String> = HashSet::new();
        for op in &u.ops {
            if let Some(change) = memops::carried_out(memory, op) {
                all.changes.push(change);
                mine.insert(op.note.clone());
                continue;
            }
            let (then, now) = (u.before.get(&op.note), hash(memory, &op.note));
            if then.is_some() && now.is_none() {
                // Deleted since: it is not brought back.
                continue;
            }
            // As the review saw it, or as its own changes left it.
            let shown: HashMap<String, String> = memops::read(&memory.join(&op.note)).filter(|_| then == now.as_ref() || mine.contains(&op.note)).map(|t| (op.note.clone(), t)).into_iter().collect();
            let done = memops::apply(memory, std::slice::from_ref(op), &shown);
            if !done.changes.is_empty() {
                mine.insert(op.note.clone());
            }
            all.changes.extend(done.changes);
            all.refused.extend(done.refused);
            all.asked.extend(done.asked);
            all.held.extend(done.held);
        }
        keep_asked(memory, &all, &u.events);
        fill(&mut u.events, &all, &u.summary);
        u.done = true;
        u.save(memory);
    }
    let key = |e: &Value| (e["time"].as_u64(), e["session"].as_str().unwrap_or("").to_string(), e["fromOffset"].as_u64(), e["computer"].as_str().unwrap_or("").to_string());
    let told: HashSet<_> = journal::events(memory).iter().filter(|e| e["kind"] == "learn").map(key).collect();
    for event in u.events.iter().filter(|e| !told.contains(&key(e))) {
        tell(event.clone());
    }
    let said = |i: usize| u.events.get(i).and_then(|e| e["summary"].as_str()).unwrap_or("").to_string();
    Some(u.read.iter().cloned().enumerate().map(|(i, r)| (r, said(i))).collect())
}

/// What a review would add about the user waits for their word.
pub(crate) fn keep_asked(memory: &Path, done: &Applied, events: &[Value]) -> usize {
    let from = |i: usize| {
        let e = events.get(i.saturating_sub(1)).or(events.first());
        let text = |k: &str| e.and_then(|e| e[k].as_str()).unwrap_or("").to_string();
        (text("project"), text("session"))
    };
    if done.asked.is_empty() { 0 } else { pending::add(memory, &done.asked, from) }
}
