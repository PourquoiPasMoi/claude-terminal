//! Keeping a project's files the same on connected computers.
//!
//! A project marked "in sync" on one computer is marked on the others that
//! have it too (the newest choice wins, so turning it off also travels).
//! Then, every few seconds while two computers are connected, one of them
//! (the one with the smaller link identity, so they never both do it)
//! compares the two folders and settles each file:
//!
//! - changed or new on one side only: it is copied to the other;
//! - deleted on one side and untouched on the other: deleted there too;
//! - changed on both since they last agreed (work done on both while they
//!   were apart): the newer one wins.
//!
//! "Since they last agreed" is remembered per pair of computers, which is
//! what tells a deleted file from a new one and a real conflict from an
//! ordinary edit. Nothing is ever lost: a file about to be replaced or
//! deleted is first moved to a backup folder next to the project, and if
//! that cannot be done the file is left alone.
//!
//! Only the working files travel. Packages and build output do not (see
//! `netsync::tree`), and neither does the `.git` folder: its files only make
//! sense together, and copying them one by one between two computers that
//! both committed would lose commits. Git stays in step the way git does it,
//! with push and fetch.
//!
//! A file that is missing from a computer's list is only ever treated as
//! deleted when that computer confirms it is really gone: a file it merely
//! leaves out (ignored there, unreadable, too many files) is left alone.
//!
//! Each round starts with one small request per computer for a summary of
//! every synced project (a fingerprint of its files and conversations, when
//! it last changed, when it last matched the others). The summary is what
//! tells a quiet pair from a busy one without listing anything, and what the
//! interface shows: who has the project, who worked on it last, who is behind.
//! With the setting "only when I click SYNC", the background rounds stop at
//! the summaries and the SYNC button of a project does the rest.

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, State};

use crate::link::{Link, Reply};
use crate::netsync::{enc, folder_name, paired, safe, stays_inside, travels, tree_checked, NetSync};

/// File systems keep times differently: this much apart is the same time.
const SLACK_MS: u64 = 2000;
/// More deletions than this at once (and more than a third of the project)
/// wait for the owner: a folder that vanished must not empty the other computer.
const MANY_DELETIONS: usize = 25;
const BACKUPS: &str = ".claude-terminal-backups";
const BACKUP_DAYS: u64 = 14;
/// A listing this young is good enough to answer a summary or a fingerprint with.
const SERVED_FRESH: Duration = Duration::from_secs(4);
const PUSH_TIMEOUT: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Copy, PartialEq, Debug, Serialize, Deserialize)]
struct Stat {
    size: u64,
    modified: u64,
}

fn same(a: Stat, b: Stat) -> bool {
    a.size == b.size && a.modified.abs_diff(b.modified) <= SLACK_MS
}

/// A file as both computers had it when they last agreed on it.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Base {
    l: Stat,
    r: Stat,
}

type Files = HashMap<String, Stat>;

/// A project's choice: in sync or not, and when that was decided.
#[derive(Clone, Serialize, Deserialize)]
struct Flag {
    key: String,
    path: String,
    on: bool,
    changed: u64,
}

/// What the last rounds did for a project, for the interface.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// When it was last found (or made) the same as another computer.
    at: u64,
    /// The computers it is in step with.
    with: Vec<String>,
    /// Files brought here, sent there and removed, since the app started.
    pulled: usize,
    pushed: usize,
    removed: usize,
    /// Files changed on both computers, where the newer one won.
    conflicts: Vec<String>,
    /// Something the owner should know (a problem, or deletions waiting).
    note: String,
    /// Deletions wait for APPLY.
    held: bool,
    /// How many files are waiting to be deleted (0 when none, or when not known).
    waiting: usize,
    /// This computer's name, and when a file of the project last changed here.
    computer: String,
    changed: u64,
    /// A sync of this project is running now.
    syncing: bool,
    /// Background rounds only look; the SYNC button does the work.
    manual: bool,
    /// How this project stands with each computer connected to this one.
    peers: Vec<PeerState>,
}

/// How a project stands with one other computer.
#[derive(Clone, Default, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PeerState {
    id: String,
    name: String,
    /// Reachable now.
    online: bool,
    /// It has this project marked to be kept in sync.
    has: bool,
    /// It runs a version that does not send summaries (nothing below is known).
    older: bool,
    /// It only syncs when its owner presses SYNC.
    manual: bool,
    /// When a file of the project last changed there, as last heard.
    changed: u64,
    /// When the two were last found the same; 0 = never.
    last_sync: u64,
    /// The files and the conversations are the same here and there.
    same: bool,
    /// "": nothing to do. "me": this computer is behind. "them": it is behind.
    /// "either": both changed (or one deleted something): SYNC settles it.
    behind: String,
    /// When it was last heard from (milliseconds).
    heard: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSync {
    path: String,
    key: String,
    status: Status,
}

#[derive(Default)]
struct Store {
    dir: PathBuf,
    flags: Vec<Flag>,
    status: HashMap<String, Status>,
    /// Project folders listed in the app, to match a choice made elsewhere.
    folders: Vec<String>,
    /// Projects whose waiting deletions the owner approved.
    allowed: HashSet<String>,
    /// What each pair looked like after a clean round: nothing to do while it stays so.
    settled: HashMap<String, (String, String)>,
    /// Choices already passed on, as "peer key changed".
    told: HashSet<String>,
    /// Pairs whose deletions wait for the owner.
    held: HashSet<String>,
    /// Files a pair could not agree on this session (refused on one side,
    /// or failing): left alone instead of being tried every round.
    skip: HashMap<String, HashSet<String>>,
    /// This computer's name and link id, as of the last round.
    me: (String, String),
    /// What each computer last said about each project, "key|peer id".
    seen: HashMap<String, Seen>,
    /// Projects being synced right now.
    syncing: HashSet<String>,
    /// What was last announced under a tag, and when (so it is said once, not every round).
    announced: HashMap<String, (String, u64)>,
    /// How a pair stood at the last round, and since when it has stood so: "key|peer id".
    states: HashMap<String, (String, u64)>,
    /// Files moved by background rounds since the last "sync finished" entry, per project.
    quiet_moved: HashMap<String, (usize, usize, usize, u64)>,
    /// A computer that said no (it syncs only on request, or lacks the project):
    /// not asked again until then, as "key|peer id" -> (when, how many times, what to say).
    backoff: Backoff,
}

/// What another computer last said about a project, kept across restarts.
#[derive(Clone, Default, Serialize, Deserialize, Debug)]
struct Seen {
    name: String,
    #[serde(default)]
    has: bool,
    #[serde(default)]
    changed: u64,
    #[serde(default)]
    chats_changed: u64,
    #[serde(default)]
    last_sync: u64,
    #[serde(default)]
    heard: u64,
    /// What each side looked like when the two were last found the same.
    #[serde(default)]
    agreed: Option<Agreed>,
}

/// What this computer and another looked like (their fingerprints) when they
/// last matched. "Who is behind" compares what each looks like now with
/// this, so it does not depend on the two computers' clocks agreeing.
#[derive(Clone, Default, Serialize, Deserialize, Debug, PartialEq)]
struct Agreed {
    mine: String,
    theirs: String,
    /// The conversations' fingerprints (empty: not known).
    #[serde(default)]
    mine_chats: String,
    #[serde(default)]
    theirs_chats: String,
}

static MANUAL: AtomicBool = AtomicBool::new(false);

/// Whether this computer syncs only when its owner presses SYNC.
pub(crate) fn manual() -> bool {
    MANUAL.load(Ordering::Relaxed)
}

/// "Automatic" or "only when I click SYNC" (Settings > Network).
#[tauri::command]
pub fn filesync_configure(manual: bool) {
    MANUAL.store(manual, Ordering::Relaxed);
    with_store(|s| {
        write_mode(&s.dir, manual);
        for status in s.status.values_mut() {
            status.manual = manual;
        }
    });
}

const MODE_FILE: &str = "sync-mode.json";

/// The mode kept from the last run, so a computer in manual mode is already
/// so when the link starts answering, before the interface has loaded.
fn read_mode(dir: &Path) -> Option<bool> {
    let v: Value = serde_json::from_slice(&fs::read(dir.join(MODE_FILE)).ok()?).ok()?;
    v["manual"].as_bool()
}

fn write_mode(dir: &Path, manual: bool) {
    if read_mode(dir) == Some(manual) {
        return;
    }
    let _ = fs::create_dir_all(dir);
    let _ = fs::write(dir.join(MODE_FILE), json!({ "manual": manual }).to_string());
}

static STORE: Mutex<Option<Store>> = Mutex::new(None);
/// One round at a time: a background round, or the SYNC button of a project.
static ROUND: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn with_store<T>(f: impl FnOnce(&mut Store) -> T) -> Option<T> {
    STORE.lock().unwrap_or_else(|e| e.into_inner()).as_mut().map(f)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Load the choices. `dir`: the app's data folder.
pub(crate) fn init(dir: PathBuf) {
    let flags = fs::read(dir.join("sync-projects.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    let seen = fs::read(dir.join("sync-seen.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    if let Some(manual) = read_mode(&dir) {
        MANUAL.store(manual, Ordering::Relaxed);
    }
    *STORE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Store { dir, flags, seen, ..Default::default() });
}

fn save_seen(store: &Store) {
    if let Ok(bytes) = serde_json::to_vec(&store.seen) {
        let _ = fs::create_dir_all(&store.dir);
        let _ = fs::write(store.dir.join("sync-seen.json"), bytes);
    }
}

fn save(store: &Store) {
    if let Ok(bytes) = serde_json::to_vec_pretty(&store.flags) {
        let _ = fs::create_dir_all(&store.dir);
        let _ = fs::write(store.dir.join("sync-projects.json"), bytes);
    }
}

/// The folder of a project kept in sync here, by its match key.
pub(crate) fn root_for(key: &str) -> Option<PathBuf> {
    with_store(|s| s.flags.iter().find(|f| f.key == key && f.on).map(|f| PathBuf::from(&f.path))).flatten().filter(|p| p.is_dir())
}

/// The project folders kept in sync on this computer.
pub(crate) fn synced_paths() -> Vec<String> {
    with_store(|s| s.flags.iter().filter(|f| f.on).map(|f| f.path.clone()).collect()).unwrap_or_default()
}

pub(crate) fn set_folders(folders: &[String]) {
    with_store(|s| s.folders = folders.to_vec());
}

// ---- comparing two folders -------------------------------------------------------------

#[derive(Default, Debug, PartialEq)]
struct Plan {
    pull: Vec<String>,
    push: Vec<String>,
    del_local: Vec<String>,
    del_remote: Vec<String>,
    /// Same size, different time: compare the contents before deciding.
    check: Vec<String>,
    conflicts: Vec<String>,
}

/// Decide what to do with every file. `alike`: files whose contents were
/// compared and are the same; `unlike`: compared and different.
fn plan(local: &Files, remote: &Files, base: &HashMap<String, Base>, alike: &HashSet<String>, unlike: &HashSet<String>) -> Plan {
    let mut out = Plan::default();
    let mut names: Vec<&String> = local.keys().chain(remote.keys()).collect::<HashSet<_>>().into_iter().collect();
    names.sort();
    for rel in names {
        let known = base.get(rel);
        match (local.get(rel), remote.get(rel)) {
            (Some(&l), Some(&r)) => {
                if same(l, r) || alike.contains(rel) {
                    continue;
                }
                let here = known.map(|b| !same(b.l, l)).unwrap_or(true);
                let there = known.map(|b| !same(b.r, r)).unwrap_or(true);
                match (here, there) {
                    (false, false) => {}
                    (true, false) => out.push.push(rel.clone()),
                    (false, true) => out.pull.push(rel.clone()),
                    (true, true) => {
                        if l.size == r.size && !unlike.contains(rel) {
                            out.check.push(rel.clone());
                            continue;
                        }
                        // Changed on both, or never compared before: the newer one wins.
                        if known.is_some() {
                            out.conflicts.push(rel.clone());
                        }
                        if l.modified >= r.modified {
                            out.push.push(rel.clone());
                        } else {
                            out.pull.push(rel.clone());
                        }
                    }
                }
            }
            // Gone over there. Untouched here: it was deleted, so it goes
            // here too. Changed here since: the work is kept and sent back.
            (Some(&l), None) => match known {
                Some(b) if same(b.l, l) => out.del_local.push(rel.clone()),
                _ => out.push.push(rel.clone()),
            },
            (None, Some(&r)) => match known {
                Some(b) if same(b.r, r) => out.del_remote.push(rel.clone()),
                _ => out.pull.push(rel.clone()),
            },
            (None, None) => {}
        }
    }
    out
}

/// What both computers agree on now, to compare against next time.
fn agreed(local: &Files, remote: &Files, old: &HashMap<String, Base>, alike: &HashSet<String>, keep: &HashSet<String>) -> HashMap<String, Base> {
    let mut out = HashMap::new();
    for (rel, &l) in local {
        let Some(&r) = remote.get(rel) else { continue };
        let unchanged = old.get(rel).map(|b| same(b.l, l) && same(b.r, r)).unwrap_or(false);
        if same(l, r) || alike.contains(rel) || unchanged {
            out.insert(rel.clone(), Base { l, r });
        }
    }
    // Deletions that are waiting stay remembered, so they stay deletions.
    for rel in keep {
        if let Some(b) = old.get(rel) {
            out.entry(rel.clone()).or_insert(*b);
        }
    }
    out
}

/// Too many of the project's files would be deleted at once.
fn too_many(deletions: &[String], known: usize) -> bool {
    deletions.len() > MANY_DELETIONS && deletions.len() * 3 > known
}

/// Names that differ only in upper and lower case. Some disks treat them
/// as one file and some as two, so they cannot be kept the same: they are
/// left alone on both computers.
fn case_twins(local: &Files, remote: &Files) -> HashSet<String> {
    let mut spellings: HashMap<String, HashSet<&String>> = HashMap::new();
    for rel in local.keys().chain(remote.keys()) {
        spellings.entry(rel.to_lowercase()).or_default().insert(rel);
    }
    spellings.into_values().filter(|set| set.len() > 1).flatten().cloned().collect()
}

// ---- this computer's side ----------------------------------------------------------------

/// Whether a file may be read, written or deleted by sync: a plain path
/// inside the project, and nothing of git's own (any `.git` folder, at any
/// depth and in any case: its settings and hooks can name programs to run).
fn syncable(rel: &str) -> bool {
    rel.split('/').all(|part| safe(part) && !part.eq_ignore_ascii_case(".git"))
}

/// The project's files that travel, or why the list could not be made whole.
fn manifest(root: &Path) -> Result<Files, String> {
    Ok(tree_checked(root)?.into_iter().filter(|(rel, ..)| syncable(rel)).map(|(rel, size, modified)| (rel, Stat { size, modified })).collect())
}

static MANIFESTS: Mutex<Option<HashMap<PathBuf, (Instant, Files)>>> = Mutex::new(None);

/// The same, when it was made less than `max_age` ago: a summary asked for by
/// one computer and a round started by this one need only one walk of the folder.
fn manifest_cached(root: &Path, max_age: Duration) -> Result<Files, String> {
    if let Some((at, files)) = MANIFESTS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|c| c.get(root)) {
        if at.elapsed() < max_age {
            return Ok(files.clone());
        }
    }
    let files = manifest(root)?;
    remember_manifest(root, &files);
    Ok(files)
}

/// The folder changed under the listing: it is made again next time.
fn forget_manifest(root: &Path) {
    if let Some(cache) = MANIFESTS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        cache.remove(root);
    }
}

