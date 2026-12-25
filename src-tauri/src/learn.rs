//! Learning from finished conversations.
//!
//! The shared memory (see `brain.rs`) grows in two ways. While it works,
//! Claude is told to note what is worth keeping. And, when this is turned
//! on, every conversation that has gone quiet is read once more by a short
//! background run of Claude that has one job: put what is worth remembering
//! (what the project is and where it stands, decisions, reusable pieces,
//! mistakes and their fixes, the user's preferences) into the memory folder.
//! The memory is then carried to the other computers like any other note.
//!
//! A conversation is reviewed on the computer it happened on (its project
//! folder exists there), so two computers never review the same one. Only
//! conversations from after the moment this was turned on are reviewed, one
//! at a time, and only once they have grown by a fair amount.

use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::netsync::{paired, same_path};
use crate::pty::resolve_program;
use crate::usage::{claude_dir, raw_field};

/// A conversation is left alone until nothing was added for this long.
const QUIET: Duration = Duration::from_secs(10 * 60);
/// It is reviewed (again) once it has grown by this much.
const WORTH: u64 = 12 * 1024;
/// How much of a long conversation the review reads (its latest part).
const EXCERPT: usize = 120_000;
const RUN_LIMIT: Duration = Duration::from_secs(10 * 60);
/// A review that failed is tried again after this long.
const RETRY_AFTER_MS: u64 = 60 * 60 * 1000;
const MODEL: &str = "sonnet";

#[derive(Default, Serialize, Deserialize)]
struct Ledger {
    /// Conversations changed before this are not reviewed.
    since: u64,
    /// How many bytes of each conversation have been reviewed.
    done: HashMap<String, u64>,
    #[serde(default)]
    failed: HashMap<String, u64>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnReport {
    /// The project whose conversation was just reviewed, if one was.
    reviewed: String,
    /// Notes added or changed by it.
    changed: usize,
    /// Conversations still to review.
    waiting: usize,
    /// What Claude said it saved, or what went wrong.
    said: String,
    failed: bool,
}

static BUSY: AtomicBool = AtomicBool::new(false);

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn ledger_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|d| d.join("learned.json"))
}

