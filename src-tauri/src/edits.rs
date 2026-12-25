//! The app's file editor: opening a file with what is needed to write it back
//! the way it was (encoding, line endings), saving it safely, keeping a log of
//! the edits made by hand, and telling Claude about them.
//!
//! Only files inside a folder opened in a terminal (or the chats folder) can
//! be written. Every save is recorded per project in the app data folder, with
//! the text before and after, so it can be shown, restored, and summed up for
//! Claude on the next prompt.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// Larger text files are not opened in the editor.
const MAX_EDIT: u64 = 4 * 1024 * 1024;
const MAX_IMAGE: u64 = 12 * 1024 * 1024;
const MAX_PDF: u64 = 30 * 1024 * 1024;
/// Saves kept per project.
const MAX_ENTRIES: usize = 300;
/// Longest diff kept with one save.
const MAX_HUNKS: usize = 40 * 1024;
/// What one note to Claude may hold, in all and per file.
const NOTE_MAX: usize = 7000;
const NOTE_FILE_MAX: usize = 2400;

// ---- what is open --------------------------------------------------------------------

static DATA: OnceLock<PathBuf> = OnceLock::new();
/// The folder each terminal was started in.
static PANES: Mutex<Option<HashMap<u32, PathBuf>>> = Mutex::new(None);
/// Folders that have been opened since the app started.
static ROOTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
/// Saves and log changes go one at a time.
static LOCK: Mutex<()> = Mutex::new(());

pub fn init(data: &Path) {
    let _ = DATA.set(data.join("edits"));
}

/// A terminal was started in `dir`: its files may be edited.
pub(crate) fn pane_opened(session: u32, dir: &Path) {
    if let Ok(mut panes) = PANES.lock() {
        panes.get_or_insert_with(HashMap::new).insert(session, dir.to_path_buf());
    }
    add_root(dir);
}

fn add_root(dir: &Path) {
    let Ok(dir) = fs::canonicalize(dir) else { return };
    if let Ok(mut roots) = ROOTS.lock() {
        if !roots.contains(&dir) {
            roots.push(dir);
        }
    }
}

fn open_roots() -> Vec<PathBuf> {
    if let Ok(chats) = crate::chats::chats_dir() {
        add_root(Path::new(&chats));
    }
    ROOTS.lock().map(|r| r.clone()).unwrap_or_default()
}

fn pane_dir(session: u32) -> Option<PathBuf> {
    PANES.lock().ok()?.as_ref()?.get(&session).cloned()
}

// ---- paths ---------------------------------------------------------------------------

/// Windows' canonical paths start with "\\?\": not for showing or comparing.
fn plain(path: &Path) -> String {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\UNC\") {
        Some(rest) => format!(r"\\{rest}"),
        None => text.strip_prefix(r"\\?\").unwrap_or(&text).to_string(),
    }
}

fn slashed(path: &Path) -> String {
    plain(path).replace('\\', "/")
}

/// The path as written by the UI or in a conversation ("~/x", either slash).
fn expand(path: &str) -> PathBuf {
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    match (path.strip_prefix("~/"), home) {
        (Some(rest), Some(home)) => PathBuf::from(crate::files::native(&format!("{}/{rest}", home.to_string_lossy()))),
        _ => PathBuf::from(crate::files::native(path)),
    }
}

/// The real place of a file, links resolved; it need not exist yet.
fn real(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    if let Ok(found) = fs::canonicalize(path) {
        return Some(found);
    }
    // A link that leads nowhere must not be written through.
    if fs::symlink_metadata(path).is_ok() {
        return None;
    }
    let name = path.file_name()?;
    Some(fs::canonicalize(path.parent()?).ok()?.join(name))
}

/// The file's real place and the opened folder holding it (the closest one),
/// or None when it is outside all of them.
fn inside(path: &Path, roots: &[PathBuf]) -> Option<(PathBuf, PathBuf)> {
    let file = real(path)?;
    let root = roots
        .iter()
        .filter(|root| file.starts_with(root) && file != **root)
        .max_by_key(|root| root.components().count())?
        .clone();
    Some((file, root))
}

// ---- reading and writing text ---------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Debug)]
enum Encoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
    /// Not Unicode: shown, never written.
    Other,
}

impl Encoding {
    fn name(self) -> &'static str {
        match self {
            Encoding::Utf8 => "utf-8",
            Encoding::Utf8Bom => "utf-8-bom",
            Encoding::Utf16Le => "utf-16le",
            Encoding::Utf16Be => "utf-16be",
            Encoding::Other => "other",
        }
    }
}

fn decode(bytes: &[u8]) -> (String, Encoding) {
    let utf16 = |rest: &[u8], big: bool| {
        if rest.len() % 2 != 0 {
            return None;
        }
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|c| if big { u16::from_be_bytes([c[0], c[1]]) } else { u16::from_le_bytes([c[0], c[1]]) })
            .collect();
        String::from_utf16(&units).ok()
    };
    let lossy = || (String::from_utf8_lossy(bytes).into_owned(), Encoding::Other);
    match bytes {
        [0xEF, 0xBB, 0xBF, rest @ ..] => match std::str::from_utf8(rest) {
            Ok(text) => (text.to_string(), Encoding::Utf8Bom),
            Err(_) => lossy(),
        },
        [0xFF, 0xFE, rest @ ..] => utf16(rest, false).map(|t| (t, Encoding::Utf16Le)).unwrap_or_else(lossy),
        [0xFE, 0xFF, rest @ ..] => utf16(rest, true).map(|t| (t, Encoding::Utf16Be)).unwrap_or_else(lossy),
        _ => match std::str::from_utf8(bytes) {
            Ok(text) => (text.to_string(), Encoding::Utf8),
            Err(_) => lossy(),
        },
    }
}