/// A listing just made, for `manifest_cached` to hand out for a few seconds.
fn remember_manifest(root: &Path, files: &Files) {
    let mut cache = MANIFESTS.lock().unwrap_or_else(|e| e.into_inner());
    let cache = cache.get_or_insert_with(HashMap::new);
    cache.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(16));
    cache.insert(root.to_path_buf(), (Instant::now(), files.clone()));
}

/// When a file of the project last changed (the newest time among its files).
fn newest(files: &Files) -> u64 {
    files.values().map(|s| s.modified).max().unwrap_or(0)
}

/// Really gone from this computer (and not just left out of its list).
fn gone(root: &Path, rel: &str) -> bool {
    matches!(fs::symlink_metadata(root.join(rel)), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

/// A short fingerprint of a folder's state: the same while nothing changes.
fn digest(files: &Files) -> String {
    let mut names: Vec<&String> = files.keys().collect();
    names.sort();
    let mut h = blake3::Hasher::new();
    for rel in names {
        let s = files[rel];
        h.update(rel.as_bytes());
        h.update(&[0]);
        h.update(&s.size.to_be_bytes());
        // Whole seconds: finer differences in how times are kept don't count.
        h.update(&(s.modified / 1000).to_be_bytes());
    }
    h.finalize().to_hex().to_string()
}

fn file_hash(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let mut h = blake3::Hasher::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        match file.read(&mut buf).ok()? {
            0 => break,
            n => h.update(&buf[..n]),
        };
    }
    Some(h.finalize().to_hex().to_string())
}

fn hashes(root: &Path, rels: &[String]) -> HashMap<String, String> {
    rels.iter().filter(|rel| syncable(rel) && stays_inside(root, rel)).filter_map(|rel| Some((rel.clone(), file_hash(&root.join(rel))?))).collect()
}

/// "2026-11-30 16.24.05" from a time, for backup folder names.
fn stamp(ms: u64) -> String {
    let secs = ms / 1000;
    let (days, rest) = (secs / 86_400, secs % 86_400);
    // Civil date from days since 1970 (Howard Hinnant's algorithm).
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02} {:02}.{:02}.{:02}", rest / 3600, rest % 3600 / 60, rest % 60)
}

/// Where a project's replaced and deleted files are kept: next to it, on
/// the same drive, so moving a file there is instant.
fn backups_root(root: &Path) -> PathBuf {
    let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "project".into());
    root.parent().unwrap_or(root).join(BACKUPS).join(name)
}

/// The backup folder for what one round replaces (made when first used).
pub(crate) fn backup_dir(root: &Path) -> PathBuf {
    backups_root(root).join(stamp(now_ms()))
}

fn prune_backups(root: &Path) {
    let limit = Duration::from_secs(BACKUP_DAYS * 86_400);
    for entry in fs::read_dir(backups_root(root)).into_iter().flatten().flatten() {
        let old = entry.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).map(|age| age > limit).unwrap_or(false);
        if old {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

/// Move a file out of the project into the backup folder. False when the
/// file is still there and no copy of it could be kept: then it must not be
/// replaced or deleted.
pub(crate) fn set_aside(root: &Path, rel: &str, backup: &Path) -> bool {
    let from = root.join(rel);
    if !from.is_file() {
        return true;
    }
    // A project that is a whole drive has no "next to it" for the backups.
    if root.parent().is_none() || backup.starts_with(root) {
        return false;
    }
    let to = backup.join(rel);
    if let Some(dir) = to.parent() {
        if fs::create_dir_all(dir).is_err() {
            return false;
        }
    }
    fs::rename(&from, &to).is_ok() || fs::copy(&from, &to).is_ok()
}

/// Delete files of a project, keeping a copy of each; folders left empty
/// go too. A file that cannot be backed up stays.
fn remove_files(root: &Path, rels: &[String], backup: &Path) -> usize {
    let mut removed = 0;
    for rel in rels {
        if !syncable(rel) || !stays_inside(root, rel) {
            continue;
        }
        let path = root.join(rel);
        if !set_aside(root, rel, backup) {
            continue;
        }
        if !path.exists() || fs::remove_file(&path).is_ok() {
            removed += 1;
        }
        let mut dir = path.parent();
        while let Some(d) = dir.filter(|d| *d != root && d.starts_with(root)) {
            if fs::remove_dir(d).is_err() {
                break;
            }
            dir = d.parent();
        }
    }
    removed
}

/// Requests from a connected computer about synced projects.
pub(crate) fn handle(changed_here: &dyn Fn(), route: &str, q: &HashMap<String, String>, body: &[u8]) -> Reply {
    let key = q.get("folder").cloned().unwrap_or_default();
    if route == "/sync/flag" {
        let on = q.get("on").map(|v| v == "1").unwrap_or(false);
        let changed: u64 = q.get("changed").and_then(|c| c.parse().ok()).unwrap_or(0);
        // A time from the future would win every later choice: cap it.
        let changed = changed.min(now_ms() + 60_000);
        let (have, applied) = with_store(|s| {
            let at = s.flags.iter().position(|f| f.key == key);
            let applied = match at {
                Some(i) if s.flags[i].changed >= changed => return (true, false),
                Some(i) => {
                    s.flags[i].on = on;
                    s.flags[i].changed = changed;
                    true
                }
                None => {
                    // Two folders here with the same name: which one is meant
                    // is not for another computer to guess.
                    let named: Vec<String> = s.folders.iter().filter(|p| folder_name(p) == key).cloned().collect();
                    match named.as_slice() {
                        [path] if on => s.flags.push(Flag { key: key.clone(), path: path.clone(), on, changed }),
                        [_] => return (true, false),
                        _ => return (false, false),
                    }
                    true
                }
            };
            // A new choice starts from a fresh comparison, in which nothing is deleted.
            forget_state(s, &key);
            save(s);
            (true, applied)
        })
        .unwrap_or((false, false));
        if applied {
            changed_here();
        }
        return Reply::ok(json!({ "have": have }).to_string().into_bytes());
    }
    let Some(root) = root_for(&key) else {
        return Reply::new(409, b"not in sync here");
    };
    // Being copied here right now: only partly there, so not to be compared.
    if crate::bundle::copying(&root.to_string_lossy()) {
        return Reply::new(423, b"being copied");
    }
    // An older computer in charge of the pair asks the digest first, without
    // `go`: "later" is a quiet answer for it, where a refusal would be an error on its screen.
    if route == "/sync/digest" && manual() && q.get("go").map(String::as_str) != Some("1") {
        return Reply::new(423, b"this computer only syncs when its owner presses SYNC");
    }
    let rels = || serde_json::from_slice::<Vec<String>>(body).unwrap_or_default();
    match route {
        "/sync/digest" => match manifest_cached(&root, SERVED_FRESH) {
            Ok(files) => Reply::new(200, digest(&files)),
            Err(why) => Reply::new(500, why),
        },
        "/sync/list" => match manifest(&root) {
            Ok(files) => Reply::ok(serde_json::to_vec(&files).unwrap_or_default()),
            Err(why) => Reply::new(500, why),
        },
        "/sync/hash" => Reply::ok(serde_json::to_vec(&hashes(&root, &rels())).unwrap_or_default()),
        // Which of these files are really gone here (not just left out of the list).
        "/sync/gone" => Reply::ok(serde_json::to_vec(&rels().into_iter().filter(|rel| syncable(rel) && gone(&root, rel)).collect::<Vec<_>>()).unwrap_or_default()),
        "/sync/delete" => {
            let removed = remove_files(&root, &rels(), &backup_dir(&root));
            forget_manifest(&root);
            note(&key, |s| s.removed += removed);
            changed_here();
            Reply::new(200, removed.to_string())
        }
        _ => Reply::new(404, b""),
    }
}

// ---- summaries --------------------------------------------------------------------------

/// A project's summary, as a computer tells it to the others.
#[derive(Clone, Default, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Summary {
    key: String,
    #[serde(default)]
    files: usize,
    /// Fingerprint of the files; empty when they could not be listed.
    #[serde(default)]
    digest: String,
    /// When a file of the project last changed here.
    #[serde(default)]
    changed: u64,
    /// Fingerprint of the conversations, and when the newest one changed.
    #[serde(default)]
    chats: String,
    #[serde(default)]
    chats_changed: u64,
    #[serde(default)]
    chat_bytes: u64,
    /// The computers this one has matched, when, and what both looked like then.
    #[serde(default)]
    matched: Vec<Matched>,
}

#[derive(Clone, Default, Serialize, Deserialize, Debug, PartialEq)]
struct Matched {
    id: String,
    name: String,
    at: u64,
    mine: String,
    theirs: String,
}

/// What "/sync/summaries" answers: one summary per synced project.
#[derive(Default, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct Summaries {
    v: u32,
    computer: String,
    #[serde(default)]
    os: String,
    #[serde(default)]
    manual: bool,
    /// What this computer can do beyond the first version ("z": unpack packed bodies).
    #[serde(default)]
    caps: Vec<String>,
    #[serde(default)]
    projects: Vec<Summary>,
}

fn matched_for(store: &Store, key: &str) -> Vec<Matched> {
    let prefix = format!("{key}|");
    store
        .seen
        .iter()
        .filter_map(|(pair, seen)| Some((pair.strip_prefix(&prefix)?, seen)))
        .filter(|(_, seen)| seen.last_sync > 0)
        .map(|(id, seen)| {
            let (mine, theirs) = store.settled.get(&format!("{key}|{id}")).cloned().unwrap_or_default();
            Matched { id: id.to_string(), name: seen.name.clone(), at: seen.last_sync, mine, theirs }
        })
        .collect()
}

fn summary_of(key: &str, root: &Path, dirs: &HashMap<String, String>) -> Summary {
    let (chats, chats_changed, chat_bytes) = crate::chatsync::info(dirs, key);
    let matched = with_store(|s| matched_for(s, key)).unwrap_or_default();
    match manifest_cached(root, SERVED_FRESH) {
        Ok(files) => Summary { key: key.into(), files: files.len(), digest: digest(&files), changed: newest(&files), chats, chats_changed, chat_bytes, matched },
        Err(_) => Summary { key: key.into(), chats, chats_changed, chat_bytes, matched, ..Default::default() },
    }
}

/// "/sync/summaries": how every project kept in sync here stands, in a few
/// hundred bytes, so that a quiet round costs one small request.
pub(crate) fn summaries(name: &str, shared: &HashMap<String, String>) -> Reply {
    let dirs = crate::netsync::local_dirs(shared);
    let projects = with_store(|s| s.flags.iter().filter(|f| f.on).map(|f| (f.key.clone(), PathBuf::from(&f.path))).collect::<Vec<_>>()).unwrap_or_default();
    let projects = projects.into_iter().filter(|(_, root)| root.is_dir()).map(|(key, root)| summary_of(&key, &root, &dirs)).collect();
    let out = Summaries { v: 1, computer: name.to_string(), os: crate::netsync::os_name().to_string(), manual: manual(), caps: vec!["z".into()], projects };
    Reply::ok(serde_json::to_vec(&out).unwrap_or_default())
}

/// Who is behind, from when each computer last changed the project and when
/// the two last matched.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Behind {
    Nobody,
    /// This computer lacks the other's work.
    Me,
    /// The other computer lacks this one's work.
    Them,
    /// Both changed since they matched, or one deleted something.
    Either,
}

