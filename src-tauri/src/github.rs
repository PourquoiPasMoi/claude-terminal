//! The GitHub view: the repository of a folder as GitHub shows it, read with
//! the user's own GitHub CLI sign-ins (several accounts are fine: each repo is
//! read with the account that can see it).
//!
//! Every answer is kept with its ETag. Asking again sends the ETag, and when
//! nothing changed GitHub answers "304 not modified": a few bytes, and it does
//! not count against the hourly limit. That keeps the view live on a metered
//! connection.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

const API: &str = "https://api.github.com";
const AGENT: &str = "claude-terminal";
/// A sign-in is asked for again after this long (the user may have logged in).
const TOKEN_TTL: Duration = Duration::from_secs(10 * 60);
/// Most entries whose last commit is looked up in one folder.
const MAX_ENTRY_COMMITS: usize = 60;

#[derive(Clone)]
struct Cached {
    etag: String,
    body: String,
    link: String,
}

/// What one folder's repository is on GitHub, and who can read it.
#[derive(Clone)]
struct RepoRef {
    owner: String,
    name: String,
    /// The account used to read it, if any can.
    login: Option<String>,
    token: Option<String>,
    at: Instant,
}

pub struct GitHubState {
    client: reqwest::Client,
    cache: Mutex<HashMap<String, Cached>>,
    tokens: Mutex<HashMap<String, (Option<String>, Instant)>>,
    repos: Mutex<HashMap<String, RepoRef>>,
    rendered: Mutex<HashMap<u64, String>>,
}

impl Default for GitHubState {
    fn default() -> Self {
        GitHubState {
            client: reqwest::Client::builder()
                .user_agent(AGENT)
                .timeout(Duration::from_secs(20))
                .build()
                .unwrap_or_default(),
            cache: Mutex::new(HashMap::new()),
            tokens: Mutex::new(HashMap::new()),
            repos: Mutex::new(HashMap::new()),
            rendered: Mutex::new(HashMap::new()),
        }
    }
}

fn hidden(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let _ = command;
}

// ---- accounts ---------------------------------------------------------------------------

/// Where the GitHub CLI keeps its list of accounts.
fn hosts_file() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("GH_CONFIG_DIR") {
        return Some(PathBuf::from(dir).join("hosts.yml"));
    }
    #[cfg(windows)]
    {
        if let Ok(app) = std::env::var("APPDATA") {
            return Some(PathBuf::from(app).join("GitHub CLI").join("hosts.yml"));
        }
    }
    let base = std::env::var("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .ok()
        .or_else(|| std::env::var("HOME").ok().map(|h| PathBuf::from(h).join(".config")))?;
    Some(base.join("gh").join("hosts.yml"))
}

/// The accounts signed in to github.com, and the one gh uses by default.
/// Only the few lines needed are read from the YAML file.
fn parse_hosts(text: &str) -> (Vec<String>, Option<String>) {
    let mut users = Vec::new();
    let mut active = None;
    let mut in_github = false;
    // The indent of the "users:" key while inside its list.
    let mut users_at: Option<usize> = None;
    for line in text.lines() {
        let item = line.trim();
        if item.is_empty() || item.starts_with('#') {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        if indent == 0 {
            in_github = item.trim_end_matches(':') == "github.com";
            users_at = None;
            continue;
        }
        if !in_github {
            continue;
        }
        if let Some(at) = users_at {
            if indent > at {
                if let Some(name) = item.strip_suffix(':') {
                    if !name.contains(' ') && !users.iter().any(|u| u == name) {
                        users.push(name.to_string());
                    }
                }
                continue;
            }
            users_at = None;
        }
        if item == "users:" {
            users_at = Some(indent);
        } else if let Some(user) = item.strip_prefix("user:") {
            let user = user.trim().trim_matches(|c| c == '"' || c == '\'');
            if !user.is_empty() {
                active = Some(user.to_string());
            }
        }
    }
    (users, active)
}

fn gh_accounts() -> (Vec<String>, Option<String>) {
    hosts_file()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .map(|t| parse_hosts(&t))
        .unwrap_or_default()
}

/// The saved sign-in of one account, from `gh auth token`.
fn gh_token(state: &GitHubState, login: &str) -> Option<String> {
    if let Some((token, at)) = state.tokens.lock().ok()?.get(login) {
        if at.elapsed() < TOKEN_TTL {
            return token.clone();
        }
    }
    let mut command = Command::new("gh");
    command.args(["auth", "token", "-h", "github.com", "-u", login]);
    hidden(&mut command);
    let token = command
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|t| !t.is_empty());
    if let Ok(mut tokens) = state.tokens.lock() {
        tokens.insert(login.to_string(), (token.clone(), Instant::now()));
    }
    token
}

