//! Project map: the files of a project and how they connect, for the MAP
//! view. Links come from CodeGraph's index when the project has one (it is
//! built or brought up to date first when the CodeGraph CLI is installed),
//! otherwise from a quick read of each file's imports. Tauri `invoke` calls
//! are linked to the Rust command they reach in both cases.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Manager};

const SKIP_DIRS: &[&str] = &[
    "node_modules", ".git", "target", "target-build", "dist", "build", "out", ".next", ".nuxt",
    ".svelte-kit", "vendor", "__pycache__", ".venv", "venv", ".codegraph", "coverage", "Pods",
    "DerivedData", ".gradle", ".idea", ".vscode", ".turbo", ".cache", "releases", ".expo",
];
const MAX_FILES: usize = 4000;
const MAX_READ: u64 = 512 * 1024;

#[derive(Serialize, Clone)]
pub struct MapFile {
    path: String,
    lang: String,
    lines: u32,
    symbols: u32,
    doc: String,
}

#[derive(Serialize)]
pub struct MapEdge {
    from: String,
    to: String,
    kind: String,
    weight: u32,
}

#[derive(Serialize)]
pub struct MapScan {
    /// "codegraph" or "scan".
    source: String,
    files: Vec<MapFile>,
    edges: Vec<MapEdge>,
    /// Why CodeGraph was not used, when it wasn't.
    note: String,
    at: u64,
}

fn lang_of(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        "ts" | "tsx" | "mts" | "cts" => "ts",
        "js" | "jsx" | "mjs" | "cjs" => "js",
        "vue" => "vue",
        "svelte" => "svelte",
        "rs" => "rust",
        "py" => "python",
        "go" => "go",
        "swift" => "swift",
        "kt" | "kts" => "kotlin",
        "java" => "java",
        "cs" => "csharp",
        "c" | "h" => "c",
        "cpp" | "cc" | "hpp" | "hh" | "cxx" => "cpp",
        "rb" => "ruby",
        "php" => "php",
        "dart" => "dart",
        "css" | "scss" | "sass" | "less" => "css",
        "html" | "htm" => "html",
        "sql" => "sql",
        "sh" | "bash" | "zsh" | "ps1" => "shell",
        _ => return None,
    })
}

/// Code files under `root`, as (relative path with "/", absolute path, language).
fn walk(root: &Path) -> Vec<(String, PathBuf, &'static str)> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let Ok(kind) = entry.file_type() else { continue };
            let path = entry.path();
            if kind.is_dir() {
                if !SKIP_DIRS.contains(&name.as_str()) && !(name.starts_with('.') && name != ".github") {
                    stack.push(path);
                }
            } else if kind.is_file() {
                if name.ends_with(".min.js") || name.ends_with(".d.ts") {
                    continue;
                }
                if let Some(lang) = lang_of(&path) {
                    let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
                    out.push((rel, path, lang));
                    if out.len() >= MAX_FILES {
                        return out;
                    }
                }
            }
        }
    }
    out
}

fn read_text(path: &Path) -> String {
    match fs::metadata(path) {
        Ok(meta) if meta.len() <= MAX_READ => fs::read_to_string(path).unwrap_or_default(),
        _ => String::new(),
    }
}

/// Lines that may come before a file's own comment: imports and the like.
fn is_preamble(line: &str) -> bool {
    const STARTS: &[&str] = &[
        "import ", "import{", "export * from", "export {", "use ", "pub use ", "mod ", "pub mod ", "from ",
        "#include", "#![", "#pragma", "package ", "\"use ", "'use ", "@charset", "@import", "@use ",
        "require ", "using ", "extern crate", "} from", "<?php",
    ];
    STARTS.iter().any(|s| line.starts_with(s))
        || (line.ends_with(',') && !line.contains('(')) // inside a multi-line import
        || line == "};"
        || line == "}"
}