impl Behind {
    fn word(self) -> &'static str {
        match self {
            Behind::Nobody => "",
            Behind::Me => "me",
            Behind::Them => "them",
            Behind::Either => "either",
        }
    }
}

/// Whether a fingerprint is known on both sides and has changed.
fn drifted(now: &str, then: &str) -> bool {
    !now.is_empty() && !then.is_empty() && now != then
}

/// Who is behind. Compares what each computer looks like now with what both
/// looked like when they last matched (`agreed`): the one whose fingerprint
/// moved has changed, whatever either clock says. Only a pair that never
/// matched (or was never recorded) falls back to who worked last by time.
fn behind(same: bool, agreed: Option<&Agreed>, mine: &Summary, theirs: &Summary) -> Behind {
    if same {
        return Behind::Nobody;
    }
    let (here, there) = match agreed {
        Some(a) => (drifted(&mine.digest, &a.mine) || drifted(&mine.chats, &a.mine_chats), drifted(&theirs.digest, &a.theirs) || drifted(&theirs.chats, &a.theirs_chats)),
        None => {
            let (m, t) = if mine.digest != theirs.digest { (mine.changed, theirs.changed) } else { (mine.chats_changed, theirs.chats_changed) };
            (m > t, t > m)
        }
    };
    match (here, there) {
        (true, false) => Behind::Them,
        (false, true) => Behind::Me,
        _ => Behind::Either,
    }
}

/// What the two looked like when they last matched: this computer's own
/// record, else what the other one recorded (seen from its side).
fn agreed_of(seen: Option<&Seen>, theirs: &Summary, me_id: &str) -> Option<Agreed> {
    if let Some(a) = seen.and_then(|s| s.agreed.clone()) {
        return Some(a);
    }
    theirs.matched.iter().find(|m| m.id == me_id && !m.mine.is_empty() && !m.theirs.is_empty()).map(|m| Agreed { mine: m.theirs.clone(), theirs: m.mine.clone(), ..Default::default() })
}

/// Whether a pair counts as in sync: its fingerprints say so, or a round
/// just now settled it (`after_round`) and left its record (`settled`). A
/// record left by an earlier round is not enough.
fn is_same(matched: bool, after_round: bool, settled: bool) -> bool {
    matched || (after_round && settled)
}

/// Whether the two computers match: equal fingerprints, or the one in charge
/// of the pair said they matched with exactly these fingerprints (they can
/// differ in file times alone, which the comparison does not count).
fn matches(mine: &Summary, theirs: &Summary, me_id: &str, settled_here: Option<&(String, String)>) -> bool {
    if mine.chats != theirs.chats {
        return false;
    }
    if !mine.digest.is_empty() && mine.digest == theirs.digest {
        return true;
    }
    if let Some((here, there)) = settled_here {
        return *here == mine.digest && *there == theirs.digest;
    }
    theirs.matched.iter().any(|m| m.id == me_id && m.mine == theirs.digest && m.theirs == mine.digest && !m.mine.is_empty())
}

#[allow(clippy::too_many_arguments)]
fn peer_state(id: &str, name: &str, online: bool, theirs: Option<&Summary>, mine: &Summary, same: bool, since: u64, agreed: Option<&Agreed>, their_manual: bool, heard: u64) -> PeerState {
    let Some(theirs) = theirs else {
        return PeerState { id: id.into(), name: name.into(), online, last_sync: since, heard, ..Default::default() };
    };
    let direction = behind(same, agreed, mine, theirs);
    PeerState {
        id: id.into(),
        name: name.into(),
        online,
        has: true,
        older: false,
        manual: their_manual,
        changed: theirs.changed,
        last_sync: since,
        same,
        behind: direction.word().into(),
        heard,
    }
}