// ---- requests ---------------------------------------------------------------------------

struct Reply {
    status: u16,
    body: String,
    link: String,
}

/// GET with the ETag of the last answer; a 304 gives back the kept body.
async fn get(state: &GitHubState, url: &str, token: Option<&str>, accept: &str) -> Result<Reply, String> {
    let key = format!("{}|{}|{}", token.map(|t| &t[t.len().saturating_sub(6)..]).unwrap_or(""), accept, url);
    let kept = state.cache.lock().ok().and_then(|c| c.get(&key).cloned());
    let mut request = state.client.get(url).header("Accept", accept).header("X-GitHub-Api-Version", "2022-11-28");
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(kept) = &kept {
        request = request.header("If-None-Match", &kept.etag);
    }
    let response = request.send().await.map_err(|e| {
        if e.is_timeout() || e.is_connect() {
            "GitHub cannot be reached (offline?)".to_string()
        } else {
            e.to_string()
        }
    })?;
    let status = response.status().as_u16();
    if status == 304 {
        if let Some(kept) = kept {
            return Ok(Reply { status: 200, body: kept.body, link: kept.link });
        }
    }
    let header = |name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    let etag = header("etag");
    let link = header("link");
    let body = response.text().await.map_err(|e| e.to_string())?;
    if status == 200 && !etag.is_empty() {
        if let Ok(mut cache) = state.cache.lock() {
            if cache.len() > 4000 {
                cache.clear();
            }
            cache.insert(key, Cached { etag, body: body.clone(), link: link.clone() });
        }
    }
    Ok(Reply { status, body, link })
}

async fn get_json(state: &GitHubState, url: &str, token: Option<&str>) -> Result<(Value, String), String> {
    let reply = get(state, url, token, "application/vnd.github+json").await?;
    if reply.status != 200 {
        let message = serde_json::from_str::<Value>(&reply.body)
            .ok()
            .and_then(|v| v["message"].as_str().map(str::to_string))
            .unwrap_or_else(|| format!("GitHub answered {}", reply.status));
        return Err(message);
    }
    let value = serde_json::from_str(&reply.body).map_err(|e| e.to_string())?;
    Ok((value, reply.link))
}

/// The number of items of a list asked for one per page: the last page's
/// number in the Link header, or the length of the one page.
async fn count(state: &GitHubState, url: &str, token: Option<&str>) -> u64 {
    match get_json(state, url, token).await {
        Ok((value, link)) => last_page(&link).unwrap_or_else(|| value.as_array().map(|a| a.len() as u64).unwrap_or(0)),
        Err(_) => 0,
    }
}

fn last_page(link: &str) -> Option<u64> {
    link.split(',').find(|p| p.contains("rel=\"last\"")).and_then(|part| {
        let url = part.split(';').next()?.trim().trim_matches(['<', '>']);
        let query = url.split('?').nth(1)?;
        query
            .split('&')
            .find_map(|kv| kv.strip_prefix("page="))
            .and_then(|n| n.parse().ok())
    })
}

// ---- which repository -------------------------------------------------------------------

fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let mut command = Command::new("git");
    command.arg("-C").arg(crate::git::repo_dir(cwd)).args(args).env("GIT_TERMINAL_PROMPT", "0");
    hidden(&mut command);
    let out = command.output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// "https://github.com/o/r.git", "git@github.com:o/r.git", ... -> (o, r)
fn parse_remote(url: &str) -> Option<(String, String)> {
    let url = url.trim();
    let rest = url
        .split_once("github.com/")
        .or_else(|| url.split_once("github.com:"))
        .map(|(_, r)| r)?;
    let mut parts = rest.trim_end_matches('/').trim_end_matches(".git").split('/');
    let owner = parts.next()?.to_string();
    let name = parts.next()?.to_string();
    (!owner.is_empty() && !name.is_empty()).then_some((owner, name))
}

/// The GitHub address of a folder's repository: origin, or the first remote
/// on github.com.
fn remote_of(cwd: &str) -> Option<(String, String)> {
    if let Some(found) = git(cwd, &["remote", "get-url", "origin"]).as_deref().and_then(parse_remote) {
        return Some(found);
    }
    let remotes = git(cwd, &["remote"])?;
    remotes
        .lines()
        .find_map(|r| git(cwd, &["remote", "get-url", r.trim()]).as_deref().and_then(parse_remote))
}