/// The first comment near the top of a file, as one short line.
fn leading_doc(text: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut in_block = false;
    let mut in_doc = false;
    for raw in text.lines().take(80) {
        let line = raw.trim();
        if in_block || in_doc {
            let end = if in_block { line.contains("*/") || line.contains("-->") } else { line.contains("\"\"\"") };
            let clean = line.trim_end_matches("*/").trim_end_matches("-->").trim_end_matches("\"\"\"").trim_start_matches('*').trim();
            if !clean.is_empty() {
                parts.push(clean.to_string());
            }
            if end {
                break;
            }
            continue;
        }
        let comment = ["//!", "///", "//", "# ", "--"].iter().find(|p| line.starts_with(**p));
        if let Some(prefix) = comment {
            if line.starts_with("#!") || line.starts_with("// @ts") || line.starts_with("// eslint") {
                continue;
            }
            parts.push(line[prefix.len()..].trim().to_string());
            continue;
        }
        if !parts.is_empty() {
            break;
        }
        if line.starts_with("#!") {
            continue;
        }
        if !line.is_empty() && !line.starts_with("/*") && !line.starts_with("<!--") && !line.starts_with("\"\"\"") && !is_preamble(line) {
            // Code came first: a later comment belongs to that code, not the file.
            break;
        }
        if line.starts_with("/*") || line.starts_with("<!--") {
            let clean = line.trim_start_matches("/**").trim_start_matches("/*").trim_start_matches("<!--");
            let done = clean.contains("*/") || clean.contains("-->");
            let clean = clean.trim_end_matches("*/").trim_end_matches("-->").trim();
            if !clean.is_empty() {
                parts.push(clean.to_string());
            }
            if done {
                break;
            }
            in_block = true;
        } else if line.starts_with("\"\"\"") {
            let clean = line.trim_start_matches("\"\"\"");
            if clean.contains("\"\"\"") {
                parts.push(clean.trim_end_matches("\"\"\"").trim().to_string());
                break;
            }
            parts.push(clean.trim().to_string());
            in_doc = true;
        }
    }
    let joined = parts.join(" ").split_whitespace().collect::<Vec<_>>().join(" ");
    if joined.chars().count() > 200 {
        let cut: String = joined.chars().take(197).collect();
        format!("{}...", cut.trim_end())
    } else {
        joined
    }
}

/// A rough count of definitions, used when CodeGraph is not there.
fn count_symbols(text: &str) -> u32 {
    const STARTS: &[&str] = &[
        "function ", "export function ", "export async function ", "async function ", "class ",
        "export class ", "export default class ", "export interface ", "interface ", "export type ",
        "fn ", "pub fn ", "pub(crate) fn ", "async fn ", "pub async fn ", "struct ", "pub struct ",
        "enum ", "pub enum ", "trait ", "pub trait ", "def ", "async def ", "func ",
        "export const ", "impl ",
    ];
    text.lines().filter(|l| STARTS.iter().any(|s| l.trim_start().starts_with(s))).count() as u32
}

/// The quoted string right after `at` (skipping spaces and one opening paren).
fn quoted_at(line: &str, at: usize) -> Option<&str> {
    let rest = line[at..].trim_start().trim_start_matches('(').trim_start();
    let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'' || *c == '`')?;
    let body = &rest[1..];
    let end = body.find(quote)?;
    Some(&body[..end])
}

fn normalize(parts: impl Iterator<Item = String>) -> String {
    let mut out: Vec<String> = Vec::new();
    for part in parts {
        for seg in part.split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    out.pop();
                }
                s => out.push(s.to_string()),
            }
        }
    }
    out.join("/")
}

fn parent(rel: &str) -> &str {
    rel.rfind('/').map(|i| &rel[..i]).unwrap_or("")
}

struct Resolver<'a> {
    files: &'a HashSet<String>,
}

