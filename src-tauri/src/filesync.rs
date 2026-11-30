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

use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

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
}

static STORE: Mutex<Option<Store>> = Mutex::new(None);
static RUNNING: AtomicBool = AtomicBool::new(false);

fn with_store<T>(f: impl FnOnce(&mut Store) -> T) -> Option<T> {
    STORE.lock().unwrap_or_else(|e| e.into_inner()).as_mut().map(f)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Load the choices. `dir`: the app's data folder.
pub(crate) fn init(dir: PathBuf) {
    let flags = fs::read(dir.join("sync-projects.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    *STORE.lock().unwrap_or_else(|e| e.into_inner()) = Some(Store { dir, flags, ..Default::default() });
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
    let rels = || serde_json::from_slice::<Vec<String>>(body).unwrap_or_default();
    match route {
        "/sync/digest" => match manifest(&root) {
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
            note(&key, |s| s.removed += removed);
            changed_here();
            Reply::new(200, removed.to_string())
        }
        _ => Reply::new(404, b""),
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
            note(&key, |s| s.pulled += done.copied);
            link.emit("filesync-changed", Value::Null);
            Reply::ok(json!({ "copied": done.copied, "errors": done.errors, "refused": refused }).to_string().into_bytes())
        }
        Err(e) => Reply::new(500, e),
    }
}

fn note(key: &str, change: impl FnOnce(&mut Status)) {
    with_store(|s| change(s.status.entry(key.to_string()).or_default()));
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

struct Round {
    pulled: usize,
    pushed: usize,
    removed: usize,
    conflicts: Vec<String>,
    held: bool,
    problems: Vec<String>,
}

/// Make one project the same here and on one other computer.
async fn sync_pair(link: &Arc<Link>, dir: &Path, flag: &Flag, peer: &str, allowed: bool) -> Result<Option<Round>, String> {
    sync_pair_as(link, dir, flag, &flag.key, peer, allowed).await
}

/// `their_key`: the project's match key on the other computer (the same as here, outside tests).
async fn sync_pair_as(link: &Arc<Link>, dir: &Path, flag: &Flag, their_key: &str, peer: &str, allowed: bool) -> Result<Option<Round>, String> {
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
    let mut local = listed(tauri::async_runtime::spawn_blocking(scan.clone()).await.map_err(|e| e.to_string())?, "here")?;
    // Nothing moved on either side since the last round: done already.
    let pair = format!("{}|{peer}", flag.key);
    let there = match link.request(peer, &format!("/sync/digest?folder={folder}"), &[]).await {
        Ok(answer) => answer.text().await?,
        Err(e) if e.contains("423") => return Ok(None),
        Err(e) => return Err(e),
    };
    let here = digest(&local);
    if with_store(|s| s.settled.get(&pair) == Some(&(here.clone(), there.clone()))).unwrap_or(false) {
        return Ok(None);
    }
    let mut remote: Files = link.request(peer, &format!("/sync/list?folder={folder}"), &[]).await?.json().await?;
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
        let theirs: HashMap<String, String> = link.request(peer, &format!("/sync/hash?folder={folder}"), &serde_json::to_vec(&first.check).unwrap_or_default()).await?.json().await?;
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
    let mut round = Round { pulled: 0, pushed: 0, removed: 0, conflicts: todo.conflicts.clone(), held: false, problems: Vec::new() };
    let mut skipped: HashSet<String> = HashSet::new();

    // A file missing from a list is a deletion only if it is really gone
    // there. One that is merely left out (ignored, unreadable) is left alone.
    if !todo.del_local.is_empty() {
        let really: HashSet<String> = link.request(peer, &format!("/sync/gone?folder={folder}"), &serde_json::to_vec(&todo.del_local).unwrap_or_default()).await?.json().await?;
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
    }

    // "name: what went wrong" -> name
    let failed = |problems: &[String]| problems.iter().filter_map(|p| p.split(": ").next()).map(str::to_string).collect::<Vec<_>>();
    let backup = backup_dir(&root);
    if !todo.pull.is_empty() {
        let source = format!("/bundle?folder={folder}");
        let done = crate::bundle::fetch_files(link, peer, &source, &root, todo.pull.clone(), Some(backup.clone()), None, |_, _, _| {}).await?;
        round.pulled = done.copied;
        skipped.extend(failed(&done.errors));
        round.problems.extend(done.errors);
    }
    if !todo.push.is_empty() {
        let body = serde_json::to_vec(&todo.push).map_err(|e| e.to_string())?;
        let answer: Value = link.request_slow(peer, &format!("/sync/fetch?folder={folder}&from={}", enc(&flag.key)), &body, PUSH_TIMEOUT).await?.json().await?;
        round.pushed = answer["copied"].as_u64().unwrap_or(0) as usize;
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
        let removed = link.request(peer, &format!("/sync/delete?folder={folder}"), &body).await?.text().await?;
        round.removed += removed.trim().parse::<usize>().unwrap_or(0);
    }

    // Remember what both sides agree on now.
    let mut local = listed(tauri::async_runtime::spawn_blocking(scan).await.map_err(|e| e.to_string())?, "here")?;
    let mut remote: Files = link.request(peer, &format!("/sync/list?folder={folder}"), &[]).await?.json().await?;
    let (here, there) = (digest(&local), digest(&remote));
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

/// Where a project's replaced and deleted files are kept.
#[tauri::command]
pub fn filesync_backups(path: String) -> String {
    let dir = backups_root(Path::new(&path));
    let _ = fs::create_dir_all(&dir);
    dir.to_string_lossy().into_owned()
}

/// One round: pass the choices on, and make every synced project the same
/// here and on each connected computer this one is in charge of.
#[tauri::command]
pub async fn filesync_run(app: AppHandle, _state: State<'_, NetSync>, folders: Vec<String>) -> Result<Vec<ProjectSync>, String> {
    set_folders(&folders);
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Ok(filesync_list());
    }
    // Cleared however the round ends.
    struct Done;
    impl Drop for Done {
        fn drop(&mut self) {
            RUNNING.store(false, Ordering::SeqCst);
        }
    }
    let _done = Done;
    let (_, peers, link) = paired(&app);
    let result = async {
        let Some(link) = link else { return };
        let Some((dir, flags)) = with_store(|s| (s.dir.clone(), s.flags.clone())) else {
            return;
        };
        let me = link.id();
        for flag in &flags {
            let mut with = Vec::new();
            let mut problem = String::new();
            let mut touched = false;
            for peer in &peers {
                let told = format!("{} {} {}", peer.id(), flag.key, flag.changed);
                if !with_store(|s| s.told.contains(&told)).unwrap_or(true) {
                    let path = format!("/sync/flag?folder={}&on={}&changed={}", enc(&flag.key), u8::from(flag.on), flag.changed);
                    // Told for good only once it has the project: one that gets it later still hears of it.
                    if let Ok(answer) = link.request(peer.id(), &path, &[]).await {
                        if answer.json::<Value>().await.map(|v| v["have"] == json!(true)).unwrap_or(false) {
                            with_store(|s| s.told.insert(told));
                        }
                    }
                }
                if !flag.on {
                    continue;
                }
                // The other computer is in charge of this pair: it does the
                // comparing. Here it is only checked that it has the project.
                if me.as_str() > peer.id() {
                    match link.request(peer.id(), &format!("/sync/digest?folder={}", enc(&flag.key)), &[]).await {
                        Ok(_) => with.push(peer.name().to_string()),
                        Err(e) if e.contains("409") => problem = format!("{} does not have this project in its list yet. GET it there, or add its folder.", peer.name()),
                        Err(e) => problem = e,
                    }
                    continue;
                }
                let allowed = with_store(|s| s.allowed.contains(&flag.key)).unwrap_or(false);
                match sync_pair(&link, &dir, flag, peer.id(), allowed).await {
                    Ok(done) => {
                        with.push(peer.name().to_string());
                        let Some(round) = done else { continue };
                        touched = true;
                        note(&flag.key, |s| {
                            s.pulled += round.pulled;
                            s.pushed += round.pushed;
                            s.removed += round.removed;
                            for rel in round.conflicts {
                                if !s.conflicts.contains(&rel) && s.conflicts.len() < 50 {
                                    s.conflicts.push(rel);
                                }
                            }
                            if round.held {
                                problem = "Many files were deleted on one computer. They are still on the other, and nothing was removed: press APPLY to delete them there too, or turn sync off and on to bring them back.".to_string();
                            } else if let Some(first) = round.problems.first() {
                                problem = format!("{} file(s) could not be copied, for example {first}", round.problems.len());
                            }
                        });
                    }
                    // Not marked there yet, or not there at all: said plainly.
                    Err(e) if e.contains("409") => problem = format!("{} does not have this project in its list yet. GET it there, or add its folder.", peer.name()),
                    Err(e) => problem = e,
                }
            }
            if flag.on {
                if touched {
                    prune_backups(Path::new(&flag.path));
                }
                // An approval covers one round over every computer.
                let mine = format!("{}|", flag.key);
                let held = with_store(|s| {
                    s.allowed.remove(&flag.key);
                    s.held.iter().any(|pair| pair.starts_with(&mine))
                })
                .unwrap_or(false);
                note(&flag.key, |s| {
                    s.held = held;
                    if !with.is_empty() {
                        s.at = now_ms();
                    }
                    s.with = with;
                    if !held || !problem.is_empty() {
                        s.note = problem;
                    }
                });
            }
        }
    };
    result.await;
    Ok(filesync_list())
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
            let sync = || async { sync_pair_as(&a.link, &data, &flag_a, "sideb", &peer, false).await.unwrap() };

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
}