/// Stopping forgets what the computers agreed on: starting again later
/// starts from a fresh comparison (in which nothing is deleted).
fn forget_state(s: &mut Store, key: &str) {
    s.status.remove(key);
    s.allowed.remove(key);
    let mine = format!("{key}|");
    s.settled.retain(|pair, _| !pair.starts_with(&mine));
    s.held.retain(|pair| !pair.starts_with(&mine));
    s.skip.retain(|pair, _| !pair.starts_with(&mine));
    s.backoff.retain(|pair, _| !pair.starts_with(&mine));
    let prefix = format!("{key}-");
    for entry in fs::read_dir(s.dir.join("sync-state")).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with(&prefix) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// "/sync/fetch": the other computer has newer files of a synced project
/// and asks this one to come and get them.
pub(crate) async fn serve_fetch(link: &Arc<Link>, peer: &str, path: &str, body: &[u8]) -> Reply {
    let q = crate::netsync::query(path);
    let key = q.get("folder").cloned().unwrap_or_default();
    if manual() && q.get("go").map(String::as_str) != Some("1") {
        return Reply::new(403, b"this computer only syncs when its owner presses SYNC");
    }
    let Some(root) = root_for(&key) else {
        return Reply::new(409, b"not in sync here");
    };
    // Nothing is written where this computer keeps things of its own
    // (packages, build output, what it ignores): those are said back.
    let (wanted, refused): (Vec<String>, Vec<String>) =
        serde_json::from_slice::<Vec<String>>(body).unwrap_or_default().into_iter().partition(|rel| syncable(rel) && travels(&root, rel) && stays_inside(&root, rel));
    // The project's key on the computer that asks (the same as here, in practice).
    let source = format!("/bundle?folder={}", enc(q.get("from").unwrap_or(&key)));
    if wanted.is_empty() {
        return Reply::ok(json!({ "copied": 0, "errors": [], "refused": refused }).to_string().into_bytes());
    }
    match crate::bundle::fetch_files(link, peer, &source, &root, wanted, Some(backup_dir(&root)), None, |_, _, _| {}).await {
        Ok(done) => {
            forget_manifest(&root);
            note(&key, |s| s.pulled += done.copied);
            link.emit("filesync-changed", Value::Null);
            Reply::ok(json!({ "copied": done.copied, "errors": done.errors, "refused": refused, "bytes": done.bytes }).to_string().into_bytes())
        }
        Err(e) => Reply::new(500, e),
    }
}

fn note(key: &str, change: impl FnOnce(&mut Status)) {
    with_store(|s| change(s.status.entry(key.to_string()).or_default()));
}

/// For the cost measurement test: the size of the summaries answer for one project.
#[cfg(test)]
pub(crate) fn measure_summary(root: &Path, dirs: &HashMap<String, String>) -> usize {
    let all = Summaries { v: 1, computer: "Work PC".into(), os: "Windows".into(), caps: vec!["z".into()], projects: vec![summary_of("project", root, dirs)], ..Default::default() };
    serde_json::to_vec(&all).map(|b| b.len()).unwrap_or(0)
}

/// For the cost measurement test: file count, list size, the list, digest size.
#[cfg(test)]
pub(crate) fn measure_list(root: &Path) -> (usize, usize, Vec<u8>, usize) {
    let files = manifest(root).unwrap_or_default();
    let json = serde_json::to_vec(&files).unwrap_or_default();
    (files.len(), json.len(), json, digest(&files).len())
}

// ---- a round -----------------------------------------------------------------------------

fn base_file(dir: &Path, key: &str, peer: &str) -> PathBuf {
    let peer: String = peer.chars().filter(|c| c.is_ascii_alphanumeric()).take(16).collect();
    dir.join("sync-state").join(format!("{key}-{peer}.json"))
}

fn load_base(file: &Path) -> HashMap<String, Base> {
    fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save_base(file: &Path, base: &HashMap<String, Base>) {
    if let (Some(dir), Ok(bytes)) = (file.parent(), serde_json::to_vec(base)) {
        let _ = fs::create_dir_all(dir);
        let _ = fs::write(file, bytes);
    }
}

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Round {
    pulled: usize,
    pushed: usize,
    removed: usize,
    conflicts: Vec<String>,
    held: bool,
    /// How many deletions wait for the owner (when `held`).
    #[serde(default)]
    waiting: usize,
    problems: Vec<String>,
    /// Bytes written here by the files brought over, and bytes the other
    /// computer wrote for the files sent (0 when an older one does not say).
    #[serde(default)]
    bytes_in: u64,
    #[serde(default)]
    bytes_out: u64,
}

/// What a computer's "no" means.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Refused {
    /// It syncs only when its owner presses SYNC there.
    Asked,
    /// It does not have this project marked.
    NoProject,
    /// It is copying the project right now.
    Copying,
}

/// The status in a "X answered 403" error (from `Link`), if it is one.
fn status_of(error: &str) -> Option<u16> {
    let (_, code) = error.trim_end().rsplit_once(" answered ")?;
    code.parse().ok()
}

fn refused(error: &str) -> Option<Refused> {
    match status_of(error)? {
        403 => Some(Refused::Asked),
        409 | 412 => Some(Refused::NoProject),
        423 => Some(Refused::Copying),
        _ => None,
    }
}

/// How long to leave a computer alone after its `level`-th "no" in a row.
fn backoff_ms(level: u32) -> u64 {
    (30_000u64 << level.min(5)).min(10 * 60_000)
}

/// Plain words for a failed round with one computer. A "no" starts a pause
/// before the next try; "being copied" is not worth a word.
fn pair_failed(pair: &str, peer_name: &str, error: &str) -> String {
    let message = match refused(error) {
        Some(Refused::Copying) => return String::new(),
        Some(Refused::Asked) => format!("{peer_name} syncs only when its owner presses SYNC there."),
        Some(Refused::NoProject) => not_listed(peer_name),
        None => return error.to_string(),
    };
    with_store(|s| back_off(&mut s.backoff, pair, &message, now_ms()));
    message
}

type Backoff = HashMap<String, (u64, u32, String)>;

/// Note another "no" from a pair: the wait before asking again doubles each time.
fn back_off(map: &mut Backoff, pair: &str, message: &str, now: u64) {
    let level = map.get(pair).map(|b| b.1 + 1).unwrap_or(0);
    map.insert(pair.to_string(), (now + backoff_ms(level), level, message.to_string()));
}

/// What to say instead of asking again, while a computer's last "no" holds.
fn waiting(map: &Backoff, pair: &str, now: u64) -> Option<String> {
    map.get(pair).filter(|b| b.0 > now).map(|b| b.2.clone())
}

fn paused(pair: &str) -> Option<String> {
    with_store(|s| waiting(&s.backoff, pair, now_ms())).flatten()
}

fn unpause(pair: &str) {
    with_store(|s| s.backoff.remove(pair));
}

/// Make one project the same here and on one other computer.
async fn sync_pair(link: &Arc<Link>, dir: &Path, flag: &Flag, peer: &str, allowed: bool, there: Option<String>) -> Result<Option<Round>, String> {
    sync_pair_as(link, dir, flag, &flag.key, peer, allowed, there).await
}

/// `their_key`: the project's match key on the other computer (the same as here, outside tests).
/// `there`: its fingerprint, when its summary already said (else it is asked for).
async fn sync_pair_as(link: &Arc<Link>, dir: &Path, flag: &Flag, their_key: &str, peer: &str, allowed: bool, there: Option<String>) -> Result<Option<Round>, String> {
    let root = PathBuf::from(&flag.path);
    if !root.is_dir() {
        return Err(format!("{} is not there right now (a drive that is not plugged in?). Nothing was changed.", flag.path));
    }
    if root.parent().is_none() {
        return Err("A whole drive cannot be kept in sync: there is nowhere next to it for the backups.".into());
    }
    // Being copied here right now: wait until it is all there.
    if crate::bundle::copying(&flag.path) {
        return Ok(None);
    }
    let folder = enc(their_key);
    let scan = {
        let root = root.clone();
        move || manifest(&root)
    };
    let listed = |r: Result<Files, String>, whose: &str| r.map_err(|why| format!("The files {whose} could not all be listed ({why}). Nothing was changed."));
    // Nothing moved on either side since the last round: done already. (A
    // listing a few seconds old is good enough to tell; a busy round lists again.)
    let pair = format!("{}|{peer}", flag.key);
    let there = match there {
        Some(digest) => digest,
        None => match link.request(peer, &format!("/sync/digest?folder={folder}&go=1"), &[]).await {
            Ok(answer) => answer.text().await?,
            Err(e) if refused(&e) == Some(Refused::Copying) => return Ok(None),
            Err(e) => return Err(e),
        },
    };
    let quick = {
        let root = root.clone();
        tauri::async_runtime::spawn_blocking(move || manifest_cached(&root, Duration::from_secs(1))).await.map_err(|e| e.to_string())?
    };
    let here = digest(&listed(quick, "here")?);
    if with_store(|s| s.settled.get(&pair) == Some(&(here.clone(), there.clone()))).unwrap_or(false) {
        return Ok(None);
    }
    let mut local = listed(tauri::async_runtime::spawn_blocking(scan.clone()).await.map_err(|e| e.to_string())?, "here")?;
    // It may have started copying the project since its summary: later.
    let mut remote: Files = match link.request(peer, &format!("/sync/list?folder={folder}&go=1"), &[]).await {
        Ok(answer) => answer.json().await?,
        Err(e) if refused(&e) == Some(Refused::Copying) => return Ok(None),
        Err(e) => return Err(e),
    };
    let file = base_file(dir, &flag.key, peer);
    let base = load_base(&file);
    if (local.is_empty() || remote.is_empty()) && !base.is_empty() {
        let whose = if local.is_empty() { flag.path.clone() } else { "the project on the other computer".to_string() };
        return Err(format!("{whose} looks empty right now. Nothing was changed."));
    }
    // Left alone: names the two disks cannot both keep apart, and files
    // that one side refused or failed on earlier this session.
    let mut apart = case_twins(&local, &remote);
    apart.extend(with_store(|s| s.skip.get(&pair).cloned().unwrap_or_default()).unwrap_or_default());
    apart.extend(remote.keys().filter(|rel| !syncable(rel)).cloned());
    local.retain(|rel, _| !apart.contains(rel));
    remote.retain(|rel, _| !apart.contains(rel));

    // Same size but another time (a fresh checkout, a copy): compare contents.
    let (mut alike, mut unlike) = (HashSet::new(), HashSet::new());
    let first = plan(&local, &remote, &base, &alike, &unlike);
    if !first.check.is_empty() {
        let theirs: HashMap<String, String> = link.request(peer, &format!("/sync/hash?folder={folder}&go=1"), &serde_json::to_vec(&first.check).unwrap_or_default()).await?.json().await?;
        let (root, check) = (root.clone(), first.check.clone());
        let mine = tauri::async_runtime::spawn_blocking(move || hashes(&root, &check)).await.map_err(|e| e.to_string())?;
        for rel in first.check {
            if mine.get(&rel).is_some() && mine.get(&rel) == theirs.get(&rel) {
                alike.insert(rel);
            } else {
                unlike.insert(rel);
            }
        }
    }
    let mut todo = plan(&local, &remote, &base, &alike, &unlike);
    let mut round = Round { conflicts: todo.conflicts.clone(), ..Default::default() };
    let mut skipped: HashSet<String> = HashSet::new();

    // A file missing from a list is a deletion only if it is really gone
    // there. One that is merely left out (ignored, unreadable) is left alone.
    if !todo.del_local.is_empty() {
        let really: HashSet<String> = link.request(peer, &format!("/sync/gone?folder={folder}&go=1"), &serde_json::to_vec(&todo.del_local).unwrap_or_default()).await?.json().await?;
        let (gone_there, kept): (Vec<String>, Vec<String>) = todo.del_local.drain(..).partition(|rel| really.contains(rel));
        todo.del_local = gone_there;
        skipped.extend(kept);
    }
    if !todo.del_remote.is_empty() {
        let (gone_here, kept): (Vec<String>, Vec<String>) = todo.del_remote.drain(..).partition(|rel| gone(&root, rel));
        todo.del_remote = gone_here;
        skipped.extend(kept);
    }
    // Nothing is written where this computer keeps things of its own.
    let (pull, kept): (Vec<String>, Vec<String>) = todo.pull.drain(..).partition(|rel| travels(&root, rel) && stays_inside(&root, rel));
    todo.pull = pull;
    skipped.extend(kept);

    let mut waiting = HashSet::new();
    if !allowed && (too_many(&todo.del_local, base.len()) || too_many(&todo.del_remote, base.len())) {
        round.held = true;
        waiting.extend(todo.del_local.drain(..));
        waiting.extend(todo.del_remote.drain(..));
        round.waiting = waiting.len();
    }

    // "name: what went wrong" -> name
    let failed = |problems: &[String]| problems.iter().filter_map(|p| p.split(": ").next()).map(str::to_string).collect::<Vec<_>>();
    let backup = backup_dir(&root);
    if !todo.pull.is_empty() {
        let source = format!("/bundle?folder={folder}");
        let done = crate::bundle::fetch_files(link, peer, &source, &root, todo.pull.clone(), Some(backup.clone()), None, |_, _, _| {}).await?;
        round.pulled = done.copied;
        round.bytes_in = done.bytes;
        skipped.extend(failed(&done.errors));
        round.problems.extend(done.errors);
    }
    if !todo.push.is_empty() {
        let body = serde_json::to_vec(&todo.push).map_err(|e| e.to_string())?;
        let answer: Value = link.request_slow(peer, &format!("/sync/fetch?folder={folder}&from={}&go=1", enc(&flag.key)), &body, PUSH_TIMEOUT).await?.json().await?;
        round.pushed = answer["copied"].as_u64().unwrap_or(0) as usize;
        round.bytes_out = answer["bytes"].as_u64().unwrap_or(0);
        let texts = |key: &str| answer[key].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>();
        let problems = texts("errors");
        skipped.extend(failed(&problems));
        skipped.extend(texts("refused"));
        round.problems.extend(problems);
    }
    if !todo.del_local.is_empty() {
        let (root, rels, backup) = (root.clone(), todo.del_local.clone(), backup.clone());
        round.removed += tauri::async_runtime::spawn_blocking(move || remove_files(&root, &rels, &backup)).await.map_err(|e| e.to_string())?;
    }
    if !todo.del_remote.is_empty() {
        let body = serde_json::to_vec(&todo.del_remote).map_err(|e| e.to_string())?;
        let removed = link.request(peer, &format!("/sync/delete?folder={folder}&go=1"), &body).await?.text().await?;
        round.removed += removed.trim().parse::<usize>().unwrap_or(0);
    }

    // Remember what both sides agree on now.
    let mut local = listed(tauri::async_runtime::spawn_blocking(scan).await.map_err(|e| e.to_string())?, "here")?;
    let mut remote: Files = link.request(peer, &format!("/sync/list?folder={folder}&go=1"), &[]).await?.json().await?;
    let (here, there) = (digest(&local), digest(&remote));
    remember_manifest(&root, &local);
    apart.extend(skipped.iter().cloned());
    local.retain(|rel, _| !apart.contains(rel));
    remote.retain(|rel, _| !apart.contains(rel));
    let next = agreed(&local, &remote, &base, &alike, &waiting);
    // Nothing left to do (or only deletions that wait for the owner): no
    // need to list everything again until something changes.
    let rest = plan(&local, &remote, &next, &alike, &unlike);
    let quiet = rest.pull.is_empty() && rest.push.is_empty() && rest.check.is_empty() && (round.held || (rest.del_local.is_empty() && rest.del_remote.is_empty()));
    save_base(&file, &next);
    with_store(|s| {
        if quiet {
            s.settled.insert(pair.clone(), (here, there));
        } else {
            s.settled.remove(&pair);
        }
        if round.held {
            s.held.insert(pair.clone());
        } else {
            s.held.remove(&pair);
        }
        if !skipped.is_empty() {
            s.skip.entry(pair).or_default().extend(skipped);
        }
    });
    Ok(Some(round))
}

fn listing(store: &Store) -> Vec<ProjectSync> {
    store.flags.iter().filter(|f| f.on).map(|f| ProjectSync { path: f.path.clone(), key: f.key.clone(), status: store.status.get(&f.key).cloned().unwrap_or_default() }).collect()
}

/// The projects kept in sync on this computer, with how they stand.
#[tauri::command]
pub fn filesync_list() -> Vec<ProjectSync> {
    with_store(|s| listing(s)).unwrap_or_default()
}

/// Keep a project's files in sync with the connected computers, or stop.
#[tauri::command]
pub fn filesync_set(path: String, on: bool) -> Vec<ProjectSync> {
    with_store(|s| {
        let key = folder_name(&path);
        let changed = now_ms();
        match s.flags.iter_mut().find(|f| f.key == key) {
            Some(f) => {
                f.on = on;
                f.changed = changed;
                f.path = path;
            }
            None => s.flags.push(Flag { key: key.clone(), path, on, changed }),
        }
        // A new choice (or another folder) starts from a fresh comparison,
        // in which nothing is deleted.
        forget_state(s, &key);
        save(s);
        listing(s)
    })
    .unwrap_or_default()
}

/// Let a project's waiting deletions go ahead on the next round.
#[tauri::command]
pub fn filesync_allow(key: String) {
    with_store(|s| {
        s.allowed.insert(key.clone());
        s.settled.retain(|pair, _| !pair.starts_with(&format!("{key}|")));
        s.held.retain(|pair| !pair.starts_with(&format!("{key}|")));
    });
}

/// The owner has read about the files that were changed on both computers
/// (both versions were kept): the attention they asked for is over.
#[tauri::command]
pub fn filesync_dismiss(key: String) {
    note(&key, |s| s.conflicts.clear());
}

/// Where a project's replaced and deleted files are kept.
#[tauri::command]
pub fn filesync_backups(path: String) -> String {
    let dir = backups_root(Path::new(&path));
    let _ = fs::create_dir_all(&dir);
    dir.to_string_lossy().into_owned()
}

/// What a project's last background round did, for "sync finished" entries
/// that are not said every few seconds: counts add up and are said at most
/// every five minutes.
const QUIET_NOTICE_EVERY: u64 = 5 * 60_000;
/// A pair that stays behind this long in automatic mode is worth an entry.
const BEHIND_GRACE: u64 = 2 * 60_000;

fn project_name(path: &str) -> String {
    path.trim_end_matches(['\\', '/']).rsplit(['\\', '/']).next().unwrap_or(path).to_string()
}

/// True when `what` is not what was last announced under `tag`.
fn is_new(tag: &str, what: &str) -> bool {
    with_store(|s| match s.announced.get(tag) {
        Some((last, _)) if last == what => false,
        _ => {
            s.announced.insert(tag.to_string(), (what.to_string(), now_ms()));
            true
        }
    })
    .unwrap_or(false)
}

fn forget_tag(tag: &str) {
    with_store(|s| s.announced.remove(tag));
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{n} {}", if n == 1 { one } else { many })
}

pub(crate) fn size_text(n: u64) -> String {
    if n >= 1_000_000_000 {
        format!("{:.1} GB", n as f64 / 1e9)
    } else if n >= 1_000_000 {
        format!("{:.1} MB", n as f64 / 1e6)
    } else {
        format!("{} KB", (n / 1000).max(1))
    }
}

/// Keep what a round did in the project's status, and say what the owner
/// should know (conflicts kept, deletions waiting, files that failed).
/// Returns the problem to show, if any.
fn record_round(flag: &Flag, peer_name: &str, round: &Round, background: bool) -> String {
    note(&flag.key, |s| {
        s.pulled += round.pulled;
        s.pushed += round.pushed;
        s.removed += round.removed;
        for rel in &round.conflicts {
            if !s.conflicts.contains(rel) && s.conflicts.len() < 50 {
                s.conflicts.push(rel.clone());
            }
        }
        if round.held {
            s.waiting = round.waiting;
        }
    });
    let name = project_name(&flag.path);
    if !round.conflicts.is_empty() {
        let list = round.conflicts.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
        let more = if round.conflicts.len() > 5 { "…" } else { "" };
        crate::notices::say(
            "conflict",
            &format!("{name}: {} on both computers", plural(round.conflicts.len(), "file changed", "files changed")),
            &format!("{list}{more}. The newer version was kept; the other is in the backups next to the project."),
            &flag.path,
            "project",
            "",
        );
    }
    let hold_tag = format!("held:{}:{peer_name}", flag.key);
    let problem = if round.held {
        if is_new(&hold_tag, "held") {
            crate::notices::say("held", &format!("{name}: deletions are waiting"), &format!("Many files were deleted on one computer. Nothing was removed on {peer_name}: apply the deletions or turn sync off and on to bring the files back."), &flag.path, "apply", &hold_tag);
        }
        // The card of the project says it (with the count and the APPLY button).
        String::new()
    } else {
        forget_tag(&hold_tag);
        round.problems.first().map(|first| format!("{} file(s) could not be copied, for example {first}", round.problems.len())).unwrap_or_default()
    };
    let fail_tag = format!("fail:{}:{peer_name}", flag.key);
    if problem.is_empty() || round.held {
        forget_tag(&fail_tag);
    } else if is_new(&fail_tag, &problem) {
        crate::notices::say("failed", &format!("{name}: some files did not come over"), &problem, &flag.path, "project", &fail_tag);
    }
    if background {
        background_done(flag, round.pulled, round.pushed, round.removed);
    }
    problem
}

/// Add files moved by a background round, and say so now and then.
fn background_done(flag: &Flag, pulled: usize, pushed: usize, removed: usize) {
    if pulled + pushed + removed == 0 {
        return;
    }
    let due = with_store(|s| {
        let entry = s.quiet_moved.entry(flag.key.clone()).or_default();
        entry.0 += pulled;
        entry.1 += pushed;
        entry.2 += removed;
        let now = now_ms();
        if now.saturating_sub(entry.3) < QUIET_NOTICE_EVERY {
            return None;
        }
        let counts = (entry.0, entry.1, entry.2);
        *entry = (0, 0, 0, now);
        Some(counts)
    })
    .flatten();
    if let Some((pulled, pushed, removed)) = due {
        let parts: Vec<String> = [(pulled, "received"), (pushed, "sent"), (removed, "removed")].iter().filter(|(n, _)| *n > 0).map(|(n, what)| format!("{} {what}", plural(*n, "file", "files"))).collect();
        crate::notices::say("sync-done", &format!("{} synced", project_name(&flag.path)), &parts.join(", "), &flag.path, "project", &format!("done:{}", flag.key));
    }
}

/// Say it when a pair has been behind for a while (at once when sync is on request).
fn announce(flag: &Flag, state: &PeerState, now: u64) {
    let pair = format!("{}|{}", flag.key, state.id);
    let word = if state.online && state.has && !state.older { state.behind.clone() } else { String::new() };
    let (due, first) = with_store(|s| {
        let entry = s.states.entry(pair.clone()).or_insert_with(|| (String::new(), now));
        if entry.0 != word {
            *entry = (word.clone(), now);
        }
        (now.saturating_sub(entry.1) >= if manual() { 0 } else { BEHIND_GRACE }, entry.0.clone())
    })
    .unwrap_or((false, String::new()));
    let tag = format!("behind:{pair}");
    if first.is_empty() || !due {
        if first.is_empty() {
            forget_tag(&tag);
        }
        return;
    }
    if !is_new(&tag, &first) {
        return;
    }
    let (name, peer) = (project_name(&flag.path), &state.name);
    let (kind, title, body) = match first.as_str() {
        "me" => ("needs-sync", format!("{peer} has newer work on {name}"), format!("This computer is behind. Press SYNC on {name} to bring {peer}'s work here.")),
        "them" => ("needs-sync", format!("{peer} needs to sync {name}"), format!("This computer has newer work. Press SYNC on {name} to send it to {peer}.")),
        _ => ("needs-sync", format!("{name} is different on {peer}"), "Both computers changed it. Press SYNC: the newer version of each file wins, and the other is kept in the backups.".to_string()),
    };
    let kind = if first == "me" { "newer-work" } else { kind };
    crate::notices::say(kind, &title, &body, &flag.path, "sync", &tag);
}

fn remember_pair(key: &str, peer_id: &str, f: impl FnOnce(&mut Seen)) {
    with_store(|s| {
        let entry = s.seen.entry(format!("{key}|{peer_id}")).or_default();
        let before = (entry.has, entry.changed, entry.last_sync, entry.name.clone(), entry.agreed.clone());
        f(entry);
        // Heard from again and again: saved when something worth keeping changed.
        if before != (entry.has, entry.changed, entry.last_sync, entry.name.clone(), entry.agreed.clone()) {
            save_seen(s);
        }
    });
}

/// What a round learned about the other computers, as the project's status.
struct Known<'a> {
    app: &'a AppHandle,
    link: &'a Arc<Link>,
    dir: &'a Path,
    dirs: &'a HashMap<String, String>,
    /// Computers reachable now, and every computer connected to this one.
    online: Vec<(String, String)>,
    all: Vec<(String, String)>,
    /// What each reachable computer said: summaries, or why it could not.
    theirs: HashMap<String, Heard>,
}