fn encode(text: &str, encoding: Encoding) -> Vec<u8> {
    match encoding {
        Encoding::Utf8Bom => [&[0xEF, 0xBB, 0xBF], text.as_bytes()].concat(),
        Encoding::Utf16Le => [0xFF, 0xFE].into_iter().chain(text.encode_utf16().flat_map(u16::to_le_bytes)).collect(),
        Encoding::Utf16Be => [0xFE, 0xFF].into_iter().chain(text.encode_utf16().flat_map(u16::to_be_bytes)).collect(),
        Encoding::Utf8 | Encoding::Other => text.as_bytes().to_vec(),
    }
}

fn binary(bytes: &[u8]) -> bool {
    let wide = matches!(bytes, [0xFF, 0xFE, ..] | [0xFE, 0xFF, ..]);
    !wide && bytes[..bytes.len().min(64 * 1024)].contains(&0)
}

/// Each line with the ending it has ("" for a last line without one).
fn lines_of(text: &str) -> Vec<(&str, &str)> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let (mut start, mut i) = (0, 0);
    while i < bytes.len() {
        let end = match bytes[i] {
            b'\n' => 1,
            b'\r' if bytes.get(i + 1) == Some(&b'\n') => 2,
            b'\r' => 1,
            _ => 0,
        };
        if end == 0 {
            i += 1;
            continue;
        }
        out.push((&text[start..i], &text[i..i + end]));
        i += end;
        start = i;
    }
    if start < bytes.len() {
        out.push((&text[start..], ""));
    }
    out
}

/// The text as the editor holds it: every line ending as "\n".
fn normalize(text: &str) -> String {
    lines_of(text).iter().map(|(line, end)| if end.is_empty() { line.to_string() } else { format!("{line}\n") }).collect()
}

/// The most common ending, and what to call the file's style.
fn endings(lines: &[(&str, &str)]) -> (&'static str, &'static str) {
    let count = |e: &str| lines.iter().filter(|(_, end)| *end == e).count();
    let (crlf, lf, cr) = (count("\r\n"), count("\n"), count("\r"));
    let dominant = if crlf > lf && crlf >= cr {
        "\r\n"
    } else if cr > lf && cr > crlf {
        "\r"
    } else if lf == 0 && crlf == 0 && cr == 0 {
        if cfg!(windows) {
            "\r\n"
        } else {
            "\n"
        }
    } else {
        "\n"
    };
    let style = if [crlf, lf, cr].iter().filter(|n| **n > 0).count() > 1 {
        "mixed"
    } else {
        match dominant {
            "\r\n" => "crlf",
            "\r" => "cr",
            _ => "lf",
        }
    };
    (dominant, style)
}

/// The editor's text written with the file's own endings: a line that did not
/// change keeps the one it had, a new line gets the most common one.
fn with_endings(old: &str, new: &str) -> String {
    let before = lines_of(old);
    let after = lines_of(new);
    let (dominant, _) = endings(&before);
    let a: Vec<&str> = before.iter().map(|l| l.0).collect();
    let b: Vec<&str> = after.iter().map(|l| l.0).collect();
    let mut kept: Vec<Option<&str>> = vec![None; after.len()];
    let (mut i, mut j) = (0, 0);
    for op in diff(&a, &b) {
        match op {
            Op::Same => {
                kept[j] = Some(before[i].1);
                i += 1;
                j += 1;
            }
            Op::Del => i += 1,
            Op::Add => j += 1,
        }
    }
    let mut out = String::with_capacity(new.len() + after.len());
    for (n, (line, end)) in after.iter().enumerate() {
        out.push_str(line);
        if !end.is_empty() {
            out.push_str(kept[n].filter(|e| !e.is_empty()).unwrap_or(dominant));
        }
    }
    out
}

/// Write beside the file, then move over it, so it is never half written.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or("No folder to write in")?;
    let name = path.file_name().ok_or("Not a file")?.to_string_lossy();
    let tmp = dir.join(format!(".{name}.{}.ct-download", std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        if let Ok(meta) = fs::metadata(path) {
            if meta.permissions().readonly() {
                return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "the file is read-only"));
            }
            fs::set_permissions(&tmp, meta.permissions())?;
        }
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(|e| format!("Cannot save the file: {e}"))
}

fn hash(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex()[..32].to_string()
}

// ---- differences ----------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Debug)]
enum Op {
    Same,
    Del,
    Add,
}

/// Line differences (Myers). Past `MAX_D` changes the middle is replaced whole.
fn diff(a: &[&str], b: &[&str]) -> Vec<Op> {
    let head = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let tail = a[head..].iter().rev().zip(b[head..].iter().rev()).take_while(|(x, y)| x == y).count();
    let (x, y) = (&a[head..a.len() - tail], &b[head..b.len() - tail]);
    let mut out = vec![Op::Same; head];
    out.extend(myers(x, y).unwrap_or_else(|| [vec![Op::Del; x.len()], vec![Op::Add; y.len()]].concat()));
    out.extend(std::iter::repeat_n(Op::Same, tail));
    out
}

