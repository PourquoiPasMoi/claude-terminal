//! Turning a chat into a project.
//!
//! Claude Code keeps a conversation under a folder named after the directory
//! it ran in (`~/.claude/projects/<directory>/<session>.jsonl`, with the
//! sub-agents and large tool results in `<session>/`), and only resumes it
//! from there. So the chat's files are moved to the project folder's record,
//! with the working directory written in each line changed to match. The new
//! copy is written and read back before anything is removed.

use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::AppHandle;

/// Claude Code shortens a longer folder name in a way of its own, so a path
/// past this is not accepted.
const MAX_NAME: usize = 200;
/// Most files listed to move.
const MAX_FILES: usize = 200;

// ---- paths ---------------------------------------------------------------------------

/// Slashed, without a trailing one, and lower-cased where the disk ignores case.
fn key(path: &str) -> String {
    let path = path.replace('\\', "/");
    let path = path.trim_end_matches('/');
    if cfg!(windows) || cfg!(target_os = "macos") {
        path.to_lowercase()
    } else {
        path.to_string()
    }
}

fn under(path: &str, root: &str) -> bool {
    let (path, root) = (key(path), key(root));
    path == root || path.starts_with(&format!("{root}/"))
}

/// What follows `root` in `path`, separator included ("" for the root itself).
fn rest(path: &str, root: &str) -> String {
    path.chars().skip(root.trim_end_matches(['/', '\\']).chars().count()).collect()
}

/// "." and ".." resolved on paper.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

// ---- what the conversation did -------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Debug)]
enum Did {
    Wrote,
    Made,
    Entered,
}

#[derive(Default)]
struct Seen {
    paths: Vec<(PathBuf, Did)>,
    /// Plans it added to the PLAN tab: (project, title).
    plans: Vec<(String, String)>,
    /// When it began (ms), 0 if not said.
    since: u64,
}

/// The words of one command line, quotes taken off.
fn words(segment: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    for c in segment.chars() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (Some(_), c) => word.push(c),
            (None, '"' | '\'') => quote = Some(c),
            (None, c) if c.is_whitespace() => {
                if !word.is_empty() {
                    out.push(std::mem::take(&mut word));
                }
            }
            (None, c) => word.push(c),
        }
    }
    if !word.is_empty() {
        out.push(word);
    }
    out
}

/// A command split where one program ends and the next begins.
fn segments(command: &str) -> Vec<String> {
    let mut out = vec![String::new()];
    let mut quote = None;
    for c in command.chars() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (None, '"' | '\'') => quote = Some(c),
            (None, ';' | '&' | '|' | '\n') => {
                out.push(String::new());
                continue;
            }
            _ => {}
        }
        if let Some(last) = out.last_mut() {
            last.push(c);
        }
    }
    out
}

/// A folder as a command names it, from `at`. None when it cannot be known.
fn resolve(name: &str, at: &Path, home: &Path) -> Option<PathBuf> {
    let mut name = name.trim().to_string();
    for var in ["$env:USERPROFILE", "$HOME", "%USERPROFILE%", "~"] {
        if let Some(rest) = name.strip_prefix(var) {
            if rest.is_empty() || rest.starts_with(['/', '\\']) {
                name = format!("{}{rest}", text(home));
                break;
            }
        }
    }
    if name.is_empty() || name.starts_with('-') || name.contains(['$', '*', '?', '%', '`', '<', '>']) {
        return None;
    }
    // Git Bash writes a drive as "/c/...".
    let bytes = name.as_bytes();
    if cfg!(windows) && bytes.len() > 2 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b'/' {
        name = format!("{}:{}", (bytes[1] as char).to_ascii_uppercase(), &name[2..]);
    }
    let path = PathBuf::from(crate::files::native(&name));
    Some(lexical(&if path.is_absolute() { path } else { at.join(path) }))
}

/// The folders a command goes into or makes.
fn command_paths(command: &str, start: &Path, home: &Path) -> Vec<(PathBuf, Did)> {
    let mut at = start.to_path_buf();
    let mut out = Vec::new();
    for segment in segments(command) {
        let words = words(&segment);
        let Some(first) = words.first().map(|w| w.to_ascii_lowercase()) else { continue };
        let plain: Vec<&String> = words.iter().skip(1).filter(|w| !w.starts_with('-') && !w.starts_with('>')).collect();
        match first.as_str() {
            "cd" | "chdir" | "pushd" | "set-location" => {
                if let Some(to) = plain.first().and_then(|w| resolve(w, &at, home)) {
                    out.push((to.clone(), Did::Entered));
                    at = to;
                }
            }
            "mkdir" | "md" => {
                out.extend(plain.iter().filter_map(|w| resolve(w, &at, home)).map(|p| (p, Did::Made)));
            }
            "new-item" | "ni" => {
                let after = |flag: &str| words.iter().position(|w| w.eq_ignore_ascii_case(flag)).and_then(|i| words.get(i + 1));
                if !after("-ItemType").is_some_and(|t| t.eq_ignore_ascii_case("Directory")) {
                    continue;
                }
                let path = after("-Path").or_else(|| words.get(1).filter(|w| !w.starts_with('-')));
                let path = match (path, after("-Name")) {
                    (Some(path), Some(name)) => resolve(path, &at, home).map(|p| p.join(name)),
                    (Some(path), None) => resolve(path, &at, home),
                    (None, Some(name)) => resolve(name, &at, home),
                    (None, None) => None,
                };
                out.extend(path.map(|p| (p, Did::Made)));
            }
            "git" if words.get(1).is_some_and(|w| w == "init") => {
                let target = words.iter().skip(2).find(|w| !w.starts_with('-'));
                let path = target.and_then(|w| resolve(w, &at, home)).unwrap_or_else(|| at.clone());
                out.push((path, Did::Made));
            }
            _ => {}
        }
    }
    out
}