impl Resolver<'_> {
    fn first(&self, candidates: &[String]) -> Option<String> {
        candidates.iter().find(|c| self.files.contains(*c)).cloned()
    }

    fn js(&self, from: &str, spec: &str) -> Option<String> {
        let spec = spec.split(['?', '#']).next().unwrap_or(spec);
        let bases: Vec<String> = if spec.starts_with('.') {
            vec![normalize([parent(from).to_string(), spec.to_string()].into_iter())]
        } else if let Some(rest) = spec.strip_prefix("@/").or_else(|| spec.strip_prefix("~/")) {
            vec![normalize(["src".to_string(), rest.to_string()].into_iter()), normalize([rest.to_string()].into_iter())]
        } else if let Some(rest) = spec.strip_prefix('/') {
            vec![normalize([rest.to_string()].into_iter())]
        } else {
            return None;
        };
        const EXTS: &[&str] = &["ts", "tsx", "js", "jsx", "mjs", "cjs", "vue", "svelte", "css", "scss"];
        for base in bases {
            let mut c = vec![base.clone()];
            if let Some(stem) = base.strip_suffix(".js").or_else(|| base.strip_suffix(".jsx")) {
                c.push(format!("{stem}.ts"));
                c.push(format!("{stem}.tsx"));
            }
            c.extend(EXTS.iter().map(|e| format!("{base}.{e}")));
            c.extend(EXTS.iter().map(|e| format!("{base}/index.{e}")));
            if let Some(hit) = self.first(&c) {
                return Some(hit);
            }
        }
        None
    }

    fn relative(&self, from: &str, spec: &str) -> Option<String> {
        let spec = spec.split(['?', '#']).next().unwrap_or(spec);
        if spec.contains("://") || spec.starts_with("data:") {
            return None;
        }
        let c = if let Some(rest) = spec.strip_prefix('/') {
            // Root of the site: the project, or the folder of the page (Vite).
            vec![normalize([rest.to_string()].into_iter()), normalize([parent(from).to_string(), rest.to_string()].into_iter())]
        } else {
            vec![normalize([parent(from).to_string(), spec.to_string()].into_iter()), normalize([spec.to_string()].into_iter())]
        };
        self.first(&c)
    }

    fn python(&self, from: &str, module: &str) -> Option<String> {
        let dots = module.chars().take_while(|c| *c == '.').count();
        let name = module[dots..].replace('.', "/");
        let mut bases = Vec::new();
        if dots > 0 {
            let mut dir = parent(from).to_string();
            for _ in 1..dots {
                dir = parent(&dir).to_string();
            }
            bases.push(normalize([dir, name].into_iter()));
        } else {
            bases.push(name.clone());
            bases.push(normalize(["src".to_string(), name.clone()].into_iter()));
            bases.push(normalize([parent(from).to_string(), name].into_iter()));
        }
        let c: Vec<String> = bases.iter().flat_map(|b| [format!("{b}.py"), format!("{b}/__init__.py")]).collect();
        self.first(&c)
    }

    /// `mod name;` next to a Rust file.
    fn rust_mod(&self, from: &str, name: &str) -> Option<String> {
        let dir = parent(from);
        let file = from.rsplit('/').next().unwrap_or(from);
        let base = if matches!(file, "mod.rs" | "lib.rs" | "main.rs") {
            normalize([dir.to_string(), name.to_string()].into_iter())
        } else {
            normalize([dir.to_string(), file.trim_end_matches(".rs").to_string(), name.to_string()].into_iter())
        };
        self.first(&[format!("{base}.rs"), format!("{base}/mod.rs")])
    }

    /// `crate::name` from a Rust file: the module under the crate's `src`.
    fn rust_crate(&self, from: &str, name: &str) -> Option<String> {
        let mut dir = parent(from).to_string();
        loop {
            if self.files.contains(&format!("{dir}/lib.rs").trim_start_matches('/').to_string())
                || self.files.contains(&format!("{dir}/main.rs").trim_start_matches('/').to_string())
            {
                let base = normalize([dir.clone(), name.to_string()].into_iter());
                return self.first(&[format!("{base}.rs"), format!("{base}/mod.rs")]);
            }
            if dir.is_empty() {
                return None;
            }
            dir = parent(&dir).to_string();
        }
    }
}

/// Every place a file points at another one, by reading its imports.
fn imports(rel: &str, lang: &str, text: &str, r: &Resolver) -> Vec<String> {
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        match lang {
            "ts" | "js" | "vue" | "svelte" => {
                if let Some(i) = line.rfind(" from ").or_else(|| line.starts_with("from ").then_some(0)) {
                    let at = if i == 0 { 4 } else { i + 5 };
                    if let Some(spec) = quoted_at(line, at) {
                        out.extend(r.js(rel, spec));
                    }
                } else if line.starts_with("import ") {
                    if let Some(spec) = quoted_at(line, 6) {
                        out.extend(r.js(rel, spec));
                    }
                }
                for key in ["require(", "import("] {
                    let mut from = 0;
                    while let Some(i) = line[from..].find(key) {
                        let at = from + i + key.len() - 1;
                        if let Some(spec) = quoted_at(line, at) {
                            out.extend(r.js(rel, spec));
                        }
                        from = at + 1;
                    }
                }
            }
            "python" => {
                if let Some(rest) = line.strip_prefix("from ") {
                    if let Some(module) = rest.split_whitespace().next() {
                        out.extend(r.python(rel, module));
                    }
                } else if let Some(rest) = line.strip_prefix("import ") {
                    for module in rest.split(',') {
                        if let Some(m) = module.split_whitespace().next() {
                            out.extend(r.python(rel, m));
                        }
                    }
                }
            }
            "rust" => {
                let decl = line.trim_start_matches("pub ").trim_start_matches("pub(crate) ");
                if let Some(name) = decl.strip_prefix("mod ").and_then(|s| s.strip_suffix(';')) {
                    out.extend(r.rust_mod(rel, name.trim()));
                }
                let mut from = 0;
                while let Some(i) = line[from..].find("crate::") {
                    let start = from + i + 7;
                    let name: String = line[start..].chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
                    if !name.is_empty() {
                        out.extend(r.rust_crate(rel, &name));
                    }
                    from = start;
                }
            }
            "c" | "cpp" => {
                if let Some(rest) = line.strip_prefix("#include") {
                    if let Some(spec) = quoted_at(rest, 0) {
                        out.extend(r.relative(rel, spec));
                    }
                }
            }
            "css" => {
                if let Some(i) = line.find("@import") {
                    if let Some(spec) = quoted_at(line, i + 7).or_else(|| line[i..].find("url(").and_then(|j| quoted_at(line, i + j + 3))) {
                        out.extend(r.relative(rel, spec));
                    }
                }
            }
            "html" => {
                for key in ["src=", "href="] {
                    let mut from = 0;
                    while let Some(i) = line[from..].find(key) {
                        let at = from + i + key.len();
                        if let Some(spec) = quoted_at(line, at) {
                            out.extend(r.relative(rel, spec));
                        }
                        from = at;
                    }
                }
            }
            _ => {}
        }
    }
    out.retain(|t| t != rel);
    out
}