fn myers(a: &[&str], b: &[&str]) -> Option<Vec<Op>> {
    const MAX_D: isize = 2000;
    let (n, m) = (a.len() as isize, b.len() as isize);
    if n == 0 || m == 0 {
        return Some([vec![Op::Del; n as usize], vec![Op::Add; m as usize]].concat());
    }
    let max = (n + m).min(MAX_D);
    let off = max + 1;
    let mut v = vec![0isize; 2 * max as usize + 3];
    // For each d, the furthest x reached on diagonals -d..=d.
    let mut trace: Vec<Vec<isize>> = Vec::new();
    for d in 0..=max {
        let mut k = -d;
        while k <= d {
            let down = k == -d || (k != d && v[(off + k - 1) as usize] < v[(off + k + 1) as usize]);
            let mut x = if down { v[(off + k + 1) as usize] } else { v[(off + k - 1) as usize] + 1 };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[(off + k) as usize] = x;
            if x >= n && y >= m {
                return Some(walk_back(&trace, n, m, d));
            }
            k += 2;
        }
        trace.push((-d..=d).map(|k| v[(off + k) as usize]).collect());
    }
    None
}

fn walk_back(trace: &[Vec<isize>], n: isize, m: isize, d: isize) -> Vec<Op> {
    let mut ops = Vec::new();
    let (mut x, mut y) = (n, m);
    for d in (1..=d).rev() {
        let prev = &trace[d as usize - 1];
        let at = |k: isize| prev[(k + d - 1) as usize];
        let k = x - y;
        let down = k == -d || (k != d && at(k - 1) < at(k + 1));
        let from_k = if down { k + 1 } else { k - 1 };
        let from_x = at(from_k);
        let from_y = from_x - from_k;
        let start_x = if down { from_x } else { from_x + 1 };
        while x > start_x {
            ops.push(Op::Same);
            x -= 1;
        }
        ops.push(if down { Op::Add } else { Op::Del });
        x = from_x;
        y = from_y;
    }
    ops.extend(std::iter::repeat_n(Op::Same, x as usize));
    ops.reverse();
    ops
}

#[derive(Serialize, Clone, Default)]
pub struct Diff {
    pub added: usize,
    pub removed: usize,
    /// Unified hunks, three lines of context.
    pub hunks: String,
}

pub(crate) fn unified(before: &str, after: &str) -> Diff {
    let a: Vec<&str> = lines_of(before).iter().map(|l| l.0).collect();
    let b: Vec<&str> = lines_of(after).iter().map(|l| l.0).collect();
    let ops = diff(&a, &b);
    let mut out = Diff::default();
    // Where each op sits in the old and new text.
    let mut at = Vec::with_capacity(ops.len());
    let (mut i, mut j) = (0, 0);
    for op in &ops {
        at.push((i, j));
        match op {
            Op::Same => {
                i += 1;
                j += 1;
            }
            Op::Del => {
                out.removed += 1;
                i += 1;
            }
            Op::Add => {
                out.added += 1;
                j += 1;
            }
        }
    }
    let changed: Vec<usize> = (0..ops.len()).filter(|&n| ops[n] != Op::Same).collect();
    let mut n = 0;
    while n < changed.len() {
        let start = changed[n].saturating_sub(3);
        let mut last = changed[n];
        while n + 1 < changed.len() && changed[n + 1] - last <= 7 {
            n += 1;
            last = changed[n];
        }
        n += 1;
        let end = (last + 4).min(ops.len());
        let old_len = ops[start..end].iter().filter(|o| **o != Op::Add).count();
        let new_len = ops[start..end].iter().filter(|o| **o != Op::Del).count();
        let (i, j) = at[start];
        out.hunks.push_str(&format!("@@ -{},{old_len} +{},{new_len} @@\n", i + usize::from(old_len > 0), j + usize::from(new_len > 0)));
        for k in start..end {
            let (i, j) = at[k];
            let (sign, line) = match ops[k] {
                Op::Same => (' ', a[i]),
                Op::Del => ('-', a[i]),
                Op::Add => ('+', b[j]),
            };
            out.hunks.push(sign);
            out.hunks.push_str(line);
            out.hunks.push('\n');
        }
    }
    out
}

/// At most `max` bytes, cut at a line end, saying so.
fn clip(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut cut = max;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    let cut = text[..cut].rfind('\n').map(|n| n + 1).unwrap_or(cut);
    format!("{}[diff cut here: read the file]\n", &text[..cut])
}

// ---- the log --------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone)]
pub struct Entry {
    id: u32,
    at: u64,
    /// Full path, with "/".
    path: String,
    added: usize,
    removed: usize,
    hunks: String,
    /// Names of the stored texts.
    before: String,
    after: String,
    /// Claude has been told.
    seen: bool,
}

#[derive(Serialize, Deserialize, Default)]
struct Log {
    root: String,
    next: u32,
    entries: Vec<Entry>,
}

fn key(path: &str) -> String {
    let path = path.replace('\\', "/");
    let path = path.trim_end_matches('/');
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_string()
    }
}