/// Gather what one conversation file says was done.
fn read_seen(content: &str, home: &Path, seen: &mut Seen) {
    for line in content.lines() {
        let Ok(entry) = serde_json::from_str::<Value>(line) else { continue };
        if seen.since == 0 {
            if let Some(at) = entry["timestamp"].as_str().and_then(millis_of) {
                seen.since = at;
            }
        }
        let cwd = entry["cwd"].as_str().map(PathBuf::from);
        if let Some(cwd) = &cwd {
            if !seen.paths.iter().any(|(p, d)| *d == Did::Entered && p == cwd) {
                seen.paths.push((cwd.clone(), Did::Entered));
            }
        }
        if entry["type"] != "assistant" {
            continue;
        }
        for block in entry["message"]["content"].as_array().into_iter().flatten() {
            if block["type"] != "tool_use" {
                continue;
            }
            let name = block["name"].as_str().unwrap_or("");
            let input = &block["input"];
            let at = cwd.clone().unwrap_or_else(|| home.to_path_buf());
            match name {
                "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => {
                    let path = input["file_path"].as_str().or_else(|| input["notebook_path"].as_str());
                    if let Some(path) = path.and_then(|p| resolve_file(p, &at, home)) {
                        seen.paths.push((path, Did::Wrote));
                    }
                }
                "Bash" | "PowerShell" => {
                    seen.paths.extend(command_paths(input["command"].as_str().unwrap_or(""), &at, home));
                }
                _ if name.ends_with("plan_add") && input["plan"].as_str().unwrap_or("").is_empty() => {
                    if let (Some(project), Some(title)) = (input["project"].as_str(), input["title"].as_str()) {
                        seen.plans.push((project.to_string(), title.to_string()));
                    }
                }
                _ => {}
            }
        }
    }
}

/// A file's path as a tool was given it: taken as it is, odd characters and all.
fn resolve_file(name: &str, at: &Path, home: &Path) -> Option<PathBuf> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    let name = match name.strip_prefix("~/") {
        Some(rest) => format!("{}/{rest}", text(home)),
        None => name.to_string(),
    };
    let path = PathBuf::from(crate::files::native(&name));
    Some(lexical(&if path.is_absolute() { path } else { at.join(path) }))
}

/// "2026-01-02T03:04:05.678Z" in milliseconds since 1970.
fn millis_of(time: &str) -> Option<u64> {
    let number = |from: usize, to: usize| time.get(from..to)?.parse::<i64>().ok();
    let (year, month, day) = (number(0, 4)?, number(5, 7)?, number(8, 10)?);
    let (hour, minute, second) = (number(11, 13)?, number(14, 16)?, number(17, 19)?);
    // Days since 1970 of a date (Howard Hinnant's days_from_civil).
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let of_era = year - era * 400;
    let of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let days = era * 146_097 + of_era * 365 + of_era / 4 - of_era / 100 + of_year - 719_468;
    u64::try_from((days * 86_400 + hour * 3600 + minute * 60 + second) * 1000).ok()
}

/// The conversation and its sub-agents.
fn seen_in(dir: &Path, id: &str, home: &Path) -> Result<Seen, String> {
    let mut seen = Seen::default();
    let main = fs::read_to_string(dir.join(format!("{id}.jsonl"))).map_err(|e| format!("Cannot read this conversation: {e}"))?;
    read_seen(&main, home, &mut seen);
    for entry in fs::read_dir(dir.join(id).join("subagents")).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.extension().is_some_and(|e| e == "jsonl") {
            if let Ok(content) = fs::read_to_string(&path) {
                read_seen(&content, home, &mut seen);
            }
        }
    }
    Ok(seen)
}

// ---- the folder to suggest -----------------------------------------------------------

#[derive(Serialize, Debug, PartialEq)]
pub struct Suggestion {
    path: String,
    /// This conversation made the folder.
    made: bool,
}

/// Files that say a folder is a project of its own.
fn marked(dir: &Path) -> bool {
    [".git", "package.json", "Cargo.toml", "pyproject.toml", "requirements.txt", "go.mod", "index.html", "pubspec.yaml", "Package.swift"]
        .iter()
        .any(|m| dir.join(m).exists())
}