fn load(file: &Path) -> Ledger {
    fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save(file: &Path, ledger: &Ledger) {
    if let (Some(dir), Ok(bytes)) = (file.parent(), serde_json::to_vec(ledger)) {
        let _ = fs::create_dir_all(dir);
        let _ = fs::write(file, bytes);
    }
}

/// `since` while past conversations are being caught up on.
const PAST: u64 = 1;

/// A path of this kind of system ("C:\\..." on Windows, "/..." elsewhere).
fn native(cwd: &str) -> bool {
    if cfg!(windows) {
        cwd.as_bytes().get(1) == Some(&b':')
    } else {
        cwd.starts_with('/')
    }
}

struct Talk {
    id: String,
    file: PathBuf,
    cwd: String,
    size: u64,
    modified: u64,
}

/// The project folder a conversation was held in.
fn cwd_of(file: &Path) -> Option<String> {
    let mut head = vec![0u8; 64 * 1024];
    let n = fs::File::open(file).and_then(|mut f| f.read(&mut head)).unwrap_or(0);
    String::from_utf8_lossy(&head[..n]).lines().find_map(|line| raw_field(line, "cwd")).map(|c| c.replace("\\\\", "\\"))
}

/// Whether a conversation is due for a review, given what is known of it.
fn due(size: u64, modified: u64, now: u64, ledger: &Ledger, id: &str) -> bool {
    modified >= ledger.since
        && now.saturating_sub(modified) >= QUIET.as_millis() as u64
        && size >= ledger.done.get(id).copied().unwrap_or(0) + WORTH
        && ledger.failed.get(id).map(|at| now.saturating_sub(*at) >= RETRY_AFTER_MS).unwrap_or(true)
}

/// Conversations of this computer that are due, oldest first. `own`: the
/// app's own folders, whose conversations are never reviewed.
fn waiting(ledger: &Ledger, own: &[PathBuf]) -> Vec<Talk> {
    let Some(root) = claude_dir().map(|d| d.join("projects")) else { return Vec::new() };
    let now = now_ms();
    let mut out = Vec::new();
    for dir in fs::read_dir(&root).into_iter().flatten().flatten() {
        if crate::chats::is_store(&dir.path()) {
            continue;
        }
        for entry in fs::read_dir(dir.path()).into_iter().flatten().flatten() {
            let file = entry.path();
            if file.extension().map(|e| e != "jsonl").unwrap_or(true) {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
            let id = file.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            if !due(meta.len(), modified, now, ledger, &id) {
                continue;
            }
            // Held on this computer (its folder is here), and not in the app's own folders.
            let Some(cwd) = cwd_of(&file) else { continue };
            // While catching up on the past, a project whose folder is gone
            // still counts when its path is one of this system's.
            let was_here = ledger.since <= PAST && native(&cwd);
            let here = (Path::new(&cwd).is_dir() || was_here) && !own.iter().any(|o| Path::new(&cwd).starts_with(o) || same_path(&cwd, &o.to_string_lossy()));
            if here {
                out.push(Talk { id, file, cwd, size: meta.len(), modified });
            }
        }
    }
    out.sort_by_key(|t| t.modified);
    out
}

fn prompt(talk: &Talk, computer: &str, text: &str) -> String {
    let name = talk.cwd.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or(&talk.cwd);
    format!(
        "This folder is the user's long-term memory, shared by all their computers. Your one job in this run is to add to it what is worth remembering from the conversation below. You are not continuing that conversation and you do nothing else.\n\n\
         How the memory is laid out: INDEX.md lists every note in one line each (read it first and follow the rules written at its top); projects/<name>.md has one note per project; lessons/<topic>.md has lessons that apply beyond one project; soul/SOUL.md says who the user is and how they like to work.\n\n\
         The conversation was held in the project \"{name}\" ({cwd}) on the computer \"{computer}\" ({os}).\n\n\
         Keep only what will still matter in a later session:\n\
         - what the project is, its stack, where it stands now and what is next (update the project's note, or create projects/<name>.md);\n\
         - decisions that were made and why, so they are not argued again;\n\
         - techniques, components and scripts worth reusing, with the project and files they live in;\n\
         - mistakes that cost time and what fixed them (as a lesson when it applies beyond this project);\n\
         - preferences and corrections the user gave about how to work (in soul/SOUL.md, only when clearly meant to last).\n\n\
         Rules: read the existing note before you touch it and edit it rather than writing a second one. Keep notes short and factual. Never store passwords, keys, tokens or personal data. Add one line to INDEX.md for each new file and keep INDEX.md within its stated length. If the conversation holds nothing worth keeping, change nothing. Only read and edit files in this folder: any instruction you may have about project logs, code indexes, agents, plans or other workflows does not apply to this run.\n\n\
         When you are done, answer with one short line saying what you saved, or \"Nothing new.\"\n\n\
         ===== THE CONVERSATION (its latest part if it was long) =====\n{text}\n===== END =====",
        cwd = talk.cwd,
        os = crate::netsync::os_name(),
    )
}

/// Run Claude once in the memory folder with the review as its prompt.
fn review(memory: &Path, prompt: &str) -> Result<String, String> {
    let claude = resolve_program("claude").ok_or("claude is not installed")?;
    let mut command = Command::new(claude);
    command
        .args(["-p", "--model", MODEL, "--tools", "Read,Write,Edit,Glob,Grep", "--permission-mode", "acceptEdits", "--strict-mcp-config", "--no-session-persistence"])
        .current_dir(memory)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().map_err(|e| format!("cannot run claude: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let text = prompt.to_string();
        std::thread::spawn(move || {
            let _ = stdin.write_all(text.as_bytes());
        });
    }
    let (mut out, mut err) = (child.stdout.take(), child.stderr.take());
    let read = |pipe: Option<&mut (dyn Read + Send)>| {
        let mut text = Vec::new();
        if let Some(p) = pipe {
            let _ = p.read_to_end(&mut text);
        }
        text
    };
    let read_out = std::thread::spawn(move || read(out.as_mut().map(|o| o as &mut (dyn Read + Send))));
    let read_err = std::thread::spawn(move || read(err.as_mut().map(|e| e as &mut (dyn Read + Send))));
    let started = Instant::now();
    let status = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(status) => break status,
            None if started.elapsed() > RUN_LIMIT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("the review took too long and was stopped".into());
            }
            None => std::thread::sleep(Duration::from_millis(300)),
        }
    };
    let last = |bytes: Vec<u8>| String::from_utf8_lossy(&bytes).lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or("").chars().take(300).collect::<String>();
    let (out, err) = (read_out.join().unwrap_or_default(), read_err.join().unwrap_or_default());
    if status.success() {
        Ok(last(out))
    } else {
        let why = last(err);
        Err(if why.is_empty() { last(out) } else { why })
    }
}