/// Names of Tauri commands defined in a Rust file.
fn tauri_commands(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut armed = false;
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with("#[tauri::command") {
            armed = true;
            continue;
        }
        if armed {
            if let Some(i) = line.find("fn ") {
                let name: String = line[i + 3..].chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
                if !name.is_empty() {
                    out.push(name);
                }
                armed = false;
            } else if !line.starts_with("#[") {
                armed = false;
            }
        }
    }
    out
}

/// Command names a front-end file calls with `invoke("name")`.
fn invoked(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(i) = text[from..].find("invoke") {
        let mut at = from + i + 6;
        from = at;
        let rest = &text[at..];
        if rest.starts_with('<') {
            let Some(close) = rest.find(">(") else { continue };
            at += close + 1;
        }
        if !text[at..].starts_with('(') {
            continue;
        }
        if let Some(name) = quoted_at(text, at) {
            if !name.is_empty() && name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == ':' || c == '|') {
                out.push(name.rsplit("|").next().unwrap_or(name).to_string());
            }
        }
    }
    out
}

fn tool(name: &str) -> Command {
    if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.args(["/c", name]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        c
    } else {
        Command::new(name)
    }
}

fn codegraph_installed() -> bool {
    tool("codegraph").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
}

fn is_home_or_root(root: &Path) -> bool {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    root.parent().is_none() || home.as_deref() == Some(root)
}

type Links = HashMap<(String, String), (u32, HashMap<String, u32>)>;

fn add_link(links: &mut Links, from: &str, to: &str, kind: &str, n: u32) {
    let entry = links.entry((from.to_string(), to.to_string())).or_default();
    entry.0 += n;
    *entry.1.entry(kind.to_string()).or_default() += n;
}

/// Links, symbol counts and docstrings from CodeGraph's index.
fn read_codegraph(db: &Path, links: &mut Links) -> Result<(HashMap<String, u32>, HashMap<String, String>), String> {
    use rusqlite::{Connection, OpenFlags};
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| format!("cannot open the CodeGraph index: {e}"))?;
    conn.busy_timeout(std::time::Duration::from_secs(5)).ok();
    let fix = |p: String| p.replace('\\', "/");
    let mut stmt = conn
        .prepare(
            "SELECT ns.file_path, nt.file_path, e.kind, count(*) FROM edges e \
             JOIN nodes ns ON ns.id = e.source JOIN nodes nt ON nt.id = e.target \
             WHERE ns.file_path <> nt.file_path AND e.kind <> 'contains' GROUP BY 1, 2, 3",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, u32>(3)?)))
        .map_err(|e| e.to_string())?;
    for row in rows.flatten() {
        add_link(links, &fix(row.0), &fix(row.1), &row.2, row.3);
    }
    let mut symbols = HashMap::new();
    let mut stmt = conn
        .prepare("SELECT file_path, count(*) FROM nodes WHERE kind NOT IN ('file', 'import') GROUP BY 1")
        .map_err(|e| e.to_string())?;
    for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?))).map_err(|e| e.to_string())?.flatten() {
        symbols.insert(fix(row.0), row.1);
    }
    // A file's doc: the docstring of the symbol named like the file (pane.ts -> Pane).
    let squash = |t: &str| t.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase();
    let mut docs = HashMap::new();
    let mut stmt = conn
        .prepare(
            "SELECT file_path, name, docstring FROM nodes WHERE docstring IS NOT NULL AND docstring <> '' \
             AND kind IN ('class', 'struct', 'interface', 'enum', 'function', 'module', 'trait')",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
        .map_err(|e| e.to_string())?;
    for (path, name, doc) in rows.flatten() {
        let path = fix(path);
        let stem = path.rsplit('/').next().unwrap_or(&path).split('.').next().unwrap_or("");
        if !stem.is_empty() && squash(stem) == squash(&name) {
            docs.insert(path, doc);
        }
    }
    Ok((symbols, docs))
}