fn under(path: &str, root: &str) -> bool {
    let (path, root) = (key(path), key(root));
    path == root || path.starts_with(&format!("{root}/"))
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The logs and stored texts, in one folder.
struct Store(PathBuf);

impl Store {
    fn app() -> Result<Store, String> {
        DATA.get().cloned().map(Store).ok_or_else(|| "The app's data folder is not known.".to_string())
    }

    fn log_file(&self, root: &str) -> PathBuf {
        let key = key(root);
        let tail: String = key.rsplit('/').next().unwrap_or("project").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect();
        self.0.join(format!("{tail}-{}.json", &hash(key.as_bytes())[..16]))
    }

    fn read(&self, file: &Path) -> Log {
        fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    fn logs(&self) -> Vec<(PathBuf, Log)> {
        let Ok(dir) = fs::read_dir(&self.0) else { return Vec::new() };
        dir.flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "json"))
            .map(|p| {
                let log = self.read(&p);
                (p, log)
            })
            .collect()
    }

    fn write(&self, file: &Path, log: &Log) -> Result<(), String> {
        fs::create_dir_all(&self.0).map_err(|e| e.to_string())?;
        write_atomic(file, &serde_json::to_vec(log).map_err(|e| e.to_string())?)
    }

    fn keep(&self, text: &str) -> Result<String, String> {
        let name = hash(text.as_bytes());
        let dir = self.0.join("texts");
        let file = dir.join(&name);
        if !file.is_file() {
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let packed = zstd::encode_all(text.as_bytes(), 3).map_err(|e| e.to_string())?;
            write_atomic(&file, &packed)?;
        }
        Ok(name)
    }

    fn text(&self, name: &str) -> Result<String, String> {
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("No such version".into());
        }
        let packed = fs::read(self.0.join("texts").join(name)).map_err(|_| "That version is no longer kept".to_string())?;
        let bytes = zstd::decode_all(&packed[..]).map_err(|e| e.to_string())?;
        String::from_utf8(bytes).map_err(|e| e.to_string())
    }

    /// Note one save. `before` and `after` are the editor's text.
    fn record(&self, root: &str, path: &str, before: &str, after: &str) -> Result<(), String> {
        let file = self.log_file(root);
        let mut log = self.read(&file);
        let diff = unified(before, after);
        log.root = root.to_string();
        log.next += 1;
        log.entries.push(Entry {
            id: log.next,
            at: now(),
            path: path.to_string(),
            added: diff.added,
            removed: diff.removed,
            hunks: clip(&diff.hunks, MAX_HUNKS),
            before: self.keep(before)?,
            after: self.keep(after)?,
            seen: false,
        });
        let dropped = log.entries.len() > MAX_ENTRIES;
        if dropped {
            log.entries.drain(..log.entries.len() - MAX_ENTRIES);
        }
        self.write(&file, &log)?;
        if dropped {
            self.sweep();
        }
        Ok(())
    }

    /// Move the saves of files that moved into `root`'s record.
    fn carry(&self, moves: &[(String, String)], root: &str) -> Result<(), String> {
        let target = self.log_file(root);
        let mut into = self.read(&target);
        into.root = root.to_string();
        let mut left = Vec::new();
        for (file, mut log) in self.logs() {
            if file == target {
                continue;
            }
            let (mut going, staying): (Vec<Entry>, Vec<Entry>) = std::mem::take(&mut log.entries)
                .into_iter()
                .partition(|e| moves.iter().any(|(from, _)| under(&e.path, from)));
            if going.is_empty() {
                continue;
            }
            for entry in &mut going {
                if let Some((from, to)) = moves.iter().find(|(from, _)| under(&entry.path, from)) {
                    let tail: String = entry.path.chars().skip(from.chars().count()).collect();
                    entry.path = format!("{to}{tail}").replace('\\', "/");
                }
                into.next += 1;
                entry.id = into.next;
            }
            into.entries.append(&mut going);
            log.entries = staying;
            left.push((file, log));
        }
        if left.is_empty() {
            return Ok(());
        }
        // Written where they go before they leave where they were.
        self.write(&target, &into)?;
        for (file, log) in left {
            self.write(&file, &log)?;
        }
        Ok(())
    }

    /// Delete stored texts no log mentions any more.
    fn sweep(&self) {
        let used: std::collections::HashSet<String> =
            self.logs().into_iter().flat_map(|(_, log)| log.entries.into_iter().flat_map(|e| [e.before, e.after])).collect();
        let Ok(dir) = fs::read_dir(self.0.join("texts")) else { return };
        for file in dir.flatten() {
            if !used.contains(&file.file_name().to_string_lossy().into_owned()) {
                let _ = fs::remove_file(file.path());
            }
        }
    }

    /// The saves of one file, newest first.
    fn history(&self, path: &str) -> Vec<Entry> {
        let mut out: Vec<Entry> = self
            .logs()
            .into_iter()
            .flat_map(|(_, log)| log.entries)
            .filter(|e| key(&e.path) == key(path))
            .collect();
        out.sort_by_key(|e| std::cmp::Reverse((e.at, e.id)));
        out
    }

    /// The note for Claude about saves under `dir` it has not heard of, which
    /// are then marked as told. None when there is nothing to say.
    fn note(&self, dir: &str) -> Option<String> {
        let mut fresh: Vec<Entry> = Vec::new();
        for (file, mut log) in self.logs() {
            let mut touched = false;
            for entry in &mut log.entries {
                if !entry.seen && under(&entry.path, dir) {
                    fresh.push(entry.clone());
                    entry.seen = true;
                    touched = true;
                }
            }
            if touched && self.write(&file, &log).is_err() {
                return None;
            }
        }
        fresh.sort_by_key(|e| (key(&e.path), e.at, e.id));

        let mut blocks = Vec::new();
        let mut i = 0;
        while i < fresh.len() {
            let path = fresh[i].path.clone();
            let mut j = i;
            while j < fresh.len() && key(&fresh[j].path) == key(&path) {
                j += 1;
            }
            // Saves that follow on from each other count as one change; where
            // something else changed the file in between, they stay apart.
            let mut runs: Vec<(&str, &str)> = Vec::new();
            for e in &fresh[i..j] {
                match runs.last_mut() {
                    Some(run) if run.1 == e.before => run.1 = &e.after,
                    _ => runs.push((&e.before, &e.after)),
                }
            }
            let mut change = Diff::default();
            for (before, after) in runs {
                let (Ok(before), Ok(after)) = (self.text(before), self.text(after)) else { continue };
                let diff = unified(&before, &after);
                change.added += diff.added;
                change.removed += diff.removed;
                change.hunks.push_str(&diff.hunks);
            }
            if !change.hunks.is_empty() {
                let rel = key(&path).strip_prefix(&format!("{}/", key(dir))).map(|r| path[path.len() - r.len()..].to_string()).unwrap_or(path);
                blocks.push((rel, change));
            }
            i = j;
        }
        if blocks.is_empty() {
            return None;
        }

        let mut note = String::from(
            "Note from Claude Terminal: the user edited these files by hand in the app's editor since you last saw them. Keep their changes, and read a file again before editing it.\n",
        );
        for (rel, change) in blocks {
            let head = format!("\n{rel} (+{} -{})", change.added, change.removed);
            let body = clip(&change.hunks, NOTE_FILE_MAX);
            if note.len() + head.len() + body.len() <= NOTE_MAX {
                note.push_str(&format!("{head}\n{body}"));
            } else {
                note.push_str(&format!("{head}: read the file\n"));
                if note.len() > NOTE_MAX {
                    note.push_str("\nMore files: call manual_edits.\n");
                    break;
                }
            }
        }
        Some(note)
    }
}