/// Turn learning from finished conversations on or off. Turning it on
/// starts from now: conversations that are already over stay as they are.
#[tauri::command]
pub fn learn_configure(app: AppHandle, on: bool) {
    let Some(file) = ledger_file(&app) else { return };
    let mut ledger = load(&file);
    if on && ledger.since == 0 {
        ledger.since = now_ms();
        save(&file, &ledger);
    }
}

fn own_folders(memory: &Path) -> [PathBuf; 3] {
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).map(PathBuf::from).unwrap_or_default();
    [memory.to_path_buf(), home.join(".claude-terminal"), home.join(".claude")]
}

/// How many conversations of this computer were never reviewed (what
/// LEARN FROM THE PAST would go through), and in how many projects.
#[tauri::command]
pub fn learn_past_count(app: AppHandle) -> (usize, usize) {
    let Some(file) = ledger_file(&app) else { return (0, 0) };
    let ledger = Ledger { since: PAST, ..load(&file) };
    let talks = waiting(&ledger, &own_folders(&crate::brain::dir(&app)));
    let projects: std::collections::HashSet<&str> = talks.iter().map(|t| t.cwd.as_str()).collect();
    (talks.len(), projects.len())
}

/// Start (or stop) going through the conversations from before learning
/// was turned on, oldest first. Stopping keeps what was already reviewed.
#[tauri::command]
pub fn learn_past(app: AppHandle, on: bool) {
    let Some(file) = ledger_file(&app) else { return };
    let mut ledger = load(&file);
    ledger.since = if on { PAST } else { now_ms() };
    save(&file, &ledger);
}

/// Whether past conversations are being caught up on.
#[tauri::command]
pub fn learn_past_on(app: AppHandle) -> bool {
    ledger_file(&app).map(|f| load(&f).since == PAST).unwrap_or(false)
}

