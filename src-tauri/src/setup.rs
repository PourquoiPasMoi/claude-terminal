//! Getting a copied project ready on this computer.
//!
//! Packages and build output never travel between computers: they are often
//! thousands of files, and many are built for one system only. Instead, the
//! project's own lock files say what to install, and this runs the matching
//! installer in each folder that needs it (npm, pnpm, yarn, bun, uv, pip in
//! a virtual environment, poetry, cargo, go, bundler, composer, CocoaPods).

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter};

use crate::netsync::SKIP_DIRS;
use crate::pty::resolve_program;

/// How deep below the project folder installers are looked for.
const DEPTH: usize = 3;
const STEP_TIMEOUT: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Debug, PartialEq)]
struct Step {
    /// Folder to run in, relative to the project ("" for the project itself).
    dir: String,
    program: &'static str,
    args: Vec<String>,
}

impl Step {
    fn new(dir: &str, program: &'static str, args: &[&str]) -> Self {
        Step { dir: dir.to_string(), program, args: args.iter().map(|a| a.to_string()).collect() }
    }

    fn label(&self) -> String {
        let command = format!("{} {}", self.program, self.args.join(" "));
        if self.dir.is_empty() {
            command
        } else {
            format!("{command} (in {})", self.dir)
        }
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StepResult {
    label: String,
    ok: bool,
    /// What went wrong, in one line.
    note: String,
}

fn python() -> &'static str {
    if cfg!(windows) {
        "python"
    } else {
        "python3"
    }
}

fn venv_python(dir: &Path) -> PathBuf {
    if cfg!(windows) {
        dir.join(".venv").join("Scripts").join("python.exe")
    } else {
        dir.join(".venv").join("bin").join("python")
    }
}

/// A package.json that lists workspaces installs its sub-packages itself.
fn has_workspaces(dir: &Path) -> bool {
    dir.join("pnpm-workspace.yaml").is_file()
        || fs::read_to_string(dir.join("package.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
            .map(|v| v.get("workspaces").is_some())
            .unwrap_or(false)
}

#[derive(Clone, Copy, Default)]
struct Above {
    /// A folder above installs node packages for this one (workspaces).
    node: bool,
    /// A folder above is the cargo workspace or package this one belongs to.
    cargo: bool,
}

fn steps_in(dir: &Path, rel: &str, above: Above, out: &mut Vec<Step>) {
    let has = |name: &str| dir.join(name).is_file();
    if has("package.json") && !above.node {
        if has("pnpm-lock.yaml") {
            out.push(Step::new(rel, "pnpm", &["install", "--frozen-lockfile"]));
        } else if has("yarn.lock") {
            out.push(Step::new(rel, "yarn", &["install"]));
        } else if has("bun.lock") || has("bun.lockb") {
            out.push(Step::new(rel, "bun", &["install"]));
        } else if has("package-lock.json") {
            out.push(Step::new(rel, "npm", &["ci"]));
        } else {
            out.push(Step::new(rel, "npm", &["install"]));
        }
    }
    if has("uv.lock") {
        out.push(Step::new(rel, "uv", &["sync"]));
    } else if has("poetry.lock") {
        out.push(Step::new(rel, "poetry", &["install"]));
    } else if has("requirements.txt") {
        out.push(Step::new(rel, python(), &["-m", "venv", ".venv"]));
        out.push(Step::new(rel, "pip", &["install", "-r", "requirements.txt"]));
    }
    if has("Cargo.toml") && !above.cargo {
        out.push(Step::new(rel, "cargo", &["fetch"]));
    }
    if has("go.mod") {
        out.push(Step::new(rel, "go", &["mod", "download"]));
    }
    if has("Gemfile.lock") {
        out.push(Step::new(rel, "bundle", &["install"]));
    }
    if has("composer.lock") {
        out.push(Step::new(rel, "composer", &["install"]));
    }
    if has("Podfile") && cfg!(target_os = "macos") {
        out.push(Step::new(rel, "pod", &["install"]));
    }
}

fn walk(dir: &Path, rel: &str, depth: usize, above: Above, out: &mut Vec<Step>) {
    steps_in(dir, rel, above, out);
    if depth == 0 {
        return;
    }
    let below = Above { node: above.node || has_workspaces(dir), cargo: above.cargo || dir.join("Cargo.toml").is_file() };
    let mut folders: Vec<String> = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with('.') && !SKIP_DIRS.contains(&name.as_str()))
        .collect();
    folders.sort();
    for name in folders {
        let child = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        walk(&dir.join(&name), &child, depth - 1, below, out);
    }
}

/// What has to be installed for this project, in order.
fn plan(root: &Path) -> Vec<Step> {
    let mut out = Vec::new();
    walk(root, "", DEPTH, Above::default(), &mut out);
    out
}

fn last_line(text: &[u8]) -> String {
    String::from_utf8_lossy(text).lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or("").chars().take(240).collect()
}

fn run(root: &Path, step: &Step) -> Result<(), String> {
    let dir = if step.dir.is_empty() { root.to_path_buf() } else { root.join(&step.dir) };
    // pip is the one inside the project's own virtual environment.
    let (program, args) = if step.program == "pip" {
        let mut args = vec!["-m".to_string(), "pip".to_string()];
        args.extend(step.args.iter().cloned());
        (venv_python(&dir), args)
    } else {
        (resolve_program(step.program).ok_or_else(|| format!("{} is not installed on this computer", step.program))?, step.args.clone())
    };
    let mut command = Command::new(program);
    command.args(&args).current_dir(&dir).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn().map_err(|e| format!("cannot run {}: {e}", step.program))?;
    // The output is read on the side, so a chatty installer never blocks.
    let (mut out, mut err) = (child.stdout.take(), child.stderr.take());
    let read_out = std::thread::spawn(move || {
        let mut text = Vec::new();
        if let Some(o) = out.as_mut() {
            let _ = std::io::Read::read_to_end(o, &mut text);
        }
        text
    });
    let read_err = std::thread::spawn(move || {
        let mut text = Vec::new();
        if let Some(e) = err.as_mut() {
            let _ = std::io::Read::read_to_end(e, &mut text);
        }
        text
    });
    let started = Instant::now();
    let status = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(status) => break status,
            None if started.elapsed() > STEP_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("took more than 30 minutes and was stopped".into());
            }
            None => std::thread::sleep(Duration::from_millis(200)),
        }
    };
    let (out, err) = (read_out.join().unwrap_or_default(), read_err.join().unwrap_or_default());
    if status.success() {
        return Ok(());
    }
    let line = last_line(&err);
    Err(if line.is_empty() { last_line(&out) } else { line })
}