/// Files moved (`from`, `to`): their saves are recorded under `root` now.
pub(crate) fn carry(moves: &[(String, String)], root: &str) -> Result<(), String> {
    if moves.is_empty() {
        return Ok(());
    }
    let _guard = LOCK.lock().map_err(|_| "busy")?;
    Store::app()?.carry(moves, &root.replace('\\', "/"))
}

/// What to add to Claude's context with the prompt just sent in this terminal.
pub(crate) fn note_for(session: u32, payload: &Value) -> Option<String> {
    let text = |k: &str| payload.get(k).and_then(Value::as_str).unwrap_or("");
    // Not the app's own messages to Claude (a finished background task).
    if text("hook_event_name") != "UserPromptSubmit" || text("prompt").trim_start().starts_with("<task-notification>") {
        return None;
    }
    let dir = pane_dir(session).or_else(|| Some(PathBuf::from(text("cwd"))).filter(|p| p.is_dir()))?;
    let dir = fs::canonicalize(dir).ok()?;
    let _guard = LOCK.lock().ok()?;
    Store::app().ok()?.note(&slashed(&dir))
}

// ---- the MCP tool ---------------------------------------------------------------------

pub(crate) fn instructions() -> &'static str {
    "\n- The user can edit files by hand in Claude Terminal. A short note arrives with their next prompt when they did; manual_edits lists the recent ones."
}

pub(crate) fn tools() -> Vec<Value> {
    vec![crate::brain::tool(
        "manual_edits",
        "Files the user edited by hand in Claude Terminal's editor, newest first, with what changed. Use it when a file differs from what you last wrote or read.",
        json!({
            "project": { "type": "string", "description": "The project folder: your working directory, as a full path" },
            "limit": { "type": "integer", "description": "How many saves to return (default 10, at most 30)" },
        }),
        &["project"],
    )]
}

pub(crate) fn call(name: &str, args: &Value) -> Option<Result<String, String>> {
    if name != "manual_edits" {
        return None;
    }
    let project = args.get("project").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(10).clamp(1, 30) as usize;
    Some(list(&project, limit))
}

fn list(project: &str, limit: usize) -> Result<String, String> {
    if project.is_empty() {
        return Err("Give the project folder.".into());
    }
    let dir = fs::canonicalize(expand(project)).map(|p| slashed(&p)).map_err(|_| "No such folder.".to_string())?;
    let store = Store::app()?;
    let mut entries: Vec<Entry> = store.logs().into_iter().flat_map(|(_, log)| log.entries).filter(|e| under(&e.path, &dir)).collect();
    entries.sort_by_key(|e| std::cmp::Reverse((e.at, e.id)));
    if entries.is_empty() {
        return Ok("The user has not edited any file of this project by hand.".into());
    }
    let mut out = String::new();
    for e in entries.iter().take(limit) {
        let ago = now().saturating_sub(e.at) / 60_000;
        let block = format!("{} ({ago} min ago, +{} -{})\n{}\n", e.path, e.added, e.removed, clip(&e.hunks, NOTE_FILE_MAX));
        if out.len() + block.len() > 3 * NOTE_MAX {
            out.push_str("Older saves left out.\n");
            break;
        }
        out.push_str(&block);
    }
    Ok(out)
}

// ---- the commands the editor uses -----------------------------------------------------

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    /// "text", "image", "pdf", "binary", "large", "folder" or "missing".
    kind: &'static str,
    text: String,
    /// `data:` URL for images.
    data: String,
    size: u64,
    /// Names the file's bytes, to notice later changes.
    hash: String,
    encoding: &'static str,
    /// "lf", "crlf", "cr" or "mixed".
    eol: &'static str,
    writable: bool,
    /// Why it cannot be written.
    reason: String,
}