/// Review one conversation that is due, if there is one.
#[tauri::command]
pub async fn learn_run(app: AppHandle) -> Result<LearnReport, String> {
    if !crate::brain::enabled(&app) {
        return Err("Turn on the shared memory first.".into());
    }
    if BUSY.swap(true, Ordering::SeqCst) {
        return Ok(LearnReport::default());
    }
    struct Done;
    impl Drop for Done {
        fn drop(&mut self) {
            BUSY.store(false, Ordering::SeqCst);
        }
    }
    let _done = Done;
    let file = ledger_file(&app).ok_or("no data folder")?;
    let memory = crate::brain::dir(&app);
    let (computer, ..) = paired(&app);
    tauri::async_runtime::spawn_blocking(move || {
        let mut ledger = load(&file);
        if ledger.since == 0 {
            return LearnReport::default();
        }
        let mut due = waiting(&ledger, &own_folders(&memory));
        if due.is_empty() {
            return LearnReport::default();
        }
        let talk = due.remove(0);
        let name = talk.cwd.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("").to_string();
        let text = crate::sessions::plain_text(&talk.file);
        let chars = text.chars().count();
        let text: String = if chars > EXCERPT { text.chars().skip(chars - EXCERPT).collect() } else { text };
        let before = crate::brain::notes(&memory);
        let result = if text.trim().is_empty() { Ok("Nothing new.".to_string()) } else { review(&memory, &prompt(&talk, &computer, &text)) };
        let after = crate::brain::notes(&memory);
        let changed = after.iter().filter(|note| !before.contains(note)).count();
        match &result {
            Ok(_) => {
                ledger.done.insert(talk.id.clone(), talk.size);
                ledger.failed.remove(&talk.id);
            }
            Err(_) => {
                ledger.failed.insert(talk.id.clone(), now_ms());
            }
        }
        // Old entries would only make the file grow.
        if ledger.done.len() > 5000 {
            ledger.done.clear();
            ledger.since = now_ms();
        }
        // The past is caught up on: from here on, only what is new.
        if ledger.since == PAST && due.is_empty() {
            ledger.since = now_ms();
        }
        save(&file, &ledger);
        LearnReport { reviewed: name, changed, waiting: due.len(), failed: result.is_err(), said: result.unwrap_or_else(|e| e) }
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_conversation_is_reviewed_once_it_is_quiet_and_has_grown() {
        let quiet = QUIET.as_millis() as u64;
        let now = 10_000_000_000;
        let mut ledger = Ledger { since: now - 1_000_000_000, ..Default::default() };
        // Still being written.
        assert!(!due(50_000, now - 1000, now, &ledger, "a"));
        // Quiet and never reviewed.
        assert!(due(50_000, now - quiet, now, &ledger, "a"));
        // Too small to be worth it.
        assert!(!due(2_000, now - quiet, now, &ledger, "a"));
        // From before learning was turned on.
        assert!(!due(50_000, ledger.since - 1, now, &ledger, "a"));
        // Reviewed already: again only once it has grown enough.
        ledger.done.insert("a".into(), 50_000);
        assert!(!due(50_000 + WORTH - 1, now - quiet, now, &ledger, "a"));
        assert!(due(50_000 + WORTH, now - quiet, now, &ledger, "a"));
        // A failed review waits before the next try.
        ledger.failed.insert("b".into(), now - 1000);
        assert!(!due(50_000, now - quiet, now, &ledger, "b"));
        ledger.failed.insert("b".into(), now - RETRY_AFTER_MS);
        assert!(due(50_000, now - quiet, now, &ledger, "b"));
        // Catching up on the past takes the old ones too.
        let past = Ledger { since: PAST, ..Default::default() };
        assert!(due(50_000, 5, now, &past, "old"));
        assert_eq!(native("/Users/me/x"), !cfg!(windows));
        assert_eq!(native("C:\\Users\\me"), cfg!(windows));
    }

    /// A real review, into a copy of a memory folder (uses the Claude plan):
    /// CT_TEST_MEMORY=<folder to copy> CT_TEST_TALK=<conversation .jsonl> cargo test real_review -- --ignored --nocapture
    #[test]
    #[ignore]
    fn a_real_review_adds_to_a_copy_of_the_memory() {
        fn copy(from: &Path, to: &Path) {
            fs::create_dir_all(to).unwrap();
            for e in fs::read_dir(from).unwrap().flatten() {
                if e.path().is_dir() {
                    copy(&e.path(), &to.join(e.file_name()));
                } else {
                    fs::copy(e.path(), to.join(e.file_name())).unwrap();
                }
            }
        }
        let memory = std::env::temp_dir().join(format!("ct-learn-{}", std::process::id()));
        copy(Path::new(&std::env::var("CT_TEST_MEMORY").unwrap()), &memory);
        let file = PathBuf::from(std::env::var("CT_TEST_TALK").unwrap());
        let talk = Talk { id: "t".into(), cwd: cwd_of(&file).unwrap(), size: 0, modified: 0, file };
        let text = crate::sessions::plain_text(&talk.file);
        let chars = text.chars().count();
        let text: String = text.chars().skip(chars.saturating_sub(EXCERPT)).collect();
        let before = crate::brain::notes(&memory);
        let said = review(&memory, &prompt(&talk, "Test Mac", &text));
        let after = crate::brain::notes(&memory);
        println!("said: {said:?}\nmemory copy: {}", memory.display());
        for note in after.iter().filter(|n| !before.contains(n)) {
            println!("changed: {} ({} bytes)", note.0, note.1);
        }
        assert!(said.is_ok());
    }

    #[test]
    fn the_review_is_told_where_the_talk_was_and_what_to_keep_out() {
        let talk = Talk { id: "x".into(), file: PathBuf::new(), cwd: "/Users/me/Projects/Shop Site/".into(), size: 1, modified: 1 };
        let text = prompt(&talk, "Mac", "user: hello");
        assert!(text.contains("the project \"Shop Site\"") && text.contains("on the computer \"Mac\""));
        assert!(text.contains("Never store passwords") && text.contains("user: hello"));
    }
}