/// Find the repository and an account that can read it: the owner's own
/// account first, then the others, then no account (public repositories).
async fn resolve(state: &GitHubState, cwd: &str, again: bool) -> Result<RepoRef, String> {
    if !again {
        if let Some(found) = state.repos.lock().ok().and_then(|r| r.get(cwd).cloned()) {
            if found.at.elapsed() < TOKEN_TTL {
                return Ok(found);
            }
        }
    }
    let (owner, name) = remote_of(cwd).ok_or_else(|| "local-only".to_string())?;
    let (mut users, _) = gh_accounts();
    users.sort_by_key(|u| !u.eq_ignore_ascii_case(&owner));
    let url = format!("{API}/repos/{owner}/{name}");
    let mut chosen = RepoRef { owner: owner.clone(), name: name.clone(), login: None, token: None, at: Instant::now() };
    let mut found = false;
    for login in users {
        let Some(token) = gh_token(state, &login) else { continue };
        if get_json(state, &url, Some(&token)).await.is_ok() {
            chosen.login = Some(login);
            chosen.token = Some(token);
            found = true;
            break;
        }
    }
    if !found && get_json(state, &url, None).await.is_err() {
        return Err(format!("{owner}/{name} cannot be read on GitHub with any signed-in account."));
    }
    if let Ok(mut repos) = state.repos.lock() {
        repos.insert(cwd.to_string(), chosen.clone());
    }
    Ok(chosen)
}

// ---- commands ---------------------------------------------------------------------------

#[derive(Serialize)]
pub struct Account {
    login: String,
    active: bool,
    signed_in: bool,
}

/// The GitHub accounts signed in with the GitHub CLI on this computer.
#[tauri::command]
pub async fn github_accounts(state: State<'_, GitHubState>) -> Result<Vec<Account>, String> {
    let (users, active) = gh_accounts();
    let mut out = Vec::new();
    for login in users {
        let token = gh_token(&state, &login);
        let signed_in = match &token {
            Some(token) => get_json(&state, &format!("{API}/user"), Some(token)).await.is_ok(),
            None => false,
        };
        let is_active = active.as_deref() == Some(login.as_str());
        out.push(Account { login, active: is_active, signed_in });
    }
    Ok(out)
}

fn pick(value: &Value, keys: &[&str]) -> Value {
    let mut out = serde_json::Map::new();
    for key in keys {
        out.insert((*key).to_string(), value[*key].clone());
    }
    Value::Object(out)
}

fn commit_of(c: &Value) -> Value {
    json!({
        "sha": c["sha"],
        "message": c["commit"]["message"],
        "date": c["commit"]["committer"]["date"],
        "author": c["author"]["login"].as_str().or(c["commit"]["author"]["name"].as_str()),
        "avatar": c["author"]["avatar_url"],
        "url": c["html_url"],
    })
}

/// Everything the GitHub view shows around the file list.
#[tauri::command]
pub async fn github_repo(state: State<'_, GitHubState>, cwd: String, again: bool) -> Result<Value, String> {
    let r = resolve(&state, &cwd, again).await?;
    let token = r.token.as_deref();
    let base = format!("{API}/repos/{}/{}", r.owner, r.name);
    let (repo, _) = get_json(&state, &base, token).await?;
    let branch = repo["default_branch"].as_str().unwrap_or("main").to_string();
    let enc = |s: &str| s.replace('#', "%23").replace(' ', "%20");
    let st: &GitHubState = &state;
    let urls = [
        format!("{base}/commits/{}", enc(&branch)),
        format!("{base}/commits?per_page=1&sha={}", enc(&branch)),
        format!("{base}/branches?per_page=1"),
        format!("{base}/tags?per_page=1"),
        format!("{base}/releases?per_page=1"),
        format!("{base}/releases/latest"),
        format!("{base}/languages"),
        format!("{base}/contributors?per_page=12"),
        format!("{base}/actions/runs?per_page=6"),
    ];
    let (latest, commits, branches, tags, releases, release, languages, contributors, runs) = tokio::join!(
        get_json(st, &urls[0], token),
        count(st, &urls[1], token),
        count(st, &urls[2], token),
        count(st, &urls[3], token),
        count(st, &urls[4], token),
        get_json(st, &urls[5], token),
        get_json(st, &urls[6], token),
        get_json(st, &urls[7], token),
        get_json(st, &urls[8], token),
    );
    let runs: Vec<Value> = runs
        .ok()
        .and_then(|(v, _)| v["workflow_runs"].as_array().cloned())
        .unwrap_or_default()
        .iter()
        .map(|r| {
            json!({
                "name": r["name"],
                "title": r["display_title"],
                "status": r["status"],
                "conclusion": r["conclusion"],
                "branch": r["head_branch"],
                "event": r["event"],
                "created": r["created_at"],
                "updated": r["updated_at"],
                "url": r["html_url"],
            })
        })
        .collect();
    let contributors: Vec<Value> = contributors
        .ok()
        .and_then(|(v, _)| v.as_array().cloned())
        .unwrap_or_default()
        .iter()
        .map(|c| pick(c, &["login", "avatar_url", "contributions", "html_url"]))
        .collect();
    Ok(json!({
        "owner": r.owner,
        "name": r.name,
        "account": r.login,
        "repo": pick(&repo, &[
            "full_name", "description", "homepage", "topics", "private", "visibility", "fork", "archived",
            "html_url", "default_branch", "stargazers_count", "forks_count", "subscribers_count",
            "open_issues_count", "pushed_at", "created_at", "license", "size",
        ]),
        "ownerAvatar": repo["owner"]["avatar_url"],
        "latest": latest.ok().map(|(c, _)| commit_of(&c)),
        "counts": { "commits": commits, "branches": branches, "tags": tags, "releases": releases },
        "release": release.ok().map(|(v, _)| pick(&v, &["name", "tag_name", "published_at", "html_url", "prerelease"])),
        "languages": languages.ok().map(|(v, _)| v).unwrap_or(json!({})),
        "contributors": contributors,
        "runs": runs,
    }))
}