fn scan(root: &str, index: bool) -> Result<MapScan, String> {
    let root_path = PathBuf::from(root);
    if !root_path.is_dir() {
        return Err(format!("{root} is not a folder"));
    }
    let found = walk(&root_path);
    if found.is_empty() {
        return Err("No code files in this folder.".into());
    }
    let set: HashSet<String> = found.iter().map(|f| f.0.clone()).collect();

    // CodeGraph: build the index the first time, bring it up to date after.
    let db = root_path.join(".codegraph").join("codegraph.db");
    let mut note = String::new();
    if index {
        if !codegraph_installed() {
            note = "CodeGraph is not installed, so links come from each file's imports.".into();
        } else if !db.exists() {
            if is_home_or_root(&root_path) {
                note = "CodeGraph is not used for a home folder or a drive.".into();
            } else {
                let ok = tool("codegraph").args(["init", "-y", "--local-only"]).arg(&root_path).output().map(|o| o.status.success()).unwrap_or(false);
                if !ok {
                    note = "CodeGraph could not index this folder, so links come from each file's imports.".into();
                }
            }
        } else {
            let _ = tool("codegraph").args(["sync", "-q"]).arg(&root_path).output();
        }
    }

    let mut links: Links = HashMap::new();
    let mut graph = None;
    if db.exists() {
        match read_codegraph(&db, &mut links) {
            Ok(found) => graph = Some(found),
            Err(e) => {
                links.clear();
                note = format!("{e}. Links come from each file's imports.");
            }
        }
    } else if note.is_empty() {
        note = "No CodeGraph index here, so links come from each file's imports.".into();
    }

    let resolver = Resolver { files: &set };
    let mut commands: HashMap<String, String> = HashMap::new();
    let mut calls: Vec<(String, Vec<String>)> = Vec::new();
    let mut files = Vec::with_capacity(found.len());
    for (rel, abs, lang) in &found {
        let text = read_text(abs);
        // CodeGraph does not link pages and stylesheets: read those ourselves.
        if graph.is_none() || matches!(*lang, "html" | "css") {
            for target in imports(rel, lang, &text, &resolver) {
                add_link(&mut links, rel, &target, "imports", 1);
            }
        }
        match *lang {
            "rust" => {
                for name in tauri_commands(&text) {
                    commands.insert(name, rel.clone());
                }
            }
            "ts" | "js" | "vue" | "svelte" => {
                let names = invoked(&text);
                if !names.is_empty() {
                    calls.push((rel.clone(), names));
                }
            }
            _ => {}
        }
        let (symbols, mut doc) = match &graph {
            Some((symbols, _)) => (symbols.get(rel).copied().unwrap_or(0), leading_doc(&text)),
            None => (count_symbols(&text), leading_doc(&text)),
        };
        if doc.is_empty() {
            if let Some((_, docs)) = &graph {
                if let Some(d) = docs.get(rel) {
                    doc = leading_doc(&format!("// {}", d.replace('\n', " ")));
                }
            }
        }
        files.push(MapFile { path: rel.clone(), lang: lang.to_string(), lines: text.lines().count() as u32, symbols, doc });
    }
    for (from, names) in calls {
        for name in names {
            if let Some(to) = commands.get(&name) {
                add_link(&mut links, &from, to, "ipc", 1);
            }
        }
    }

    let mut edges: Vec<MapEdge> = links
        .into_iter()
        .filter(|((from, to), _)| from != to && set.contains(from) && set.contains(to))
        .map(|((from, to), (weight, kinds))| {
            // "ipc" wins (it crosses the front/back line); then the most frequent kind.
            let kind = if kinds.contains_key("ipc") {
                "ipc".to_string()
            } else {
                kinds.into_iter().max_by_key(|(_, n)| *n).map(|(k, _)| k).unwrap_or_else(|| "imports".into())
            };
            MapEdge { from, to, kind, weight }
        })
        .collect();
    edges.sort_by(|a, b| (&a.from, &a.to).cmp(&(&b.from, &b.to)));

    let at = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let source = if graph.is_some() { "codegraph" } else { "scan" };
    Ok(MapScan { source: source.into(), files, edges, note: if graph.is_some() { String::new() } else { note }, at })
}