fn open(path: &Path, roots: &[PathBuf]) -> Result<Opened, String> {
    let mut view = Opened { encoding: "utf-8", eol: "lf", ..Opened::default() };
    let meta = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            view.kind = "missing";
            return Ok(view);
        }
        Err(e) => return Err(format!("Cannot open file: {e}")),
    };
    if meta.is_dir() {
        view.kind = "folder";
        return Ok(view);
    }
    view.size = meta.len();
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    if ext == "pdf" {
        view.kind = if view.size <= MAX_PDF { "pdf" } else { "large" };
        return Ok(view);
    }
    if let Some(mime) = crate::files::image_mime(path).filter(|_| ext != "svg") {
        if view.size > MAX_IMAGE {
            view.kind = "large";
            return Ok(view);
        }
        let bytes = fs::read(path).map_err(|e| e.to_string())?;
        view.kind = "image";
        view.data = format!("data:{mime};base64,{}", crate::files::base64(&bytes));
        return Ok(view);
    }
    if view.size > MAX_EDIT {
        view.kind = "large";
        return Ok(view);
    }
    let bytes = fs::read(path).map_err(|e| format!("Cannot open file: {e}"))?;
    if binary(&bytes) {
        view.kind = "binary";
        return Ok(view);
    }
    let (text, encoding) = decode(&bytes);
    view.kind = "text";
    view.hash = hash(&bytes);
    view.encoding = encoding.name();
    view.eol = endings(&lines_of(&text)).1;
    view.text = normalize(&text);
    view.reason = if encoding == Encoding::Other {
        "Not saved as UTF-8 or UTF-16, so it is shown to read only.".into()
    } else if inside(path, roots).is_none() {
        "Outside the folders open in a terminal, so it is shown to read only.".into()
    } else if meta.permissions().readonly() {
        "The file is marked read-only.".into()
    } else {
        String::new()
    };
    view.writable = view.reason.is_empty();
    Ok(view)
}

/// The Files list shows `dir` as the project, maybe with no terminal in it yet
/// (the start page): its files may be edited.
#[tauri::command(async)]
pub fn editor_folder(dir: String) {
    let dir = expand(&dir);
    if dir.is_absolute() && dir.is_dir() {
        add_root(&dir);
    }
}

#[tauri::command(async)]
pub fn editor_open(path: String) -> Result<Opened, String> {
    open(&expand(&path), &open_roots())
}

/// The raw bytes of a PDF, for the webview's own reader.
#[tauri::command(async)]
pub fn editor_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    let path = expand(&path);
    let meta = fs::metadata(&path).map_err(|e| format!("Cannot open file: {e}"))?;
    let pdf = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("pdf"));
    if !meta.is_file() || !pdf || meta.len() > MAX_PDF {
        return Err("Not a PDF that can be shown".into());
    }
    fs::read(&path).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

#[derive(Serialize)]
pub struct Stat {
    exists: bool,
    modified: u64,
    size: u64,
}

/// Cheap check for changes while a file is on screen.
#[tauri::command(async)]
pub fn editor_stat(path: String) -> Stat {
    let meta = fs::metadata(expand(&path)).ok();
    let modified = meta.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok());
    Stat { exists: meta.is_some(), modified: modified.map(|d| d.as_millis() as u64).unwrap_or(0), size: meta.map(|m| m.len()).unwrap_or(0) }
}

#[derive(Serialize)]
pub struct Saved {
    /// False: the file changed on disk since it was opened; nothing was written.
    saved: bool,
    hash: String,
}

/// Write the editor's text to the file, unless it changed since it was read
/// (`base` is the hash then) and `force` is not set.
fn save(store: &Store, roots: &[PathBuf], path: &Path, text: &str, base: &str, encoding: &str, force: bool) -> Result<Saved, String> {
    let (file, root) = inside(path, roots).ok_or("This file is outside the folders open in a terminal, so it is not saved.")?;
    let current = match fs::read(&file) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("Cannot read the file: {e}")),
    };
    let current_hash = current.as_deref().map(hash).unwrap_or_default();
    if current_hash != base && !force {
        return Ok(Saved { saved: false, hash: current_hash });
    }
    let (old, mut kind) = match &current {
        Some(bytes) => decode(bytes),
        None => (String::new(), match encoding {
            "utf-8-bom" => Encoding::Utf8Bom,
            "utf-16le" => Encoding::Utf16Le,
            "utf-16be" => Encoding::Utf16Be,
            _ => Encoding::Utf8,
        }),
    };
    if kind == Encoding::Other || current.as_deref().is_some_and(binary) {
        return Err("The file on disk is not plain UTF-8 or UTF-16 text any more, so it is not overwritten.".into());
    }
    // An empty file has no byte order mark to read back.
    if current.as_deref().is_some_and(<[u8]>::is_empty) {
        kind = Encoding::Utf8;
    }
    let bytes = encode(&with_endings(&old, text), kind);
    let new_hash = hash(&bytes);
    if current.as_deref() == Some(&bytes[..]) {
        return Ok(Saved { saved: true, hash: new_hash });
    }
    write_atomic(&file, &bytes)?;
    // The file is saved whatever happens to the log.
    if let Err(err) = store.record(&slashed(&root), &slashed(&file), &normalize(&old), &normalize(text)) {
        eprintln!("[edits] could not log the save: {err}");
    }
    Ok(Saved { saved: true, hash: new_hash })
}

#[tauri::command(async)]
pub fn editor_save(path: String, text: String, base: String, encoding: String, force: bool) -> Result<Saved, String> {
    let _guard = LOCK.lock().map_err(|_| "busy")?;
    save(&Store::app()?, &open_roots(), &expand(&path), &text, &base, &encoding, force)
}

#[derive(Serialize)]
pub struct HistoryRow {
    id: u32,
    at: u64,
    added: usize,
    removed: usize,
    hunks: String,
    before: String,
    after: String,
}

