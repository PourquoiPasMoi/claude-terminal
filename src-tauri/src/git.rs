//! The GIT tab: branch, changed files, diffs, commit and discard, done by
//! running the user's own `git`.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;

const MAX_DIFF: usize = 400 * 1024;

/// The repository a folder stands for: the folder's own (it may sit deeper in
/// one), or else the repository inside it, for a project folder that only
/// holds the real repo one or two levels down (like `Project/App/.git`).
/// When several are inside, the one on GitHub wins, then the one used last.
pub(crate) fn repo_dir(cwd: &str) -> String {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    static FOUND: OnceLock<Mutex<HashMap<String, (String, Instant)>>> = OnceLock::new();
    let cache = FOUND.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some((dir, at)) = cache.lock().ok().and_then(|c| c.get(cwd).cloned()) {
        if at.elapsed() < Duration::from_secs(20) {
            return dir;
        }
    }
    let dir = find_repo(Path::new(cwd)).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| cwd.to_string());
    if let Ok(mut c) = cache.lock() {
        c.insert(cwd.to_string(), (dir.clone(), Instant::now()));
    }
    dir
}

fn find_repo(cwd: &Path) -> Option<PathBuf> {
    if cwd.ancestors().any(|a| a.join(".git").exists()) {
        return None;
    }
    let mut found: Vec<PathBuf> = Vec::new();
    let skip = |name: &str| {
        name.starts_with('.') || matches!(name, "node_modules" | "target" | "dist" | "build" | "venv" | "vendor")
    };
    let children = |dir: &Path| -> Vec<PathBuf> {
        let Ok(read) = std::fs::read_dir(dir) else { return Vec::new() };
        read.flatten()
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .filter(|e| !skip(&e.file_name().to_string_lossy()))
            .map(|e| e.path())
            .take(200)
            .collect()
    };
    for child in children(cwd) {
        if child.join(".git").exists() {
            found.push(child);
            continue;
        }
        found.extend(children(&child).into_iter().filter(|g| g.join(".git").exists()));
    }
    let on_github = |p: &PathBuf| {
        std::fs::read_to_string(p.join(".git").join("config")).map(|c| c.contains("github.com")).unwrap_or(false)
    };
    let used = |p: &PathBuf| {
        let g = p.join(".git");
        ["index", "HEAD", "FETCH_HEAD"]
            .iter()
            .filter_map(|f| std::fs::metadata(g.join(f)).and_then(|m| m.modified()).ok())
            .max()
            .unwrap_or(std::time::UNIX_EPOCH)
    };
    found.into_iter().max_by_key(|p| (on_github(p), used(p)))
}

fn git(cwd: &str, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(repo_dir(cwd))
        .args(["-c", "core.quotepath=false", "-c", "color.ui=never"])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = command.output().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "Git is not installed, or not on PATH.".to_string()
        } else {
            format!("Cannot run git: {e}")
        }
    })?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let err = if err.is_empty() {
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        } else {
            err
        };
        Err(err.trim_start_matches("fatal: ").trim_start_matches("error: ").to_string())
    }
}

#[derive(Serialize)]
pub struct GitFile {
    /// Path relative to the repository root, with forward slashes.
    path: String,
    /// Full path on disk.
    full: String,
    /// Old path of a rename.
    orig: Option<String>,
    /// Status letters from `git status --porcelain`: index and work tree.
    index: String,
    work: String,
}

#[derive(Serialize)]
pub struct GitStatus {
    repo: bool,
    root: String,
    branch: String,
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    files: Vec<GitFile>,
}

/// "## main...origin/main [ahead 1, behind 2]" -> (branch, upstream, ahead, behind)
fn parse_branch(line: &str) -> (String, Option<String>, u32, u32) {
    let line = line.trim_start_matches("## ");
    let (names, counts) = match line.find(" [") {
        Some(i) => (&line[..i], line[i + 2..].trim_end_matches(']')),
        None => (line, ""),
    };
    let (branch, upstream) = match names.split_once("...") {
        Some((b, u)) => (b.to_string(), Some(u.to_string())),
        None => (names.to_string(), None),
    };
    let branch = branch
        .strip_prefix("No commits yet on ")
        .or_else(|| branch.strip_prefix("Initial commit on "))
        .map(str::to_string)
        .unwrap_or(branch);
    let mut ahead = 0;
    let mut behind = 0;
    for part in counts.split(", ") {
        if let Some(n) = part.strip_prefix("ahead ") {
            ahead = n.parse().unwrap_or(0);
        } else if let Some(n) = part.strip_prefix("behind ") {
            behind = n.parse().unwrap_or(0);
        }
    }
    (branch, upstream, ahead, behind)
}