/// The project a path belongs to: its folder right inside the projects folder,
/// else the closest one that looks like a project, else the folder itself.
fn project_of(path: &Path, is_file: bool, root: &Path, home: &Path) -> Option<PathBuf> {
    let dir = if is_file { path.parent()? } else { path };
    let slashed = text(dir);
    if under(&slashed, &text(root)) {
        let inside = rest(&slashed, &text(root));
        let first = inside.trim_start_matches(['/', '\\']).split(['/', '\\']).next().filter(|f| !f.is_empty())?;
        return Some(root.join(first));
    }
    let mut found = None;
    for up in dir.ancestors() {
        if under(&text(home), &text(up)) {
            break;
        }
        if up.join(".git").exists() {
            return Some(up.to_path_buf());
        }
        if marked(up) {
            found = Some(up.to_path_buf());
        }
    }
    found.or_else(|| Some(dir.to_path_buf()))
}

/// The folders this conversation made or worked in, the likeliest first.
/// `skip` are folders never offered, with all they hold.
fn suggest(seen: &Seen, root: &Path, home: &Path, skip: &[PathBuf]) -> Vec<Suggestion> {
    let mut found: Vec<(PathBuf, u32, bool)> = Vec::new();
    for (path, did) in &seen.paths {
        let Some(dir) = project_of(path, *did == Did::Wrote, root, home) else { continue };
        let name = text(&dir);
        if !dir.is_dir()
            || dir.parent().is_none()
            || under(&text(home), &name)
            || under(&text(root), &name)
            || skip.iter().any(|s| under(&name, &text(s)))
        {
            continue;
        }
        let weight = match did {
            Did::Wrote => 3,
            Did::Made => 2,
            Did::Entered => 1,
        };
        let made = *did == Did::Made && under(&text(path), &name);
        match found.iter_mut().find(|f| key(&text(&f.0)) == key(&name)) {
            Some(f) => {
                f.1 += weight;
                f.2 |= made;
            }
            None => found.push((dir, weight, made)),
        }
    }
    found.sort_by(|a, b| b.2.cmp(&a.2).then(b.1.cmp(&a.1)));
    found.into_iter().take(3).map(|(path, _, made)| Suggestion { path: text(&path), made }).collect()
}

// ---- what the chat made in its own folder --------------------------------------------

#[derive(Serialize, Debug, PartialEq)]
pub struct Found {
    /// From the chats folder, with "/".
    name: String,
    dir: bool,
}

fn born_after(path: &Path, since: u64) -> bool {
    let made = fs::metadata(path).and_then(|m| m.created()).ok();
    let at = made.and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64);
    // A minute of slack: the first line is written after the chat began.
    since > 0 && at.is_some_and(|at| at + 60_000 >= since)
}

/// The files and folders in the chats folder that this conversation made or
/// wrote. The folder is shared by every chat, so nothing else is listed.
fn made_files(seen: &Seen, chats: &Path) -> Vec<Found> {
    let chats_text = text(chats);
    let mut out: Vec<Found> = Vec::new();
    for (path, did) in &seen.paths {
        let full = text(path);
        if !under(&full, &chats_text) {
            continue;
        }
        let inside = rest(&full, &chats_text).replace('\\', "/");
        let inside = inside.trim_matches('/');
        let Some(top) = inside.split('/').next().filter(|t| !t.is_empty() && *t != ".claude" && *t != "..") else { continue };
        let top_path = chats.join(top);
        let (name, dir) = if top_path.is_dir() && born_after(&top_path, seen.since) {
            (top.to_string(), true)
        } else if *did == Did::Wrote && path.is_file() {
            (inside.to_string(), false)
        } else if *did == Did::Made && path.is_dir() {
            (inside.to_string(), true)
        } else {
            continue;
        };
        if !out.iter().any(|f| key(&f.name) == key(&name)) {
            out.push(Found { name, dir });
        }
    }
    // A listed folder takes what it holds with it.
    let folders: Vec<String> = out.iter().filter(|f| f.dir).map(|f| f.name.clone()).collect();
    out.retain(|f| !folders.iter().any(|d| key(&f.name) != key(d) && under(&f.name, d)));
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    out.truncate(MAX_FILES);
    out
}

// ---- names and rules -----------------------------------------------------------------

/// A folder name from a chat's title.
fn folder_name_from(title: &str) -> String {
    let cleaned: String = title.chars().map(|c| if c.is_control() || "<>:\"/\\|?*".contains(c) { ' ' } else { c }).collect();
    let mut name = String::new();
    for word in cleaned.split_whitespace() {
        if !name.is_empty() && name.chars().count() + word.chars().count() >= 40 {
            break;
        }
        if !name.is_empty() {
            name.push(' ');
        }
        name.push_str(word);
    }
    let name: String = name.chars().take(40).collect();
    let name = name.trim_matches(['.', ' ', ',', '-']).to_string();
    let base = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = ["CON", "PRN", "AUX", "NUL"].contains(&base.as_str())
        || (base.len() == 4 && (base.starts_with("COM") || base.starts_with("LPT")) && base.ends_with(|c: char| c.is_ascii_digit()));
    if name.is_empty() || reserved {
        "New project".into()
    } else {
        name
    }
}

/// Folders that hold settings, sign-ins or data of an agent or of this app.
fn kept_folders(home: &Path, data: Option<PathBuf>) -> Vec<PathBuf> {
    let mut keep = vec![home.join(".codex"), home.join(".claude")];
    keep.extend(std::env::var_os("CODEX_HOME").filter(|v| !v.is_empty()).map(PathBuf::from));
    keep.extend(crate::usage::claude_dir());
    keep.extend(data);
    keep
}