#[tauri::command]
pub async fn map_scan(root: String, index: bool) -> Result<MapScan, String> {
    tauri::async_runtime::spawn_blocking(move || scan(&root, index)).await.map_err(|e| e.to_string())?
}

/// Where a project's saved map lives (app data folder, one file per project).
fn map_file(app: &AppHandle, root: &str) -> Option<PathBuf> {
    let key = root.trim_end_matches(['/', '\\']).replace('\\', "/").to_lowercase();
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in key.bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    let tail: String = key.rsplit('/').next().unwrap_or("project").chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect();
    app.path().app_data_dir().ok().map(|d| d.join("maps").join(format!("{tail}-{hash:016x}.json")))
}

#[tauri::command]
pub fn map_load(app: AppHandle, root: String) -> Option<String> {
    fs::read_to_string(map_file(&app, &root)?).ok()
}

#[tauri::command]
pub fn map_save(app: AppHandle, root: String, data: String) -> Result<(), String> {
    let path = map_file(&app, &root).ok_or("no app data folder")?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_leading_docs() {
        assert_eq!(leading_doc("//! Project map: files.\n//! More.\nuse x;"), "Project map: files. More.");
        assert_eq!(leading_doc("import a from 'b';\n\n/** One terminal. */\nclass X {}"), "One terminal.");
        assert_eq!(leading_doc("import a from 'b';\nexport interface Host {\n  /** A member. */\n  x(): void;\n}"), "");
        assert_eq!(leading_doc("#!/bin/sh\n# Builds it\nmake"), "Builds it");
        assert_eq!(leading_doc("\"\"\"Tools.\n\nMore\"\"\"\nimport os"), "Tools. More");
    }

    #[test]
    fn resolves_imports() {
        let files: HashSet<String> = ["ui/src/main.ts", "ui/src/pane.ts", "ui/src/chat.css", "src/lib.rs", "src/git.rs", "src/net/mod.rs", "ui/index.html"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let r = Resolver { files: &files };
        let ts = "import { Pane } from \"./pane\";\nimport \"./chat.css\";\nconst x = await import('./pane.js');";
        assert_eq!(imports("ui/src/main.ts", "ts", ts, &r), vec!["ui/src/pane.ts", "ui/src/chat.css", "ui/src/pane.ts"]);
        let rs = "mod git;\npub mod net;\nuse crate::git::status;";
        assert_eq!(imports("src/lib.rs", "rust", rs, &r), vec!["src/git.rs", "src/net/mod.rs", "src/git.rs"]);
        let html = "<script type=\"module\" src=\"/src/main.ts\"></script>";
        assert_eq!(imports("ui/index.html", "html", html, &r), vec!["ui/src/main.ts"]);
    }

    #[test]
    #[ignore]
    fn scans_this_repo() {
        let scan = scan(env!("CARGO_MANIFEST_DIR").trim_end_matches("/src-tauri"), false).unwrap();
        let ipc = scan.edges.iter().filter(|e| e.kind == "ipc").count();
        println!("{} files, {} links ({} ipc), source {} {}", scan.files.len(), scan.edges.len(), ipc, scan.source, scan.note);
        for f in scan.files.iter().take(8) {
            println!("{} | {} | {}", f.path, f.symbols, f.doc);
        }
        if let Ok(out) = std::env::var("MAP_DUMP") {
            fs::write(out, serde_json::to_string(&scan).unwrap()).unwrap();
        }
        assert!(scan.edges.len() > 50);
    }

    #[test]
    fn finds_tauri_calls() {
        assert_eq!(tauri_commands("#[tauri::command]\npub async fn map_scan(root: String) {}"), vec!["map_scan"]);
        assert_eq!(invoked("invoke<FileView>(\"read_file\", { path }); invoke(\"pty_write\")"), vec!["read_file", "pty_write"]);
    }
}