/// The installers this project needs here, as the commands that would run.
#[tauri::command]
pub fn project_setup_plan(root: String) -> Vec<String> {
    plan(Path::new(&root)).iter().map(Step::label).collect()
}

/// Install what the project needs on this computer. Each step is reported
/// as a "setup-progress" event; the result lists what worked and what did not.
#[tauri::command]
pub async fn project_setup(app: AppHandle, root: String) -> Result<Vec<StepResult>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = PathBuf::from(&root);
        let steps = plan(&base);
        let mut results = Vec::new();
        // A folder whose installer failed: what depends on it there is skipped.
        let mut failed: Vec<(String, &'static str)> = Vec::new();
        for (i, step) in steps.iter().enumerate() {
            let _ = app.emit("setup-progress", json!({ "root": root, "step": i + 1, "of": steps.len(), "label": step.label() }));
            if step.program == "pip" && failed.iter().any(|(dir, program)| dir == &step.dir && *program == python()) {
                continue;
            }
            let result = run(&base, step);
            if result.is_err() {
                failed.push((step.dir.clone(), step.program));
            }
            results.push(StepResult { label: step.label(), ok: result.is_ok(), note: result.err().unwrap_or_default() });
        }
        results
    })
    .await
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ct-setup-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn touch(root: &Path, rel: &str, text: &str) {
        let file = root.join(rel);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    #[test]
    fn picks_the_installer_from_the_lock_file() {
        let root = scratch("locks");
        touch(&root, "package.json", "{}");
        touch(&root, "package-lock.json", "{}");
        touch(&root, "web/package.json", "{}");
        touch(&root, "web/pnpm-lock.yaml", "");
        touch(&root, "api/package.json", "{}");
        let steps = plan(&root);
        assert_eq!(
            steps,
            vec![Step::new("", "npm", &["ci"]), Step::new("api", "npm", &["install"]), Step::new("web", "pnpm", &["install", "--frozen-lockfile"])]
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn workspaces_and_cargo_members_install_once_from_the_top() {
        let root = scratch("workspaces");
        touch(&root, "package.json", r#"{"workspaces":["packages/*"]}"#);
        touch(&root, "packages/a/package.json", "{}");
        touch(&root, "Cargo.toml", "");
        touch(&root, "crates/x/Cargo.toml", "");
        let labels: Vec<String> = plan(&root).iter().map(Step::label).collect();
        assert_eq!(labels, vec!["npm install", "cargo fetch"]);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn skips_packages_build_output_and_hidden_folders() {
        let root = scratch("skips");
        touch(&root, "node_modules/dep/package.json", "{}");
        touch(&root, "dist/package.json", "{}");
        touch(&root, ".cache/package.json", "{}");
        touch(&root, "a/b/c/d/package.json", "{}");
        touch(&root, "src-tauri/Cargo.toml", "");
        touch(&root, "tools/requirements.txt", "");
        let labels: Vec<String> = plan(&root).iter().map(Step::label).collect();
        assert_eq!(
            labels,
            vec![
                "cargo fetch (in src-tauri)".to_string(),
                format!("{} -m venv .venv (in tools)", python()),
                "pip install -r requirements.txt (in tools)".to_string(),
            ]
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn a_missing_installer_is_a_plain_message() {
        let root = scratch("missing");
        let step = Step { dir: String::new(), program: "no-such-installer-xyz", args: Vec::new() };
        assert_eq!(run(&root, &step), Err("no-such-installer-xyz is not installed on this computer".to_string()));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn reports_the_last_line_of_what_went_wrong() {
        assert_eq!(last_line(b"one\ntwo\n\n  \n"), "two");
        assert_eq!(last_line(b""), "");
    }
}