/// The same rules as for letting an agent change files, for a folder that
/// may not exist yet.
fn allowed(dir: &Path, home: &Path, keep: &[PathBuf]) -> Result<(), String> {
    let refuse = |why: &str| Err(format!("A project cannot be made there: {why}."));
    if !dir.is_absolute() {
        return refuse("give a full path");
    }
    if dir.parent().is_none() {
        return refuse("it is a whole drive");
    }
    if dir.is_file() {
        return refuse("a file has that name");
    }
    if dir.is_dir() {
        return match crate::agents::too_wide(dir, home, keep) {
            Some(why) => refuse(why),
            None => Ok(()),
        };
    }
    // Where it would really be, links in its parents followed.
    let mut base = dir;
    while !base.exists() {
        base = match base.parent() {
            Some(up) => up,
            None => return refuse("that drive is not there"),
        };
    }
    let place = |p: &Path| key(&text(&fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())));
    let full = format!("{}{}", place(base), key(&rest(&text(dir), &text(base))));
    if keep.iter().any(|k| under(&full, &place(k))) {
        return refuse("it holds settings, sign-ins or data of an agent or of this app");
    }
    Ok(())
}

// ---- moving the conversation ---------------------------------------------------------

/// Claude Code's name for a directory's folder; None when too long to be sure of.
fn record_name(cwd: &str) -> Option<String> {
    let name = crate::usage::dir_name(cwd);
    (name.len() <= MAX_NAME).then_some(name)
}

/// The conversation with its directory changed from `from` to `to`, and where
/// each of the byte positions in `at` (starts of lines) is now.
fn rewrite(content: &str, from: &str, to: &str, at: &[u64]) -> (String, Vec<u64>) {
    let mut out = String::with_capacity(content.len());
    let mut moved: Vec<Option<u64>> = vec![None; at.len()];
    let mut before = 0u64;
    for chunk in content.split_inclusive('\n') {
        for (n, position) in at.iter().enumerate() {
            if moved[n].is_none() && before >= *position {
                moved[n] = Some(out.len() as u64);
            }
        }
        before += chunk.len() as u64;
        let line = chunk.trim_end_matches(['\n', '\r']);
        let changed = serde_json::from_str::<Value>(line).ok().and_then(|mut entry| {
            let cwd = entry.get("cwd")?.as_str()?.to_string();
            if !under(&cwd, from) {
                return None;
            }
            entry["cwd"] = json!(format!("{to}{}", rest(&cwd, from)));
            serde_json::to_string(&entry).ok()
        });
        match changed {
            Some(new) => {
                out.push_str(&new);
                out.push_str(&chunk[line.len()..]);
            }
            None => out.push_str(chunk),
        }
    }
    let end = out.len() as u64;
    (out, moved.into_iter().map(|p| p.unwrap_or(end)).collect())
}

/// Write a file and make sure it reads back the same.
fn write_checked(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let fail = |e: std::io::Error| format!("Cannot write {}: {e}", text(path));
    let mut file = fs::File::create(path).map_err(fail)?;
    file.write_all(bytes).map_err(fail)?;
    file.sync_all().map_err(fail)?;
    drop(file);
    if fs::read(path).map_err(fail)? != bytes {
        return Err(format!("{} did not read back as written", text(path)));
    }
    Ok(())
}

/// Copy a folder, checking every file. `change` may rewrite a file on the way.
fn copy_tree(from: &Path, to: &Path, change: &dyn Fn(&Path, Vec<u8>) -> Vec<u8>) -> Result<(), String> {
    let meta = fs::symlink_metadata(from).map_err(|e| format!("Cannot read {}: {e}", text(from)))?;
    if meta.file_type().is_symlink() {
        return Err(format!("{} is a link and is not copied", text(from)));
    }
    if meta.is_dir() {
        fs::create_dir_all(to).map_err(|e| format!("Cannot make {}: {e}", text(to)))?;
        for entry in fs::read_dir(from).map_err(|e| format!("Cannot read {}: {e}", text(from)))? {
            let entry = entry.map_err(|e| e.to_string())?;
            copy_tree(&entry.path(), &to.join(entry.file_name()), change)?;
        }
        return Ok(());
    }
    let bytes = fs::read(from).map_err(|e| format!("Cannot read {}: {e}", text(from)))?;
    write_checked(to, &change(from, bytes))
}

fn stamp(path: &Path) -> Option<(u64, Option<SystemTime>)> {
    fs::metadata(path).ok().map(|m| (m.len(), m.modified().ok()))
}

/// Windows lets go of a file a moment after the program holding it ends.
fn retry(mut action: impl FnMut() -> std::io::Result<()>) -> std::io::Result<()> {
    let mut last = action();
    for _ in 0..10 {
        if last.is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
        last = action();
    }
    last
}