enum Heard {
    Summaries(Box<Summaries>),
    /// An older version: it knows nothing of summaries.
    Older,
    Failed(String),
}

/// One small request per reachable computer.
async fn hear(link: &Arc<Link>, online: &[(String, String)]) -> HashMap<String, Heard> {
    let mut out = HashMap::new();
    for (id, _) in online {
        let heard = match link.request(id, "/sync/summaries", &[]).await {
            Ok(answer) => match answer.json::<Summaries>().await {
                Ok(all) => {
                    link.set_can_unpack(id, all.caps.iter().any(|c| c == "z"));
                    Heard::Summaries(Box::new(all))
                }
                Err(e) => {
                    link.set_can_unpack(id, false);
                    Heard::Failed(e)
                }
            },
            Err(e) if matches!(status_of(&e), Some(404 | 409)) => {
                link.set_can_unpack(id, false);
                Heard::Older
            }
            Err(e) => {
                link.set_can_unpack(id, false);
                Heard::Failed(e)
            }
        };
        out.insert(id.clone(), heard);
    }
    out
}

fn not_listed(name: &str) -> String {
    format!("{name} does not have this project in its list yet. GET it there, or add its folder.")
}

/// Look at one project: tell the other computers about a changed choice, read
/// how they stand, and (unless `only_look`) make the pair the same when this
/// computer is in charge of it. Sets the project's status.
async fn tend(known: &Known<'_>, flag: &Flag, only_look: bool) {
    let me = known.link.id();
    let mut with = Vec::new();
    let mut problem = String::new();
    let mut touched = false;
    // A sync was really attempted (an approval of deletions is used up only then).
    let mut attempted = false;
    let mut states: Vec<PeerState> = Vec::new();
    let mine = if flag.on {
        let (key, root, dirs) = (flag.key.clone(), PathBuf::from(&flag.path), known.dirs.clone());
        tauri::async_runtime::spawn_blocking(move || summary_of(&key, &root, &dirs)).await.ok()
    } else {
        None
    };
    for (peer_id, peer_name) in &known.online {
        let told = format!("{peer_id} {} {}", flag.key, flag.changed);
        if !with_store(|s| s.told.contains(&told)).unwrap_or(true) {
            let path = format!("/sync/flag?folder={}&on={}&changed={}", enc(&flag.key), u8::from(flag.on), flag.changed);
            // Told for good only once it has the project: one that gets it later still hears of it.
            if let Ok(answer) = known.link.request(peer_id, &path, &[]).await {
                if answer.json::<Value>().await.map(|v| v["have"] == json!(true)).unwrap_or(false) {
                    with_store(|s| s.told.insert(told));
                }
            }
        }
        let (Some(mine), true) = (&mine, flag.on) else { continue };
        let pair = format!("{}|{peer_id}", flag.key);
        let heard = known.theirs.get(peer_id);
        let theirs: Option<&Summary> = match heard {
            Some(Heard::Summaries(all)) => all.projects.iter().find(|p| p.key == flag.key),
            _ => None,
        };
        let their_manual = matches!(heard, Some(Heard::Summaries(all)) if all.manual);
        let in_charge = me.as_str() < peer_id.as_str();
        let settled = || with_store(|s| s.settled.get(&pair).cloned()).flatten();
        let mut state = PeerState { id: peer_id.clone(), name: peer_name.clone(), online: true, ..Default::default() };
        match heard {
            Some(Heard::Summaries(all)) => {
                let Some(theirs) = theirs else {
                    problem = not_listed(peer_name);
                    states.push(state);
                    continue;
                };
                let computer = if all.computer.is_empty() { peer_name.clone() } else { all.computer.clone() };
                remember_pair(&flag.key, peer_id, |seen| {
                    seen.name = computer;
                    seen.has = true;
                    seen.changed = theirs.changed;
                    seen.chats_changed = theirs.chats_changed;
                    seen.heard = now_ms();
                });
                let before = matches(mine, theirs, &me, settled().as_ref());
                // A round that finished and left the pair settled, without deletions waiting.
                let mut round_settled = false;
                if in_charge && !only_look && !manual() && !their_manual {
                    if let Some(wait) = paused(&pair) {
                        problem = wait;
                    } else {
                        if !before {
                            begin(known.app, &flag.key);
                        }
                        let digest = Some(theirs.digest.clone()).filter(|d| !d.is_empty());
                        let allowed = with_store(|s| s.allowed.contains(&flag.key)).unwrap_or(false);
                        attempted = true;
                        let result = sync_pair(known.link, known.dir, flag, peer_id, allowed, digest).await;
                        if !before {
                            end(known.app, &flag.key);
                        }
                        match result {
                            Ok(done) => {
                                unpause(&pair);
                                if let Some(round) = done {
                                    touched = true;
                                    round_settled = !round.held;
                                    let p = record_round(flag, peer_name, &round, true);
                                    if !p.is_empty() {
                                        problem = p;
                                    }
                                }
                            }
                            Err(e) => {
                                let p = pair_failed(&pair, peer_name, &e);
                                if !p.is_empty() {
                                    problem = p;
                                }
                            }
                        }
                    }
                }
                with.push(peer_name.clone());
                // The pair matches by its fingerprints, or because a round just now
                // settled it. A round that failed proves nothing: an old "settled"
                // entry does not make a pair the same.
                let after_round = round_settled && mine.chats == theirs.chats;
                let same = is_same(matches(mine, theirs, &me, settled().as_ref()), after_round, settled().is_some());
                if same {
                    let at = now_ms();
                    // What each side looks like now: after a round, what it left behind.
                    let (m, t) = if after_round { settled().unwrap_or_default() } else { (mine.digest.clone(), theirs.digest.clone()) };
                    let agreed = Agreed { mine: m, theirs: t, mine_chats: mine.chats.clone(), theirs_chats: theirs.chats.clone() };
                    remember_pair(&flag.key, peer_id, |seen| {
                        if at.saturating_sub(seen.last_sync) > 60_000 || seen.last_sync == 0 {
                            seen.last_sync = at;
                        }
                        seen.agreed = Some(agreed);
                    });
                }
                let (since, recorded) = with_store(|s| s.seen.get(&pair).map(|x| (x.last_sync, x.agreed.clone()))).flatten().unwrap_or((0, None));
                let agreed = recorded.or_else(|| agreed_of(None, theirs, &me));
                let heard_at = now_ms();
                state = peer_state(peer_id, peer_name, true, Some(theirs), mine, same, since, agreed.as_ref(), their_manual, heard_at);
                state.name = peer_name.clone();
            }
            Some(Heard::Older) => {
                // An older version: asked the old way, one project at a time.
                state.has = true;
                state.older = true;
                if !in_charge {
                    match known.link.request(peer_id, &format!("/sync/digest?folder={}", enc(&flag.key)), &[]).await {
                        Ok(_) => with.push(peer_name.clone()),
                        Err(e) => {
                            if refused(&e) == Some(Refused::NoProject) {
                                state.has = false;
                            }
                            let p = pair_failed(&pair, peer_name, &e);
                            if !p.is_empty() {
                                problem = p;
                            }
                        }
                    }
                } else if !only_look && !manual() {
                    if let Some(wait) = paused(&pair) {
                        problem = wait;
                    } else {
                        let allowed = with_store(|s| s.allowed.contains(&flag.key)).unwrap_or(false);
                        attempted = true;
                        match sync_pair(known.link, known.dir, flag, peer_id, allowed, None).await {
                            Ok(done) => {
                                unpause(&pair);
                                with.push(peer_name.clone());
                                if let Some(round) = done {
                                    touched = true;
                                    let p = record_round(flag, peer_name, &round, true);
                                    if !p.is_empty() {
                                        problem = p;
                                    }
                                }
                            }
                            Err(e) => {
                                if refused(&e) == Some(Refused::NoProject) {
                                    state.has = false;
                                }
                                let p = pair_failed(&pair, peer_name, &e);
                                if !p.is_empty() {
                                    problem = p;
                                }
                            }
                        }
                    }
                } else {
                    with.push(peer_name.clone());
                }
                state.last_sync = with_store(|s| s.seen.get(&pair).map(|x| x.last_sync)).flatten().unwrap_or(0);
            }
            Some(Heard::Failed(e)) => problem = e.clone(),
            None => {}
        }
        states.push(state);
    }
    // Computers connected to this one but not reachable now: what was last heard.
    if flag.on {
        for (id, name) in known.all.iter().filter(|(id, _)| !known.online.iter().any(|(o, _)| o == id)) {
            let pair = format!("{}|{id}", flag.key);
            let Some(seen) = with_store(|s| s.seen.get(&pair).cloned()).flatten().filter(|s| s.has) else { continue };
            // Away: this computer has moved on since they matched, or it has not.
            let moved_on = match (&mine, &seen.agreed) {
                (Some(m), Some(a)) => drifted(&m.digest, &a.mine) || drifted(&m.chats, &a.mine_chats),
                (Some(m), None) => m.changed > seen.last_sync,
                _ => false,
            };
            let behind_word = if moved_on { "them" } else { "" };
            states.push(PeerState { id: id.clone(), name: if seen.name.is_empty() { name.clone() } else { seen.name.clone() }, online: false, has: true, changed: seen.changed, last_sync: seen.last_sync, behind: behind_word.into(), heard: seen.heard, ..Default::default() });
        }
    }
    if flag.on {
        if touched {
            prune_backups(Path::new(&flag.path));
        }
        // An approval covers one round over every computer.
        let prefix = format!("{}|", flag.key);
        let held = with_store(|s| {
            if attempted {
                s.allowed.remove(&flag.key);
            }
            s.held.iter().any(|pair| pair.starts_with(&prefix))
        })
        .unwrap_or(false);
        let at = now_ms();
        for state in &states {
            announce(flag, state, at);
        }
        let (computer, changed) = (known.link.name(), mine.as_ref().map(|m| m.changed).unwrap_or(0));
        note(&flag.key, |s| {
            s.held = held;
            if !held {
                s.waiting = 0;
            }
            if !with.is_empty() {
                s.at = at;
            }
            s.with = with;
            s.computer = computer;
            s.changed = changed;
            s.manual = manual();
            s.peers = states;
            // What is wrong now: a problem from this round is the only note, so
            // nothing from an earlier round lingers once it is over.
            s.note = problem;
        });
    }
}

fn begin(app: &AppHandle, key: &str) {
    with_store(|s| s.syncing.insert(key.to_string()));
    note(key, |s| s.syncing = true);
    let _ = tauri::Emitter::emit(app, "filesync-changed", Value::Null);
}

fn end(app: &AppHandle, key: &str) {
    with_store(|s| s.syncing.remove(key));
    note(key, |s| s.syncing = false);
    let _ = tauri::Emitter::emit(app, "filesync-changed", Value::Null);
}

/// The reachable computers and every connected one, as (id, name).
fn computers(app: &AppHandle) -> (Vec<(String, String)>, Vec<(String, String)>) {
    let (_, peers, _) = paired(app);
    let online = peers.iter().map(|p| (p.id().to_string(), p.name().to_string())).collect();
    let all = crate::netsync::known(app).iter().map(|p| (p.id().to_string(), p.name().to_string())).collect();
    (online, all)
}