#[derive(Serialize)]
pub struct RemoteEntry {
    name: String,
    path: String,
    /// "dir", "file", "symlink" or "submodule"
    kind: String,
    size: u64,
    message: String,
    date: String,
}

/// One folder of the repository on GitHub, with each entry's last commit.
#[tauri::command]
pub async fn github_tree(state: State<'_, GitHubState>, cwd: String, path: String) -> Result<Vec<RemoteEntry>, String> {
    let r = resolve(&state, &cwd, false).await?;
    let token = r.token.clone();
    let base = format!("{API}/repos/{}/{}", r.owner, r.name);
    let path = path.trim_matches('/').to_string();
    let url = format!("{base}/contents/{}", encode_path(&path));
    let (list, _) = get_json(&state, &url, token.as_deref()).await?;
    let items = list.as_array().cloned().ok_or_else(|| "Not a folder".to_string())?;
    let mut entries: Vec<RemoteEntry> = items
        .iter()
        .map(|i| RemoteEntry {
            name: i["name"].as_str().unwrap_or("").to_string(),
            path: i["path"].as_str().unwrap_or("").to_string(),
            kind: match i["type"].as_str().unwrap_or("file") {
                "dir" => "dir".into(),
                "symlink" => "symlink".into(),
                "submodule" => "submodule".into(),
                _ => "file".into(),
            },
            size: i["size"].as_u64().unwrap_or(0),
            message: String::new(),
            date: String::new(),
        })
        .collect();
    entries.sort_by(|a, b| (a.kind != "dir").cmp(&(b.kind != "dir")).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    // The last commit of each entry, asked for all at once.
    let st: &GitHubState = &state;
    let lookups = entries.iter().take(MAX_ENTRY_COMMITS).map(|e| {
        let url = format!("{base}/commits?per_page=1&path={}", encode_path(&e.path));
        let token = token.clone();
        async move { get_json(st, &url, token.as_deref()).await.ok() }
    });
    let found = join_all(lookups).await;
    for (entry, value) in entries.iter_mut().zip(found) {
        if let Some((value, _)) = value {
            if let Some(c) = value.as_array().and_then(|a| a.first()) {
                entry.message = c["commit"]["message"].as_str().unwrap_or("").lines().next().unwrap_or("").to_string();
                entry.date = c["commit"]["committer"]["date"].as_str().unwrap_or("").to_string();
            }
        }
    }
    Ok(entries)
}

/// Run futures side by side and keep their answers in order.
async fn join_all<F: std::future::Future>(futures: impl Iterator<Item = F>) -> Vec<F::Output> {
    let mut pending: Vec<std::pin::Pin<Box<F>>> = futures.map(Box::pin).collect();
    let mut out: Vec<Option<F::Output>> = (0..pending.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut left = false;
        for (i, f) in pending.iter_mut().enumerate() {
            if out[i].is_some() {
                continue;
            }
            match f.as_mut().poll(cx) {
                std::task::Poll::Ready(v) => out[i] = Some(v),
                std::task::Poll::Pending => left = true,
            }
        }
        if left {
            std::task::Poll::Pending
        } else {
            std::task::Poll::Ready(())
        }
    })
    .await;
    out.into_iter().map(|v| v.expect("every future finished")).collect()
}

