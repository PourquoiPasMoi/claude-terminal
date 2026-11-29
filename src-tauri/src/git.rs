//! The GIT tab: branch, changed files, diffs, commit and discard, done by
//! running the user's own `git`.

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;

const MAX_DIFF: usize = 400 * 1024;

fn git(cwd: &str, args: &[&str]) -> Result<String, String> {
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(cwd)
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

    #[test]
    fn branch_line() {
        let (b, u, a, h) = parse_branch("## main...origin/main [ahead 2, behind 1]");
        assert_eq!((b.as_str(), u.as_deref(), a, h), ("main", Some("origin/main"), 2, 1));
        let (b, u, ..) = parse_branch("## No commits yet on dev");
        assert_eq!((b.as_str(), u), ("dev", None));
    }
}