/// Move conversation `id` from the record of directory `from` to that of
/// `to`, under `base` (`~/.claude/projects`). Returns the new file and where
/// the positions in `at` are in it. The old one is removed only once the new
/// one has been read back.
fn rehome(base: &Path, from: &str, to: &str, id: &str, at: &[u64]) -> Result<(PathBuf, Vec<u64>), String> {
    let from_name = crate::usage::dir_name(from);
    let to_name = record_name(to).ok_or("That folder's path is too long. Choose a shorter one.")?;
    if from_name.eq_ignore_ascii_case(&to_name) {
        return Err("That is the folder the chat already runs in.".into());
    }
    let (old, new) = (base.join(from_name), base.join(to_name));
    let source = old.join(format!("{id}.jsonl"));
    let target = new.join(format!("{id}.jsonl"));
    let (source_side, target_side) = (old.join(id), new.join(id));
    if target.exists() || target_side.exists() {
        return Err("That project already has a conversation with this id.".into());
    }
    let before = stamp(&source).ok_or("This conversation has nothing saved yet.")?;
    let content = fs::read_to_string(&source).map_err(|e| format!("Cannot read this conversation: {e}"))?;
    let (changed, moved) = rewrite(&content, from, to, at);

    fs::create_dir_all(&new).map_err(|e| format!("Cannot make the project's record: {e}"))?;
    let staging = new.join(format!(".{id}.moving"));
    let _ = fs::remove_dir_all(&staging);
    let staged = (|| {
        fs::create_dir_all(&staging).map_err(|e| format!("Cannot make the project's record: {e}"))?;
        let file = staging.join(format!("{id}.jsonl"));
        write_checked(&file, changed.as_bytes())?;
        if source_side.is_dir() {
            copy_tree(&source_side, &staging.join(id), &|path, bytes| {
                if path.extension().is_none_or(|e| e != "jsonl") {
                    return bytes;
                }
                match String::from_utf8(bytes) {
                    Ok(content) => rewrite(&content, from, to, &[]).0.into_bytes(),
                    Err(err) => err.into_bytes(),
                }
            })?;
        }
        if stamp(&source) != Some(before) {
            return Err("The conversation is still being written. Try again in a moment.".into());
        }
        if staging.join(id).is_dir() {
            retry(|| fs::rename(staging.join(id), &target_side)).map_err(|e| format!("Cannot put the record in place: {e}"))?;
        }
        if let Err(e) = retry(|| fs::rename(&file, &target)) {
            let _ = fs::remove_dir_all(&target_side);
            return Err(format!("Cannot put the record in place: {e}"));
        }
        Ok::<(), String>(())
    })();
    let _ = fs::remove_dir_all(&staging);
    staged?;

    if fs::read(&target).map(|b| b != changed.as_bytes()).unwrap_or(true) {
        return Err("The new copy could not be read back, so the chat was left where it was.".into());
    }
    if let Err(e) = retry(|| fs::remove_file(&source)) {
        // Still in the chats: take the copy away rather than have it twice.
        let _ = fs::remove_file(&target);
        let _ = fs::remove_dir_all(&target_side);
        return Err(format!("The chat's old file is still in use ({e}). Try again in a moment."));
    }
    // Large tool results are named by their full path inside the conversation,
    // so those stay where they were written too.
    let _ = fs::remove_dir_all(source_side.join("subagents"));
    let _ = fs::remove_dir(&source_side);
    Ok((target, moved))
}

// ---- moving what the chat made -------------------------------------------------------

#[derive(Serialize, Debug)]
pub struct Moved {
    from: String,
    to: String,
    /// The name was taken, so it got another one.
    renamed: bool,
}

/// A name in `dir` nothing has yet: "notes (from chat).md".
fn free_name(dir: &Path, name: &str) -> (PathBuf, bool) {
    let first = dir.join(name);
    if fs::symlink_metadata(&first).is_err() {
        return (first, false);
    }
    let (stem, ext) = match name.rfind('.') {
        Some(at) if at > 0 => name.split_at(at),
        _ => (name, ""),
    };
    let mut n = 1;
    loop {
        let tag = if n == 1 { "from chat".to_string() } else { format!("from chat {n}") };
        let next = dir.join(format!("{stem} ({tag}){ext}"));
        if fs::symlink_metadata(&next).is_err() {
            return (next, true);
        }
        n += 1;
    }
}

/// Move `name` (from `chats`) into `folder` at the same place, overwriting nothing.
fn move_entry(chats: &Path, folder: &Path, name: &str) -> Result<Moved, String> {
    let relative = Path::new(name);
    if name.is_empty() || !relative.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(format!("{name}: not a file of this chat"));
    }
    let from = lexical(&chats.join(relative));
    let meta = fs::symlink_metadata(&from).map_err(|e| format!("{name}: {e}"))?;
    if meta.file_type().is_symlink() {
        return Err(format!("{name}: a link, left where it is"));
    }
    let parent = match relative.parent() {
        Some(up) => lexical(&folder.join(up)),
        None => folder.to_path_buf(),
    };
    fs::create_dir_all(&parent).map_err(|e| format!("{name}: {e}"))?;
    let leaf = relative.file_name().map(|n| n.to_string_lossy().into_owned()).ok_or_else(|| format!("{name}: no name"))?;
    let (to, renamed) = free_name(&parent, &leaf);
    // Across drives a rename cannot be done: copy, check, then remove.
    if fs::rename(&from, &to).is_err() {
        if let Err(err) = copy_tree(&from, &to, &|_, bytes| bytes) {
            let _ = if to.is_dir() { fs::remove_dir_all(&to) } else { fs::remove_file(&to) };
            return Err(format!("{name}: {err}"));
        }
        let gone = if meta.is_dir() { fs::remove_dir_all(&from) } else { fs::remove_file(&from) };
        gone.map_err(|e| format!("{name}: copied, but the original could not be removed ({e})"))?;
    }
    Ok(Moved { from: text(&from), to: text(&to), renamed })
}

