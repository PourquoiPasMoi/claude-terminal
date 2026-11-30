//! Copying a project between computers as one packed stream.
//!
//! The receiving computer lists the project's files over there, keeps the
//! ones that are missing here or newer there, and asks for exactly those.
//! The sending computer packs them into blocks of about a megabyte (many
//! small files share a block), compresses each block and sends them down a
//! single stream, so a project of thousands of files costs one request
//! instead of thousands. Packages and build output are never listed: they
//! are rebuilt on the computer the project arrives on (see `setup.rs`).
//!
//! A file is written aside and moved into place only when complete, with the
//! other computer's modification time, so a copy that stops (a pause, the
//! app closing, the network dropping) carries on from where it was.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use iroh::endpoint::SendStream;
use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, State};
use tokio::sync::mpsc;

use crate::link::Link;
use crate::netsync::{SKIP_DIRS, enc, known_projects, link, query, safe, same_path, NetSync};

const BLOCK: usize = 1024 * 1024;
const CHUNK: usize = 256 * 1024;
/// No block is ever bigger than this once unpacked.
const BLOCK_MAX: usize = 4 * 1024 * 1024;
const LEVEL: i32 = 3;
const PART: &str = ".ct-download";

const FILE: u8 = 1;
const DATA: u8 = 2;
const END: u8 = 3;
const FAIL: u8 = 4;

// ---- packing (the computer that has the project) ---------------------------------------

/// Gathers records into blocks and hands each compressed block to `sink`
/// (which returns false when nobody is listening any more).
struct Packer<F: FnMut(Vec<u8>) -> bool> {
    block: Vec<u8>,
    sink: F,
    open: bool,
}

impl<F: FnMut(Vec<u8>) -> bool> Packer<F> {
    fn new(sink: F) -> Self {
        Packer { block: Vec::with_capacity(BLOCK + CHUNK), sink, open: true }
    }

    fn flush(&mut self) {
        if self.block.is_empty() || !self.open {
            return;
        }
        let Ok(packed) = zstd::bulk::compress(&self.block, LEVEL) else {
            self.open = false;
            return;
        };
        let mut frame = Vec::with_capacity(packed.len() + 8);
        frame.extend_from_slice(&(packed.len() as u32).to_be_bytes());
        frame.extend_from_slice(&(self.block.len() as u32).to_be_bytes());
        frame.extend_from_slice(&packed);
        self.block.clear();
        self.open = (self.sink)(frame);
    }

    fn record(&mut self, kind: u8, parts: &[&[u8]]) {
        let size: usize = 1 + parts.iter().map(|p| p.len()).sum::<usize>();
        if self.block.len() + size > BLOCK {
            self.flush();
        }
        self.block.push(kind);
        for part in parts {
            self.block.extend_from_slice(part);
        }
    }

    fn fail(&mut self, message: &str) {
        let text: String = message.chars().take(300).collect();
        self.record(FAIL, &[&(text.len() as u16).to_be_bytes(), text.as_bytes()]);
    }

    /// Pack one file of the project. Returns false once the stream is gone.
    fn file(&mut self, base: &Path, rel: &str) -> bool {
        let path = base.join(rel);
        let opened = fs::symlink_metadata(&path).and_then(|meta| {
            if !meta.is_file() {
                return Err(std::io::Error::other("not a file"));
            }
            Ok((File::open(&path)?, meta))
        });
        let (mut file, meta) = match opened {
            Ok(v) => v,
            Err(e) => {
                self.fail(&format!("{rel}: {e}"));
                return self.open;
            }
        };
        let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
        #[cfg(unix)]
        let mode = std::os::unix::fs::PermissionsExt::mode(&meta.permissions());
        #[cfg(not(unix))]
        let mode = 0u32;
        self.record(FILE, &[&(rel.len() as u16).to_be_bytes(), rel.as_bytes(), &modified.to_be_bytes(), &mode.to_be_bytes()]);
        let mut chunk = vec![0u8; CHUNK];
        loop {
            match file.read(&mut chunk) {
                Ok(0) => {
                    self.record(END, &[]);
                    break;
                }
                Ok(n) => self.record(DATA, &[&(n as u32).to_be_bytes(), &chunk[..n]]),
                Err(e) => {
                    self.fail(&format!("{rel}: {e}"));
                    break;
                }
            }
            if !self.open {
                break;
            }
        }
        self.open
    }
}

