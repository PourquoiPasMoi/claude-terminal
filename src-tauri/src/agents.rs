//! Other agents' command line tools, connected to the app so a conversation
//! can hand them work: finding them, installing, signing in, running a task
//! and keeping what it did.
//!
//! Each agent is one `Provider`; Codex is the first. A run belongs to the
//! conversation that asked for it. Its events are kept as JSON lines in the
//! app data folder (`agents/runs/<run>/events.jsonl`) and the pictures it
//! made are copied to `agents/images/<conversation>/`.
//!
//! Sign-in files are never opened here: whether someone is signed in is
//! asked from the tool itself, and anything that looks like a key is taken
//! out of what a run prints before it is kept or passed on.

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

/// How long `agent_result` waits: calls over HTTP are dropped after about
/// five minutes without an answer.
const RESULT_WAIT: Duration = Duration::from_secs(230);
/// Asking a tool for its version or sign-in state.
const CHECK_WAIT: Duration = Duration::from_secs(15);
/// An unfinished sign-in is given up after this long.
const LOGIN_WAIT: Duration = Duration::from_secs(10 * 60);
/// How long the copy found to work is used without looking again.
const COPY_TTL: Duration = Duration::from_secs(5 * 60);
/// How long a run waits for the user to allow it.
const PATIENCE: Duration = Duration::from_secs(3 * 60);
/// Runs going or waiting at the same time, over all conversations.
const MAX_RUNNING: usize = 4;
/// Longest text kept per field of an event.
const MAX_FIELD: usize = 48 * 1024;
const MAX_IMAGE: u64 = 64 * 1024 * 1024;
/// Longest line read from a program; the rest of it is dropped.
const MAX_LINE: usize = 2 * 1024 * 1024;
/// Lines read ahead; a program that prints faster waits.
const MAX_QUEUE: usize = 16;
/// What is kept of a run's error output: its last lines, each cut.
const TAIL_LINES: usize = 40;
const TAIL_LINE: usize = 4 * 1024;
/// Most of one run's events kept on disk, and read in one go.
const MAX_LOG: usize = 32 * 1024 * 1024;
const MAX_ROWS_READ: u64 = 8 * 1024 * 1024;
const MAX_FILES: usize = 2000;
const GONE: &str = "This run is no longer waiting for an answer.";
/// Session files looked at for the plan limits, newest first.
const USAGE_FILES: usize = 12;

// ---- what an agent is ------------------------------------------------------------

/// What a tool says about its sign-in.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum Login {
    Unknown,
    /// It starts, but cannot read its own settings (an old copy).
    Broken,
    Out,
    ApiKey,
    Plan,
}

struct Install {
    program: &'static str,
    args: &'static [&'static str],
    env: &'static [(&'static str, &'static str)],
    source: &'static str,
    note: &'static str,
}

/// Everything the app needs to know about one agent.
struct Provider {
    id: &'static str,
    name: &'static str,
    /// What it is good for, told to the conversation.
    about: &'static str,
    /// Every place a copy of it can be.
    copies: fn() -> Vec<PathBuf>,
    version: &'static [&'static str],
    login_status: &'static [&'static str],
    read_login: fn(bool, &str) -> Login,
    login: &'static [&'static str],
    logout: &'static [&'static str],
    /// Arguments of a task; the prompt itself goes in by stdin.
    run: fn(edits: bool) -> Vec<&'static str>,
    /// Left out of the environment of a run.
    unset: &'static [&'static str],
    install: fn() -> Install,
    usage: fn() -> Option<AgentUsage>,
    /// Where the pictures of one thread are put.
    images: fn(thread: &str) -> Option<PathBuf>,
}

static PROVIDERS: &[Provider] = &[CODEX];

const CODEX: Provider = Provider {
    id: "codex",
    name: "Codex",
    about: "OpenAI's coding agent, signed in with the user's ChatGPT account. It can generate and edit images, review code and work on files",
    copies: codex_copies,
    version: &["--version"],
    login_status: &["login", "status"],
    read_login: codex_login,
    login: &["login"],
    logout: &["logout"],
    run: codex_run,
    // Would be billed to an API account instead of the plan shown in the app.
    unset: &["CODEX_API_KEY"],
    install: codex_install,
    usage: || codex_home().and_then(|h| usage_in(&h, now_ms())),
    images: |thread| codex_home().map(|h| h.join("generated_images").join(thread)),
};

fn provider(id: &str) -> Result<&'static Provider, String> {
    PROVIDERS.iter().find(|p| p.id == id).ok_or_else(|| format!("Unknown agent \"{id}\""))
}

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(PathBuf::from)
}

fn codex_home() -> Option<PathBuf> {
    std::env::var_os("CODEX_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).or_else(|| home().map(|h| h.join(".codex")))
}

fn codex_run(edits: bool) -> Vec<&'static str> {
    vec![
        "exec",
        "--json",
        "--color",
        "never",
        "--skip-git-repo-check",
        // Nobody is there to answer: what the sandbox refuses stays refused.
        "-c",
        "approval_policy=never",
        "--sandbox",
        if edits { "workspace-write" } else { "read-only" },
        "-",
    ]
}

fn codex_login(ok: bool, said: &str) -> Login {
    let said = said.to_lowercase();
    if said.contains("not logged in") {
        Login::Out
    } else if ok && said.contains("chatgpt") {
        Login::Plan
    } else if ok && said.contains("logged in") {
        Login::ApiKey
    } else if said.contains("config") {
        Login::Broken
    } else {
        Login::Unknown
    }
}

fn codex_install() -> Install {
    let env = &[("CODEX_NON_INTERACTIVE", "1")];
    let note = "Downloads and runs OpenAI's own installer, which adds the Codex command line and its PATH entry for this user. It runs with CODEX_NON_INTERACTIVE=1, so it asks nothing and leaves other copies on this computer as they are.";
    if cfg!(windows) {
        Install {
            program: "powershell.exe",
            args: &["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://chatgpt.com/codex/install.ps1 | iex"],
            env,
            source: "https://chatgpt.com/codex/install.ps1",
            note,
        }
    } else {
        Install {
            program: "/bin/sh",
            args: &["-c", "curl -fsSL https://chatgpt.com/codex/install.sh | sh"],
            env,
            source: "https://chatgpt.com/codex/install.sh",
            note,
        }
    }
}

fn subdirs(dir: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<(SystemTime, PathBuf)> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| (e.metadata().and_then(|m| m.modified()).unwrap_or(UNIX_EPOCH), e.path()))
        .collect();
    dirs.sort_by(|a, b| b.0.cmp(&a.0));
    dirs.into_iter().map(|(_, p)| p).collect()
}

/// The program behind npm's `codex.cmd`, so it can be started and stopped
/// directly instead of through cmd.exe and node.
fn behind_npm(dir: &Path) -> Option<PathBuf> {
    let package = dir.join("node_modules").join("@openai").join("codex");
    let nested = subdirs(&package.join("node_modules").join("@openai"));
    std::iter::once(package)
        .chain(nested)
        .flat_map(|d| subdirs(&d.join("vendor")))
        .flat_map(|d| [d.join("codex").join("codex.exe"), d.join("bin").join("codex.exe")])
        .find(|p| p.is_file())
}

fn codex_copies() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let path = std::env::var_os("PATH").unwrap_or_default();
    for dir in std::env::split_paths(&path).filter(|d| d.is_absolute()) {
        if cfg!(windows) {
            let shim = dir.join("codex.cmd");
            out.push(dir.join("codex.exe"));
            if shim.is_file() {
                out.push(behind_npm(&dir).unwrap_or(shim));
            }
        } else {
            out.push(dir.join("codex"));
        }
    }
    if cfg!(windows) {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            // The official installer's place, then the copies the desktop app keeps.
            out.push(local.join("Programs").join("OpenAI").join("Codex").join("bin").join("codex.exe"));
            out.extend(subdirs(&local.join("OpenAI").join("Codex").join("bin")).into_iter().take(4).map(|d| d.join("codex.exe")));
        }
    } else {
        let inside = Path::new("Codex.app").join("Contents").join("Resources").join("codex");
        out.push(Path::new("/Applications").join(&inside));
        for dir in ["/opt/homebrew/bin", "/usr/local/bin"] {
            out.push(Path::new(dir).join("codex"));
        }
        if let Some(home) = home() {
            out.push(home.join(".local/bin/codex"));
            out.push(home.join("Applications").join(&inside));
        }
    }
    let mut seen = HashSet::new();
    out.retain(|p| p.is_file() && seen.insert(fs::canonicalize(p).unwrap_or_else(|_| p.clone())));
    out
}

// ---- processes --------------------------------------------------------------------

/// A Windows job: everything the process starts belongs to it and ends with
/// it, also when the app itself goes away.
#[cfg(windows)]
struct Job(windows::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for Job {}

#[cfg(windows)]
impl Job {
    fn around(child: &Child) -> Option<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::JobObjects::*;
        // SAFETY: plain calls on handles owned here (the job) or by `child`.
        unsafe {
            let job = Job(CreateJobObjectW(None, PCWSTR::null()).ok()?);
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
            .ok()?;
            AssignProcessToJobObject(job.0, HANDLE(child.as_raw_handle())).ok()?;
            Some(job)
        }
    }

    fn end(&self) {
        // SAFETY: the handle is open for as long as `self` lives.
        let _ = unsafe { windows::Win32::System::JobObjects::TerminateJobObject(self.0, 1) };
    }
}

#[cfg(windows)]
impl Drop for Job {
    fn drop(&mut self) {
        // SAFETY: closed once, here.
        let _ = unsafe { windows::Win32::Foundation::CloseHandle(self.0) };
    }
}

/// A started process and what it starts in turn.
pub(crate) struct Tree {
    pub(crate) child: Child,
    ended: Option<bool>,
    #[cfg(windows)]
    job: Option<Job>,
}

impl Tree {
    /// `whole`: what the process starts is ended with it. Not for a sign-in,
    /// which may be what opens the browser.
    pub(crate) fn spawn(command: &mut Command, whole: bool) -> io::Result<Self> {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let child = command.spawn()?;
        #[cfg(windows)]
        let job = if whole { Job::around(&child) } else { None };
        #[cfg(not(windows))]
        let _ = whole;
        Ok(Self {
            child,
            ended: None,
            #[cfg(windows)]
            job,
        })
    }

    /// None while it runs, then whether it ended well.
    pub(crate) fn ended(&mut self) -> Option<bool> {
        if self.ended.is_none() {
            self.ended = match self.child.try_wait() {
                Ok(None) => None,
                Ok(Some(status)) => Some(status.success()),
                Err(_) => Some(false),
            };
        }
        self.ended
    }