/// A round over the projects (`only`: one of them). `only_look`: read how
/// the computers stand and do nothing else.
async fn run_round(app: &AppHandle, folders: &[String], only: Option<&str>, only_look: bool) {
    let (name, _, link) = paired(app);
    let Some(link) = link else { return };
    let Some((dir, flags)) = with_store(|s| {
        s.me = (name.clone(), link.id());
        (s.dir.clone(), s.flags.clone())
    }) else {
        return;
    };
    let (online, all) = computers(app);
    let dirs = crate::netsync::conv_dirs(folders);
    let theirs = if flags.iter().any(|f| f.on) { hear(&link, &online).await } else { HashMap::new() };
    let known = Known { app, link: &link, dir: &dir, dirs: &dirs, online, all, theirs };
    for flag in flags.iter().filter(|f| only.map(|k| k == f.key).unwrap_or(true)) {
        tend(&known, flag, only_look).await;
    }
}

/// One background round: pass the choices on, read how every other computer
/// stands and, in automatic mode, make every synced project the same here and
/// on each connected computer this one is in charge of.
#[tauri::command]
pub async fn filesync_run(app: AppHandle, _state: State<'_, NetSync>, folders: Vec<String>) -> Result<Vec<ProjectSync>, String> {
    set_folders(&folders);
    let Ok(_round) = ROUND.try_lock() else {
        return Ok(filesync_list());
    };
    run_round(&app, &folders, None, manual()).await;
    Ok(filesync_list())
}

// ---- the SYNC button -----------------------------------------------------------------------

/// What one project's SYNC did with one computer.
#[derive(Serialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NowPeer {
    id: String,
    name: String,
    /// Files brought here, sent there, removed on either side.
    files_in: usize,
    files_out: usize,
    removed: usize,
    /// Conversation files brought here and sent there.
    chats_in: usize,
    chats_out: usize,
    bytes_in: u64,
    bytes_out: u64,
    conflicts: Vec<String>,
    /// Deletions wait for APPLY.
    held: bool,
    problems: Vec<String>,
    /// It could not be asked to do its part (an older version, or it lacks the project).
    older: bool,
}

#[derive(Serialize, Default, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NowReport {
    key: String,
    project: String,
    started: u64,
    finished: u64,
    computers: Vec<NowPeer>,
    /// Connected computers that could not be reached.
    offline: Vec<String>,
}

fn progress(app: &AppHandle, key: &str, peer: &str, stage: &str) {
    let _ = tauri::Emitter::emit(app, "filesync-progress", json!({ "key": key, "peer": peer, "stage": stage }));
}

/// One project, one computer: files in both directions, then the conversations.
async fn now_with(app: &AppHandle, link: &Arc<Link>, dir: &Path, flag: &Flag, peer: (&str, &str), dirs: &HashMap<String, String>, allowed: bool) -> NowPeer {
    let (peer_id, peer_name) = peer;
    let mut out = NowPeer { id: peer_id.into(), name: peer_name.into(), ..Default::default() };
    progress(app, &flag.key, peer_name, "files");
    let round = if link.id().as_str() < peer_id {
        match sync_pair(link, dir, flag, peer_id, allowed, None).await {
            Ok(done) => {
                unpause(&format!("{}|{peer_id}", flag.key));
                done
            }
            Err(e) => {
                if refused(&e) == Some(Refused::NoProject) {
                    out.older = true;
                }
                let words = pair_failed(&format!("{}|{peer_id}", flag.key), peer_name, &e);
                if !words.is_empty() {
                    out.problems.push(words);
                }
                None
            }
        }
    } else {
        // The other computer is in charge of this pair: it does its part now.
        // The approval of waiting deletions goes with it: that computer does the deleting.
        let path = format!("/sync/now?folder={}&go=1{}", enc(&flag.key), if allowed { "&allow=1" } else { "" });
        match link.request_slow(peer_id, &path, &[], PUSH_TIMEOUT).await {
            // What it pulled is what this computer sent, and the other way round.
            Ok(answer) => match answer.json::<Round>().await {
                Ok(r) => {
                    unpause(&format!("{}|{peer_id}", flag.key));
                    Some(Round { pulled: r.pushed, pushed: r.pulled, bytes_in: r.bytes_out, bytes_out: r.bytes_in, ..r })
                }
                Err(e) => {
                    out.problems.push(e);
                    None
                }
            },
            // Not there (an older version), or it has no such project: it did not take part.
            Err(e) if matches!(status_of(&e), Some(404 | 409 | 412)) => {
                out.older = true;
                None
            }
            Err(e) => {
                out.problems.push(pair_failed(&format!("{}|{peer_id}", flag.key), peer_name, &e));
                None
            }
        }
    };
    if let Some(r) = round {
        out.files_in = r.pulled;
        out.files_out = r.pushed;
        out.removed = r.removed;
        out.bytes_in = r.bytes_in;
        out.bytes_out = r.bytes_out;
        out.conflicts = r.conflicts.clone();
        out.held = r.held;
        out.problems.extend(r.problems.iter().cloned());
        record_round(flag, peer_name, &r, false);
    }
    progress(app, &flag.key, peer_name, "chats");
    let chats = crate::chatsync::chats_with(link, peer_id, dirs, Some(&flag.key), true).await;
    out.chats_in = chats.files_in;
    out.chats_out = chats.files_out;
    out.bytes_in += chats.bytes_in;
    out.bytes_out += chats.bytes_out;
    out.problems.extend(chats.errors);
    out
}

fn say_done(path: &str, report: &NowReport) {
    let name = project_name(path);
    let mut lines = Vec::new();
    let mut trouble = false;
    for c in &report.computers {
        let mut parts = Vec::new();
        if c.files_in + c.files_out + c.removed > 0 {
            parts.push(format!("{} received, {} sent{}", plural(c.files_in, "file", "files"), c.files_out, if c.removed > 0 { format!(", {} removed", c.removed) } else { String::new() }));
        }
        if c.chats_in + c.chats_out > 0 {
            parts.push(format!("{} updated", plural(c.chats_in + c.chats_out, "chat", "chats")));
        }
        if c.bytes_in + c.bytes_out > 0 {
            parts.push(format!("{} in, {} out", size_text(c.bytes_in), size_text(c.bytes_out)));
        }
        let mut line = if parts.is_empty() { format!("{}: already the same.", c.name) } else { format!("{}: {}.", c.name, parts.join(", ")) };
        if c.older {
            line.push_str(" It did not take part: older version, or it lacks this project.");
            trouble = true;
        }
        if !c.conflicts.is_empty() {
            line.push_str(&format!(" {} on both, newer kept.", plural(c.conflicts.len(), "conflict", "conflicts")));
        }
        if c.held {
            line.push_str(" Deletions are waiting for APPLY.");
            trouble = true;
        }
        if let Some(p) = c.problems.first() {
            line.push_str(&format!(" Problem: {p}"));
            trouble = true;
        }
        lines.push(line);
    }
    for off in &report.offline {
        lines.push(format!("{off}: not reachable, not synced."));
    }
    let title = if report.computers.is_empty() {
        format!("{name}: nobody to sync with")
    } else if trouble {
        format!("{name}: sync finished, with something to look at")
    } else {
        format!("{name} synced")
    };
    crate::notices::say(if trouble || report.computers.is_empty() { "failed" } else { "sync-done" }, &title, &lines.join("\n"), path, "project", "");
}

/// The SYNC button: one complete round for one project now with every
/// reachable computer: its files in both directions (the usual rules, backups
/// and held deletions) and its conversations. Says what happened.
#[tauri::command]
pub async fn project_sync_now(app: AppHandle, path: String, folders: Vec<String>) -> Result<NowReport, String> {
    set_folders(&folders);
    let key = folder_name(&path);
    let Some(flag) = with_store(|s| s.flags.iter().find(|f| f.key == key && f.on).cloned()).flatten() else {
        return Err("This project is not kept in sync yet.".into());
    };
    let (_, peers, link) = paired(&app);
    let link = link.ok_or("Connecting your computers is turned off.")?;
    let dir = with_store(|s| s.dir.clone()).ok_or("not ready")?;
    // A background round that is running finishes first.
    let _round = ROUND.lock().await;
    let dirs = crate::netsync::conv_dirs(&folders);
    let mut report = NowReport { key: key.clone(), project: path.clone(), started: now_ms(), ..Default::default() };
    let online: Vec<String> = peers.iter().map(|p| p.id().to_string()).collect();
    report.offline = crate::netsync::known(&app).iter().filter(|p| !online.contains(&p.id().to_string())).map(|p| p.name().to_string()).collect();
    begin(&app, &key);
    // Approved deletions go out with this round, to the computers in charge too.
    let allowed = with_store(|s| s.allowed.contains(&key)).unwrap_or(false);
    for peer in &peers {
        let done = now_with(&app, &link, &dir, &flag, (peer.id(), peer.name()), &dirs, allowed).await;
        report.computers.push(done);
    }
    if !peers.is_empty() {
        with_store(|s| s.allowed.remove(&key));
    }
    prune_backups(Path::new(&flag.path));
    end(&app, &key);
    // How things stand now, and the last time they matched.
    run_round(&app, &folders, Some(&key), true).await;
    report.finished = now_ms();
    say_done(&flag.path, &report);
    let _ = tauri::Emitter::emit(&app, "filesync-progress", json!({ "key": key, "peer": "", "stage": "done" }));
    let _ = tauri::Emitter::emit(&app, "filesync-changed", Value::Null);
    Ok(report)
}

/// "/sync/now": the computer that pressed SYNC is not in charge of this pair,
/// so this one does its part of the round now and says what it did.
pub(crate) async fn serve_now(link: &Arc<Link>, peer: &str, path: &str) -> Reply {
    let q = crate::netsync::query(path);
    let key = q.get("folder").cloned().unwrap_or_default();
    let Some((flag, dir)) = with_store(|s| s.flags.iter().find(|f| f.key == key && f.on).cloned().map(|f| (f, s.dir.clone()))).flatten() else {
        return Reply::new(412, b"not in sync here");
    };
    if link.id().as_str() > peer {
        return Reply::new(409, b"the other computer is in charge of this pair");
    }
    // The other owner approved the waiting deletions: this computer, in charge, carries them out.
    let allowed = q.get("allow").map(String::as_str) == Some("1");
    let _round = ROUND.lock().await;
    if allowed {
        with_store(|s| {
            s.settled.remove(&format!("{key}|{peer}"));
            s.held.remove(&format!("{key}|{peer}"));
        });
    }
    match sync_pair(link, &dir, &flag, peer, allowed, None).await {
        Ok(done) => {
            let round = done.unwrap_or_default();
            record_round(&flag, "the other computer", &round, true);
            link.emit("filesync-changed", Value::Null);
            Reply::ok(serde_json::to_vec(&round).unwrap_or_default())
        }
        Err(e) => Reply::new(500, e),
    }
}

// ---- what Claude is told -------------------------------------------------------------------

/// For the instructions every Claude session started by the app gets.
pub(crate) fn instructions() -> String {
    let paths = synced_paths();
    if paths.is_empty() {
        return String::new();
    }
    format!(
        "\n- Synced projects: the files of these project folders are kept the same on the user's connected computers by Claude Terminal, a few seconds after every change, in both directions: {}.\n\
         \x20 When your working directory is one of them:\n\
         \x20 - Packages and build output are NOT synced (node_modules, target, dist, virtual environments, anything the project's .gitignore leaves out). They are per computer. So before you run, build or test, check that the dependencies on THIS computer match the lock files (a lock file newer than the installed packages, a missing node_modules or .venv, a build error about a missing module) and install them with the project's own installer. The user may have added a dependency on the other computer a minute ago. Call project_sync_status to see what needs installing here.\n\
         \x20 - The working files arrive on the other computers by themselves: do not copy files between computers yourself. The .git folder is NOT synced, so each computer has its own git state. After work was committed on the other computer, the files here already have those changes but git here does not know the commit: never `git pull` or `git stash`/`git checkout` to fix that (pull refuses or conflicts with files that are already right). Run `git fetch`, then `git reset origin/<branch>` (a plain mixed reset, never --hard), then `git status`: what is still listed is real local work. Commit and push from one computer at a time.\n\
         \x20 - Keep the project working on Windows and macOS alike: no absolute paths or one-system commands in tracked files, and put per-computer settings in files the project ignores. If git shows nearly every file as changed after files came from the other system, it is line endings: add a .gitattributes with `* text=auto eol=lf` rather than committing the noise.\n\
         \x20 - A file that is replaced or deleted by sync is first kept in a backup folder next to the project (.claude-terminal-backups), so nothing is lost if both computers changed the same file.",
        paths.join(", ")
    )
}

pub(crate) fn tools() -> Vec<Value> {
    vec![crate::brain::tool(
        "project_sync_status",
        "Whether a project folder is kept in sync between the user's computers by Claude Terminal, with which computers, what the last sync did (files changed on both computers are listed as conflicts), and which package installers this computer should run because packages are not synced.",
        json!({ "project": { "type": "string", "description": "The project folder: your working directory, as a full path" } }),
        &["project"],
    )]
}