/// Answer a "/bundle" request: the asked files of a project, packed.
pub(crate) async fn serve(path: &str, body: &[u8], send: &mut SendStream) -> Result<(), String> {
    let q = query(path);
    let project = q.get("project").cloned().unwrap_or_default();
    // Only the folders of projects this computer has conversations for.
    if project.is_empty() || !known_projects().iter().any(|p| same_path(p, &project)) {
        send.write_all(&403u16.to_be_bytes()).await.map_err(|e| e.to_string())?;
        return send.finish().map_err(|e| e.to_string());
    }
    let wanted: Vec<String> = serde_json::from_slice::<Vec<String>>(body).unwrap_or_default().into_iter().filter(|rel| rel.split('/').all(safe)).collect();
    send.write_all(&200u16.to_be_bytes()).await.map_err(|e| e.to_string())?;
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(8);
    let base = PathBuf::from(&project);
    let producer = tauri::async_runtime::spawn_blocking(move || {
        let mut packer = Packer::new(|frame| tx.blocking_send(frame).is_ok());
        for rel in &wanted {
            if !packer.file(&base, rel) {
                break;
            }
        }
        packer.flush();
    });
    let mut sent = Ok(());
    while let Some(frame) = rx.recv().await {
        if let Err(e) = send.write_all(&frame).await {
            sent = Err(e.to_string());
            break;
        }
    }
    drop(rx);
    let _ = producer.await;
    sent?;
    send.write_all(&[0u8; 8]).await.map_err(|e| e.to_string())?;
    send.finish().map_err(|e| e.to_string())
}

// ---- unpacking (the computer the project comes to) -------------------------------------

struct Writing {
    rel: String,
    file: File,
    part: PathBuf,
    dest: PathBuf,
    modified: u64,
    mode: u32,
}

enum Current {
    Nothing,
    Writing(Writing),
    /// A file that cannot be written here: its data is passed over.
    Skipping,
}

/// Turns blocks back into files under `base`.
struct Unpacker {
    base: PathBuf,
    current: Current,
    copied: usize,
    bytes: u64,
    errors: Vec<String>,
}

struct Cursor<'a>(&'a [u8]);

impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.0.len() < n {
            return Err("the copy arrived damaged".into());
        }
        let (head, rest) = self.0.split_at(n);
        self.0 = rest;
        Ok(head)
    }
    fn u16(&mut self) -> Result<usize, String> {
        Ok(u16::from_be_bytes(self.take(2)?.try_into().unwrap_or_default()) as usize)
    }
    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_be_bytes(self.take(4)?.try_into().unwrap_or_default()))
    }
    fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_be_bytes(self.take(8)?.try_into().unwrap_or_default()))
    }
}

fn part_path(dest: &Path) -> PathBuf {
    let mut name = dest.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(PART);
    dest.with_file_name(name)
}

impl Unpacker {
    fn new(base: PathBuf) -> Self {
        Unpacker { base, current: Current::Nothing, copied: 0, bytes: 0, errors: Vec::new() }
    }

    fn problem(&mut self, text: String) {
        if self.errors.len() < 200 {
            self.errors.push(text);
        }
    }

    /// Give up on the file being written (its unfinished part is removed).
    fn drop_current(&mut self) {
        if let Current::Writing(w) = std::mem::replace(&mut self.current, Current::Nothing) {
            drop(w.file);
            let _ = fs::remove_file(&w.part);
        }
    }

    fn begin(&mut self, rel: &str, modified: u64, mode: u32) {
        self.drop_current();
        // Nothing that gets run or rebuilt is taken from another computer:
        // no packages, no virtual environments, no git hooks.
        let rebuilt = rel.split('/').any(|part| SKIP_DIRS.contains(&part)) || rel.starts_with(".git/hooks/");
        if rebuilt || !rel.split('/').all(safe) {
            self.problem(format!("{rel}: unsafe path, left out"));
            self.current = Current::Skipping;
            return;
        }
        let dest = self.base.join(rel);
        let part = part_path(&dest);
        let made = dest.parent().map(fs::create_dir_all).unwrap_or(Ok(())).and_then(|_| File::create(&part));
        self.current = match made {
            Ok(file) => Current::Writing(Writing { rel: rel.to_string(), file, part, dest, modified, mode }),
            Err(e) => {
                self.problem(format!("{rel}: {e}"));
                Current::Skipping
            }
        };
    }