    pub(crate) fn kill(&mut self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            job.end();
        }
        if self.ended().is_none() {
            // Not waited for yet, so its id cannot belong to anything else.
            #[cfg(unix)]
            let _ = Command::new("/bin/kill").args(["-KILL", "--", &format!("-{}", self.child.id())]).stderr(Stdio::null()).status();
            let _ = self.child.kill();
            self.ended = Some(self.child.wait().map(|s| s.success()).unwrap_or(false));
        }
    }
}

type Shared = Arc<Mutex<Tree>>;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// The next line, at most `max` bytes of it; None at the end.
fn next_line(reader: &mut impl BufRead, max: usize) -> Option<String> {
    let mut line = Vec::new();
    let mut any = false;
    loop {
        let (used, over) = match reader.fill_buf() {
            Ok([]) => break,
            Ok(bytes) => {
                any = true;
                let end = bytes.iter().position(|&b| b == b'\n');
                let part = &bytes[..end.unwrap_or(bytes.len())];
                line.extend_from_slice(&part[..part.len().min(max - line.len())]);
                (end.map_or(bytes.len(), |e| e + 1), end.is_some())
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        reader.consume(used);
        if over {
            break;
        }
    }
    any.then(|| String::from_utf8_lossy(&line).trim_end().to_string())
}

/// Send each line a pipe gives.
fn pump(pipe: impl Read + Send + 'static, tx: mpsc::SyncSender<String>) {
    thread::spawn(move || {
        let mut reader = BufReader::new(pipe);
        while let Some(line) = next_line(&mut reader, MAX_LINE) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
}

/// Keep reading a pipe, remembering only its last lines.
fn tail(pipe: impl Read + Send + 'static) -> Arc<Mutex<VecDeque<String>>> {
    let kept: Arc<Mutex<VecDeque<String>>> = Arc::default();
    let into = kept.clone();
    thread::spawn(move || {
        let mut reader = BufReader::new(pipe);
        while let Some(line) = next_line(&mut reader, TAIL_LINE) {
            let mut kept = lock(&into);
            if kept.len() >= TAIL_LINES {
                kept.pop_front();
            }
            kept.push_back(line);
        }
    });
    kept
}

/// Hand every line to `on_line` until the process is over (or `limit`
/// passed); true when it ended well.
fn follow(tree: &Shared, lines: &mpsc::Receiver<String>, limit: Option<Duration>, mut on_line: impl FnMut(String)) -> bool {
    let started = Instant::now();
    let mut over = false;
    loop {
        match lines.recv_timeout(Duration::from_millis(60)) {
            Ok(line) => {
                on_line(line);
                let mut t = lock(tree);
                if !over && t.ended().is_some() {
                    over = true;
                    t.kill();
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                let mut t = lock(tree);
                if t.ended().is_some() && !over {
                    // Something it left behind may still hold the pipe.
                    over = true;
                    t.kill();
                } else if over {
                    break;
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                if lock(tree).ended().is_some() {
                    break;
                }
                thread::sleep(Duration::from_millis(40));
            }
        }
        if limit.is_some_and(|l| started.elapsed() > l) {
            lock(tree).kill();
            return false;
        }
    }
    let ended = lock(tree).ended();
    ended.unwrap_or(false)
}

/// Run a short command; whether it went well and everything it said.
fn ask(program: &Path, args: &[&str]) -> Option<(bool, String)> {
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let tree = Arc::new(Mutex::new(Tree::spawn(&mut command, true).ok()?));
    let (tx, rx) = mpsc::sync_channel(MAX_QUEUE);
    listen(&tree, tx);
    let mut said = String::new();
    let ok = follow(&tree, &rx, Some(CHECK_WAIT), |line| {
        if said.len() < MAX_FIELD {
            said.push_str(&cut(&line, TAIL_LINE));
            said.push('\n');
        }
    });
    Some((ok, said))
}

/// Both outputs of a process, as lines on one channel.
fn listen(tree: &Shared, tx: mpsc::SyncSender<String>) {
    let (out, err) = {
        let mut t = lock(tree);
        (t.child.stdout.take(), t.child.stderr.take())
    };
    if let Some(out) = out {
        pump(out, tx.clone());
    }
    if let Some(err) = err {
        pump(err, tx);
    }
}

// ---- text ---------------------------------------------------------------------------

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// `2026-12-24T10:20:30.123Z`, like the conversation files.
fn iso(ms: u64) -> String {
    let (days, rest) = ((ms / 86_400_000) as i64, ms % 86_400_000);
    // Days to a date (Howard Hinnant's civil_from_days).
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z % 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z", rest / 3_600_000, rest / 60_000 % 60, rest / 1000 % 60, rest % 1000)
}

fn cut(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… (cut short)", &text[..end])
}

/// Take out anything that looks like a key or a sign-in token.
fn redact(text: &str) -> String {
    let part = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '*');
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    // Right after a name like "refresh_token" any long value is one.
    let mut named = false;
    while let Some(first) = rest.chars().next() {
        if !part(first) {
            if first == '\n' {
                named = false;
            }
            out.push(first);
            rest = &rest[first.len_utf8()..];
            continue;
        }
        let end = rest.find(|c: char| !part(c)).unwrap_or(rest.len());
        let word = &rest[..end];
        let lower = word.to_ascii_lowercase();
        let looks = (word.starts_with("eyJ") && word.len() >= 30)
            || (word.starts_with("sk-") && word.len() >= 16)
            || ((word.starts_with("rt_") || word.starts_with("rt.")) && word.len() >= 20)
            || (named && word.len() >= 16);
        out.push_str(if looks { "[hidden]" } else { word });
        if ["refresh_token", "access_token", "id_token", "openai_api_key", "bearer"].iter().any(|n| lower.ends_with(n)) {
            named = true;
        } else if looks {
            named = false;
        }
        rest = &rest[end..];
    }
    out
}

/// An event as it is kept: long texts cut, keys taken out.
fn tidy(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(redact(&cut(s, MAX_FIELD))),
        Value::Array(items) => Value::Array(items.iter().take(400).map(tidy).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), tidy(v))).collect()),
        other => other.clone(),
    }
}

/// A line of an installer without colours and progress bars.
fn plain(line: &str) -> String {
    let line = line.rsplit('\r').next().unwrap_or(line);
    let mut out = String::new();
    let mut chars = line.chars();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            for c in chars.by_ref() {
                if c.is_ascii_alphabetic() {
                    break;
                }
            }
        } else if !c.is_control() || c == '\t' {
            out.push(c);
        }
    }
    redact(out.trim())
}

fn text_of<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

/// A name that is safe as a folder.
fn folder(name: &str) -> String {
    let name: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(80).collect();
    if name.is_empty() {
        "other".into()
    } else {
        name
    }
}

/// A path as it really is on disk, to compare with others.
fn real(path: &Path) -> PathBuf {
    let found = fs::canonicalize(path).unwrap_or_else(|_| match (path.parent().and_then(|p| fs::canonicalize(p).ok()), path.file_name()) {
        (Some(parent), Some(name)) => parent.join(name),
        _ => path.to_path_buf(),
    });
    if cfg!(windows) {
        PathBuf::from(found.to_string_lossy().to_lowercase())
    } else {
        found
    }
}

/// Why files in `dir` must not be handed to another agent, if so: it holds
/// the home folder, or holds or lies in one of the folders to `keep` out of.
pub(crate) fn too_wide(dir: &Path, home: &Path, keep: &[PathBuf]) -> Option<&'static str> {
    if !dir.is_dir() {
        return Some("the folder is not there");
    }
    let dir = real(dir);
    if dir.parent().is_none() {
        return Some("it is a whole drive");
    }
    if real(home).starts_with(&dir) {
        return Some("it holds your home folder");
    }
    let near = |k: &PathBuf| {
        let k = real(k);
        k.starts_with(&dir) || dir.starts_with(&k)
    };
    keep.iter().any(near).then_some("it holds settings, sign-ins or data of an agent or of this app")
}

// ---- finding a copy that works ---------------------------------------------------

#[derive(Clone, Debug)]
struct Copy {
    path: PathBuf,
    /// Empty when it does not even start.
    version: String,
    login: Login,
}

fn numbers(version: &str) -> Vec<u32> {
    version.split(['.', '-', '+']).map_while(|n| n.parse().ok()).take(3).collect()
}

fn inspect(p: &Provider) -> Vec<Copy> {
    let paths = (p.copies)();
    thread::scope(|scope| {
        let checks: Vec<_> = paths
            .into_iter()
            .map(|path| {
                scope.spawn(move || {
                    let version = ask(&path, p.version)
                        .filter(|(ok, _)| *ok)
                        .and_then(|(_, said)| said.split_whitespace().find(|w| w.starts_with(|c: char| c.is_ascii_digit())).map(str::to_string))
                        .unwrap_or_default();
                    let login = if version.is_empty() {
                        Login::Unknown
                    } else {
                        ask(&path, p.login_status).map(|(ok, said)| (p.read_login)(ok, &said)).unwrap_or(Login::Unknown)
                    };
                    Copy { path, version, login }
                })
            })
            .collect();
        checks.into_iter().filter_map(|c| c.join().ok()).collect()
    })
}

/// The copy to use: one that is signed in over one that is not, then the newest.
fn best(copies: &[Copy]) -> Option<&Copy> {
    copies.iter().filter(|c| !c.version.is_empty()).max_by_key(|c| (c.login.min(Login::ApiKey), numbers(&c.version)))
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    id: String,
    name: String,
    installed: bool,
    version: Option<String>,
    path: Option<String>,
    /// "missing", "outdated", "signedOut", "signedIn" or "error".
    state: &'static str,
    detail: String,
    plan: Option<String>,
    connected: bool,
}

fn status_of(p: &Provider, copies: &[Copy], plan: Option<String>, connected: bool) -> AgentStatus {
    let found = best(copies);
    let name = p.name;
    let (state, detail) = match found.map(|c| c.login) {
        None if copies.is_empty() => ("missing", format!("{name} is not installed on this computer.")),
        None => ("error", format!("{name} was found, but it does not start.")),
        Some(Login::Plan) => ("signedIn", format!("Signed in to {name}.")),
        Some(Login::ApiKey) => ("signedIn", format!("Signed in to {name} with an API key: its use is billed to that key.")),
        Some(Login::Out) => ("signedOut", format!("Not signed in to {name}.")),
        Some(Login::Broken) => ("outdated", format!("This copy of {name} is too old to read its settings on this computer.")),
        Some(Login::Unknown) => ("error", format!("{name} did not say whether it is signed in.")),
    };
    // Another copy that cannot work is worth knowing about, not a problem.
    let old = copies.iter().filter(|c| matches!(c.login, Login::Broken | Login::Unknown) && Some(&c.path) != found.map(|f| &f.path)).count();
    let detail = match old {
        0 => detail,
        1 => format!("{detail} An older copy that does not work here is left alone."),
        n => format!("{detail} {n} older copies that do not work here are left alone."),
    };
    let on_plan = found.is_some_and(|c| c.login == Login::Plan);
    AgentStatus {
        id: p.id.into(),
        name: name.into(),
        installed: !copies.is_empty(),
        version: found.map(|c| c.version.clone()),
        path: found.or(copies.first()).map(|c| c.path.to_string_lossy().into_owned()),
        state,
        detail,
        plan: plan.filter(|_| on_plan),
        connected,
    }
}