// ---- telling Claude ------------------------------------------------------------------

static NOTES: OnceLock<PathBuf> = OnceLock::new();
static NOTES_LOCK: Mutex<()> = Mutex::new(());

pub fn init(data: &Path) {
    let _ = NOTES.set(data.join("rehomed.json"));
}

fn notes() -> serde_json::Map<String, Value> {
    NOTES.get().and_then(|f| fs::read(f).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn keep_notes(all: &serde_json::Map<String, Value>) {
    if let (Some(file), Ok(bytes)) = (NOTES.get(), serde_json::to_vec(all)) {
        let _ = fs::write(file, bytes);
    }
}

fn note_text(folder: &str, moved: &[Moved]) -> String {
    let mut note = format!("Note from Claude Terminal: the user made this chat into a project. You now work in {folder}.");
    if !moved.is_empty() {
        note.push_str(" Files you made earlier were moved there, so their old paths are gone:\n");
        for m in moved.iter().take(40) {
            note.push_str(&format!("{} -> {}\n", m.from, m.to));
        }
    }
    note
}

/// Said once, with the first prompt sent after the move.
pub(crate) fn note_for(payload: &Value) -> Option<String> {
    if payload["hook_event_name"] != "UserPromptSubmit" || payload["prompt"].as_str().unwrap_or("").trim_start().starts_with("<task-notification>") {
        return None;
    }
    let _guard = NOTES_LOCK.lock().ok()?;
    let mut all = notes();
    let note = all.remove(payload["session_id"].as_str()?)?;
    keep_notes(&all);
    note.as_str().map(str::to_string)
}

// ---- commands ------------------------------------------------------------------------

fn valid_id(id: &str) -> Result<(), String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err("Not a session id".into());
    }
    Ok(())
}

/// The folder new projects go into: the one set in Settings, else what is usual.
fn projects_root(asked: &str, home: &Path) -> PathBuf {
    let asked = PathBuf::from(crate::files::native(asked.trim().trim_end_matches(['/', '\\'])));
    if asked.is_absolute() && asked.is_dir() && asked.parent().is_some() {
        return asked;
    }
    let documents = home.join("Documents");
    [documents.join("Projects"), documents].into_iter().find(|p| p.is_dir()).unwrap_or_else(|| home.to_path_buf())
}

#[derive(Serialize)]
pub struct Proposal {
    /// Name for a new folder.
    name: String,
    /// Where a new one would go.
    parent: String,
    suggestions: Vec<Suggestion>,
    files: Vec<Found>,
}

#[tauri::command(async)]
pub fn chat_project_plan(app: AppHandle, id: String, title: String, root: String) -> Result<Proposal, String> {
    use tauri::Manager;
    valid_id(&id)?;
    let chats = PathBuf::from(crate::chats::chats_dir()?);
    let record = crate::usage::project_dir(&text(&chats)).ok_or("The home folder is not known.")?;
    let home = home_dir().ok_or("The home folder is not known.")?;
    let seen = seen_in(&record, &id, &home)?;
    let parent = projects_root(&root, &home);
    let mut skip = kept_folders(&home, app.path().app_data_dir().ok());
    skip.push(chats.clone());
    skip.push(std::env::temp_dir());
    skip.push(home.join("AppData"));
    Ok(Proposal {
        name: folder_name_from(&title),
        suggestions: suggest(&seen, &parent, &home, &skip),
        files: made_files(&seen, &chats),
        parent: text(&parent),
    })
}

#[derive(Serialize)]
pub struct Made {
    cwd: String,
    transcript: String,
    offsets: Vec<u64>,
    moved: Vec<Moved>,
    /// Things that stayed behind, said to the user.
    warnings: Vec<String>,
}