#[tauri::command(async)]
pub fn git_status(cwd: String) -> Result<GitStatus, String> {
    let root = match git(&cwd, &["rev-parse", "--show-toplevel"]) {
        Ok(root) => root.trim().to_string(),
        Err(e) if e.contains("not a git repository") => {
            return Ok(GitStatus {
                repo: false,
                root: String::new(),
                branch: String::new(),
                upstream: None,
                ahead: 0,
                behind: 0,
                files: Vec::new(),
            })
        }
        Err(e) => return Err(e),
    };
    let out = git(&cwd, &["status", "--porcelain=v1", "--branch", "-z", "--untracked-files=all"])?;
    let mut parts = out.split('\0').filter(|p| !p.is_empty());
    let (branch, upstream, ahead, behind) = parts
        .next()
        .filter(|l| l.starts_with("## "))
        .map(parse_branch)
        .unwrap_or_default();
    let mut files = Vec::new();
    while let Some(entry) = parts.next() {
        if entry.len() < 4 {
            continue;
        }
        let index = entry[..1].to_string();
        let work = entry[1..2].to_string();
        let path = entry[3..].to_string();
        // A rename or copy is followed by its old path.
        let orig = if index == "R" || index == "C" {
            parts.next().map(str::to_string)
        } else {
            None
        };
        let full = crate::files::native(&Path::new(&root).join(&path).to_string_lossy());
        files.push(GitFile { path, full, orig, index, work });
        if files.len() >= 2000 {
            break;
        }
    }
    Ok(GitStatus { repo: true, root, branch, upstream, ahead, behind, files })
}

fn clip(mut text: String) -> String {
    if text.len() > MAX_DIFF {
        let mut cut = MAX_DIFF;
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        text.truncate(cut);
        text.push_str("\n… (diff cut short)\n");
    }
    text
}

/// The change to one file against the last commit. A new, untracked file
/// is shown as all added lines.
#[tauri::command(async)]
pub fn git_diff(root: String, path: String, untracked: bool) -> Result<String, String> {
    if untracked {
        let full = PathBuf::from(&root).join(&path);
        let bytes = std::fs::read(&full).map_err(|e| format!("Cannot read the file: {e}"))?;
        if bytes[..bytes.len().min(8000)].contains(&0) {
            return Ok("New binary file.".to_string());
        }
        let text = String::from_utf8_lossy(&bytes);
        let mut out = format!("new file {path}\n@@ new file @@\n");
        for line in text.lines() {
            out.push('+');
            out.push_str(line);
            out.push('\n');
            if out.len() > MAX_DIFF {
                break;
            }
        }
        return Ok(clip(out));
    }
    let diff = match git(&root, &["diff", "HEAD", "--", &path]) {
        Ok(d) => d,
        // No commits yet: compare with the empty tree through the index.
        Err(_) => git(&root, &["diff", "--cached", "--", &path])?,
    };
    if diff.trim().is_empty() {
        return Ok("No text changes (only the file mode or line endings changed).".to_string());
    }
    Ok(clip(diff))
}

/// Commit the given files (and only them) with `message`.
#[tauri::command(async)]
pub fn git_commit(root: String, message: String, paths: Vec<String>) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("Write a commit message first.".into());
    }
    if paths.is_empty() {
        return Err("Pick at least one file.".into());
    }
    let mut add: Vec<&str> = vec!["add", "-A", "--"];
    add.extend(paths.iter().map(String::as_str));
    git(&root, &add)?;
    let mut commit: Vec<&str> = vec!["commit", "-m", message.trim(), "--only", "--"];
    commit.extend(paths.iter().map(String::as_str));
    let out = git(&root, &commit)?;
    Ok(out.lines().next().unwrap_or("Committed").to_string())
}

/// Throw away the changes to one file. `kind` is "untracked" (the file is
/// deleted), "added" (removed from git and disk) or "tracked" (back to the
/// last commit).
#[tauri::command(async)]
pub fn git_discard(root: String, path: String, kind: String) -> Result<(), String> {
    match kind.as_str() {
        "untracked" => {
            let full = PathBuf::from(&root).join(&path);
            if !full.starts_with(&root) || path.contains("..") {
                return Err("Path outside the repository".into());
            }
            std::fs::remove_file(&full).map_err(|e| format!("Cannot delete the file: {e}"))
        }
        "added" => git(&root, &["rm", "-f", "--", &path]).map(|_| ()),
        _ => git(&root, &["restore", "--source=HEAD", "--staged", "--worktree", "--", &path]).map(|_| ()),
    }
}