// ---- plan limits --------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsage {
    plan: Option<String>,
    /// Percent used and end (ms) of the short window; None once it is over.
    primary_percent: Option<f64>,
    primary_resets_at: Option<u64>,
    weekly_percent: Option<f64>,
    weekly_resets_at: Option<u64>,
    /// When the agent last reported this (ISO).
    updated_at: String,
}

type Reading = Option<(String, Value)>;

/// The last limits written in one session file, with their time.
fn limits_in(path: &Path) -> Reading {
    let mut file = File::open(path).ok()?;
    let packed = path.extension().is_some_and(|e| e == "zst");
    let mut reader: Box<dyn BufRead> = if packed {
        Box::new(BufReader::new(zstd::stream::read::Decoder::new(file).ok()?))
    } else {
        // Still being written and possibly long: the end has the latest.
        let len = file.metadata().ok()?.len();
        file.seek(SeekFrom::Start(len.saturating_sub(4 * 1024 * 1024))).ok()?;
        Box::new(BufReader::new(file))
    };
    let mut last = None;
    let mut bytes = Vec::new();
    while matches!(reader.read_until(b'\n', &mut bytes), Ok(n) if n > 0) {
        let line = String::from_utf8_lossy(&bytes);
        if line.contains("\"token_count\"") && line.contains("\"rate_limits\"") {
            if let Ok(v) = serde_json::from_str::<Value>(&line) {
                let limits = &v["payload"]["rate_limits"];
                let main = limits["limit_id"].as_str().map_or(true, |id| id == "codex");
                if v["payload"]["type"] == "token_count" && limits.is_object() && main {
                    last = Some((text_of(&v, "timestamp").to_string(), limits.clone()));
                }
            }
        }
        bytes.clear();
    }
    last
}

fn usage_from(at: String, limits: &Value, now: u64) -> AgentUsage {
    let mut usage = AgentUsage {
        plan: limits["plan_type"].as_str().map(str::to_string),
        primary_percent: None,
        primary_resets_at: None,
        weekly_percent: None,
        weekly_resets_at: None,
        updated_at: at,
    };
    for (key, long) in [("primary", false), ("secondary", true)] {
        let window = &limits[key];
        let (Some(percent), Some(resets)) = (window["used_percent"].as_f64(), window["resets_at"].as_u64().map(|s| s * 1000)) else { continue };
        if resets <= now {
            continue;
        }
        // Some plans only have the long window, given as the first one.
        if window["window_minutes"].as_u64().map_or(long, |m| m > 24 * 60) {
            usage.weekly_percent = Some(percent);
            usage.weekly_resets_at = Some(resets);
        } else {
            usage.primary_percent = Some(percent);
            usage.primary_resets_at = Some(resets);
        }
    }
    usage
}

fn session_files(dir: &Path, depth: u32, out: &mut Vec<(SystemTime, u64, PathBuf)>) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        let name = entry.file_name().to_string_lossy().into_owned();
        if meta.is_dir() && depth > 0 {
            session_files(&path, depth - 1, out);
        } else if meta.is_file() && (name.ends_with(".jsonl") || name.ends_with(".jsonl.zst")) {
            out.push((meta.modified().unwrap_or(UNIX_EPOCH), meta.len(), path));
        }
    }
}

/// The plan limits Codex noted in its newest session files.
fn usage_in(home: &Path, now: u64) -> Option<AgentUsage> {
    type Seen = HashMap<PathBuf, (SystemTime, u64, Reading)>;
    static SEEN: Mutex<Option<Seen>> = Mutex::new(None);
    let mut files = Vec::new();
    session_files(&home.join("sessions"), 3, &mut files);
    files.sort_by(|a, b| b.0.cmp(&a.0));
    let mut guard = lock(&SEEN);
    let seen = guard.get_or_insert_with(HashMap::new);
    let latest = files
        .into_iter()
        .take(USAGE_FILES)
        .filter_map(|(at, len, path)| match seen.get(&path) {
            Some((a, l, reading)) if *a == at && *l == len => reading.clone(),
            _ => {
                let reading = limits_in(&path);
                seen.insert(path, (at, len, reading.clone()));
                reading
            }
        })
        .max_by(|a, b| a.0.cmp(&b.0))?;
    Some(usage_from(latest.0, &latest.1, now))
}

// ---- runs -----------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentRun {
    id: String,
    agent: String,
    /// The conversation that asked (the name of its file).
    session_id: String,
    /// The pane it ran in, while the app is open.
    pane: u32,
    /// The folder it works in.
    cwd: String,
    /// As kept: keys taken out.
    prompt: String,
    /// "read" or "edit".
    mode: String,
    /// "waiting" (for the user's answer), "running", "done", "failed",
    /// "stopped" or "denied".
    status: String,
    started_at: u64,
    ended_at: Option<u64>,
    input_tokens: u64,
    output_tokens: u64,
    images: Vec<String>,
    /// Files it changed.
    files: Vec<String>,
    /// Its last message.
    text: String,
    error: String,
    /// The kept events (JSON lines).
    log: String,
}

/// What a run needs to start once the user allows it.
struct Pending {
    p: &'static Provider,
    program: PathBuf,
    dir: PathBuf,
    prompt: String,
    edits: bool,
}

struct Live {
    run: AgentRun,
    /// While it waits for the user's answer.
    pending: Option<Pending>,
    /// While it runs.
    tree: Option<Shared>,
    stop: Arc<AtomicBool>,
}

impl Live {
    fn active(&self) -> bool {
        self.pending.is_some() || self.tree.is_some()
    }
}

/// What a pane is working on: its folder and its conversation.
#[derive(Clone, Default)]
struct Pane {
    dir: Option<PathBuf>,
    conversation: String,
}

type Tell = Box<dyn Fn(&str, Value) + Send + Sync>;

