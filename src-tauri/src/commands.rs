//! The user's own slash commands and skills, for the Settings page. Claude
//! Code reads them from `.claude/commands/*.md` and `.claude/skills/*/SKILL.md`,
//! both in the home folder and in the project folder.

use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandInfo {
    /// What follows the slash, e.g. `deploy` or `frontend:review`.
    name: String,
    description: String,
    /// "project" or "user".
    scope: &'static str,
    /// "command" or "skill".
    kind: &'static str,
}

fn home() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// `description:` (and `name:`) from a YAML front matter block, or the first
/// line of text when there is none.
fn describe(text: &str) -> (Option<String>, String) {
    let text = text.trim_start_matches('\u{feff}');
    let mut name = None;
    let mut description = String::new();
    let mut body = text;

    if let Some(rest) = text.strip_prefix("---") {
        if let Some(end) = rest.find("\n---") {
            let front = &rest[..end];
            body = &rest[end + 4..];
            let lines: Vec<&str> = front.lines().collect();
            let mut i = 0;
            while i < lines.len() {
                let line = lines[i];
                if let Some((key, value)) = line.split_once(':') {
                    let value = value.trim().trim_matches(|c| c == '"' || c == '\'');
                    match key.trim() {
                        "name" if !value.is_empty() => name = Some(value.to_string()),
                        "description" => {
                            if value.is_empty() || value == ">" || value == "|" || value == ">-" || value == "|-" {
                                // Folded or block value on the following, indented lines.
                                let mut parts = Vec::new();
                                while i + 1 < lines.len() && lines[i + 1].starts_with([' ', '\t']) {
                                    i += 1;
                                    parts.push(lines[i].trim());
                                }
                                description = parts.join(" ");
                            } else {
                                description = value.to_string();
                            }
                        }
                        _ => {}
                    }
                }
                i += 1;
            }
        }
    }
    if description.is_empty() {
        description = body
            .lines()
            .map(|l| l.trim().trim_start_matches('#').trim())
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .to_string();
    }
    if description.chars().count() > 220 {
        description = description.chars().take(220).collect::<String>() + "...";
    }
    (name, description)
}

fn scan_commands(dir: &Path, prefix: &str, depth: u8, scope: &'static str, out: &mut Vec<CommandInfo>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let file_name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            if depth < 3 {
                scan_commands(&path, &format!("{prefix}{file_name}:"), depth + 1, scope, out);
            }
        } else if let Some(stem) = file_name.strip_suffix(".md") {
            let text = fs::read_to_string(&path).unwrap_or_default();
            let (_, description) = describe(&text);
            out.push(CommandInfo {
                name: format!("{prefix}{stem}"),
                description,
                scope,
                kind: "command",
            });
        }
    }
}

fn scan_skills(dir: &Path, scope: &'static str, out: &mut Vec<CommandInfo>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let file = entry.path().join("SKILL.md");
        let Ok(text) = fs::read_to_string(&file) else { continue };
        let (name, description) = describe(&text);
        out.push(CommandInfo {
            name: name.unwrap_or_else(|| entry.file_name().to_string_lossy().into_owned()),
            description,
            scope,
            kind: "skill",
        });
    }
}

#[tauri::command(async)]
pub fn list_commands(cwd: Option<String>) -> Vec<CommandInfo> {
    let mut out = Vec::new();
    let project = cwd.map(PathBuf::from).filter(|p| p.is_dir());
    let home = home();
    if let Some(dir) = &project {
        scan_commands(&dir.join(".claude").join("commands"), "", 0, "project", &mut out);
        scan_skills(&dir.join(".claude").join("skills"), "project", &mut out);
    }
    // The home folder can also be the project folder: don't list it twice.
    let same = match (&project, &home) {
        (Some(p), Some(h)) => p.canonicalize().ok() == h.canonicalize().ok(),
        _ => false,
    };
    if let (Some(dir), false) = (&home, same) {
        scan_commands(&dir.join(".claude").join("commands"), "", 0, "user", &mut out);
        scan_skills(&dir.join(".claude").join("skills"), "user", &mut out);
    }
    // A project command hides a user one with the same name.
    let mut seen = std::collections::HashSet::new();
    out.retain(|c| seen.insert(c.name.to_ascii_lowercase()));
    out.sort_by_key(|c| c.name.to_ascii_lowercase());
    out
}

#[cfg(test)]
mod tests {
    use super::describe;

    #[test]
    fn front_matter_and_fallback() {
        let (name, d) = describe("---\nname: tidy\ndescription: \"Clean up\"\n---\nBody");
        assert_eq!(name.as_deref(), Some("tidy"));
        assert_eq!(d, "Clean up");
        let (_, d) = describe("---\ndescription: >\n  First part\n  second part\n---\n");
        assert_eq!(d, "First part second part");
        let (_, d) = describe("\n# Deploy the site\nmore");
        assert_eq!(d, "Deploy the site");
    }
}