    fn data(&mut self, bytes: &[u8]) {
        let failed = match &mut self.current {
            Current::Writing(w) => w.file.write_all(bytes).err().map(|e| format!("{}: {e}", w.rel)),
            Current::Nothing | Current::Skipping => None,
        };
        match failed {
            Some(text) => {
                self.problem(text);
                self.drop_current();
                self.current = Current::Skipping;
            }
            None => self.bytes += bytes.len() as u64,
        }
    }

    fn finish(&mut self) {
        let Current::Writing(w) = std::mem::replace(&mut self.current, Current::Nothing) else { return };
        let Writing { rel, mut file, part, dest, modified, mode } = w;
        let placed = file.flush().and_then(|_| {
            drop(file);
            fs::rename(&part, &dest)
        });
        if let Err(e) = placed {
            let _ = fs::remove_file(&part);
            self.problem(format!("{rel}: {e}"));
            return;
        }
        if let Ok(f) = File::options().write(true).open(&dest) {
            let _ = f.set_modified(UNIX_EPOCH + Duration::from_millis(modified));
        }
        #[cfg(unix)]
        if mode & 0o111 != 0 {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(0o755));
        }
        #[cfg(not(unix))]
        let _ = mode;
        self.copied += 1;
    }

    /// One unpacked block: whole records, one after the other.
    fn block(&mut self, raw: &[u8]) -> Result<(), String> {
        let mut c = Cursor(raw);
        while !c.0.is_empty() {
            match c.take(1)?[0] {
                FILE => {
                    let len = c.u16()?;
                    let rel = String::from_utf8_lossy(c.take(len)?).into_owned();
                    let (modified, mode) = (c.u64()?, c.u32()?);
                    self.begin(&rel, modified, mode);
                }
                DATA => {
                    let len = c.u32()? as usize;
                    self.data(c.take(len)?);
                }
                END => self.finish(),
                FAIL => {
                    let len = c.u16()?;
                    let text = String::from_utf8_lossy(c.take(len)?).into_owned();
                    self.drop_current();
                    self.problem(text);
                }
                _ => return Err("the copy arrived damaged".into()),
            }
        }
        Ok(())
    }
}

impl Drop for Unpacker {
    fn drop(&mut self) {
        self.drop_current();
    }
}

// ---- the copy -------------------------------------------------------------------------

#[derive(Serialize, Default, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CopyReport {
    copied: usize,
    skipped: usize,
    bytes: u64,
    errors: Vec<String>,
    /// Stopped before the end (PAUSE, or the app closing).
    stopped: bool,
}

/// Project copies asked to stop, by target folder.
static STOP_COPY: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn copy_stopped(target: &str) -> bool {
    STOP_COPY.lock().map(|s| s.iter().any(|t| t == target)).unwrap_or(false)
}

fn clear_stop(target: &str) {
    if let Ok(mut s) = STOP_COPY.lock() {
        s.retain(|t| t != target);
    }
}

/// Stop a running project copy. What was copied stays; copying the same
/// project again carries on from there.
#[tauri::command]
pub fn netsync_stop_copy(target: String) {
    if let Ok(mut s) = STOP_COPY.lock() {
        s.push(target);
    }
}

/// Whether a file over there still has to come here: missing, or newer there.
fn needs_copy(dest: &Path, size: u64, modified: u64) -> bool {
    match fs::metadata(dest) {
        Ok(meta) => {
            let mine = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
            // Two seconds of slack: file systems store times differently.
            meta.len() != size && modified > mine || modified > mine + 2000
        }
        Err(_) => true,
    }
}

/// Copy a project's folder from another computer into `target`: the files
/// that are missing here or newer there, packed into one stream. Nothing
/// here is deleted. Progress goes out as "netsync-progress" events.
#[tauri::command]
pub async fn netsync_get_project(app: AppHandle, state: State<'_, NetSync>, id: String, project: String, target: String, git: bool) -> Result<CopyReport, String> {
    let link = link(&state)?;
    copy_project(&link, &id, &project, &target, git, move |progress| {
        let _ = app.emit("netsync-progress", progress);
    })
    .await
}