struct Inner {
    root: PathBuf,
    tell: Tell,
    connected: Mutex<BTreeSet<String>>,
    panes: Mutex<HashMap<u32, Pane>>,
    runs: Mutex<HashMap<String, Live>>,
    changed: Condvar,
    copies: Mutex<HashMap<&'static str, (Instant, PathBuf)>>,
    /// Installers and sign-ins that are going, as "install codex".
    helpers: Mutex<HashMap<String, Shared>>,
    /// Conversations that may let an agent read without asking again, until
    /// the app closes.
    remembered: Mutex<HashSet<(String, &'static str)>>,
    patience: Duration,
    next: AtomicU32,
}

pub struct Agents(Arc<Inner>);

impl Inner {
    fn open(root: PathBuf, tell: Tell) -> Self {
        let connected = fs::read(root.join("connected.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let mut runs = HashMap::new();
        for dir in subdirs(&root.join("runs")) {
            let Some(mut run) = fs::read(dir.join("run.json")).ok().and_then(|b| serde_json::from_slice::<AgentRun>(&b).ok()) else { continue };
            if matches!(run.status.as_str(), "running" | "waiting") {
                run.error = if run.status == "running" { "The app was closed while it was working." } else { "The app was closed before it was allowed." }.into();
                run.status = "stopped".into();
                run.ended_at.get_or_insert(run.started_at);
            }
            run.log = dir.join("events.jsonl").to_string_lossy().into_owned();
            runs.insert(run.id.clone(), Live { run, pending: None, tree: None, stop: Arc::default() });
        }
        Self {
            root,
            tell,
            connected: Mutex::new(connected),
            panes: Mutex::default(),
            runs: Mutex::new(runs),
            changed: Condvar::new(),
            copies: Mutex::default(),
            helpers: Mutex::default(),
            remembered: Mutex::default(),
            patience: PATIENCE,
            next: AtomicU32::new(0),
        }
    }

    fn connect(&self, id: &str, on: bool) -> Result<(), String> {
        let mut connected = lock(&self.connected);
        if on {
            connected.insert(id.to_string());
        } else {
            connected.remove(id);
        }
        fs::create_dir_all(&self.root).map_err(|e| e.to_string())?;
        fs::write(self.root.join("connected.json"), json!(&*connected).to_string()).map_err(|e| e.to_string())
    }

    fn is_connected(&self, id: &str) -> bool {
        lock(&self.connected).contains(id)
    }

    fn status(&self, p: &'static Provider) -> AgentStatus {
        let copies = inspect(p);
        let mut known = lock(&self.copies);
        match best(&copies).filter(|c| c.login >= Login::ApiKey) {
            Some(copy) => known.insert(p.id, (Instant::now(), copy.path.clone())),
            None => known.remove(p.id),
        };
        drop(known);
        let plan = if best(&copies).is_some_and(|c| c.login == Login::Plan) { (p.usage)().and_then(|u| u.plan) } else { None };
        status_of(p, &copies, plan, self.is_connected(p.id))
    }

    /// The program to run a task with.
    fn ready(&self, p: &'static Provider) -> Result<PathBuf, String> {
        let known = lock(&self.copies).get(p.id).filter(|(at, path)| at.elapsed() < COPY_TTL && path.is_file()).map(|(_, path)| path.clone());
        if let Some(path) = known {
            return Ok(path);
        }
        let status = self.status(p);
        match status.path {
            Some(path) if status.state == "signedIn" => Ok(PathBuf::from(path)),
            _ => Err(format!("{} The user can fix this in Claude Terminal's settings.", status.detail)),
        }
    }

    fn save(&self, run: &AgentRun) {
        let path = self.root.join("runs").join(&run.id).join("run.json");
        let tmp = path.with_extension("tmp");
        let written = serde_json::to_vec_pretty(run).map_err(io::Error::from).and_then(|b| fs::write(&tmp, b)).and_then(|_| fs::rename(&tmp, &path));
        if let Err(err) = written {
            eprintln!("[agents] could not save {}: {err}", path.display());
        }
    }

    /// Change a run and tell the UI.
    fn change(&self, id: &str, with: impl FnOnce(&mut AgentRun)) -> Option<AgentRun> {
        let run = {
            let mut runs = lock(&self.runs);
            let live = runs.get_mut(id)?;
            with(&mut live.run);
            live.run.clone()
        };
        (self.tell)("agent-run", json!(run));
        Some(run)
    }

    /// Take a task on and return its run at once. It waits for the user's
    /// answer first, unless reading was allowed for this conversation.
    fn start(self: &Arc<Self>, p: &'static Provider, pane: u32, prompt: &str, edits: bool) -> Result<AgentRun, String> {
        if prompt.trim().is_empty() {
            return Err("Give a prompt.".into());
        }
        let place = lock(&self.panes).get(&pane).cloned().unwrap_or_default();
        let dir = place.dir.filter(|d| d.is_dir()).ok_or("The project folder of this conversation is not known.")?;
        if edits {
            self.may_edit(&dir)?;
        }
        let program = self.ready(p)?;

        let started_at = now_ms();
        let id = format!("run-{started_at:x}-{}", self.next.fetch_add(1, Ordering::Relaxed) + 1);
        let folder = self.root.join("runs").join(&id);
        let kept = redact(&cut(prompt, MAX_FIELD));
        let run = AgentRun {
            id: id.clone(),
            agent: p.id.into(),
            session_id: if place.conversation.is_empty() { format!("pane-{pane}") } else { place.conversation },
            pane,
            cwd: dir.to_string_lossy().into_owned(),
            prompt: kept.clone(),
            mode: if edits { "edit" } else { "read" }.into(),
            status: "waiting".into(),
            started_at,
            log: folder.join("events.jsonl").to_string_lossy().into_owned(),
            ..Default::default()
        };
        let pending = Pending { p, program, dir, prompt: prompt.to_string(), edits };
        let allowed = !edits && lock(&self.remembered).contains(&(run.session_id.clone(), p.id));
        {
            let mut runs = lock(&self.runs);
            if runs.values().filter(|l| l.active()).count() >= MAX_RUNNING {
                return Err(format!("{MAX_RUNNING} runs are already going or waiting for an answer. Wait for one to finish."));
            }
            fs::create_dir_all(&folder).map_err(|e| format!("Cannot keep the run: {e}"))?;
            let mut events = File::create(&run.log).map_err(|e| format!("Cannot keep the run: {e}"))?;
            note(&mut events, &json!({ "type": "app.prompt", "text": kept }));
            runs.insert(id.clone(), Live { run: run.clone(), pending: Some(pending), tree: None, stop: Arc::default() });
        }
        self.save(&run);
        if allowed {
            return self.launch(&id);
        }
        (self.tell)("agent-run", json!(run));
        (self.tell)("agent-ask", json!({ "ask": id, "agent": p.id, "prompt": prompt, "mode": run.mode, "cwd": run.cwd, "pane": pane, "sessionId": run.session_id }));
        let inner = self.clone();
        thread::spawn(move || {
            let runs = lock(&inner.runs);
            let still = |r: &mut HashMap<String, Live>| r.get(&id).is_some_and(|l| l.pending.is_some());
            let (runs, _) = inner.changed.wait_timeout_while(runs, inner.patience, still).unwrap_or_else(|e| e.into_inner());
            drop(runs);
            inner.drop_waiting(&id, "denied", "Nobody answered, so it was not started.");
        });
        Ok(run)
    }

    /// The user's answer to a waiting run.
    fn answer(self: &Arc<Self>, id: &str, allow: bool, remember: bool) -> Result<(), String> {
        if !allow {
            return if self.drop_waiting(id, "denied", "The user did not allow it.") { Ok(()) } else { Err(GONE.into()) };
        }
        let key = {
            let runs = lock(&self.runs);
            let live = runs.get(id).ok_or(GONE)?;
            let pending = live.pending.as_ref().ok_or(GONE)?;
            (remember && !pending.edits).then(|| (live.run.session_id.clone(), pending.p.id))
        };
        self.launch(id)?;
        if let Some(key) = key {
            lock(&self.remembered).insert(key);
        }
        Ok(())
    }

    /// End a run that was never started; false when it no longer waits.
    fn drop_waiting(&self, id: &str, status: &str, why: &str) -> bool {
        let run = {
            let mut runs = lock(&self.runs);
            let Some(live) = runs.get_mut(id).filter(|l| l.pending.is_some()) else { return false };
            live.pending = None;
            live.run.status = status.into();
            live.run.error = why.into();
            live.run.ended_at = Some(now_ms());
            live.run.clone()
        };
        if let Ok(mut events) = File::options().append(true).open(&run.log) {
            note(&mut events, &json!({ "type": "app.ended", "status": status, "error": why }));
        }
        self.save(&run);
        (self.tell)("agent-run", json!(run));
        self.changed.notify_all();
        true
    }

    /// Refuse folders where changing files would reach far beyond a project.
    fn may_edit(&self, dir: &Path) -> Result<(), String> {
        let home = home().ok_or("The home folder is not known.")?;
        let mut keep = vec![home.join(".codex"), home.join(".claude")];
        keep.extend(codex_home());
        keep.extend(crate::usage::claude_dir());
        keep.extend(self.root.parent().map(Path::to_path_buf));
        match too_wide(dir, &home, &keep) {
            Some(why) => Err(format!("Another agent may not change files here: {why}. Open a project folder first.")),
            None => Ok(()),
        }
    }

    /// Start a run that was waiting. Nothing else starts an agent.
    fn launch(self: &Arc<Self>, id: &str) -> Result<AgentRun, String> {
        let (run, pending, tree, pipes, events, stop) = {
            let mut runs = lock(&self.runs);
            let live = runs.get_mut(id).ok_or(GONE)?;
            let pending = live.pending.take().ok_or(GONE)?;
            let begun = (if pending.edits { self.may_edit(&pending.dir) } else { Ok(()) }).and_then(|_| {
                let events = File::options().append(true).open(&live.run.log).map_err(|e| format!("Cannot keep the run: {e}"))?;
                let mut command = Command::new(&pending.program);
                command.args((pending.p.run)(pending.edits)).current_dir(&pending.dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
                for name in pending.p.unset {
                    command.env_remove(name);
                }
                let tree = Tree::spawn(&mut command, true).map_err(|e| format!("Could not start {}: {e}", pending.p.name))?;
                Ok((events, tree))
            });
            let (events, mut tree) = match begun {
                Ok(begun) => begun,
                Err(why) => {
                    live.pending = Some(pending);
                    drop(runs);
                    self.drop_waiting(id, "failed", &why);
                    return Err(why);
                }
            };
            let pipes = (tree.child.stdin.take(), tree.child.stdout.take(), tree.child.stderr.take());
            let tree = Arc::new(Mutex::new(tree));
            live.tree = Some(tree.clone());
            live.run.status = "running".into();
            (live.run.clone(), pending, tree, pipes, events, live.stop.clone())
        };
        self.changed.notify_all();
        self.save(&run);
        (self.tell)("agent-run", json!(run));

        let (stdin, stdout, stderr) = pipes;
        if let Some(mut stdin) = stdin {
            let prompt = pending.prompt;
            thread::spawn(move || {
                let _ = stdin.write_all(prompt.as_bytes());
            });
        }
        let (tx, rx) = mpsc::sync_channel(MAX_QUEUE);
        if let Some(out) = stdout {
            pump(out, tx);
        }
        let said = stderr.map(tail).unwrap_or_default();
        let (inner, id, p) = (self.clone(), id.to_string(), pending.p);
        thread::spawn(move || {
            let mut task = Task { inner: &inner, p, id: &id, events, written: 0, seen: HashSet::new(), thread: String::new(), error: String::new() };
            let ok = follow(&tree, &rx, None, |line| task.line(&line));
            let said: Vec<String> = lock(&said).iter().cloned().collect();
            task.finish(ok, stop.load(Ordering::Relaxed), &said);
        });
        Ok(run)
    }

    fn stop(&self, id: &str) -> Result<(), String> {
        if self.drop_waiting(id, "stopped", "It was stopped before it started.") {
            return Ok(());
        }
        let tree = {
            let runs = lock(&self.runs);
            let live = runs.get(id).ok_or("No such run")?;
            live.stop.store(true, Ordering::Relaxed);
            live.tree.clone()
        };
        if let Some(tree) = tree {
            lock(&tree).kill();
        }
        Ok(())
    }

    fn stop_all(&self) {
        let trees: Vec<Shared> = lock(&self.runs)
            .values()
            .filter_map(|l| {
                l.stop.store(true, Ordering::Relaxed);
                l.tree.clone()
            })
            .chain(lock(&self.helpers).values().cloned())
            .collect();
        for tree in trees {
            lock(&tree).kill();
        }
    }

    /// Wait for a run to end; its state when it did or the time is up.
    fn wait(&self, id: &str, limit: Duration) -> Result<AgentRun, String> {
        let runs = lock(&self.runs);
        let (runs, _) = self
            .changed
            .wait_timeout_while(runs, limit, |r| r.get(id).is_some_and(Live::active))
            .unwrap_or_else(|e| e.into_inner());
        runs.get(id).map(|l| l.run.clone()).ok_or_else(|| format!("There is no run {id}."))
    }

    fn runs_of(&self, session: &str) -> Vec<AgentRun> {
        let mut out: Vec<AgentRun> = lock(&self.runs).values().map(|l| &l.run).filter(|r| session.is_empty() || r.session_id == session).cloned().collect();
        out.sort_by(|a, b| a.started_at.cmp(&b.started_at).then_with(|| a.id.cmp(&b.id)));
        out
    }

    /// Start a helper command (installer, sign-in) unless one is going.
    fn helper(&self, key: &str, command: &mut Command, whole: bool) -> Result<(Shared, mpsc::Receiver<String>), String> {
        let mut helpers = lock(&self.helpers);
        if helpers.contains_key(key) {
            return Err("This is already going.".into());
        }
        command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let tree = Arc::new(Mutex::new(Tree::spawn(command, whole).map_err(|e| format!("Could not start it: {e}"))?));
        helpers.insert(key.to_string(), tree.clone());
        let (tx, rx) = mpsc::sync_channel(MAX_QUEUE);
        listen(&tree, tx);
        Ok((tree, rx))
    }

    fn install(self: &Arc<Self>, p: &'static Provider) -> Result<(), String> {
        let plan = (p.install)();
        let mut command = Command::new(plan.program);
        command.args(plan.args).envs(plan.env.iter().copied());
        let key = format!("install {}", p.id);
        let (tree, rx) = self.helper(&key, &mut command, true)?;
        let inner = self.clone();
        thread::spawn(move || {
            let say = |line: String, done: bool, ok: bool| (inner.tell)("agent-install", json!({ "id": p.id, "line": line, "done": done, "ok": ok }));
            say(shown(&plan), false, false);
            say(format!("Source: {}", plan.source), false, false);
            let mut last = String::new();
            let ended = follow(&tree, &rx, None, |line| {
                let line = plain(&line);
                // PowerShell wraps its progress bars in XML when nobody looks.
                if line.is_empty() || line == last || line.starts_with("#< CLIXML") || line.starts_with("<Objs") {
                    return;
                }
                say(line.clone(), false, false);
                last = line;
            });
            lock(&inner.helpers).remove(&key);
            let status = inner.status(p);
            let ok = ended && matches!(status.state, "signedIn" | "signedOut");
            let line = if ok { format!("{} {} is ready.", p.name, status.version.unwrap_or_default()) } else { format!("{} could not be installed.", p.name) };
            say(line, true, ok);
        });
        Ok(())
    }

    fn login(self: &Arc<Self>, p: &'static Provider) -> Result<(), String> {
        let copies = inspect(p);
        let copy = best(&copies).filter(|c| c.login != Login::Broken).ok_or_else(|| status_of(p, &copies, None, false).detail)?;
        let mut command = Command::new(&copy.path);
        command.args(p.login);
        let key = format!("login {}", p.id);
        let (tree, rx) = self.helper(&key, &mut command, false)?;
        let inner = self.clone();
        thread::spawn(move || {
            // What it prints has the sign-in address in it: not passed on.
            let ok = follow(&tree, &rx, Some(LOGIN_WAIT), |_| {});
            let cancelled = lock(&inner.helpers).remove(&key).is_none();
            let status = inner.status(p);
            let ok = ok && status.state == "signedIn";
            let detail = if ok || !cancelled { status.detail } else { "Sign-in cancelled.".into() };
            (inner.tell)("agent-login", json!({ "id": p.id, "done": true, "ok": ok, "cancelled": cancelled && !ok, "detail": detail }));
        });
        Ok(())
    }

    fn login_cancel(&self, p: &Provider) {
        let tree = lock(&self.helpers).remove(&format!("login {}", p.id));
        if let Some(tree) = tree {
            lock(&tree).kill();
        }
    }
}

/// The install command as it is shown before it runs.
fn shown(plan: &Install) -> String {
    let args: Vec<String> = plan.args.iter().map(|a| if a.contains(' ') { format!("\"{a}\"") } else { a.to_string() }).collect();
    format!("{} {}", plan.program, args.join(" "))
}

fn note(events: &mut File, event: &Value) -> usize {
    let mut line = json!({ "time": iso(now_ms()), "event": event }).to_string();
    line.push('\n');
    let _ = events.write_all(line.as_bytes());
    line.len()
}

/// One run being followed.
struct Task<'a> {
    inner: &'a Inner,
    p: &'static Provider,
    id: &'a str,
    events: File,
    written: usize,
    /// Steps going on.
    seen: HashSet<String>,
    thread: String,
    error: String,
}

impl Task<'_> {
    /// Keep an event, until there is too much of them.
    fn keep(&mut self, event: &Value) {
        if self.written >= MAX_LOG {
            return;
        }
        self.written += note(&mut self.events, event);
        if self.written >= MAX_LOG {
            note(&mut self.events, &json!({ "type": "app.cut" }));
        }
    }

    fn line(&mut self, line: &str) {
        let Ok(event) = serde_json::from_str::<Value>(line) else { return };
        let event = tidy(&event);
        let kind = text_of(&event, "type").to_string();
        let item = &event["item"];
        let step = text_of(item, "id").to_string();
        match kind.as_str() {
            "item.started" => {
                self.seen.insert(step);
            }
            // Reported only once over: note its start too, so the reader
            // always finds a call before its result.
            "item.completed" if !self.seen.remove(&step) && !matches!(text_of(item, "type"), "agent_message" | "reasoning" | "error") => self.keep(&json!({ "type": "item.started", "item": item })),
            _ => {}
        }
        self.keep(&event);
        match kind.as_str() {
            "thread.started" => self.thread = text_of(&event, "thread_id").to_string(),
            "turn.failed" => self.error = text_of(&event["error"], "message").to_string(),
            "error" => self.error = text_of(&event, "message").to_string(),
            _ => {}
        }
        self.inner.change(self.id, |run| match kind.as_str() {
            "turn.completed" => {
                run.input_tokens += event["usage"]["input_tokens"].as_u64().unwrap_or(0);
                run.output_tokens += event["usage"]["output_tokens"].as_u64().unwrap_or(0);
            }
            "item.completed" => match text_of(item, "type") {
                "agent_message" => run.text = text_of(item, "text").to_string(),
                "file_change" if text_of(item, "status") != "failed" => {
                    for change in item["changes"].as_array().into_iter().flatten() {
                        let path = text_of(change, "path").to_string();
                        if !path.is_empty() && run.files.len() < MAX_FILES && !run.files.contains(&path) {
                            run.files.push(path);
                        }
                    }
                }
                _ => {}
            },
            _ => {}
        });
    }

    /// Copy the pictures this thread made next to the conversation's others.
    /// Codex says nothing about them in its events: they are only found in
    /// the folder named after the thread, once the run is over.
    fn pictures(&self) -> Vec<String> {
        // The name comes from the tool's output: only ever one folder deep.
        if self.thread.is_empty() || folder(&self.thread) != self.thread {
            return Vec::new();
        }
        let Some(from) = (self.p.images)(&self.thread) else { return Vec::new() };
        let session = lock(&self.inner.runs).get(self.id).map(|l| l.run.session_id.clone()).unwrap_or_default();
        let to = self.inner.root.join("images").join(folder(&session));
        let mut found: Vec<(SystemTime, PathBuf, String)> = Vec::new();
        for entry in fs::read_dir(from).into_iter().flatten().flatten() {
            let path = entry.path();
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
            // Not followed if it is a link.
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_file() && meta.len() > 0 && meta.len() <= MAX_IMAGE && ["png", "jpg", "jpeg", "webp", "gif"].contains(&ext.as_str()) {
                found.push((meta.modified().unwrap_or(UNIX_EPOCH), path, ext));
            }
        }
        found.sort();
        if found.is_empty() || fs::create_dir_all(&to).is_err() {
            return Vec::new();
        }
        found
            .into_iter()
            .enumerate()
            .filter_map(|(n, (_, path, ext))| {
                let copy = to.join(format!("{}-{}.{ext}", self.id, n + 1));
                fs::copy(path, &copy).ok().map(|_| copy.to_string_lossy().into_owned())
            })
            .collect()
    }

    fn finish(mut self, ok: bool, stopped: bool, said: &[String]) {
        let images = self.pictures();
        for path in &images {
            note(&mut self.events, &json!({ "type": "app.image", "path": path }));
        }
        let status = if stopped {
            "stopped"
        } else if ok {
            "done"
        } else {
            "failed"
        };
        let error = match status {
            "failed" if self.error.is_empty() => {
                let last = said.iter().rev().map(|l| plain(l)).find(|l| !l.is_empty());
                cut(&last.unwrap_or_else(|| format!("{} ended without an answer.", self.p.name)), 600)
            }
            "failed" => self.error.clone(),
            _ => String::new(),
        };
        note(&mut self.events, &json!({ "type": "app.ended", "status": status, "error": error }));
        let run = self.inner.change(self.id, |run| {
            run.status = status.into();
            run.ended_at = Some(now_ms());
            run.images = images;
            run.error = error;
        });
        if let Some(run) = run {
            self.inner.save(&run);
        }
        if let Some(live) = lock(&self.inner.runs).get_mut(self.id) {
            live.tree = None;
        }
        self.inner.changed.notify_all();
    }
}

// ---- a run as chat rows ----------------------------------------------------------------

/// The same fields as an entry of the chat view (chat.rs).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    /// "user", "text", "tool", "result", "note" or "image".
    kind: &'static str,
    uuid: String,
    time: String,
    text: String,
    name: String,
    tool_id: String,
    input: Value,
    error: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rows {
    entries: Vec<Row>,
    /// Where the next read starts.
    offset: u64,
    /// The run is over and everything was read.
    done: bool,
}

/// The rows one kept line gives; `at` tells lines apart.
fn rows(line: &str, at: u64, out: &mut Vec<Row>) {
    let Ok(v) = serde_json::from_str::<Value>(line) else { return };
    let event = &v["event"];
    let kind = text_of(event, "type");
    let item = &event["item"];
    let step = text_of(item, "id");
    let mut push = |kind: &'static str, uuid: String, text: &str, name: &str, tool: &str, input: Value, error: bool| {
        out.push(Row { kind, uuid, time: text_of(&v, "time").into(), text: text.into(), name: name.into(), tool_id: tool.into(), input, error });
    };
    match kind {
        "app.prompt" => push("user", format!("{at}"), text_of(event, "text"), "", "", Value::Null, false),
        "app.image" => push("image", format!("{at}"), text_of(event, "path"), "", "", Value::Null, false),
        "app.ended" => match text_of(event, "status") {
            "stopped" => push("note", format!("{at}"), "Stopped.", "", "", Value::Null, false),
            "failed" | "denied" => push("note", format!("{at}"), text_of(event, "error"), "", "", Value::Null, true),
            _ => {}
        },
        "app.cut" => push("note", format!("{at}"), "The rest of this run was too long to keep.", "", "", Value::Null, false),
        "item.started" | "item.updated" | "item.completed" => {
            let start = kind == "item.started";
            let over = kind == "item.completed";
            let failed = matches!(text_of(item, "status"), "failed" | "declined");
            let what = text_of(item, "type");
            // One call and its result; most steps are that.
            let mut call = |name: &str, input: Value, result: &str| {
                if start {
                    push("tool", format!("{step}:call"), "", name, step, input, false);
                } else if over {
                    push("result", format!("{step}:result"), result, "", step, Value::Null, failed);
                }
            };
            match what {
                "" | "hook_prompt" => {}
                "command_execution" => call("Bash", json!({ "command": text_of(item, "command") }), text_of(item, "aggregated_output")),
                "web_search" => call("WebSearch", json!({ "query": text_of(item, "query") }), ""),
                "mcp_tool_call" => {
                    let said: Vec<&str> = item["result"]["content"].as_array().into_iter().flatten().filter_map(|c| c["text"].as_str()).collect();
                    let said = if failed { text_of(&item["error"], "message").to_string() } else { said.join("\n") };
                    call(&format!("mcp__{}__{}", text_of(item, "server"), text_of(item, "tool")), item["arguments"].clone(), &said);
                }
                "agent_message" | "reasoning" | "error" => {
                    if over {
                        let kind = if what == "agent_message" { "text" } else { "note" };
                        let text = if what == "error" { text_of(item, "message") } else { text_of(item, "text") };
                        push(kind, step.into(), text, "", "", Value::Null, what == "error");
                    }
                }
                "file_change" => {
                    for (n, change) in item["changes"].as_array().into_iter().flatten().enumerate() {
                        let id = format!("{step}:{n}");
                        if start {
                            let name = match text_of(change, "kind") {
                                "add" => "Write",
                                "delete" => "Delete",
                                _ => "Edit",
                            };
                            push("tool", format!("{id}:call"), "", name, &id, json!({ "file_path": text_of(change, "path") }), false);
                        } else if over {
                            push("result", format!("{id}:result"), "", "", &id, Value::Null, failed);
                        }
                    }
                }
                "todo_list" => {
                    let todos: Vec<Value> = item["items"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|t| json!({ "content": text_of(t, "text"), "status": if t["completed"] == true { "completed" } else { "pending" } }))
                        .collect();
                    let id = format!("{step}:{at}");
                    push("tool", id.clone(), "", "TodoWrite", &id, json!({ "todos": todos }), false);
                }
                other => {
                    let name = item["tool"].as_str().or(item["name"].as_str()).unwrap_or(other);
                    call(name, json!({}), "");
                }
            }
        }
        _ => {}
    }
}

fn rows_since(run: &AgentRun, offset: u64) -> Result<Rows, String> {
    let mut file = File::open(&run.log).map_err(|e| format!("Cannot open the run: {e}"))?;
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let mut start = offset.min(len);
    file.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    let part = (len - start).min(MAX_ROWS_READ);
    let more = start + part < len;
    file.take(part).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    // Only whole lines; the rest is read next time.
    let end = bytes.iter().rposition(|&b| b == b'\n').map(|p| p + 1).unwrap_or(0);
    let mut entries = Vec::new();
    for line in bytes[..end].split_inclusive(|&b| b == b'\n') {
        let before = entries.len();
        rows(&String::from_utf8_lossy(line), start, &mut entries);
        for row in &mut entries[before..] {
            row.uuid = format!("{}:{}", run.id, row.uuid);
        }
        start += line.len() as u64;
    }
    Ok(Rows { entries, offset: start, done: !more && !matches!(run.status.as_str(), "running" | "waiting") })
}

// ---- tools for the conversations ------------------------------------------------------

const RUN: &str = "agent_run";
const RESULT: &str = "agent_result";

/// Neither needs to be asked about in the conversation: the app itself asks
/// before a run starts, whoever the call came from.
pub(crate) const QUIET_TOOLS: &[&str] = &[RUN, RESULT];

fn connected(app: &AppHandle) -> Vec<&'static Provider> {
    app.try_state::<Agents>().map(|a| PROVIDERS.iter().filter(|p| a.0.is_connected(p.id)).collect()).unwrap_or_default()
}