fn encode_path(path: &str) -> String {
    path.split('/')
        .map(|part| {
            part.bytes()
                .map(|b| match b {
                    b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
                    _ => format!("%{b:02X}"),
                })
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// The text of one file as it is on GitHub.
#[tauri::command]
pub async fn github_file(state: State<'_, GitHubState>, cwd: String, path: String) -> Result<String, String> {
    let r = resolve(&state, &cwd, false).await?;
    let url = format!("{API}/repos/{}/{}/contents/{}", r.owner, r.name, encode_path(path.trim_matches('/')));
    let reply = get(&state, &url, r.token.as_deref(), "application/vnd.github.raw").await?;
    if reply.status != 200 {
        return Err(format!("GitHub answered {}", reply.status));
    }
    Ok(reply.body)
}

/// The README as GitHub draws it on the repository page (HTML).
#[tauri::command]
pub async fn github_readme(state: State<'_, GitHubState>, cwd: String) -> Result<String, String> {
    let r = resolve(&state, &cwd, false).await?;
    let url = format!("{API}/repos/{}/{}/readme", r.owner, r.name);
    let reply = get(&state, &url, r.token.as_deref(), "application/vnd.github.html+json").await?;
    match reply.status {
        200 => Ok(reply.body),
        404 => Ok(String::new()),
        s => Err(format!("GitHub answered {s}")),
    }
}

/// Markdown drawn by GitHub's own renderer, as it would look on the page.
/// Works for folders that are not on GitHub too (without repository links).
#[tauri::command]
pub async fn github_render(state: State<'_, GitHubState>, cwd: String, text: String) -> Result<String, String> {
    use std::hash::{Hash, Hasher};
    let r = resolve(&state, &cwd, false).await.ok();
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut hasher);
    r.as_ref().map(|r| (&r.owner, &r.name)).hash(&mut hasher);
    let key = hasher.finish();
    if let Some(html) = state.rendered.lock().ok().and_then(|m| m.get(&key).cloned()) {
        return Ok(html);
    }
    let mut body = json!({ "text": text, "mode": "gfm" });
    if let Some(r) = &r {
        body["context"] = json!(format!("{}/{}", r.owner, r.name));
    }
    let mut request = state
        .client
        .post(format!("{API}/markdown"))
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .json(&body);
    let token = match r.as_ref().and_then(|r| r.token.clone()) {
        Some(t) => Some(t),
        None => gh_accounts().1.and_then(|login| gh_token(&state, &login)),
    };
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request.send().await.map_err(|_| "GitHub cannot be reached (offline?)".to_string())?;
    if !response.status().is_success() {
        return Err(format!("GitHub answered {}", response.status().as_u16()));
    }
    let html = response.text().await.map_err(|e| e.to_string())?;
    if let Ok(mut map) = state.rendered.lock() {
        if map.len() > 50 {
            map.clear();
        }
        map.insert(key, html.clone());
    }
    Ok(html)
}

/// Open a web address in the browser (GitHub pages from the view).
#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
    if !["https://", "http://", "mailto:"].iter().any(|p| url.starts_with(p)) {
        return Err("Only web and mail addresses are opened".into());
    }
    #[cfg(windows)]
    let mut command = {
        let mut c = Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", &url]);
        c
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut c = Command::new("open");
        c.arg(&url);
        c
    };
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut command = {
        let mut c = Command::new("xdg-open");
        c.arg(&url);
        c
    };
    hidden(&mut command);
    command.spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_accounts_of_github_com() {
        let text = "github.com:\n    git_protocol: https\n    users:\n        sharelocks:\n        unsharelock:\n        PourquoiPasMoi:\n    user: PourquoiPasMoi\n";
        let (users, active) = parse_hosts(text);
        assert_eq!(users, vec!["sharelocks", "unsharelock", "PourquoiPasMoi"]);
        assert_eq!(active.as_deref(), Some("PourquoiPasMoi"));
    }

    #[test]
    fn reads_github_remotes() {
        let want = Some(("o".to_string(), "r".to_string()));
        assert_eq!(parse_remote("https://github.com/o/r.git"), want);
        assert_eq!(parse_remote("git@github.com:o/r.git"), want);
        assert_eq!(parse_remote("https://user@github.com/o/r"), want);
        assert_eq!(parse_remote("https://gitlab.com/o/r"), None);
    }

    #[test]
    fn counts_from_the_last_page_link() {
        let link = "<https://api.github.com/repositories/1/commits?per_page=1&page=2>; rel=\"next\", <https://api.github.com/repositories/1/commits?per_page=1&page=96>; rel=\"last\"";
        assert_eq!(last_page(link), Some(96));
        assert_eq!(last_page(""), None);
    }
}