async fn copy_project(link: &Arc<Link>, id: &str, project: &str, target: &str, git: bool, progress: impl Fn(serde_json::Value) + Send + 'static) -> Result<CopyReport, String> {
    clear_stop(target);
    let (id, project, target) = (id.to_string(), project.to_string(), target.to_string());
    let listing: serde_json::Value = link.request(&id, &format!("/tree?project={}&git={}", enc(&project), if git { 1 } else { 0 }), &[]).await?.json().await?;
    let files = listing["files"].as_array().cloned().unwrap_or_default();
    let base = PathBuf::from(&target);
    fs::create_dir_all(&base).map_err(|e| format!("Cannot create {}: {e}", base.display()))?;
    let total = files.len();
    let mut report = CopyReport::default();
    let mut wanted = Vec::new();
    for file in &files {
        let (Some(rel), Some(size), Some(modified)) = (file["path"].as_str(), file["size"].as_u64(), file["modified"].as_u64()) else { continue };
        if !rel.split('/').all(safe) {
            report.errors.push(format!("{rel}: unsafe path, left out"));
        } else if needs_copy(&base.join(rel), size, modified) {
            wanted.push(rel.to_string());
        } else {
            report.skipped += 1;
        }
    }
    let emit = {
        let target = target.clone();
        move |copied: usize, skipped: usize, failed: usize, bytes: u64| {
            progress(json!({ "target": target, "done": copied + skipped + failed, "total": total, "bytes": bytes, "copied": copied, "skipped": skipped }));
        }
    };
    emit(0, report.skipped, report.errors.len(), 0);
    if wanted.is_empty() {
        return Ok(report);
    }
    let body = serde_json::to_vec(&wanted).map_err(|e| e.to_string())?;
    let mut recv = link.open(&id, &format!("/bundle?project={}", enc(&project)), &body).await?;

    // Blocks are unpacked and written on their own thread, off the network's.
    let (tx, mut rx) = mpsc::channel::<(Vec<u8>, usize)>(8);
    let (skipped, failed_before) = (report.skipped, report.errors.len());
    let writer = tauri::async_runtime::spawn_blocking(move || {
        let mut unpacker = Unpacker::new(base);
        let mut last = Instant::now();
        let mut broken = None;
        while let Some((packed, raw_len)) = rx.blocking_recv() {
            let done = zstd::bulk::decompress(&packed, raw_len).map_err(|e| e.to_string()).and_then(|raw| unpacker.block(&raw));
            if let Err(e) = done {
                broken = Some(e);
                break;
            }
            if last.elapsed() >= Duration::from_millis(300) {
                last = Instant::now();
                emit(unpacker.copied, skipped, failed_before + unpacker.errors.len(), unpacker.bytes);
            }
        }
        unpacker.drop_current();
        emit(unpacker.copied, skipped, failed_before + unpacker.errors.len(), unpacker.bytes);
        (unpacker.copied, unpacker.bytes, std::mem::take(&mut unpacker.errors), broken)
    });

    let mut problem = None;
    loop {
        if copy_stopped(&target) {
            report.stopped = true;
            let _ = recv.stop(0u32.into());
            break;
        }
        let mut head = [0u8; 8];
        match tokio::time::timeout(Duration::from_secs(120), recv.read_exact(&mut head)).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                problem = Some(format!("The copy was cut off: {e}"));
                break;
            }
            Err(_) => {
                problem = Some("The other computer stopped sending".to_string());
                break;
            }
        }
        let packed_len = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as usize;
        let raw_len = u32::from_be_bytes([head[4], head[5], head[6], head[7]]) as usize;
        if packed_len == 0 {
            break;
        }
        if packed_len > BLOCK_MAX || raw_len > BLOCK_MAX {
            problem = Some("The copy arrived damaged".to_string());
            break;
        }
        let mut packed = vec![0u8; packed_len];
        if let Err(e) = recv.read_exact(&mut packed).await {
            problem = Some(format!("The copy was cut off: {e}"));
            break;
        }
        if tx.send((packed, raw_len)).await.is_err() {
            break;
        }
    }
    drop(tx);
    let (copied, bytes, errors, broken) = writer.await.map_err(|e| e.to_string())?;
    clear_stop(&target);
    report.copied = copied;
    report.bytes = bytes;
    report.errors.extend(errors);
    match problem.or(broken) {
        // What arrived is in place; the next try carries on from there.
        Some(text) if !report.stopped => Err(text),
        _ => Ok(report),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ct-bundle-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn pack(base: &Path, files: &[&str]) -> Vec<Vec<u8>> {
        let mut frames = Vec::new();
        let mut packer = Packer::new(|frame| {
            frames.push(frame);
            true
        });
        for rel in files {
            packer.file(base, rel);
        }
        packer.flush();
        drop(packer);
        frames
    }

    fn unpack(frames: &[Vec<u8>], into: &Path) -> Unpacker {
        let mut unpacker = Unpacker::new(into.to_path_buf());
        for frame in frames {
            let packed_len = u32::from_be_bytes(frame[0..4].try_into().unwrap()) as usize;
            let raw_len = u32::from_be_bytes(frame[4..8].try_into().unwrap()) as usize;
            assert_eq!(packed_len, frame.len() - 8);
            assert!(raw_len <= BLOCK_MAX);
            let raw = zstd::bulk::decompress(&frame[8..], raw_len).unwrap();
            unpacker.block(&raw).unwrap();
        }
        unpacker
    }

    #[test]
    fn copies_small_and_large_files_with_their_times() {
        let (from, to) = (scratch("from"), scratch("to"));
        fs::create_dir_all(from.join("src/deep")).unwrap();
        fs::write(from.join("a.txt"), b"hello").unwrap();
        fs::write(from.join("empty"), b"").unwrap();
        fs::write(from.join("src/deep/b.rs"), "fn main() {}\n".repeat(1000)).unwrap();
        // Bigger than a block, and not compressible.
        let mut big = Vec::with_capacity(3 * BLOCK);
        let mut x: u32 = 12345;
        while big.len() < 3 * BLOCK {
            x = x.wrapping_mul(1664525).wrapping_add(1013904223);
            big.extend_from_slice(&x.to_be_bytes());
        }
        fs::write(from.join("big.bin"), &big).unwrap();
        let old = UNIX_EPOCH + Duration::from_secs(1_600_000_000);
        File::options().write(true).open(from.join("a.txt")).unwrap().set_modified(old).unwrap();

        let frames = pack(&from, &["a.txt", "empty", "src/deep/b.rs", "big.bin"]);
        assert!(frames.len() >= 3);
        let done = unpack(&frames, &to);

        assert_eq!(done.copied, 4);
        assert!(done.errors.is_empty());
        assert_eq!(fs::read(to.join("a.txt")).unwrap(), b"hello");
        assert_eq!(fs::read(to.join("empty")).unwrap(), b"");
        assert_eq!(fs::read(to.join("big.bin")).unwrap(), big);
        assert_eq!(fs::read(to.join("src/deep/b.rs")).unwrap().len(), 13_000);
        assert_eq!(fs::metadata(to.join("a.txt")).unwrap().modified().unwrap(), old);
        assert!(!needs_copy(&to.join("a.txt"), 5, 1_600_000_000_000));
        assert!(needs_copy(&to.join("a.txt"), 9, 1_700_000_000_000));
        assert!(needs_copy(&to.join("missing"), 1, 1));
        let _ = (fs::remove_dir_all(from), fs::remove_dir_all(to));
    }

    #[test]
    fn many_small_files_share_blocks() {
        let (from, to) = (scratch("many-from"), scratch("many-to"));
        let names: Vec<String> = (0..500).map(|i| format!("f{i}.txt")).collect();
        for name in &names {
            fs::write(from.join(name), format!("file {name}")).unwrap();
        }
        let frames = pack(&from, &names.iter().map(String::as_str).collect::<Vec<_>>());
        assert_eq!(frames.len(), 1);
        assert_eq!(unpack(&frames, &to).copied, 500);
        assert_eq!(fs::read_to_string(to.join("f499.txt")).unwrap(), "file f499.txt");
        let _ = (fs::remove_dir_all(from), fs::remove_dir_all(to));
    }

    #[test]
    fn a_missing_file_is_reported_and_the_rest_arrives() {
        let (from, to) = (scratch("miss-from"), scratch("miss-to"));
        fs::write(from.join("here.txt"), b"x").unwrap();
        let done = unpack(&pack(&from, &["gone.txt", "here.txt"]), &to);
        assert_eq!(done.copied, 1);
        assert_eq!(done.errors.len(), 1);
        assert!(done.errors[0].starts_with("gone.txt"));
        let _ = (fs::remove_dir_all(from), fs::remove_dir_all(to));
    }

    #[test]
    fn paths_that_leave_the_folder_are_refused() {
        let to = scratch("escape");
        let mut raw = vec![FILE];
        let rel = "../escaped.txt";
        raw.extend_from_slice(&(rel.len() as u16).to_be_bytes());
        raw.extend_from_slice(rel.as_bytes());
        raw.extend_from_slice(&0u64.to_be_bytes());
        raw.extend_from_slice(&0u32.to_be_bytes());
        raw.extend_from_slice(&[DATA, 0, 0, 0, 1, b'x', END]);
        let mut unpacker = Unpacker::new(to.clone());
        unpacker.block(&raw).unwrap();
        assert_eq!(unpacker.copied, 0);
        assert_eq!(unpacker.errors.len(), 1);
        assert!(!to.parent().unwrap().join("escaped.txt").exists());
        let _ = fs::remove_dir_all(to);
    }

    #[test]
    fn programs_and_packages_are_never_taken_from_another_computer() {
        let to = scratch("hooks");
        let mut unpacker = Unpacker::new(to.clone());
        for rel in [".git/hooks/pre-commit", ".venv/bin/python", "web/node_modules/x/index.js"] {
            let mut raw = vec![FILE];
            raw.extend_from_slice(&(rel.len() as u16).to_be_bytes());
            raw.extend_from_slice(rel.as_bytes());
            raw.extend_from_slice(&0u64.to_be_bytes());
            raw.extend_from_slice(&0o755u32.to_be_bytes());
            raw.extend_from_slice(&[DATA, 0, 0, 0, 1, b'x', END]);
            unpacker.block(&raw).unwrap();
            assert!(!to.join(rel).exists());
        }
        assert_eq!((unpacker.copied, unpacker.errors.len()), (0, 3));
        drop(unpacker);
        let _ = fs::remove_dir_all(to);
    }

    #[test]
    fn a_cut_file_leaves_nothing_half_written() {
        let to = scratch("cut");
        let mut raw = vec![FILE];
        let rel = "half.txt";
        raw.extend_from_slice(&(rel.len() as u16).to_be_bytes());
        raw.extend_from_slice(rel.as_bytes());
        raw.extend_from_slice(&0u64.to_be_bytes());
        raw.extend_from_slice(&0u32.to_be_bytes());
        raw.extend_from_slice(&[DATA, 0, 0, 0, 1, b'x']);
        {
            let mut unpacker = Unpacker::new(to.clone());
            unpacker.block(&raw).unwrap();
            assert!(part_path(&to.join(rel)).exists());
        }
        assert!(!to.join(rel).exists());
        assert!(!part_path(&to.join(rel)).exists());
        assert!(Unpacker::new(to.clone()).block(&[DATA, 0, 0]).is_err());
        let _ = fs::remove_dir_all(to);
    }

    /// Copies a real project between two computers in this process. The
    /// project must be one Claude has conversations for on this machine:
    /// CT_TEST_PROJECT=/path/to/project cargo test real_project -- --ignored --nocapture
    #[test]
    #[ignore]
    fn a_real_project_arrives_complete_and_a_second_copy_skips_everything() {
        use crate::link::testing::{connect, Computer};
        let project = std::env::var("CT_TEST_PROJECT").expect("set CT_TEST_PROJECT");
        let to = scratch("real");
        tauri::async_runtime::block_on(async {
            let (a, b) = (Computer::new("has-it", false).await, Computer::new("gets-it", false).await);
            connect(&a, &b).await;
            let started = Instant::now();
            let first = copy_project(&b.link, &a.link.id(), &project, &to.to_string_lossy(), false, |_| {}).await.unwrap();
            println!("{} files, {} bytes in {:?}; problems: {:?}", first.copied, first.bytes, started.elapsed(), first.errors);
            assert!(first.copied > 0 && first.skipped == 0 && first.errors.is_empty());
            let mut there = Vec::new();
            crate::netsync::tree(Path::new(&project), Path::new(&project), false, &mut there);
            let mut here = Vec::new();
            crate::netsync::tree(&to, &to, false, &mut here);
            there.sort();
            here.sort();
            assert_eq!(there, here);
            for (rel, ..) in there.iter().step_by(17) {
                assert_eq!(fs::read(Path::new(&project).join(rel)).unwrap(), fs::read(to.join(rel)).unwrap(), "{rel}");
            }
            let second = copy_project(&b.link, &a.link.id(), &project, &to.to_string_lossy(), false, |_| {}).await.unwrap();
            assert_eq!((second.copied, second.skipped), (0, first.copied));
            a.close().await;
            b.close().await;
        });
        let _ = fs::remove_dir_all(to);
    }
}