/// Make chat `id` the project in `folder`, taking `files` along. The caller
/// has stopped Claude in it. `offsets` are places the chat view has read to.
#[tauri::command(async)]
pub fn chat_project_make(app: AppHandle, id: String, folder: String, files: Vec<String>, offsets: Vec<u64>) -> Result<Made, String> {
    use tauri::Manager;
    valid_id(&id)?;
    let chats_text = crate::chats::chats_dir()?;
    let chats = PathBuf::from(&chats_text);
    let home = home_dir().ok_or("The home folder is not known.")?;
    let folder = lexical(&PathBuf::from(crate::files::native(folder.trim())));
    allowed(&folder, &home, &kept_folders(&home, app.path().app_data_dir().ok()))?;
    let base = crate::usage::claude_dir().ok_or("The home folder is not known.")?.join("projects");
    let cwd = text(&folder);
    // Read before anything moves: what to carry over besides the conversation.
    let record = crate::usage::project_dir(&chats_text).ok_or("The home folder is not known.")?;
    let plans: Vec<String> = seen_in(&record, &id, &home)?
        .plans
        .into_iter()
        .filter(|(project, _)| key(project) == key(&chats_text))
        .map(|(_, title)| title)
        .collect();

    let fresh = !folder.exists();
    fs::create_dir_all(&folder).map_err(|e| format!("Cannot make the folder: {e}"))?;
    let (transcript, offsets) = match rehome(&base, &chats_text, &cwd, &id, &offsets) {
        Ok(done) => done,
        Err(err) => {
            if fresh {
                let _ = fs::remove_dir(&folder);
            }
            return Err(err);
        }
    };

    let mut moved = Vec::new();
    let mut warnings = Vec::new();
    for name in &files {
        match move_entry(&chats, &folder, name) {
            Ok(done) => moved.push(done),
            Err(err) => warnings.push(format!("Not moved. {err}")),
        }
    }
    if let Err(err) = crate::plans::carry(&app, &chats_text, &cwd, &plans) {
        warnings.push(format!("Its plans stayed with the chats: {err}"));
    }
    let pairs: Vec<(String, String)> = moved.iter().map(|m| (m.from.clone(), m.to.clone())).collect();
    if let Err(err) = crate::edits::carry(&pairs, &cwd) {
        warnings.push(format!("The record of your edits did not follow: {err}"));
    }
    if let Ok(_guard) = NOTES_LOCK.lock() {
        let mut all = notes();
        all.insert(id, json!(note_text(&cwd, &moved)));
        keep_notes(&all);
    }
    Ok(Made { transcript: text(&transcript), cwd, offsets, moved, warnings })
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Temp(PathBuf);

    impl Temp {
        fn new(name: &str) -> Temp {
            let dir = std::env::temp_dir().join(format!("ct-rehome-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Temp(dir)
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn put(path: &Path, content: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn line(value: Value) -> String {
        format!("{value}\n")
    }

    #[test]
    fn only_the_directory_of_each_line_changes_and_positions_follow() {
        let first = line(json!({"cwd": "C:\\data\\chats", "message": {"content": "cwd C:\\data\\chats", "cwd": "C:\\data\\chats"}}));
        let second = line(json!({"type": "note", "text": "no directory"}));
        let third = line(json!({"cwd": "C:\\data\\chats\\app"}));
        let other = line(json!({"cwd": "C:\\data\\chatsx"}));
        let content = format!("{first}{second}{third}{other}");
        let at = [0, first.len() as u64, (first.len() + second.len()) as u64, content.len() as u64];
        let (out, moved) = rewrite(&content, "C:\\data\\chats", "D:\\p\\a longer name", &at);
        let lines: Vec<Value> = out.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(lines[0]["cwd"], "D:\\p\\a longer name");
        assert_eq!(lines[0]["message"]["cwd"], "C:\\data\\chats");
        assert_eq!(lines[2]["cwd"], "D:\\p\\a longer name\\app");
        assert_eq!(lines[3]["cwd"], "C:\\data\\chatsx");
        assert!(out.contains(&second));
        assert_eq!(moved[0], 0);
        assert_eq!(&out[moved[1] as usize..][..second.len()], second);
        assert_eq!(serde_json::from_str::<Value>(out[moved[2] as usize..].lines().next().unwrap()).unwrap()["cwd"], "D:\\p\\a longer name\\app");
        assert_eq!(moved[3], out.len() as u64);
    }

    #[test]
    fn a_chat_is_moved_with_its_agents_and_nothing_is_lost() {
        let t = Temp::new("move");
        let base = t.0.join("projects");
        let (from, to) = (text(&t.0.join("chats")), text(&t.0.join("work")));
        let old = base.join(crate::usage::dir_name(&from));
        put(&old.join("s1.jsonl"), &line(json!({"cwd": from, "type": "user"})));
        put(&old.join("s1/subagents/agent-a.jsonl"), &line(json!({"cwd": from})));
        put(&old.join("s1/subagents/agent-a.meta.json"), "{}");
        put(&old.join("s1/tool-results/big.txt"), "output");
        put(&old.join("other.jsonl"), "{}\n");
        let (file, _) = rehome(&base, &from, &to, "s1", &[]).unwrap();
        let new = base.join(crate::usage::dir_name(&to));
        assert_eq!(file, new.join("s1.jsonl"));
        let said: Value = serde_json::from_str(fs::read_to_string(&file).unwrap().trim()).unwrap();
        assert_eq!(said["cwd"], json!(to));
        let agent = fs::read_to_string(new.join("s1/subagents/agent-a.jsonl")).unwrap();
        assert_eq!(serde_json::from_str::<Value>(agent.trim()).unwrap()["cwd"], json!(to));
        assert!(new.join("s1/subagents/agent-a.meta.json").is_file());
        assert!(new.join("s1/tool-results/big.txt").is_file());
        // Gone from the chats, but what the conversation names by path stays.
        assert!(!old.join("s1.jsonl").exists() && !old.join("s1/subagents").exists());
        assert!(old.join("s1/tool-results/big.txt").is_file() && old.join("other.jsonl").is_file());
        assert_eq!(fs::read_dir(&new).unwrap().count(), 2);
    }

    #[test]
    fn a_move_that_cannot_be_done_leaves_the_chat_alone() {
        let t = Temp::new("refused");
        let base = t.0.join("projects");
        let (from, to) = (text(&t.0.join("chats")), text(&t.0.join("work")));
        let source = base.join(crate::usage::dir_name(&from)).join("s1.jsonl");
        put(&source, "{}\n");
        put(&base.join(crate::usage::dir_name(&to)).join("s1.jsonl"), "other\n");
        assert!(rehome(&base, &from, &to, "s1", &[]).is_err());
        assert!(rehome(&base, &from, &from, "s1", &[]).is_err());
        assert!(rehome(&base, &from, &format!("{to}{}", "x".repeat(220)), "s1", &[]).is_err());
        assert!(rehome(&base, &from, &to, "missing", &[]).is_err());
        assert_eq!(fs::read_to_string(&source).unwrap(), "{}\n");
    }

    #[test]
    fn files_are_moved_without_overwriting() {
        let t = Temp::new("files");
        let (chats, project) = (t.0.join("chats"), t.0.join("work"));
        put(&chats.join("notes.md"), "mine");
        put(&chats.join("app/index.html"), "page");
        put(&project.join("notes.md"), "theirs");
        let note = move_entry(&chats, &project, "notes.md").unwrap();
        assert!(note.renamed);
        assert_eq!(fs::read_to_string(project.join("notes.md")).unwrap(), "theirs");
        assert_eq!(fs::read_to_string(project.join("notes (from chat).md")).unwrap(), "mine");
        assert!(!move_entry(&chats, &project, "app").unwrap().renamed);
        assert!(project.join("app/index.html").is_file() && !chats.join("app").exists());
        assert!(move_entry(&chats, &project, "../work/notes.md").is_err());
        assert!(move_entry(&chats, &project, "").is_err());
    }

    #[test]
    fn the_folder_is_suggested_from_what_the_chat_did() {
        let t = Temp::new("suggest");
        let home = t.0.join("home");
        let root = home.join("Projects");
        let chats = t.0.join("data/chats");
        for dir in [root.join("Shop/src"), root.join("Old"), chats.clone(), home.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        let use_tool = |name: &str, input: Value| {
            line(json!({"type": "assistant", "cwd": text(&chats), "timestamp": "2020-01-01T00:00:00.000Z",
                "message": {"content": [{"type": "tool_use", "name": name, "input": input}]}}))
        };
        put(&chats.join("sketch.md"), "x");
        put(&chats.join("unrelated.md"), "x");
        let content = [
            use_tool("Bash", json!({"command": format!("mkdir -p \"{}\" && cd \"{}\"", text(&root.join("Shop")), text(&root.join("Old")))})),
            use_tool("Write", json!({"file_path": text(&root.join("Shop/src/app.ts"))})),
            use_tool("Write", json!({"file_path": "sketch.md"})),
            use_tool("Write", json!({"file_path": text(&home.join("loose.txt"))})),
            use_tool("mcp__claude-terminal__plan_add", json!({"project": text(&chats), "title": "Shop", "steps": []})),
        ]
        .concat();
        let mut seen = Seen::default();
        read_seen(&content, &home, &mut seen);
        let found = suggest(&seen, &root, &home, std::slice::from_ref(&chats));
        assert_eq!(found[0], Suggestion { path: text(&root.join("Shop")), made: true });
        assert_eq!(found[1], Suggestion { path: text(&root.join("Old")), made: false });
        assert_eq!(found.len(), 2);
        assert_eq!(made_files(&seen, &chats), vec![Found { name: "sketch.md".into(), dir: false }]);
        assert_eq!(seen.plans, vec![(text(&chats), "Shop".to_string())]);
        assert_eq!(millis_of("2020-01-01T00:00:00.000Z"), Some(1_577_836_800_000));
        assert_eq!(seen.since, 1_577_836_800_000);
    }

    #[test]
    fn a_folder_the_chat_made_in_its_own_is_taken_whole() {
        let t = Temp::new("made");
        let chats = t.0.join("chats");
        put(&chats.join("site/index.html"), "x");
        let seen = Seen { paths: vec![(chats.join("site/index.html"), Did::Wrote)], plans: vec![], since: 1 };
        assert_eq!(made_files(&seen, &chats), vec![Found { name: "site".into(), dir: true }]);
    }

    #[test]
    fn names_and_folders_follow_the_rules() {
        assert_eq!(folder_name_from("Build me a: \"todo\" app?"), "Build me a todo app");
        assert_eq!(folder_name_from("con"), "New project");
        assert_eq!(folder_name_from("..."), "New project");
        let t = Temp::new("rules");
        let home = t.0.join("home");
        let data = home.join("data");
        for dir in [home.join(".claude"), home.join("code"), data.clone()] {
            fs::create_dir_all(dir).unwrap();
        }
        let keep = [home.join(".claude"), data.clone()];
        for refused in [home.clone(), t.0.clone(), home.join(".claude"), home.join(".claude/new/deeper"), data.join("chats/app")] {
            assert!(allowed(&refused, &home, &keep).is_err(), "{refused:?}");
        }
        assert!(allowed(Path::new("relative"), &home, &keep).is_err());
        assert!(allowed(&home.join("code"), &home, &keep).is_ok());
        assert!(allowed(&home.join("code/new app"), &home, &keep).is_ok());
    }
}