pub(crate) fn any_connected(app: &AppHandle) -> bool {
    !connected(app).is_empty()
}

fn tools_for(agents: &[&'static Provider]) -> Vec<Value> {
    if agents.is_empty() {
        return Vec::new();
    }
    let ids: Vec<&str> = agents.iter().map(|p| p.id).collect();
    vec![crate::brain::tool(
        RUN,
        "Hand a task to another agent connected to Claude Terminal. It starts in the project folder and this returns a run id at once; get the answer with agent_result. Claude Terminal asks the user before it starts, and it uses the user's own plan with that agent. It does not see this conversation, so put everything it needs in the prompt. To get a picture, describe it in the prompt and leave out where to save it: pictures are collected and their paths come back from agent_result.",
        json!({
            "agent": { "type": "string", "enum": ids, "description": "Which agent" },
            "prompt": { "type": "string", "description": "The whole task, with the context it needs" },
            "mode": { "type": "string", "enum": ["read", "edit"], "description": "read (default): it can look at files but not change them. edit: it may change files in the project folder; only when the user wants that. Pictures work in read." },
        }),
        &["agent", "prompt"],
    ),
        crate::brain::tool(
            RESULT,
            "Wait for a run started with agent_run (up to 4 minutes) and return its answer, the files it changed and the paths of the pictures it made. If it says the run is still going, call it again.",
            json!({ "run": { "type": "string", "description": "The run id agent_run gave" } }),
            &["run"],
        ),
    ]
}

pub(crate) fn tools(app: &AppHandle) -> Vec<Value> {
    tools_for(&connected(app))
}

pub(crate) fn instructions(app: &AppHandle) -> String {
    let list: Vec<String> = connected(app).iter().map(|p| format!("{} (\"{}\"): {}", p.name, p.id, p.about)).collect();
    if list.is_empty() {
        return String::new();
    }
    format!(
        "\n- Other agents connected to Claude Terminal: {}. Use agent_run when the user asks for one of them or for something only they can do, such as generating an image, then agent_result for the answer. Every run is asked about and uses the user's plan, so do not start one for work you can do yourself.",
        list.join("; ")
    )
}

fn told(run: &AgentRun) -> String {
    let mut out = match run.status.as_str() {
        "running" => return format!("{} is still running. Call agent_result again to keep waiting.", run.id),
        "waiting" => return format!("{} is still waiting for the user to allow it in Claude Terminal.", run.id),
        "denied" => return format!("The run was not started. {} Do not try again unless the user asks.", run.error),
        "done" => String::new(),
        "stopped" => "The run was stopped before it finished.\n".into(),
        _ => format!("The run failed: {}\n", run.error),
    };
    out.push_str(&run.text);
    for (title, list) in [("Files changed", &run.files), ("Pictures", &run.images)] {
        if !list.is_empty() {
            out.push_str(&format!("\n\n{title}:\n{}", list.join("\n")));
        }
    }
    let out = out.trim();
    format!("{}\n\nTokens: {} in, {} out", if out.is_empty() { "It finished without a message." } else { out }, run.input_tokens, run.output_tokens)
}

/// Run an agent tool; None when `name` is not one.
pub(crate) fn call(app: &AppHandle, pane: Option<u32>, name: &str, args: &Value) -> Option<Result<String, String>> {
    let agents = app.try_state::<Agents>()?;
    match name {
        RUN => Some((|| {
            let p = provider(text_of(args, "agent"))?;
            if !agents.0.is_connected(p.id) {
                return Err(format!("{} is not connected in Claude Terminal's settings.", p.name));
            }
            let edits = match text_of(args, "mode") {
                "" | "read" => false,
                "edit" => true,
                other => return Err(format!("Unknown mode \"{other}\": use read or edit.")),
            };
            let pane = pane.ok_or("This conversation has to be reopened first.")?;
            let run = agents.0.start(p, pane, text_of(args, "prompt"), edits)?;
            let state = if run.status == "waiting" { "is waiting for the user to allow this in Claude Terminal" } else { "started" };
            Ok(format!("{} {state}. Call agent_result with run \"{}\" for the answer.", p.name, run.id))
        })()),
        RESULT => Some(agents.0.wait(text_of(args, "run"), RESULT_WAIT).and_then(|run| if run.status == "failed" { Err(told(&run)) } else { Ok(told(&run)) })),
        _ => None,
    }
}

// ---- the app -----------------------------------------------------------------------------

pub(crate) fn init(app: &AppHandle, data: &Path) {
    let handle = app.clone();
    let tell: Tell = Box::new(move |event, payload| {
        let _ = handle.emit(event, payload);
    });
    app.manage(Agents(Arc::new(Inner::open(data.join("agents"), tell))));
}

/// A pane was opened on a folder.
pub(crate) fn pane_opened(app: &AppHandle, pane: u32, dir: Option<&Path>) {
    if let Some(agents) = app.try_state::<Agents>() {
        lock(&agents.0.panes).insert(pane, Pane { dir: dir.map(Path::to_path_buf), conversation: String::new() });
    }
}

/// A pane reported something: note which conversation it is in now.
pub(crate) fn pane_event(app: &AppHandle, pane: u32, transcript: Option<&str>) {
    let Some(name) = transcript.map(|t| t.rsplit(['/', '\\']).next().unwrap_or(t).trim_end_matches(".jsonl")) else { return };
    if let Some(agents) = app.try_state::<Agents>() {
        lock(&agents.0.panes).entry(pane).or_default().conversation = name.to_string();
    }
}

/// The folder and the conversation a pane is working on, when known.
pub(crate) fn pane_place(app: &AppHandle, pane: Option<u32>) -> (String, String) {
    let place = pane.and_then(|id| app.try_state::<Agents>().and_then(|a| lock(&a.0.panes).get(&id).cloned())).unwrap_or_default();
    (place.dir.map(|d| d.to_string_lossy().into_owned()).unwrap_or_default(), place.conversation)
}

/// End everything started here (the app is closing).
pub(crate) fn stop_all(app: &AppHandle) {
    if let Some(agents) = app.try_state::<Agents>() {
        agents.0.stop_all();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallPlan {
    id: String,
    name: String,
    /// The exact command that `agent_install` runs.
    command: String,
    source: String,
    note: String,
}

#[tauri::command(async)]
pub fn agents_status(state: State<'_, Agents>) -> Vec<AgentStatus> {
    PROVIDERS.iter().map(|p| state.0.status(p)).collect()
}

#[tauri::command]
pub fn agent_install_plan(id: String) -> Result<InstallPlan, String> {
    let p = provider(&id)?;
    let plan = (p.install)();
    Ok(InstallPlan { id, name: p.name.into(), command: shown(&plan), source: plan.source.into(), note: plan.note.into() })
}

#[tauri::command(async)]
pub fn agent_install(state: State<'_, Agents>, id: String) -> Result<(), String> {
    state.0.install(provider(&id)?)
}

#[tauri::command(async)]
pub fn agent_login(state: State<'_, Agents>, id: String) -> Result<(), String> {
    state.0.login(provider(&id)?)
}

#[tauri::command(async)]
pub fn agent_login_cancel(state: State<'_, Agents>, id: String) -> Result<(), String> {
    state.0.login_cancel(provider(&id)?);
    Ok(())
}

/// Sign out of the agent on this whole computer, its own apps included.
#[tauri::command(async)]
pub fn agent_logout(state: State<'_, Agents>, id: String) -> Result<AgentStatus, String> {
    let p = provider(&id)?;
    let copies = inspect(p);
    let copy = best(&copies).filter(|c| c.login >= Login::ApiKey).ok_or_else(|| format!("Not signed in to {}.", p.name))?;
    let done = ask(&copy.path, p.logout).is_some_and(|(ok, _)| ok);
    let status = state.0.status(p);
    if done || status.state == "signedOut" {
        Ok(status)
    } else {
        Err(format!("{} could not sign out.", p.name))
    }
}

/// Offer an agent to the conversations, or stop offering it. Its sign-in is
/// not touched. Conversations already open see the change when reopened.
#[tauri::command(async)]
pub fn agent_connect(state: State<'_, Agents>, id: String, on: bool) -> Result<(), String> {
    state.0.connect(provider(&id)?.id, on)
}

#[tauri::command(async)]
pub fn agent_usage(id: String) -> Result<Option<AgentUsage>, String> {
    Ok((provider(&id)?.usage)())
}

/// The runs of a conversation, oldest first ("" = all of them).
#[tauri::command(async)]
pub fn agent_runs(state: State<'_, Agents>, session_id: String) -> Vec<AgentRun> {
    state.0.runs_of(&session_id)
}

#[tauri::command(async)]
pub fn agent_run_since(state: State<'_, Agents>, id: String, offset: u64) -> Result<Rows, String> {
    // Its state first: once it is over, no line can come after this.
    let run = state.0.wait(&id, Duration::ZERO)?;
    rows_since(&run, offset)
}

/// Allow or refuse a waiting run (`agent-ask`). `remember` lets this agent
/// read for the same conversation without asking until the app closes.
#[tauri::command(async)]
pub fn agent_answer(state: State<'_, Agents>, ask: String, allow: bool, remember: bool) -> Result<(), String> {
    state.0.answer(&ask, allow, remember)
}

#[tauri::command(async)]
pub fn agent_stop(state: State<'_, Agents>, id: String) -> Result<(), String> {
    state.0.stop(&id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::OnceLock;

    #[test]
    fn a_task_never_leaves_the_sandbox() {
        for (edits, sandbox) in [(false, "read-only"), (true, "workspace-write")] {
            let args = codex_run(edits);
            let at = args.iter().position(|a| *a == "--sandbox").unwrap();
            assert_eq!(args[at + 1], sandbox);
            assert_eq!(args.last(), Some(&"-"));
            assert!(!args.iter().any(|a| a.contains("bypass") || a.contains("danger")));
        }
    }

    #[test]
    fn sign_in_answers() {
        assert_eq!(codex_login(true, "Logged in using ChatGPT\n"), Login::Plan);
        assert_eq!(codex_login(true, "Logged in using an API key - sk-proj-***ABCDE"), Login::ApiKey);
        assert_eq!(codex_login(false, "Not logged in"), Login::Out);
        assert_eq!(codex_login(false, "Error loading configuration: config.toml:4:16: unknown variant"), Login::Broken);
        assert_eq!(codex_login(false, "boom"), Login::Unknown);
    }

    #[test]
    fn the_copy_that_works_wins() {
        let copy = |path: &str, version: &str, login| Copy { path: path.into(), version: version.into(), login };
        let old = copy("npm", "0.111.0", Login::Broken);
        let app = copy("app", "0.167.0-alpha.3.2", Login::Plan);
        let out = copy("new", "0.200.0", Login::Out);
        assert_eq!(best(&[old.clone(), out.clone(), app.clone()]).unwrap().path, app.path);
        assert_eq!(status_of(&CODEX, &[old.clone(), app], None, true).state, "signedIn");
        assert_eq!(status_of(&CODEX, &[old.clone(), out], None, false).state, "signedOut");
        assert_eq!(status_of(&CODEX, &[old], None, false).state, "outdated");
        assert_eq!(status_of(&CODEX, &[], None, false).state, "missing");
        assert_eq!(status_of(&CODEX, &[copy("x", "", Login::Unknown)], None, false).state, "error");
        assert!(numbers("0.9.0") < numbers("0.111.0"));
    }

    #[test]
    fn keys_are_taken_out() {
        let jwt = format!("eyJ{}", "aB3.".repeat(12));
        assert_eq!(redact(&format!("token {jwt} end")), "token [hidden] end");
        assert_eq!(redact("key sk-proj-abcdefghijklmnop!"), "key [hidden]!");
        assert_eq!(redact(r#"{"refresh_token": "abcdefghijklmnopqrstuvwxyz"}"#), r#"{"refresh_token": "[hidden]"}"#);
        assert_eq!(redact("src/task-list.ts, run-19af and é"), "src/task-list.ts, run-19af and é");
    }

    #[test]
    fn times_read_like_the_conversation_files() {
        assert_eq!(iso(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso(1_709_164_800_123), "2024-02-29T00:00:00.123Z");
        assert_eq!(iso(1_735_689_599_000), "2024-12-31T23:59:59.000Z");
    }

    #[test]
    fn limits_of_a_window_that_is_over_are_not_shown() {
        let limits = json!({ "plan_type": "plus", "primary": { "used_percent": 13.0, "window_minutes": 300, "resets_at": 100 }, "secondary": { "used_percent": 31.0, "window_minutes": 10080, "resets_at": 900 } });
        let early = usage_from("t".into(), &limits, 50_000);
        assert_eq!((early.primary_percent, early.primary_resets_at), (Some(13.0), Some(100_000)));
        assert_eq!((early.weekly_percent, early.weekly_resets_at), (Some(31.0), Some(900_000)));
        let later = usage_from("t".into(), &limits, 200_000);
        assert_eq!((later.primary_percent, later.weekly_percent), (None, Some(31.0)));
        let one = json!({ "primary": { "used_percent": 5, "window_minutes": 10080, "resets_at": 900 }, "secondary": null });
        assert_eq!(usage_from("t".into(), &one, 0).weekly_percent, Some(5.0));
    }

    #[test]
    fn limits_come_from_the_newest_session() {
        let home = scratch("usage");
        let day = home.join("sessions").join("2026").join("12").join("01");
        fs::create_dir_all(&day).unwrap();
        let line = |at: &str, percent: u32| {
            json!({ "timestamp": at, "type": "event_msg", "payload": { "type": "token_count", "rate_limits": { "limit_id": "codex", "plan_type": "plus", "primary": { "used_percent": percent, "window_minutes": 300, "resets_at": 99 } } } }).to_string() + "\n"
        };
        fs::write(day.join("a.jsonl"), line("2026-12-01T10:00:00Z", 10) + "not json\n").unwrap();
        let packed = zstd::encode_all((line("2026-12-01T11:00:00Z", 20) + &line("2026-12-01T12:00:00Z", 42)).as_bytes(), 3).unwrap();
        fs::write(day.join("b.jsonl.zst"), packed).unwrap();
        let usage = usage_in(&home, 0).unwrap();
        assert_eq!((usage.plan.as_deref(), usage.primary_percent), (Some("plus"), Some(42.0)));
        assert_eq!(usage.updated_at, "2026-12-01T12:00:00Z");
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn tools_are_there_only_when_connected() {
        assert!(tools_for(&[]).is_empty());
        let tools = tools_for(&[&PROVIDERS[0]]);
        assert_eq!(tools[0]["name"], RUN);
        assert_eq!(tools[0]["inputSchema"]["properties"]["agent"]["enum"], json!(["codex"]));
    }

    #[test]
    fn folders_that_are_too_wide() {
        let top = scratch("wide");
        let home = top.join("Users").join("Me");
        let data = home.join("AppData").join("app");
        let keep = [home.join(".codex"), home.join(".claude"), data.clone()];
        for dir in [home.join("code").join("site"), home.join(".codex").join("deep"), home.join(".claude"), data.join("agents"), home.join(".codexx")] {
            fs::create_dir_all(dir).unwrap();
        }
        let refused = |dir: &Path| too_wide(dir, &home, &keep).is_some();
        let root = top.ancestors().last().unwrap();
        for dir in [root, &top, &top.join("Users"), &home, &home.join(".codex"), &home.join(".codex").join("deep"), &home.join(".claude"), &data, &data.join("agents"), &home.join("AppData"), &home.join("missing")] {
            assert!(refused(dir), "{}", dir.display());
        }
        assert!(refused(&home.join("code").join("..").join(".claude")));
        assert!(!refused(&home.join("code").join("site")));
        assert!(!refused(&home.join("code")));
        // A name that only begins the same is another folder.
        assert!(!refused(&home.join(".codexx")));
        if cfg!(windows) {
            assert!(refused(Path::new(&home.join(".CODEX").to_string_lossy().to_uppercase())));
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(home.join(".codex"), home.join("code").join("link")).unwrap();
            assert!(refused(&home.join("code").join("link")));
        }
        // Not made yet, and still kept out of.
        assert!(too_wide(&home.join("code"), &home, &[home.join("code").join("later")]).is_some());
        let _ = fs::remove_dir_all(top);
    }

    #[test]
    fn long_lines_and_long_errors_are_cut() {
        let text = format!("{}\nshort\n\nlast", "x".repeat(100_000));
        let mut reader = BufReader::with_capacity(64, text.as_bytes());
        let lines: Vec<String> = std::iter::from_fn(|| next_line(&mut reader, 10)).collect();
        assert_eq!(lines, ["xxxxxxxxxx", "short", "", "last"]);
        let many: String = (0..5000).map(|n| format!("line {n}\n")).collect();
        let kept = tail(io::Cursor::new(many));
        let until = Instant::now() + Duration::from_secs(5);
        while lock(&kept).back().map(String::as_str) != Some("line 4999") && Instant::now() < until {
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(lock(&kept).len(), TAIL_LINES);
        assert_eq!(lock(&kept).back().unwrap(), "line 4999");
    }

    #[test]
    fn the_kept_events_stop_growing() {
        let (inner, root, _) = agents("cap");
        let log = root.join("events.jsonl");
        let mut task = Task { inner: &inner, p: &FAKE, id: "none", events: File::create(&log).unwrap(), written: MAX_LOG - 10, seen: HashSet::new(), thread: String::new(), error: String::new() };
        for _ in 0..50 {
            task.line(r#"{"type":"turn.started"}"#);
        }
        let kept = fs::read_to_string(&log).unwrap();
        assert_eq!(kept.lines().count(), 2);
        assert!(kept.contains("app.cut"));
        let _ = fs::remove_dir_all(root);
    }

    // ---- with a stand-in program ----

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ct-agents-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    const THREAD: &str = "019f4b6f-3867-7492-b72e-9a3ae79636b1";

    /// A folder with a script that answers like Codex: it notes its
    /// arguments and what came in by stdin, then prints the events. With a
    /// file called `slow` where it runs, it keeps going for half a minute.
    fn stand_in() -> &'static Path {
        static DIR: OnceLock<PathBuf> = OnceLock::new();
        DIR.get_or_init(|| {
            let dir = scratch("fake");
            let events = [
                json!({ "type": "thread.started", "thread_id": THREAD }),
                json!({ "type": "turn.started" }),
                json!({ "type": "item.started", "item": { "id": "item_0", "type": "command_execution", "command": "ls", "status": "in_progress" } }),
                json!({ "type": "item.completed", "item": { "id": "item_0", "type": "command_execution", "command": "ls", "aggregated_output": "key sk-proj-abcdefghijklmnop", "exit_code": 0, "status": "completed" } }),
                json!({ "type": "item.completed", "item": { "id": "item_1", "type": "file_change", "changes": [{ "path": "a.txt", "kind": "add" }], "status": "completed" } }),
                json!({ "type": "item.completed", "item": { "id": "item_2", "type": "agent_message", "text": "All done" } }),
                json!({ "type": "turn.completed", "usage": { "input_tokens": 120, "cached_input_tokens": 100, "output_tokens": 7 } }),
            ];
            let lines: String = events.iter().map(|e| e.to_string() + "\n").collect();
            fs::write(dir.join("events.txt"), format!("a line that is not JSON\n{lines}")).unwrap();
            if cfg!(windows) {
                let script = "@echo off\r\nif \"%1\"==\"--version\" (echo codex-cli 9.8.7& exit /b 0)\r\nif \"%1\"==\"login\" (echo Logged in using ChatGPT 1>&2& exit /b 0)\r\nif exist slow (ping -n 30 127.0.0.1 > nul)\r\necho %* > args.txt\r\nfindstr \"^\" > stdin.txt\r\ntype \"%~dp0events.txt\"\r\n";
                fs::write(dir.join("codex.cmd"), script).unwrap();
            } else {
                let script = "#!/bin/sh\nhere=$(dirname \"$0\")\n[ \"$1\" = --version ] && { echo codex-cli 9.8.7; exit 0; }\n[ \"$1\" = login ] && { echo Logged in using ChatGPT >&2; exit 0; }\n[ -e slow ] && sleep 30\necho \"$*\" > args.txt\ncat > stdin.txt\ncat \"$here/events.txt\"\n";
                fs::write(dir.join("codex"), script).unwrap();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(dir.join("codex"), fs::Permissions::from_mode(0o755)).unwrap();
                }
            }
            let made = dir.join("generated_images").join(THREAD);
            fs::create_dir_all(&made).unwrap();
            fs::write(made.join("one.png"), b"png").unwrap();
            fs::write(made.join("notes.txt"), b"no").unwrap();
            dir
        })
    }

    static FAKE: Provider = Provider {
        copies: || vec![stand_in().join(if cfg!(windows) { "codex.cmd" } else { "codex" })],
        usage: || None,
        images: |thread| Some(stand_in().join("generated_images").join(thread)),
        ..CODEX
    };

    /// Where the app would keep its runs.
    fn store(root: &Path) -> PathBuf {
        root.join("data").join("agents")
    }

    type Told = Arc<Mutex<Vec<(String, Value)>>>;

    fn agents(name: &str) -> (Arc<Inner>, PathBuf, Told) {
        let root = scratch(name);
        let told = Told::default();
        let sink = told.clone();
        let inner = Inner::open(store(&root), Box::new(move |e, v| lock(&sink).push((e.to_string(), v))));
        let work = root.join("work");
        fs::create_dir_all(&work).unwrap();
        lock(&inner.panes).insert(3, Pane { dir: Some(work), conversation: "talk-1".into() });
        (Arc::new(inner), root, told)
    }

    #[test]
    fn a_run_from_start_to_end() {
        let (inner, root, told_ui) = agents("run");
        assert_eq!(inner.status(&FAKE).state, "signedIn");
        let prompt = "Draw \"a fox\" & echo %PATH% $(whoami) sk-proj-abcdefghijklmnop";
        let run = inner.start(&FAKE, 3, prompt, false).unwrap();
        assert_eq!(run.status, "waiting");
        // Nothing starts before the answer.
        thread::sleep(Duration::from_millis(300));
        assert!(!root.join("work").join("args.txt").exists());
        let ask = lock(&told_ui).iter().find(|(e, _)| e == "agent-ask").map(|(_, v)| v.clone()).unwrap();
        assert_eq!((&ask["ask"], &ask["agent"], &ask["prompt"], &ask["mode"], &ask["pane"], &ask["sessionId"]), (&json!(run.id), &json!("codex"), &json!(prompt), &json!("read"), &json!(3), &json!("talk-1")));
        assert_eq!(ask["cwd"], json!(root.join("work").to_string_lossy()));
        inner.answer(&run.id, true, false).unwrap();
        assert!(inner.answer(&run.id, true, false).is_err());
        let run = inner.wait(&run.id, Duration::from_secs(20)).unwrap();
        assert_eq!((run.status.as_str(), run.error.as_str()), ("done", ""));
        assert_eq!((run.input_tokens, run.output_tokens), (120, 7));
        assert_eq!((run.text.as_str(), run.session_id.as_str()), ("All done", "talk-1"));
        assert_eq!(run.files, ["a.txt"]);
        assert_eq!(run.images.len(), 1);
        assert!(run.images[0].contains("talk-1") && Path::new(&run.images[0]).is_file());

        // Kept without the key.
        for file in [root.join("data").join("agents").join("runs").join(&run.id).join("run.json"), PathBuf::from(&run.log)] {
            let kept = fs::read_to_string(file).unwrap();
            assert!(kept.contains("a fox") && kept.contains("[hidden]") && !kept.contains("sk-proj"), "{kept}");
        }
        // The prompt went in by stdin only.
        let args = fs::read_to_string(root.join("work").join("args.txt")).unwrap();
        assert!(args.contains("--sandbox read-only") && !args.contains("fox"), "{args}");
        assert_eq!(fs::read_to_string(root.join("work").join("stdin.txt")).unwrap().trim_end(), prompt);

        let all = rows_since(&run, 0).unwrap();
        let kinds: Vec<&str> = all.entries.iter().map(|r| r.kind).collect();
        assert_eq!(kinds, ["user", "tool", "result", "tool", "result", "text", "image"]);
        assert_eq!(all.entries[2].text, "key [hidden]");
        assert_eq!((all.entries[3].name.as_str(), &all.entries[3].tool_id), ("Write", &all.entries[4].tool_id));
        assert!(all.done);
        assert!(rows_since(&run, all.offset).unwrap().entries.is_empty());
        let unique: HashSet<&String> = all.entries.iter().map(|r| &r.uuid).collect();
        assert_eq!(unique.len(), all.entries.len());

        assert!(told(&run).contains("Pictures:"));
        assert!(lock(&told_ui).iter().any(|(e, v)| e == "agent-run" && v["status"] == "done" && v["sessionId"] == "talk-1"));

        // Still there after a restart.
        let again = Inner::open(store(&root), Box::new(|_, _| {}));
        assert_eq!(again.runs_of("talk-1").len(), 1);
        assert!(again.runs_of("talk-2").is_empty());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_stopped_run_ends_with_what_it_started() {
        let (inner, root, _) = agents("stop");
        fs::write(root.join("work").join("slow"), b"").unwrap();
        let run = inner.start(&FAKE, 3, "wait", true).unwrap();
        inner.answer(&run.id, true, false).unwrap();
        thread::sleep(Duration::from_millis(900));
        assert_eq!(inner.wait(&run.id, Duration::ZERO).unwrap().status, "running");
        let at = Instant::now();
        inner.stop(&run.id).unwrap();
        // The helper it started (ping, sleep) would hold on for half a minute.
        let run = inner.wait(&run.id, Duration::from_secs(15)).unwrap();
        assert_eq!(run.status, "stopped");
        assert!(at.elapsed() < Duration::from_secs(5));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn connecting_is_kept_and_unknown_panes_cannot_run() {
        let (inner, root, _) = agents("connect");
        inner.connect("codex", true).unwrap();
        assert!(Inner::open(store(&root), Box::new(|_, _| {})).is_connected("codex"));
        inner.connect("codex", false).unwrap();
        assert!(!Inner::open(store(&root), Box::new(|_, _| {})).is_connected("codex"));
        assert!(inner.start(&FAKE, 99, "hello", false).is_err());
        assert!(inner.start(&FAKE, 3, "  ", false).is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn refused_and_unanswered_runs_never_start() {
        let (inner, root, _) = agents("deny");
        let no = inner.start(&FAKE, 3, "one", false).unwrap();
        inner.answer(&no.id, false, true).unwrap();
        let no = inner.wait(&no.id, Duration::from_secs(5)).unwrap();
        assert_eq!(no.status, "denied");
        assert!(told(&no).contains("did not allow"));
        // Only here is the time to answer short: a slow computer must not run out of it elsewhere.
        let (hasty, other, _) = agents("late");
        let mut hasty = Arc::into_inner(hasty).unwrap();
        hasty.patience = Duration::from_millis(400);
        let hasty = Arc::new(hasty);
        assert_eq!(inner.start(&FAKE, 3, "two", false).unwrap().status, "waiting", "a refusal is not remembered as a yes");
        let late = hasty.start(&FAKE, 3, "two", false).unwrap();
        assert_eq!(late.status, "waiting");
        let late = hasty.wait(&late.id, Duration::from_secs(60)).unwrap();
        assert_eq!(late.status, "denied");
        assert!(told(&late).contains("Nobody answered"));
        assert!(hasty.answer(&late.id, true, false).is_err());
        assert_eq!(rows_since(&late, 0).unwrap().entries.last().unwrap().kind, "note");
        // Too many questions at once are not taken on.
        for _ in 1..MAX_RUNNING {
            inner.start(&FAKE, 3, "more", false).unwrap();
        }
        assert!(inner.start(&FAKE, 3, "more", false).is_err());
        let _ = fs::remove_dir_all(root);
        let _ = fs::remove_dir_all(other);
    }

    #[test]
    fn a_remembered_yes_is_for_reading_in_that_conversation() {
        let (inner, root, _) = agents("remember");
        let done = |run: &AgentRun| inner.wait(&run.id, Duration::from_secs(20)).unwrap().status;
        // Allowing an edit is never remembered.
        let edit = inner.start(&FAKE, 3, "a", true).unwrap();
        inner.answer(&edit.id, true, true).unwrap();
        assert_eq!(done(&edit), "done");
        let read = inner.start(&FAKE, 3, "b", false).unwrap();
        assert_eq!(read.status, "waiting");
        inner.answer(&read.id, true, true).unwrap();
        assert_eq!(done(&read), "done");
        let next = inner.start(&FAKE, 3, "c", false).unwrap();
        assert_eq!(next.status, "running");
        assert_eq!(done(&next), "done");
        assert_eq!(inner.start(&FAKE, 3, "d", true).unwrap().status, "waiting");
        lock(&inner.panes).get_mut(&3).unwrap().conversation = "talk-2".into();
        assert_eq!(inner.start(&FAKE, 3, "e", false).unwrap().status, "waiting");
        let _ = fs::remove_dir_all(root);
    }

    /// What this computer really has. Only asks for the version and the
    /// sign-in state: `cargo test this_computer -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn this_computer() {
        for copy in inspect(&CODEX) {
            println!("{copy:?}");
        }
        let (inner, root, _) = agents("real");
        println!("{}", serde_json::to_string_pretty(&inner.status(&PROVIDERS[0])).unwrap());
        println!("{:?}", (CODEX.usage)());
        println!("{}", shown(&codex_install()));
        let _ = fs::remove_dir_all(root);
    }
}