#[cfg(test)]
mod tests {
    use super::parse_branch;

    /// A project folder holding its repository one level down is read as that repository.
    #[test]
    fn repo_inside_the_folder() {
        let base = std::env::temp_dir().join(format!("ct-repo-dir-{}", std::process::id()));
        let app = base.join("App");
        let old = base.join("Old");
        std::fs::create_dir_all(app.join(".git")).unwrap();
        std::fs::create_dir_all(old.join(".git")).unwrap();
        std::fs::write(app.join(".git").join("config"), "[remote \"origin\"]\n\turl = https://github.com/o/app.git\n").unwrap();
        std::fs::create_dir_all(base.join("node_modules").join("x").join(".git")).unwrap();
        assert_eq!(super::find_repo(&base), Some(app.clone()));
        // A folder inside a repository stays itself.
        assert_eq!(super::find_repo(&app.join("src")), None);
        std::fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn branch_line() {
        let (b, u, a, h) = parse_branch("## main...origin/main [ahead 2, behind 1]");
        assert_eq!((b.as_str(), u.as_deref(), a, h), ("main", Some("origin/main"), 2, 1));
        let (b, u, ..) = parse_branch("## No commits yet on dev");
        assert_eq!((b.as_str(), u), ("dev", None));
    }
}

// ---- the Local repository view --------------------------------------------------------

#[derive(Serialize)]
pub struct LocalEntry {
    name: String,
    /// Path relative to the repository root, with forward slashes.
    path: String,
    full: String,
    /// "dir" or "file"
    kind: String,
    message: String,
    /// Commit time, Unix seconds (0 = never committed).
    date: i64,
    /// "new", "changed" or "" (nothing waiting to be committed).
    state: String,
}

fn repo_root(cwd: &str) -> Result<String, String> {
    git(cwd, &["rev-parse", "--show-toplevel"]).map(|r| r.trim().to_string())
}

/// One folder of the working copy as git sees it (ignored files left out,
/// as on GitHub), with each entry's last commit and whether it has changes.
#[tauri::command(async)]
pub fn git_tree(cwd: String, path: String) -> Result<Vec<LocalEntry>, String> {
    let root = repo_root(&cwd)?;
    let dir = path.trim_matches('/').to_string();
    let prefix = if dir.is_empty() { String::new() } else { format!("{dir}/") };
    let spec = if dir.is_empty() { ".".to_string() } else { dir.clone() };
    let listed = git(&root, &["ls-files", "-co", "--exclude-standard", "-z", "--", &spec])?;
    // child name -> is a folder
    let mut children: std::collections::BTreeMap<String, bool> = std::collections::BTreeMap::new();
    for file in listed.split('\0').filter(|f| !f.is_empty()) {
        let Some(rest) = file.strip_prefix(&prefix) else { continue };
        match rest.split_once('/') {
            Some((folder, _)) => {
                children.insert(folder.to_string(), true);
            }
            None => {
                children.entry(rest.to_string()).or_insert(false);
            }
        }
        if children.len() > 3000 {
            break;
        }
    }
    // Changes waiting to be committed, by child.
    let mut states: std::collections::HashMap<String, &str> = std::collections::HashMap::new();
    if let Ok(out) = git(&root, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", &spec]) {
        let mut parts = out.split('\0').filter(|p| p.len() > 3);
        while let Some(entry) = parts.next() {
            let code = &entry[..2];
            let file = &entry[3..];
            if code.starts_with('R') || code.starts_with('C') {
                parts.next();
            }
            let Some(rest) = file.strip_prefix(&prefix) else { continue };
            let child = rest.split('/').next().unwrap_or(rest).to_string();
            let state = if code == "??" || code.starts_with('A') { "new" } else { "changed" };
            let slot = states.entry(child).or_insert(state);
            if *slot == "new" && state == "changed" {
                *slot = "changed";
            }
        }
    }
    // The last commit that touched each child: one walk down the history.
    let mut last: std::collections::HashMap<String, (String, i64)> = std::collections::HashMap::new();
    if let Ok(log) = git(&root, &["log", "-n", "4000", "--format=%x01%s%x1f%ct", "--name-only", "--", &spec]) {
        let mut current: Option<(String, i64)> = None;
        for line in log.lines() {
            if let Some(head) = line.strip_prefix('\u{1}') {
                let (subject, time) = head.split_once('\u{1f}').unwrap_or((head, "0"));
                current = Some((subject.to_string(), time.trim().parse().unwrap_or(0)));
                continue;
            }
            let Some(rest) = line.strip_prefix(&prefix) else { continue };
            if rest.is_empty() {
                continue;
            }
            let child = rest.split('/').next().unwrap_or(rest);
            if !last.contains_key(child) {
                if let Some(c) = &current {
                    last.insert(child.to_string(), c.clone());
                }
            }
            if last.len() >= children.len() {
                break;
            }
        }
    }
    let mut out: Vec<LocalEntry> = children
        .into_iter()
        .map(|(name, folder)| {
            let rel = format!("{prefix}{name}");
            let (message, date) = last.get(&name).cloned().unwrap_or_default();
            LocalEntry {
                full: crate::files::native(&Path::new(&root).join(&rel).to_string_lossy()),
                state: states.get(&name).copied().unwrap_or("").to_string(),
                name,
                path: rel,
                kind: if folder { "dir".into() } else { "file".into() },
                message,
                date,
            }
        })
        .collect();
    out.sort_by(|a, b| (a.kind != "dir").cmp(&(b.kind != "dir")).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

#[derive(Serialize)]
pub struct LocalCommit {
    sha: String,
    message: String,
    author: String,
    date: i64,
    /// Not on the upstream branch yet.
    unpushed: bool,
}

#[derive(Serialize)]
pub struct LocalOverview {
    root: String,
    name: String,
    branch: String,
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    remote: String,
    commits: u64,
    branches: u64,
    tags: u64,
    changed: usize,
    recent: Vec<LocalCommit>,
    /// The README's full path, if there is one at the root.
    readme: Option<String>,
}

/// What the Local view shows around the file list.
#[tauri::command(async)]
pub fn git_overview(cwd: String) -> Result<LocalOverview, String> {
    let status = git_status(cwd.clone())?;
    if !status.repo {
        return Err("not-a-repo".into());
    }
    let root = status.root.clone();
    let lines = |args: &[&str]| git(&root, args).map(|o| o.lines().filter(|l| !l.trim().is_empty()).count() as u64).unwrap_or(0);
    let commits = git(&root, &["rev-list", "--count", "HEAD"]).ok().and_then(|n| n.trim().parse().ok()).unwrap_or(0);
    let branches = lines(&["branch", "--format=%(refname:short)"]);
    let tags = lines(&["tag"]);
    let remote = git(&root, &["remote", "get-url", "origin"]).map(|r| r.trim().to_string()).unwrap_or_default();
    let unpushed: std::collections::HashSet<String> = match &status.upstream {
        Some(up) => git(&root, &["rev-list", "--abbrev-commit", &format!("{up}..HEAD")])
            .map(|o| o.lines().map(|l| l.trim().to_string()).collect())
            .unwrap_or_default(),
        None => Default::default(),
    };
    let recent = git(&root, &["log", "-n", "12", "--format=%h%x1f%s%x1f%an%x1f%ct"])
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let mut p = l.split('\u{1f}');
            let sha = p.next()?.to_string();
            Some(LocalCommit {
                unpushed: status.upstream.is_none() || unpushed.contains(&sha),
                sha,
                message: p.next().unwrap_or("").to_string(),
                author: p.next().unwrap_or("").to_string(),
                date: p.next().and_then(|t| t.trim().parse().ok()).unwrap_or(0),
            })
        })
        .collect();
    let readme = std::fs::read_dir(&root).ok().and_then(|dir| {
        dir.flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| {
                let l = n.to_lowercase();
                l == "readme.md" || l == "readme.markdown" || l == "readme"
            })
            .min_by_key(|n| n.to_lowercase() != "readme.md")
            .map(|n| crate::files::native(&Path::new(&root).join(n).to_string_lossy()))
    });
    let name = Path::new(&root).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(LocalOverview {
        name,
        branch: status.branch,
        upstream: status.upstream,
        ahead: status.ahead,
        behind: status.behind,
        remote,
        commits,
        branches,
        tags,
        changed: status.files.len(),
        recent,
        readme,
        root,
    })
}