pub(crate) fn call(name: &str, args: &Value) -> Option<Result<String, String>> {
    if name != "project_sync_status" {
        return None;
    }
    let project = args.get("project").and_then(Value::as_str).unwrap_or("").to_string();
    let key = folder_name(&project);
    let found = with_store(|s| s.flags.iter().find(|f| f.on && f.key == key).map(|f| (f.path.clone(), s.status.get(&key).cloned().unwrap_or_default()))).flatten();
    let installers = crate::setup::project_setup_plan(project.clone());
    Some(Ok(serde_json::to_string_pretty(&match found {
        Some((path, status)) => json!({
            "synced": true,
            "folder": path,
            "inStepWith": status.with,
            "lastChecked": if status.at == 0 { Value::Null } else { json!(stamp(status.at) + " UTC") },
            "conflictsWhereTheNewerFileWon": status.conflicts,
            "note": status.note,
            "backups": backups_root(Path::new(&path)).to_string_lossy(),
            "notSynced": "packages, build output and the .git folder: per computer",
            "installersForThisComputer": installers,
        }),
        None => json!({ "synced": false, "installersForThisComputer": installers }),
    })
    .unwrap_or_default()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn st(size: u64, modified: u64) -> Stat {
        Stat { size, modified }
    }

    fn files(list: &[(&str, Stat)]) -> Files {
        list.iter().map(|(rel, s)| (rel.to_string(), *s)).collect()
    }

    fn base(list: &[(&str, Stat, Stat)]) -> HashMap<String, Base> {
        list.iter().map(|(rel, l, r)| (rel.to_string(), Base { l: *l, r: *r })).collect()
    }

    fn none() -> HashSet<String> {
        HashSet::new()
    }

    fn names(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    const T: u64 = 1_700_000_000_000;

    #[test]
    fn first_time_each_side_gets_what_it_lacks_and_nothing_is_deleted() {
        let local = files(&[("a", st(1, T)), ("both", st(5, T))]);
        let remote = files(&[("b", st(2, T)), ("both", st(5, T + 900))]);
        let p = plan(&local, &remote, &HashMap::new(), &none(), &none());
        assert_eq!(p, Plan { pull: names(&["b"]), push: names(&["a"]), ..Default::default() });
    }

    #[test]
    fn an_edit_on_one_side_goes_to_the_other() {
        let known = base(&[("f", st(5, T), st(5, T)), ("g", st(5, T), st(5, T))]);
        let local = files(&[("f", st(9, T + 60_000)), ("g", st(5, T))]);
        let remote = files(&[("f", st(5, T)), ("g", st(7, T + 60_000))]);
        let p = plan(&local, &remote, &known, &none(), &none());
        assert_eq!(p, Plan { pull: names(&["g"]), push: names(&["f"]), ..Default::default() });
    }

    #[test]
    fn a_deletion_travels_but_never_over_newer_work() {
        let known = base(&[("gone-here", st(5, T), st(5, T)), ("gone-there", st(5, T), st(5, T)), ("edited", st(5, T), st(5, T)), ("edited-there", st(5, T), st(5, T))]);
        // "edited": deleted over there, but changed here since: it is kept.
        let local = files(&[("gone-there", st(5, T)), ("edited", st(8, T + 5000))]);
        let remote = files(&[("gone-here", st(5, T)), ("edited-there", st(8, T + 5000))]);
        let p = plan(&local, &remote, &known, &none(), &none());
        assert_eq!(p.del_local, names(&["gone-there"]));
        assert_eq!(p.del_remote, names(&["gone-here"]));
        assert_eq!(p.push, names(&["edited"]));
        assert_eq!(p.pull, names(&["edited-there"]));
        assert!(p.conflicts.is_empty());
    }

    #[test]
    fn work_on_both_while_apart_keeps_the_newer_file_and_says_so() {
        let known = base(&[("x", st(5, T), st(5, T)), ("y", st(5, T), st(5, T))]);
        let local = files(&[("x", st(6, T + 10_000)), ("y", st(6, T + 90_000))]);
        let remote = files(&[("x", st(7, T + 50_000)), ("y", st(7, T + 20_000))]);
        let p = plan(&local, &remote, &known, &none(), &none());
        assert_eq!((p.pull, p.push), (names(&["x"]), names(&["y"])));
        assert_eq!(p.conflicts, names(&["x", "y"]));
    }

    #[test]
    fn the_same_content_with_another_time_is_checked_not_copied() {
        // Two checkouts of the same commit: same sizes, different times.
        let local = files(&[("same", st(5, T)), ("differs", st(5, T))]);
        let remote = files(&[("same", st(5, T + 100_000)), ("differs", st(5, T + 100_000))]);
        let first = plan(&local, &remote, &HashMap::new(), &none(), &none());
        assert_eq!(first.check, names(&["differs", "same"]));
        assert!(first.pull.is_empty() && first.push.is_empty());
        let alike: HashSet<String> = names(&["same"]).into_iter().collect();
        let unlike: HashSet<String> = names(&["differs"]).into_iter().collect();
        let second = plan(&local, &remote, &HashMap::new(), &alike, &unlike);
        assert_eq!(second, Plan { pull: names(&["differs"]), ..Default::default() });
        // Once agreed, their different times are not a change any more.
        let next = agreed(&local, &remote, &HashMap::new(), &alike, &none());
        assert_eq!(next.len(), 1);
        assert_eq!(plan(&local, &files(&[("same", st(5, T + 100_000))]), &next, &none(), &none()), Plan { push: names(&["differs"]), ..Default::default() });
    }

    #[test]
    fn a_settled_pair_has_nothing_to_do_and_remembers_what_it_agreed_on() {
        let local = files(&[("a", st(1, T)), ("b", st(2, T))]);
        let remote = files(&[("a", st(1, T + 1000)), ("b", st(3, T))]);
        let next = agreed(&local, &remote, &HashMap::new(), &none(), &none());
        assert_eq!(next.keys().collect::<Vec<_>>(), vec!["a"]);
        let settled = files(&[("a", st(1, T))]);
        assert_eq!(plan(&settled, &settled, &next, &none(), &none()), Plan::default());
    }

    #[test]
    fn a_folder_that_vanished_does_not_empty_the_other_computer() {
        let rels: Vec<String> = (0..60).map(|i| format!("src/f{i}.ts")).collect();
        assert!(too_many(&rels, 80));
        assert!(!too_many(&rels[..10], 80));
        // Deletions that wait stay deletions on the next round.
        let known = base(&[("src/f0.ts", st(1, T), st(1, T))]);
        let waiting: HashSet<String> = names(&["src/f0.ts"]).into_iter().collect();
        let remote = files(&[("src/f0.ts", st(1, T))]);
        let next = agreed(&Files::new(), &remote, &known, &none(), &waiting);
        assert_eq!(plan(&Files::new(), &remote, &next, &none(), &none()).del_remote, names(&["src/f0.ts"]));
    }

    #[test]
    fn deleted_files_are_kept_in_the_backup_folder() {
        let parent = std::env::temp_dir().join(format!("ct-fsync-{}", std::process::id()));
        let root = parent.join("proj");
        let _ = fs::remove_dir_all(&parent);
        fs::create_dir_all(root.join("src/deep")).unwrap();
        fs::write(root.join("src/deep/a.ts"), b"work").unwrap();
        fs::write(root.join("keep.ts"), b"stay").unwrap();
        let backup = backup_dir(&root);
        assert!(backup.starts_with(parent.join(BACKUPS).join("proj")));
        let removed = remove_files(&root, &names(&["src/deep/a.ts", "../outside", "missing"]), &backup);
        assert_eq!(removed, 2);
        assert_eq!(fs::read(backup.join("src/deep/a.ts")).unwrap(), b"work");
        // No backup, no deletion: with nowhere to keep it, the file stays.
        fs::write(root.join("precious.ts"), b"only copy").unwrap();
        assert!(!set_aside(&root, "precious.ts", &root.join("inside-the-project")));
        assert_eq!(remove_files(&root, &names(&["precious.ts"]), &root.join("inside-the-project")), 0);
        assert!(root.join("precious.ts").exists());
        // The emptied folders go, the rest stays.
        assert!(!root.join("src").exists() && root.join("keep.ts").exists() && root.is_dir());
        let _ = fs::remove_dir_all(parent);
    }

    /// Two computers in this process, each with its own copy of a project.
    #[test]
    fn two_computers_end_up_with_the_same_project() {
        use crate::link::testing::{connect, Computer};
        let top = std::env::temp_dir().join(format!("ct-fsync-pair-{}", std::process::id()));
        let _ = fs::remove_dir_all(&top);
        let (a_root, b_root) = (top.join("a").join("proj"), top.join("b").join("proj"));
        let put = |root: &Path, rel: &str, text: &str, at: u64| {
            let file = root.join(rel);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, text).unwrap();
            File::options().write(true).open(&file).unwrap().set_modified(UNIX_EPOCH + Duration::from_millis(at)).unwrap();
            // Time passes between a person's edits and the next round.
            forget_manifest(root);
        };
        let read = |root: &Path, rel: &str| fs::read_to_string(root.join(rel)).ok();
        put(&a_root, "x.txt", "same", T);
        put(&a_root, "sub/y.txt", "y one", T);
        put(&b_root, "x.txt", "same", T + 500_000);
        put(&b_root, "z.txt", "z", T);
        init(top.join("data"));
        let flag = |key: &str, root: &Path| Flag { key: key.into(), path: root.to_string_lossy().into_owned(), on: true, changed: 1 };
        let (flag_a, flag_b) = (flag("sidea", &a_root), flag("sideb", &b_root));
        with_store(|s| s.flags = vec![flag_a.clone(), flag_b.clone()]);
        let data = top.join("data");
        tauri::async_runtime::block_on(async {
            let (a, b) = (Computer::new("alpha", false).await, Computer::new("beta", false).await);
            connect(&a, &b).await;
            let peer = b.link.id();
            let sync = || async { sync_pair_as(&a.link, &data, &flag_a, "sideb", &peer, false, None).await.unwrap() };

            // First time: each gets what it lacks; the identical file is not copied.
            let first = sync().await.unwrap();
            assert_eq!((first.pulled, first.pushed, first.removed), (1, 1, 0));
            assert!(first.conflicts.is_empty() && first.problems.is_empty());
            assert_eq!(read(&a_root, "z.txt").as_deref(), Some("z"));
            assert_eq!(read(&b_root, "sub/y.txt").as_deref(), Some("y one"));
            // Nothing changed since: nothing to do, and nothing is even listed.
            assert!(sync().await.is_none());

            // An edit there, a deletion here, a new file here.
            put(&b_root, "sub/y.txt", "y two, longer", T + 60_000);
            fs::remove_file(a_root.join("z.txt")).unwrap();
            forget_manifest(&a_root);
            put(&a_root, "new/w.txt", "w", T + 60_000);
            let second = sync().await.unwrap();
            assert_eq!((second.pulled, second.pushed, second.removed), (1, 1, 1));
            assert_eq!(read(&a_root, "sub/y.txt").as_deref(), Some("y two, longer"));
            assert_eq!(read(&b_root, "new/w.txt").as_deref(), Some("w"));
            assert!(!b_root.join("z.txt").exists());

            // Work on the same file on both while apart: the newer one wins,
            // and the other is kept in the backup folder.
            put(&a_root, "x.txt", "alpha's version", T + 100_000);
            put(&b_root, "x.txt", "beta's newer version", T + 200_000);
            let third = sync().await.unwrap();
            assert_eq!(third.conflicts, names(&["x.txt"]));
            assert_eq!(read(&a_root, "x.txt").as_deref(), Some("beta's newer version"));
            assert_eq!(read(&b_root, "x.txt").as_deref(), Some("beta's newer version"));
            assert!(sync().await.is_none());

            // Many deletions wait for the owner, and once approved they go through
            // (the pair was left "settled" while they waited: that must not hide them).
            for i in 0..40 {
                put(&a_root, &format!("bulk/f{i}.txt"), "bulk", T + 300_000);
            }
            assert_eq!(sync().await.unwrap().pushed, 40);
            fs::remove_dir_all(a_root.join("bulk")).unwrap();
            forget_manifest(&a_root);
            let held = sync().await.unwrap();
            assert!(held.held);
            assert_eq!((held.removed, held.waiting), (0, 40));
            // The card can say how many wait; a conflict stays until it is dismissed.
            assert!(record_round(&flag_a, "beta", &held, false).is_empty());
            record_round(&flag_a, "beta", &Round { conflicts: names(&["x.txt"]), ..Default::default() }, false);
            let status = || with_store(|s| s.status.get("sidea").cloned()).flatten().unwrap();
            assert_eq!((status().waiting, status().conflicts), (40, names(&["x.txt"])));
            filesync_dismiss("sidea".into());
            assert!(status().conflicts.is_empty());
            assert!(b_root.join("bulk/f1.txt").exists());
            assert!(sync().await.is_none());
            filesync_allow("sidea".into());
            assert!(with_store(|s| s.allowed.contains("sidea")).unwrap());
            let applied = sync_pair_as(&a.link, &data, &flag_a, "sideb", &peer, true, None).await.unwrap().unwrap();
            assert!(!applied.held);
            assert_eq!(applied.removed, 40);
            assert!(!b_root.join("bulk/f1.txt").exists());
            a.close().await;
            b.close().await;
        });
        let kept = |side: &str, rel: &str| {
            let backups = top.join(side).join(BACKUPS).join("proj");
            fs::read_dir(&backups).into_iter().flatten().flatten().filter_map(|stamp| fs::read_to_string(stamp.path().join(rel)).ok()).collect::<Vec<_>>()
        };
        assert!(kept("a", "sub/y.txt").contains(&"y one".to_string()));
        assert!(kept("a", "x.txt").contains(&"alpha's version".to_string()));
        assert!(kept("b", "z.txt").contains(&"z".to_string()));
        let _ = fs::remove_dir_all(top);
    }

    #[test]
    fn git_settings_and_hooks_never_come_from_another_computer() {
        assert!(syncable("src/a.ts") && syncable(".gitignore") && syncable(".github/workflows/x.yml"));
        for rel in [".git/config", ".git/hooks/pre-commit", ".GIT/config", "sub/.git/hooks/x", ".git/HEAD", "../x", "a/../b", "a\\b", ".git\\hooks\\x"] {
            assert!(!syncable(rel), "{rel}");
        }
    }

    #[test]
    fn names_that_differ_only_in_case_are_left_alone() {
        let local = files(&[("README.md", st(1, T)), ("a.ts", st(1, T))]);
        let remote = files(&[("Readme.md", st(1, T)), ("a.ts", st(1, T))]);
        let twins = case_twins(&local, &remote);
        assert_eq!(twins.len(), 2);
        assert!(twins.contains("README.md") && twins.contains("Readme.md"));
        assert!(case_twins(&local, &local).is_empty());
    }

    #[test]
    fn digest_ignores_order_and_tiny_time_differences_only() {
        let a = files(&[("a", st(1, T)), ("b", st(2, T))]);
        let b = files(&[("b", st(2, T + 300)), ("a", st(1, T + 10))]);
        assert_eq!(digest(&a), digest(&b));
        assert_ne!(digest(&a), digest(&files(&[("a", st(1, T)), ("b", st(3, T))])));
        assert_ne!(digest(&a), digest(&files(&[("a", st(1, T))])));
    }

    #[test]
    fn stamps_are_readable_dates() {
        assert_eq!(stamp(0), "1970-01-01 00.00.00");
        assert_eq!(stamp(1_796_055_845_000), "2026-11-30 16.24.05");
        assert_eq!(stamp(1_709_251_199_000), "2024-02-29 23.59.59");
    }

    fn summary(digest: &str, changed: u64, chats: &str, chats_changed: u64) -> Summary {
        Summary { key: "proj".into(), digest: digest.into(), changed, chats: chats.into(), chats_changed, ..Default::default() }
    }

    fn was(mine: &str, theirs: &str, mine_chats: &str, theirs_chats: &str) -> Agreed {
        Agreed { mine: mine.into(), theirs: theirs.into(), mine_chats: mine_chats.into(), theirs_chats: theirs_chats.into() }
    }

    #[test]
    fn who_is_behind_follows_what_changed_since_they_matched_not_the_clocks() {
        let then = was("m1", "t1", "c1", "c1");
        // Only the other changed: this computer is behind, even if its clock says the other's files are older.
        assert_eq!(behind(false, Some(&then), &summary("m1", 500, "c1", 0), &summary("t2", 10, "c1", 0)), Behind::Me);
        assert_eq!(behind(false, Some(&then), &summary("m2", 10, "c1", 0), &summary("t1", 500, "c1", 0)), Behind::Them);
        // Both changed since: sync settles it. Neither (a deletion, or times only): the same.
        assert_eq!(behind(false, Some(&then), &summary("m2", 1, "c1", 0), &summary("t2", 2, "c1", 0)), Behind::Either);
        assert_eq!(behind(false, Some(&then), &summary("m1", 1, "c1", 0), &summary("t1", 2, "c1", 0)), Behind::Either);
        // The conversations count too.
        assert_eq!(behind(false, Some(&then), &summary("m1", 0, "c1", 0), &summary("t1", 0, "c2", 0)), Behind::Me);
        assert_eq!(behind(false, Some(&then), &summary("m1", 0, "c3", 0), &summary("t1", 0, "c1", 0)), Behind::Them);
        // What was not recorded (a folder that could not be listed, an older record) is not a change.
        assert_eq!(behind(false, Some(&was("m1", "t1", "", "")), &summary("m1", 0, "x", 0), &summary("t2", 0, "y", 0)), Behind::Me);
        assert_eq!(behind(false, Some(&then), &summary("", 0, "c1", 0), &summary("t2", 0, "c1", 0)), Behind::Me);
        // The same needs nothing.
        assert_eq!(behind(true, Some(&then), &summary("m2", 1, "c1", 0), &summary("t2", 2, "c1", 0)), Behind::Nobody);
        // Never matched: whoever worked last has the newer state (the only place times are compared).
        assert_eq!(behind(false, None, &summary("a", 500, "c", 0), &summary("b", 400, "c", 0)), Behind::Them);
        assert_eq!(behind(false, None, &summary("a", 400, "c", 0), &summary("b", 500, "c", 0)), Behind::Me);
        assert_eq!(behind(false, None, &summary("a", 400, "c", 0), &summary("b", 400, "c", 0)), Behind::Either);
        assert_eq!(behind(false, None, &summary("a", 1, "c1", 50), &summary("a", 1, "c2", 400)), Behind::Me);
        assert_eq!(Behind::Me.word(), "me");
        assert_eq!(Behind::Nobody.word(), "");
    }

    #[test]
    fn the_record_of_a_match_comes_from_this_computer_or_else_from_the_other() {
        let mut theirs = summary("t", 0, "c", 0);
        assert_eq!(agreed_of(None, &theirs, "me"), None);
        theirs.matched = vec![Matched { id: "me".into(), name: "x".into(), at: 1, mine: "tt".into(), theirs: "mm".into() }];
        // Seen from the other side, "mine" is its own: the roles swap.
        assert_eq!(agreed_of(None, &theirs, "me"), Some(was("mm", "tt", "", "")));
        assert_eq!(agreed_of(None, &theirs, "someone"), None);
        let seen = Seen { agreed: Some(was("a", "b", "c", "d")), ..Default::default() };
        assert_eq!(agreed_of(Some(&seen), &theirs, "me"), Some(was("a", "b", "c", "d")));
    }

    #[test]
    fn an_old_round_does_not_make_a_pair_in_sync() {
        assert!(is_same(true, false, false));
        assert!(is_same(false, true, true));
        // A round that failed, or left deletions waiting or the conversations apart, proves nothing.
        assert!(!is_same(false, false, true));
        assert!(!is_same(false, true, false));
    }

    #[test]
    fn a_no_is_told_in_plain_words_and_backs_off() {
        assert_eq!(status_of("Work PC answered 403"), Some(403));
        assert_eq!(status_of("Work PC did not answer"), None);
        assert_eq!(status_of("answered 403 times, then gone"), None);
        assert_eq!(refused("Work PC answered 403"), Some(Refused::Asked));
        assert_eq!(refused("Work PC answered 412"), Some(Refused::NoProject));
        assert_eq!(refused("Work PC answered 409"), Some(Refused::NoProject));
        assert_eq!(refused("Work PC answered 423"), Some(Refused::Copying));
        assert_eq!(refused("Work PC answered 500"), None);
        assert!(pair_failed("p|x", "Work PC", "Work PC answered 423").is_empty());
        assert_eq!(pair_failed("p|x", "Work PC", "Work PC answered 500"), "Work PC answered 500");
        let says = pair_failed("p|y", "Work PC", "Work PC answered 403");
        assert!(says.contains("only when its owner presses SYNC") && !says.contains("403"));
        assert!(pair_failed("p|z", "Work PC", "Work PC answered 412").contains("does not have this project"));
        // Asked again later and still no: the wait grows, up to a limit.
        let mut map = Backoff::new();
        back_off(&mut map, "p|y", &says, 1_000);
        assert_eq!(waiting(&map, "p|y", 1_000 + 29_999).as_deref(), Some(says.as_str()));
        assert_eq!(waiting(&map, "p|y", 1_000 + 30_000), None);
        back_off(&mut map, "p|y", &says, 40_000);
        assert!(waiting(&map, "p|y", 40_000 + 59_999).is_some() && waiting(&map, "p|y", 40_000 + 60_000).is_none());
        assert_eq!(waiting(&map, "other", 0), None);
        assert_eq!((backoff_ms(0), backoff_ms(1), backoff_ms(2)), (30_000, 60_000, 120_000));
        assert_eq!(backoff_ms(40), 10 * 60_000);
    }

    #[test]
    fn manual_mode_is_kept_for_the_next_start() {
        let dir = std::env::temp_dir().join(format!("ct-mode-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(read_mode(&dir), None);
        write_mode(&dir, true);
        assert_eq!(read_mode(&dir), Some(true));
        write_mode(&dir, false);
        assert_eq!(read_mode(&dir), Some(false));
        fs::write(dir.join(MODE_FILE), "not json").unwrap();
        assert_eq!(read_mode(&dir), None);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn two_computers_match_when_fingerprints_or_the_driver_say_so() {
        let (mine, theirs) = (summary("aaa", 10, "c1", 5), summary("aaa", 10, "c1", 5));
        assert!(matches(&mine, &theirs, "me", None));
        // Different conversations: not the same, even with the same files.
        assert!(!matches(&mine, &summary("aaa", 10, "c2", 5), "me", None));
        // Same content with other file times has other fingerprints: the one in
        // charge matched them once, and says with which fingerprints.
        let (mine, theirs) = (summary("m1", 10, "c", 5), summary("t1", 20, "c", 5));
        assert!(!matches(&mine, &theirs, "me", None));
        assert!(matches(&mine, &theirs, "me", Some(&("m1".to_string(), "t1".to_string()))));
        assert!(!matches(&mine, &theirs, "me", Some(&("m1".to_string(), "other".to_string()))));
        let mut told = theirs.clone();
        told.matched = vec![Matched { id: "me".into(), name: "x".into(), at: 1, mine: "t1".into(), theirs: "m1".into() }];
        assert!(matches(&mine, &told, "me", None));
        assert!(!matches(&mine, &told, "someone-else", None));
        // A folder that could not be listed matches nothing.
        assert!(!matches(&summary("", 0, "c", 0), &summary("", 0, "c", 0), "me", None));
    }

    #[test]
    fn a_peer_state_says_who_is_behind_and_since_when() {
        let mine = summary("m", 100, "c", 100);
        let theirs = summary("t", 300, "c", 300);
        let then = was("m", "t0", "c", "c");
        let state = peer_state("id", "Work PC", true, Some(&theirs), &mine, false, 200, Some(&then), false, 7);
        assert_eq!((state.behind.as_str(), state.last_sync, state.changed, state.has, state.same), ("me", 200, 300, true, false));
        let same = peer_state("id", "Work PC", true, Some(&theirs), &mine, true, 200, Some(&then), false, 7);
        assert_eq!(same.behind, "");
        // Only the conversations differ: the direction comes from them.
        let (a, b) = (summary("x", 100, "c1", 50), summary("x", 100, "c2", 400));
        assert_eq!(peer_state("id", "n", true, Some(&b), &a, false, 100, Some(&was("x", "x", "c1", "c1")), false, 0).behind, "me");
        let unknown = peer_state("id", "n", false, None, &mine, false, 9, None, false, 0);
        assert!(!unknown.has && unknown.last_sync == 9);
    }

    #[test]
    fn a_summary_from_another_version_still_reads() {
        // Fields a later version adds are ignored; fields it lacks are empty.
        let text = r#"{"v":7,"computer":"Mac","surprise":1,"projects":[{"key":"a","digest":"d","files":3,"extra":true}]}"#;
        let all: Summaries = serde_json::from_str(text).unwrap();
        assert_eq!((all.computer.as_str(), all.manual, all.projects.len(), all.projects[0].chats.as_str()), ("Mac", false, 1, ""));
        assert!(all.caps.is_empty());
        let round: Round = serde_json::from_str(r#"{"pulled":2,"pushed":1,"removed":0,"conflicts":[],"held":false,"problems":[]}"#).unwrap();
        assert_eq!((round.pulled, round.bytes_in, round.bytes_out), (2, 0, 0));
    }

    #[test]
    fn sizes_read_like_a_person_would() {
        assert_eq!(size_text(0), "1 KB");
        assert_eq!(size_text(12_300), "12 KB");
        assert_eq!(size_text(4_200_000), "4.2 MB");
        assert_eq!(size_text(3_100_000_000), "3.1 GB");
    }

    #[test]
    fn the_newest_change_is_the_largest_time() {
        assert_eq!(newest(&Files::new()), 0);
        assert_eq!(newest(&files(&[("a", st(1, 5)), ("b", st(1, 9))])), 9);
    }

    #[test]
    fn an_idle_summary_stays_small_for_a_big_project() {
        let many: Files = (0..5000).map(|i| (format!("src/deep/folder/file{i}.ts"), st(i, T + i))).collect();
        let s = Summary { key: "proj".into(), files: many.len(), digest: digest(&many), changed: newest(&many), chats: "0123456789abcdef".into(), ..Default::default() };
        let all = Summaries { v: 1, computer: "Work PC".into(), os: "Windows".into(), caps: vec!["z".into()], projects: vec![s], ..Default::default() };
        // One project, five thousand files: still a few hundred bytes, never a listing.
        assert!(serde_json::to_vec(&all).unwrap().len() < 500);
    }

    #[test]
    fn a_summary_tells_a_quiet_project_from_a_changed_one() {
        let root = std::env::temp_dir().join(format!("ct-summary-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.ts"), b"one").unwrap();
        let dirs = HashMap::new();
        let first = summary_of("sumproj", &root, &dirs);
        assert_eq!((first.files, first.key.as_str()), (1, "sumproj"));
        assert!(first.changed > 0 && !first.digest.is_empty());
        forget_manifest(&root);
        assert_eq!(summary_of("sumproj", &root, &dirs).digest, first.digest);
        fs::write(root.join("src/b.ts"), b"two").unwrap();
        forget_manifest(&root);
        let second = summary_of("sumproj", &root, &dirs);
        assert_eq!(second.files, 2);
        assert_ne!(second.digest, first.digest);
        let _ = fs::remove_dir_all(root);
    }
}