#[tauri::command(async)]
pub fn editor_history(path: String) -> Result<Vec<HistoryRow>, String> {
    let file = real(&expand(&path)).ok_or("No such file")?;
    let rows = Store::app()?.history(&slashed(&file));
    Ok(rows
        .into_iter()
        .map(|e| HistoryRow { id: e.id, at: e.at, added: e.added, removed: e.removed, hunks: e.hunks, before: e.before, after: e.after })
        .collect())
}

/// The text of one stored version (a `before` or `after` of the history).
#[tauri::command(async)]
pub fn editor_version(name: String) -> Result<String, String> {
    Store::app()?.text(&name)
}

#[tauri::command(async)]
pub fn editor_diff(before: String, after: String) -> Diff {
    let mut diff = unified(&before, &after);
    diff.hunks = clip(&diff.hunks, 400 * 1024);
    diff
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A project folder and a data folder of their own, removed afterwards.
    struct Temp(PathBuf);
    impl Temp {
        fn new(name: &str) -> Temp {
            let dir = std::env::temp_dir().join(format!("ct-edits-{name}-{}-{}", std::process::id(), now()));
            fs::create_dir_all(dir.join("project/src")).unwrap();
            fs::create_dir_all(dir.join("outside")).unwrap();
            Temp(fs::canonicalize(dir).unwrap())
        }
        fn project(&self) -> PathBuf {
            self.0.join("project")
        }
        fn store(&self) -> Store {
            Store(self.0.join("data"))
        }
        fn roots(&self) -> Vec<PathBuf> {
            vec![self.project()]
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn put(path: &Path, bytes: &[u8]) -> String {
        fs::write(path, bytes).unwrap();
        hash(bytes)
    }

    #[test]
    fn only_files_inside_opened_folders_are_written() {
        let t = Temp::new("paths");
        let roots = t.roots();
        put(&t.project().join("src/a.txt"), b"a");
        put(&t.0.join("outside/b.txt"), b"b");
        assert!(inside(&t.project().join("src/a.txt"), &roots).is_some());
        assert!(inside(&t.project().join("src/new.txt"), &roots).is_some());
        assert!(inside(&t.0.join("outside/b.txt"), &roots).is_none());
        assert!(inside(&t.project().join("src/../../outside/b.txt"), &roots).is_none());
        assert!(inside(&t.project().join("../outside/new.txt"), &roots).is_none());
        assert!(inside(Path::new("src/a.txt"), &roots).is_none());
        assert!(inside(&t.project(), &roots).is_none());
        let refused = save(&t.store(), &roots, &t.0.join("outside/b.txt"), "x", &hash(b"b"), "utf-8", true);
        assert!(refused.is_err());
        assert_eq!(fs::read(t.0.join("outside/b.txt")).unwrap(), b"b");
    }

    #[test]
    fn saves_of_moved_files_are_recorded_where_they_went() {
        let t = Temp::new("carry");
        let store = t.store();
        store.record("/data/chats", "/data/chats/notes.md", "a", "b").unwrap();
        store.record("/data/chats", "/data/chats/kept.md", "a", "b").unwrap();
        store.carry(&[("/data/chats/notes.md".into(), "/work/shop/notes.md".into())], "/work/shop").unwrap();
        assert_eq!(store.history("/work/shop/notes.md").len(), 1);
        assert!(store.history("/data/chats/notes.md").is_empty());
        assert_eq!(store.history("/data/chats/kept.md").len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn links_leading_outside_are_refused() {
        let t = Temp::new("links");
        put(&t.0.join("outside/b.txt"), b"b");
        std::os::unix::fs::symlink(t.0.join("outside/b.txt"), t.project().join("link.txt")).unwrap();
        std::os::unix::fs::symlink(t.0.join("outside"), t.project().join("dir")).unwrap();
        assert!(inside(&t.project().join("link.txt"), &t.roots()).is_none());
        assert!(inside(&t.project().join("dir/b.txt"), &t.roots()).is_none());
        assert!(inside(&t.project().join("dir/new.txt"), &t.roots()).is_none());
    }

    #[test]
    fn line_endings_bom_and_final_newline_stay() {
        let t = Temp::new("endings");
        let path = t.project().join("a.txt");
        let cases: [(&[u8], &str, &[u8]); 6] = [
            (b"one\r\ntwo\r\n", "one\ntwo\nthree\n", b"one\r\ntwo\r\nthree\r\n"),
            (b"one\ntwo", "one\nTWO", b"one\nTWO"),
            (b"\xEF\xBB\xBFone\r\n", "uno\n", b"\xEF\xBB\xBFuno\r\n"),
            // Mixed: each unchanged line keeps its own ending.
            (b"a\r\nb\nc\r\nd\r\n", "a\nb\nC\nd\n", b"a\r\nb\nC\r\nd\r\n"),
            (b"a\nb\n", "a\nb", b"a\nb"),
            (b"\xFF\xFEa\0\r\0\n\0", "b\n", b"\xFF\xFEb\0\r\0\n\0"),
        ];
        for (before, text, after) in cases {
            let base = put(&path, before);
            let out = save(&t.store(), &t.roots(), &path, text, &base, "utf-8", false).unwrap();
            assert!(out.saved);
            assert_eq!(fs::read(&path).unwrap(), after, "{before:?}");
            assert_eq!(out.hash, hash(after));
        }
    }

    #[test]
    fn opening_reports_the_format_and_refuses_what_is_not_text() {
        let t = Temp::new("open");
        let path = t.project().join("a.txt");
        put(&path, b"\xEF\xBB\xBFa\r\nb\r\n");
        let view = open(&path, &t.roots()).unwrap();
        assert_eq!((view.kind, view.encoding, view.eol, view.text.as_str(), view.writable), ("text", "utf-8-bom", "crlf", "a\nb\n", true));
        put(&path, b"caf\xE9\n");
        let view = open(&path, &t.roots()).unwrap();
        assert_eq!((view.encoding, view.writable), ("other", false));
        put(&path, b"a\0b");
        assert_eq!(open(&path, &t.roots()).unwrap().kind, "binary");
        assert_eq!(open(&t.project().join("gone.txt"), &t.roots()).unwrap().kind, "missing");
        assert_eq!(open(&t.project(), &t.roots()).unwrap().kind, "folder");
        put(&t.0.join("outside/b.txt"), b"b");
        assert!(!open(&t.0.join("outside/b.txt"), &t.roots()).unwrap().writable);
    }

    #[test]
    fn a_change_on_disk_is_not_overwritten_unasked() {
        let t = Temp::new("conflict");
        let path = t.project().join("a.txt");
        let base = put(&path, b"old\n");
        put(&path, b"theirs\n");
        let out = save(&t.store(), &t.roots(), &path, "mine\n", &base, "utf-8", false).unwrap();
        assert!(!out.saved);
        assert_eq!(out.hash, hash(b"theirs\n"));
        assert_eq!(fs::read(&path).unwrap(), b"theirs\n");
        assert!(save(&t.store(), &t.roots(), &path, "mine\n", &base, "utf-8", true).unwrap().saved);
        assert_eq!(fs::read(&path).unwrap(), b"mine\n");
        // A deleted file is a change too.
        fs::remove_file(&path).unwrap();
        assert!(!save(&t.store(), &t.roots(), &path, "mine\n", &hash(b"mine\n"), "utf-8", false).unwrap().saved);
        assert!(!path.exists());
        // No temporary files are left behind.
        assert!(fs::read_dir(t.project()).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().ends_with(".ct-download")));
    }

    #[test]
    fn saves_are_logged_and_told_once() {
        let t = Temp::new("log");
        let store = t.store();
        let path = t.project().join("src/a.txt");
        let dir = slashed(&t.project());
        let base = put(&path, b"1\n2\n3\n");
        let first = save(&store, &t.roots(), &path, "1\ntwo\n3\n", &base, "utf-8", false).unwrap();
        save(&store, &t.roots(), &path, "1\ntwo\n3\n4\n", &first.hash, "utf-8", false).unwrap();

        let history = store.history(&slashed(&path));
        assert_eq!(history.len(), 2);
        assert_eq!((history[0].added, history[0].removed), (1, 0));
        assert!(history[1].hunks.contains("-2\n+two\n"));
        assert_eq!(store.text(&history[1].before).unwrap(), "1\n2\n3\n");

        // Another project hears nothing.
        assert!(store.note(&slashed(&t.0.join("outside"))).is_none());
        let note = store.note(&dir).unwrap();
        assert!(note.contains("\nsrc/a.txt (+2 -1)\n"), "{note}");
        assert!(note.contains("-2\n+two\n") && note.contains("+4\n"), "{note}");
        assert!(store.note(&dir).is_none());

        // Changed and changed back: nothing to say.
        let now_hash = hash(&fs::read(&path).unwrap());
        let a = save(&store, &t.roots(), &path, "x\n", &now_hash, "utf-8", false).unwrap();
        save(&store, &t.roots(), &path, "1\ntwo\n3\n4\n", &a.hash, "utf-8", false).unwrap();
        assert!(store.note(&dir).is_none());
    }

    #[test]
    fn a_long_change_is_cut_in_the_note() {
        let t = Temp::new("long");
        let store = t.store();
        let dir = slashed(&t.project());
        for n in 0..6 {
            let path = t.project().join(format!("f{n}.txt"));
            let base = put(&path, b"");
            let text: String = (0..800).map(|i| format!("line {i}\n")).collect();
            save(&store, &t.roots(), &path, &text, &base, "utf-8", false).unwrap();
        }
        let note = store.note(&dir).unwrap();
        assert!(note.len() < NOTE_MAX + 400, "{}", note.len());
        assert!(note.contains("read the file") && note.contains("f5.txt"));
    }

    #[test]
    fn differences_rebuild_the_new_text() {
        // Small random-ish inputs: applying the ops to `a` must give `b`.
        let mut seed = 7u32;
        let mut rand = move |n: u32| {
            seed = seed.wrapping_mul(1103515245).wrapping_add(12345);
            (seed >> 16) % n
        };
        let words = ["a", "b", "c", "d"];
        for _ in 0..500 {
            let a: Vec<&str> = (0..rand(12)).map(|_| words[rand(4) as usize]).collect();
            let b: Vec<&str> = (0..rand(12)).map(|_| words[rand(4) as usize]).collect();
            let (mut i, mut j, mut built) = (0, 0, Vec::new());
            for op in diff(&a, &b) {
                match op {
                    Op::Same => {
                        assert_eq!(a[i], b[j]);
                        built.push(a[i]);
                        i += 1;
                        j += 1;
                    }
                    Op::Del => i += 1,
                    Op::Add => {
                        built.push(b[j]);
                        j += 1;
                    }
                }
            }
            assert_eq!((i, built), (a.len(), b), "{a:?}");
        }
        let d = unified("a\nb\nc\n", "a\nB\nc\n");
        assert_eq!(d.hunks, "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n");
    }
}
