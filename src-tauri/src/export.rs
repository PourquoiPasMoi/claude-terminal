//! The data export of a Claude account, as it is downloaded: a folder of
//! zips, one or more parts for each kind of thing.
//!
//! - `conversations-000.zip`: the chats, one long list. Nothing in it says
//!   which project a chat belongs to, only what its tools worked with.
//! - `projects-000.zip`: a file per project, with its documents.
//! - `memories-000.zip`: what Claude remembers of the user.
//! - `claude_code_cloud-000.zip`: work in the cloud, its notes and routines.
//! - `frames-000.zip` and `claude_profile-000.zip`: pages and the profile.
//!
//! The rest (sign-ins, billing, payments, times of use) is never opened.
//! An older export is one zip with `conversations.json` in it. Each text has
//! a mark made of where it is from and all it says, so a later export only
//! brings what is new or has changed.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::fs;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use serde::de::{DeserializeSeed, Deserializer, IgnoredAny, MapAccess, SeqAccess, Visitor};
use serde_json::Value;

use crate::digest::cut;
use crate::sources::{outline, CHATS};

/// A file larger than this, unpacked, is not from an export.
const MAX_FILE: u64 = 2 * 1024 * 1024 * 1024;
/// What the user wrote in a turn, and the answer to it.
const SAID: usize = 2000;
const ANSWER: usize = 600;
/// A text Claude kept as memory: it is short already.
const KEPT: usize = 8000;
/// The head of a project's document, and of one that is a program or data.
const DOC: usize = 2500;
const CODE: usize = 500;
const INSTRUCTIONS: usize = 4000;
/// How far to look for a chat that is about the same.
const NEAR: usize = 400;
/// The folder that chats of a Claude project are counted under.
const PLACE: &str = "claude.ai/";
/// Characters of a project's name.
const MAX_NAME: usize = 60;

/// The parts an export comes in, as they are counted.
pub(crate) const KINDS: [&str; 6] = ["chats", "projects", "memories", "cloud", "pages", "profile"];
const ZIPS: [&str; 6] = ["conversations", "projects", "memories", "claude_code_cloud", "frames", "claude_profile"];

/// One thing to learn from: a chat, a project, a file of the memory.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Item {
    pub kind: &'static str,
    pub id: String,
    pub cwd: String,
    /// Goes before whatever part of it is read.
    pub head: String,
    /// Its texts, each with its mark.
    pub texts: Vec<(String, String)>,
    /// What it is about, to put like with like.
    about: String,
    at: String,
}

#[derive(Debug, Default)]
pub(crate) struct Export {
    pub items: Vec<Item>,
    /// How many of each kind there are, also those with nothing to learn from.
    pub found: BTreeMap<&'static str, usize>,
}

/// What kind of thing an item or a piece of it is, by its id.
pub(crate) fn kind_of(id: &str) -> &'static str {
    let named = id.strip_prefix("claude-").and_then(|r| r.split(':').next()).unwrap_or("");
    KINDS.into_iter().find(|k| *k == named).unwrap_or(CHATS)
}

fn mark(of: &[&str]) -> String {
    blake3::hash(of.join("\0").as_bytes()).to_hex()[..32].to_string()
}

fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("").trim()
}

fn day(at: &str) -> &str {
    at.get(..10).unwrap_or(at)
}

/// A name that is one part of a path. Anyone can give a project a name: it
/// is kept short, and without the signs that text around it is made of. One
/// that holds something private is not told.
fn place(project: &str) -> String {
    let clean = project.replace(|c: char| c.is_control() || "/\\:\"'`=<>{}[]“”„«»".contains(c), " ").split_whitespace().collect::<Vec<_>>().join(" ");
    let name = if crate::memops::private(project).is_some() || crate::memops::private(&clean).is_some() { format!("project {}", &mark(&[project])[..6]) } else { clean.chars().take(MAX_NAME).collect::<String>().trim().to_string() };
    if name.is_empty() { CHATS.into() } else { format!("{PLACE}{name}") }
}

/// A project of the Claude app as it is called here, whichever version of
/// the app wrote its name down. Any other folder is as it was.
pub(crate) fn evened(cwd: &str) -> String {
    cwd.strip_prefix(PLACE).map(place).unwrap_or_else(|| cwd.to_string())
}

pub(crate) fn in_app(cwd: &str) -> bool {
    cwd.starts_with(PLACE)
}

// ---- where its files are --------------------------------------------------------------------------

enum Input {
    Zip(PathBuf),
    /// A file, and the name it has in the export.
    File(PathBuf, String),
}

impl Input {
    fn path(&self) -> &Path {
        match self {
            Input::Zip(p) | Input::File(p, _) => p,
        }
    }
}

fn name_of(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

/// What lies in a folder. Links in it are left alone, whatever they lead to:
/// only the folder itself was chosen.
fn listed(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = fs::read_dir(dir).into_iter().flatten().flatten().filter(|e| e.file_type().is_ok_and(|t| !t.is_symlink())).map(|e| e.path()).collect();
    out.sort();
    out
}

/// "conversations" of "conversations-001.zip", also when it was downloaded
/// twice ("conversations-001 (1).zip") or unpacked.
fn part_of(name: &str) -> Option<&str> {
    let name = name.strip_suffix(".zip").unwrap_or(name);
    let name = name.split_once(" (").map(|(n, _)| n).unwrap_or(name);
    let (kind, number) = name.rsplit_once('-')?;
    (ZIPS.contains(&kind) && !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())).then_some(kind)
}

fn is_zip(path: &Path) -> bool {
    path.extension().is_some_and(|e| e.eq_ignore_ascii_case("zip")) && path.is_file()
}

/// What a file of the export holds, by its name in there.
fn holds(name: &str) -> Option<&'static str> {
    let parts: Vec<&str> = name.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    let (file, folder) = (*parts.last()?, parts.len().checked_sub(2).map(|i| parts[i]).unwrap_or(""));
    Some(match (folder, file) {
        (_, "conversations.json") => "conversations",
        ("projects", f) if f.ends_with(".json") => "project",
        (_, "projects.json") => "project",
        ("memories", f) if f.ends_with(".json") => "memory",
        (_, "memories.json") => "memory",
        ("claude_code_cloud", "channel_session_transcripts.json") => "sessions",
        ("claude_code_cloud", "channel_memory_files.json") => "notes",
        ("claude_code_cloud", "routines.json") => "routines",
        ("channels", "messages.json") => "messages",
        ("artifacts", "artifacts.json") => "pages",
        ("claude_profile", "profile.json") => "profile",
        _ => return None,
    })
}

/// What is in this very folder: the zips, and what was unpacked from them.
fn in_folder(dir: &Path) -> Vec<Input> {
    fn under(path: &Path, name: &str, depth: usize, out: &mut Vec<Input>) {
        if path.is_file() {
            if holds(name).is_some() {
                out.push(Input::File(path.to_path_buf(), name.into()));
            }
        } else if depth > 0 {
            for p in listed(path) {
                under(&p, &format!("{name}/{}", name_of(&p)), depth - 1, out);
            }
        }
    }
    let mut out = Vec::new();
    for path in listed(dir) {
        let name = name_of(&path);
        if is_zip(&path) {
            if part_of(&name).is_some() {
                out.push(Input::Zip(path));
            }
        } else if path.is_file() || part_of(&name).is_some() || ["projects", "memories", "claude_code_cloud", "artifacts", "claude_profile"].contains(&name.as_str()) {
            under(&path, &name, 4, &mut out);
        }
    }
    out
}

/// The files of the export the user pointed at: its folder, the one around
/// it, the list that came with it, or one zip.
fn inputs(at: &Path) -> Result<Vec<Input>, String> {
    let name = name_of(at);
    if is_zip(at) {
        // Of one that is in parts, the others too.
        let all: Vec<PathBuf> = part_of(&name).map(|kind| listed(at.parent().unwrap_or(at)).into_iter().filter(|p| is_zip(p) && part_of(&name_of(p)) == Some(kind)).collect()).unwrap_or_default();
        return Ok(if !all.iter().any(|p| name_of(p) == name) { vec![Input::Zip(at.into())] } else { all.into_iter().map(Input::Zip).collect() });
    }
    if at.is_file() {
        if name == "conversations.json" {
            return Ok(vec![Input::File(at.into(), name)]);
        }
        if !name.starts_with("manifest") {
            return Err(NOT_ONE.into());
        }
    } else if !at.is_dir() {
        return Err(format!("{} is not there any more.", at.display()));
    }
    let dir = if at.is_dir() { at } else { at.parent().unwrap_or(at) };
    let here = in_folder(dir);
    if !here.is_empty() {
        return Ok(here);
    }
    // A folder above it: the newest export in there, or an older one that is
    // a single zip.
    let changed = |i: &[Input]| i.iter().filter_map(|i| fs::metadata(i.path()).and_then(|m| m.modified()).ok()).max();
    let below = listed(dir).into_iter().filter(|p| p.is_dir() && !name_of(p).starts_with('.')).map(|p| in_folder(&p));
    let whole = listed(dir).into_iter().filter(|p| is_zip(p) && name_of(p).starts_with("data-")).map(|p| vec![Input::Zip(p)]);
    below.chain(whole).filter(|i| !i.is_empty()).max_by_key(|i| changed(i)).ok_or_else(|| NOT_ONE.into())
}

const NOT_ONE: &str = "This is not a data export of Claude. Choose the folder with its zips, such as conversations-000.zip, or one of them.";

/// Give every file of the export to `take`, with what it holds. Projects
/// come first: chats are matched with them.
fn files(inputs: &[Input], take: &mut dyn FnMut(&str, &mut dyn Read) -> Result<(), String>) -> Result<(), String> {
    for first in [true, false] {
        for input in inputs {
            let failed = |e: String| format!("{} could not be read: {e}", name_of(input.path()));
            let raw = fs::File::open(input.path()).map_err(|e| failed(e.to_string()))?;
            match input {
                Input::File(_, name) => {
                    if let Some(what) = holds(name).filter(|w| (*w == "project") == first) {
                        take(what, &mut BufReader::new(raw).take(MAX_FILE)).map_err(failed)?;
                    }
                }
                Input::Zip(_) => {
                    let mut zip = zip::ZipArchive::new(BufReader::new(raw)).map_err(|e| failed(e.to_string()))?;
                    for i in 0..zip.len() {
                        let what = zip.name_for_index(i).and_then(Result::ok).and_then(|n| holds(&n));
                        if let Some(what) = what.filter(|w| (*w == "project") == first) {
                            let entry = zip.by_index(i).map_err(|e| failed(e.to_string()))?;
                            take(what, &mut BufReader::new(entry.take(MAX_FILE))).map_err(failed)?;
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

/// Hands over the objects of a list one by one, without keeping the rest:
/// the chats are one file of tens of megabytes. The list may stand alone or
/// under a name, as most are; an object that is no list is given as it is.
struct Each<'a>(&'a mut dyn FnMut(Value));

impl<'de> DeserializeSeed<'de> for Each<'_> {
    type Value = ();
    fn deserialize<D: Deserializer<'de>>(self, from: D) -> Result<(), D::Error> {
        from.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Each<'_> {
    type Value = ();
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a list")
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut list: A) -> Result<(), A::Error> {
        while let Some(v) = list.next_element::<Value>()? {
            (self.0)(v);
        }
        Ok(())
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        let mut own = serde_json::Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if ["claude_code_cloud", "artifacts", "claude_profile", "conversations"].contains(&key.as_str()) {
                map.next_value_seed(Each(&mut *self.0))?;
            } else if key == "creator" || key == "account" {
                map.next_value::<IgnoredAny>()?;
            } else {
                own.insert(key, map.next_value()?);
            }
        }
        if !own.is_empty() {
            (self.0)(Value::Object(own));
        }
        Ok(())
    }
}

fn each(from: &mut dyn Read, take: &mut dyn FnMut(Value)) -> Result<(), String> {
    Each(take).deserialize(&mut serde_json::Deserializer::from_reader(from)).map_err(|e| e.to_string())
}

// ---- reading it -----------------------------------------------------------------------------------

type Last = Option<(PathBuf, String, Arc<Export>)>;
/// Kept in memory until a run is over: it is asked for before every review.
static READ: Mutex<Last> = Mutex::new(None);

pub(crate) fn forget() {
    *READ.lock().unwrap_or_else(|e| e.into_inner()) = None;
}

pub(crate) fn read(at: &Path) -> Result<Arc<Export>, String> {
    let inputs = inputs(at)?;
    let same: Vec<String> = inputs
        .iter()
        .map(|i| {
            let meta = fs::metadata(i.path()).ok();
            let time = meta.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis());
            format!("{}|{:?}|{time:?}", i.path().display(), meta.map(|m| m.len()))
        })
        .collect();
    let same = same.join("\n");
    let mut last = READ.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, _, made)) = last.as_ref().filter(|(p, s, _)| p == at && *s == same) {
        return Ok(made.clone());
    }
    let made = Arc::new(made(&inputs)?);
    *last = Some((at.to_path_buf(), same, made.clone()));
    Ok(made)
}

/// A project of the account.
struct Project {
    id: String,
    name: String,
    /// Its documents by name, as its chats see them.
    docs: HashSet<String>,
}

/// A file name however it was changed on the way.
fn even(name: &str) -> String {
    name.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect()
}

#[derive(Default)]
struct Cloud {
    notes: Vec<Value>,
    messages: Vec<Value>,
    sessions: Vec<Value>,
    routines: Vec<Value>,
}

fn made(inputs: &[Input]) -> Result<Export, String> {
    let (mut items, mut found) = (Vec::new(), BTreeMap::<&'static str, usize>::new());
    let (mut projects, mut met) = (Vec::<Project>::new(), HashSet::new());
    let mut cloud = Cloud::default();
    files(inputs, &mut |what, from| match what {
        "project" => each(from, &mut |v| {
            // Its example projects are not the user's.
            let id = text(&v, "uuid");
            if !id.is_empty() && v["docs"].is_array() && v["is_starter_project"] != true && met.insert(id.to_string()) {
                *found.entry("projects").or_default() += 1;
                projects.push(Project { id: id.into(), name: text(&v, "name").into(), docs: v["docs"].as_array().into_iter().flatten().map(|d| even(text(d, "filename"))).filter(|n| !n.is_empty()).collect() });
                items.push(project(&v));
            }
        }),
        "conversations" => each(from, &mut |v| {
            let id = text(&v, "uuid");
            if !id.is_empty() && v["chat_messages"].is_array() && met.insert(id.to_string()) {
                *found.entry(CHATS).or_default() += 1;
                items.push(chat(&v, &projects));
            }
        }),
        "memory" => each(from, &mut |v| items.extend(memory(&v, &projects))),
        "pages" => each(from, &mut |v| items.extend(page(&v))),
        "profile" => each(from, &mut |v| items.extend(profile(&v))),
        "notes" => each(from, &mut |v| cloud.notes.push(v)),
        "messages" => each(from, &mut |v| cloud.messages.push(v)),
        "sessions" => each(from, &mut |v| cloud.sessions.push(v)),
        "routines" => each(from, &mut |v| cloud.routines.push(v)),
        _ => Ok(()),
    })?;
    items.extend(cloud_items(cloud, &mut found));
    for item in items.iter().filter(|i| !["projects", CHATS, "cloud"].contains(&i.kind)) {
        *found.entry(item.kind).or_default() += item.texts.len();
    }
    if found.is_empty() {
        return Err(NOT_ONE.into());
    }
    Ok(Export { items: ordered(together(items)), found })
}

/// The same thing from two files as one.
fn together(items: Vec<Item>) -> Vec<Item> {
    let (mut out, mut at): (Vec<Item>, HashMap<String, usize>) = (Vec::new(), HashMap::new());
    for mut item in items {
        item.texts.retain(|(t, _)| !t.trim().is_empty());
        if item.texts.is_empty() {
            continue;
        }
        match at.get(&item.id) {
            Some(i) => {
                let fresh: Vec<_> = item.texts.into_iter().filter(|(_, m)| !out[*i].texts.iter().any(|(_, k)| k == m)).collect();
                out[*i].texts.extend(fresh);
            }
            None => {
                at.insert(item.id.clone(), out.len());
                out.push(item);
            }
        }
    }
    out
}

/// What belongs together next to each other, as one review reads what fits:
/// what Claude remembers, then project by project, then the other chats,
/// each followed by the one that is most like it.
fn ordered(items: Vec<Item>) -> Vec<Item> {
    let rank = |i: &Item| KINDS.iter().position(|k| *k == i.kind).map(|p| if p == 0 { 9 } else { p }).unwrap_or(9);
    let (mut rest, mut first): (Vec<Item>, Vec<Item>) = items.into_iter().partition(|i| i.kind == CHATS && i.cwd == CHATS);
    first.sort_by(|a, b| (a.cwd != CHATS).cmp(&(b.cwd != CHATS)).then_with(|| a.cwd.cmp(&b.cwd)).then_with(|| rank(a).cmp(&rank(b))).then_with(|| (&a.at, &a.id).cmp(&(&b.at, &b.id))));
    rest.sort_by(|a, b| (&a.at, &a.id).cmp(&(&b.at, &b.id)));
    let mut left: std::collections::VecDeque<(Item, HashSet<String>)> = rest.into_iter().map(|i| (crate::recall::telling(&i.about), i)).map(|(w, i)| (i, w)).collect();
    let mut words: HashSet<String> = HashSet::new();
    while !left.is_empty() {
        let like = |w: &HashSet<String>| w.intersection(&words).count() * 1000 / w.union(&words).count().max(1);
        // Of those that are equally like it, the oldest.
        let next = (0..left.len().min(NEAR)).max_by_key(|i| (like(&left[*i].1), std::cmp::Reverse(*i))).unwrap_or(0);
        let Some((item, w)) = left.remove(next) else { break };
        words = w;
        first.push(item);
    }
    first
}

// ---- the chats ------------------------------------------------------------------------------------

fn words(m: &Value) -> String {
    let blocks: Vec<&str> = m["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "text").map(|b| text(b, "text")).filter(|t| !t.is_empty()).collect();
    if blocks.is_empty() { text(m, "text").into() } else { blocks.join("\n") }
}

/// The last thing an answer says: what comes before is about its steps.
fn last_words(m: &Value) -> String {
    let last = m["content"].as_array().into_iter().flatten().rev().filter(|b| b["type"] == "text").map(|b| text(b, "text")).find(|t| !t.is_empty());
    last.unwrap_or_else(|| text(m, "text")).into()
}

/// What an answer handed over: the names of its files.
fn handed(m: &Value, out: &mut Vec<String>) {
    for file in m["content"].as_array().into_iter().flatten().filter_map(|b| b["content"].as_array()).flatten().filter(|c| c["type"] == "local_resource") {
        let name = text(file, "name");
        if !name.is_empty() && !out.iter().any(|n| n == name) {
            out.push(name.into());
        }
    }
}

/// The project whose files or folder a chat's tools worked with. None when
/// it is not sure.
fn worked_in<'a>(chat: &Value, projects: &'a [Project]) -> Option<&'a Project> {
    let named = ["project_uuid", "project_id"].iter().map(|k| text(chat, k)).find(|t| !t.is_empty()).unwrap_or_else(|| text(&chat["project"], "uuid"));
    if let Some(p) = projects.iter().find(|p| p.id == named) {
        return Some(p);
    }
    fn strings<'v>(v: &'v Value, out: &mut Vec<&'v str>) {
        match v {
            Value::String(s) => out.push(s),
            Value::Array(a) => a.iter().for_each(|v| strings(v, out)),
            Value::Object(o) => o.values().for_each(|v| strings(v, out)),
            _ => {}
        }
    }
    let mut said = Vec::new();
    for block in chat["chat_messages"].as_array().into_iter().flatten().flat_map(|m| m["content"].as_array().into_iter().flatten()) {
        strings(&block["input"], &mut said);
    }
    // What it opened in the project's folder. One project can be a copy of
    // another, with files of the same names: the one that has most of them.
    let opened: HashSet<String> = said.iter().flat_map(|s| s.split("/mnt/project/").skip(1)).map(|rest| even(rest.split(['"', '\'', '\n', ' ', '|', ';', ')', '\\']).next().unwrap_or(""))).collect();
    let fits = |p: &Project| if said.iter().any(|s| s.contains(&p.id)) { 1000 } else { opened.intersection(&p.docs).count() };
    let most = projects.iter().map(fits).max().filter(|n| *n > 0)?;
    let mut best = projects.iter().filter(|p| fits(p) == most);
    best.next().filter(|_| best.next().is_none())
}

/// What the user wrote in each turn, and how the answer to it ended.
fn chat(v: &Value, projects: &[Project]) -> Item {
    struct Turn {
        /// What it followed, and what was said: asked again, it counts once.
        again: Option<(String, String)>,
        at: String,
        said: String,
        raw: String,
        answer: String,
        files: Vec<String>,
    }
    let mut turns: Vec<Turn> = Vec::new();
    for m in v["chat_messages"].as_array().into_iter().flatten() {
        if text(m, "sender") != "human" {
            if let Some(t) = turns.last_mut() {
                let last = last_words(m);
                if !last.is_empty() {
                    t.answer = last;
                }
                handed(m, &mut t.files);
            }
            continue;
        }
        let raw = words(m);
        let mut with: Vec<String> = Vec::new();
        for a in ["attachments", "files"].iter().flat_map(|k| m[*k].as_array().into_iter().flatten()) {
            let name = text(a, "file_name");
            let name = if !name.is_empty() { name.to_string() } else if a["extracted_content"].is_string() { "a pasted text".into() } else { "a picture or file".into() };
            if !with.contains(&name) {
                with.push(name);
            }
        }
        let mut said = cut(&raw, SAID, "");
        if !with.is_empty() {
            said = format!("{said} (with {})", with.join(", ")).trim().into();
        }
        let parent = text(m, "parent_message_uuid");
        let again = (!parent.is_empty()).then(|| (parent.to_string(), raw.clone()));
        if again.is_some() {
            turns.retain(|t| t.again != again);
        }
        turns.push(Turn { again, at: text(m, "created_at").into(), said, raw: format!("{raw}\0{}", with.join("\0")), answer: String::new(), files: Vec::new() });
    }
    let (id, title) = (text(v, "uuid"), text(v, "name"));
    let (from, to) = (day(text(v, "created_at")).to_string(), day(text(v, "updated_at")).to_string());
    let mut last = from.clone();
    let mut texts = Vec::new();
    for t in turns.iter().filter(|t| !t.said.is_empty()) {
        let mut out = String::new();
        if !day(&t.at).is_empty() && day(&t.at) != last {
            last = day(&t.at).into();
            out.push_str(&format!("--- {last} ---\n"));
        }
        out.push_str(&format!("USER: {}", t.said));
        if !t.answer.is_empty() {
            out.push_str(&format!("\nCLAUDE: {}", cut(&t.answer, ANSWER, "")));
        }
        if !t.files.is_empty() {
            out.push_str(&format!("\nFILES: {}", t.files.iter().take(8).cloned().collect::<Vec<_>>().join(", ")));
        }
        texts.push((out, mark(&[id, &t.raw, &t.answer])));
    }
    let when = if to.is_empty() || to == from { from.clone() } else { format!("{from} to {to}") };
    let first: String = turns.first().map(|t| t.said.chars().take(600).collect()).unwrap_or_default();
    Item {
        kind: CHATS,
        id: id.into(),
        cwd: worked_in(v, projects).map(|p| place(&p.name)).unwrap_or_else(|| CHATS.into()),
        head: format!("CHAT \"{title}\" {when}").trim().into(),
        texts,
        about: format!("{title}\n{}\n{first}", text(v, "summary").chars().take(1200).collect::<String>()),
        at: text(v, "created_at").into(),
    }
}

// ---- the rest of it ---------------------------------------------------------------------------------

fn project(v: &Value) -> Item {
    let (id, name) = (text(v, "uuid"), text(v, "name"));
    let about = [("About", text(v, "description")), ("Instructions", text(v, "prompt_template"))];
    let about: Vec<String> = about.iter().filter(|(_, t)| !t.is_empty()).map(|(n, t)| format!("{n}: {}", cut(t, INSTRUCTIONS, ""))).collect();
    let mut texts = Vec::new();
    if !about.is_empty() {
        texts.push((about.join("\n"), mark(&[id, text(v, "description"), text(v, "prompt_template")])));
    }
    for doc in v["docs"].as_array().into_iter().flatten() {
        let (file, body) = (text(doc, "filename"), text(doc, "content"));
        let prose = file.to_lowercase().rsplit_once('.').is_none_or(|(_, e)| ["md", "txt", "markdown"].contains(&e));
        let head = if prose { cut(&outline(&body.replace("\r\n", "\n")), DOC, "") } else { body.chars().take(CODE).collect::<String>().trim().to_string() };
        if !file.is_empty() || !head.is_empty() {
            texts.push((format!("FILE {file} ({} characters):\n{head}", body.chars().count()), mark(&[id, text(doc, "uuid"), body])));
        }
    }
    Item { kind: "projects", id: format!("claude-projects:{id}"), cwd: place(name), head: format!("PROJECT \"{name}\" of the Claude app, changed {}", day(text(v, "updated_at"))), texts, ..Item::default() }
}

/// What Claude remembers: of the user, of each project, and its files.
fn memory(v: &Value, projects: &[Project]) -> Vec<Item> {
    let of = |id: &str| projects.iter().find(|p| p.id == id).map(|p| place(&p.name)).unwrap_or_else(|| CHATS.into());
    let item = |id: &str, cwd: String, name: &str, body: &str| Item {
        kind: "memories",
        id: format!("claude-memories:{id}"),
        cwd,
        head: "WHAT CLAUDE REMEMBERS".into(),
        texts: if body.is_empty() { Vec::new() } else { vec![(format!("FILE {name}:\n{}", cut(body, KEPT, "")), mark(&["memory", name, body]))] },
        ..Item::default()
    };
    let mut out = vec![item("", CHATS.into(), "about the user", text(v, "conversations_memory"))];
    for (id, body) in v["project_memories"].as_object().into_iter().flatten() {
        out.push(item(id, of(id), &format!("about the project {id}"), body.as_str().unwrap_or("").trim()));
    }
    for file in v["memory_files"].as_array().into_iter().flatten() {
        let path = text(file, "path").trim_start_matches('/');
        let project = path.strip_prefix("projects/").and_then(|r| r.split('/').next()).unwrap_or("");
        let cwd = of(project);
        let changed = Some(day(text(file, "updated_at"))).filter(|d| !d.is_empty());
        let mut made = item(if cwd == CHATS { "" } else { project }, cwd, path, text(file, "content"));
        if let (Some((t, _)), Some(changed)) = (made.texts.first_mut(), changed) {
            *t = t.replacen(":\n", &format!(" (changed {changed}):\n"), 1);
        }
        out.push(made);
    }
    out
}

fn page(v: &Value) -> Option<Item> {
    let title = text(v, "title");
    let kind = [text(v, "type"), text(v, "kind")].iter().filter(|t| !t.is_empty()).map(|t| t.replace('_', " ")).collect::<Vec<_>>().join(", ");
    let about = text(v, "description");
    let line = format!("- {title} ({kind}, {}){}{}", day(text(v, "updated_at")), if about.is_empty() { "" } else { ": " }, cut(about, 300, ""));
    (!title.is_empty()).then(|| Item { kind: "pages", id: "claude-pages:".into(), cwd: CHATS.into(), head: "PAGES the user made with Claude".into(), texts: vec![(line, mark(&["page", text(v, "id"), title, about]))], ..Item::default() })
}

/// What the user says of how they want answers. Not who they are.
fn profile(v: &Value) -> Option<Item> {
    let said: Vec<&str> = v.as_object().into_iter().flatten().filter(|(k, _)| *k == "bio" || k.contains("preference") || k.contains("instruction")).filter_map(|(_, v)| v.as_str()).map(str::trim).filter(|t| !t.is_empty()).collect();
    let body = said.join("\n");
    (!body.is_empty()).then(|| Item { kind: "profile", id: "claude-profile:".into(), cwd: CHATS.into(), head: "WHAT THE USER ASKS OF CLAUDE".into(), texts: vec![(cut(&body, KEPT, ""), mark(&["profile", &body]))], ..Item::default() })
}

fn cloud_items(cloud: Cloud, found: &mut BTreeMap<&'static str, usize>) -> Vec<Item> {
    let item = |id: String, head: &str, texts: Vec<(String, String)>| Item { kind: "cloud", id: format!("claude-cloud:{id}"), cwd: CHATS.into(), head: head.into(), texts, ..Item::default() };
    let mut out = Vec::new();

    // Its notes. Of files that are one a day, only the last says how it stands.
    let daily = |path: &str| path.rsplit('/').next().is_some_and(|f| f.len() >= 10 && f.is_char_boundary(10) && f[..10].bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() }));
    let folder = |f: &Value| format!("{}{}", text(f, "channel"), text(f, "path").rsplit_once('/').map(|(d, _)| d).unwrap_or(""));
    let newest = |f: &Value| !daily(text(f, "path")) || !cloud.notes.iter().any(|g| daily(text(g, "path")) && folder(g) == folder(f) && text(g, "path") > text(f, "path"));
    let notes = cloud.notes.iter().filter(|f| !text(f, "content").is_empty() && newest(f)).map(|f| {
        let (path, body) = (text(f, "path").trim_start_matches('/'), text(f, "content"));
        (format!("FILE {path}:\n{}", cut(body, KEPT, "")), mark(&["cloud", text(f, "channel"), path, body]))
    });
    out.push(item("notes".into(), "NOTES Claude kept of its work in the cloud", notes.collect()));

    let routines = cloud.routines.iter().filter(|r| !text(r, "name").is_empty()).map(|r| {
        let (name, cron, prompt) = (text(r, "name"), text(&r["schedule"], "cron"), text(r, "prompt"));
        let on = if r["enabled"] == true { "" } else { ", switched off" };
        (format!("- {name} (cron: {cron}{on}){}{}", if prompt.is_empty() { "" } else { ": " }, cut(prompt, 800, "")), mark(&["routine", text(r, "routine_id"), name, cron, prompt]))
    });
    out.push(item("routines".into(), "ROUTINES that run in the cloud by themselves", routines.collect()));

    // The messages: what a person wrote, and the last answer in its thread.
    // What routines report by themselves is not a conversation.
    let mut talks: Vec<(String, Vec<(String, String)>)> = Vec::new();
    for m in cloud.messages.iter().filter(|m| m["author_account_uuid"].is_string() && !text(m, "text").is_empty()) {
        let (id, channel, thread) = (text(m, "message_id"), text(m, "channel_id"), text(m, "thread_root_message_id"));
        let after = |x: &&Value| !text(x, "text").is_empty() && x["author_agent_id"].is_string() && x["author_routine_id"].is_null() && text(x, "channel_id") == channel && text(x, "created_at") > text(m, "created_at");
        let next = cloud.messages.iter().filter(|x| x["author_account_uuid"].is_string() && text(x, "channel_id") == channel && text(x, "created_at") > text(m, "created_at")).map(|x| text(x, "created_at")).min().unwrap_or("~");
        let before = |x: &&Value| text(x, "created_at") < next;
        let same = cloud.messages.iter().filter(after).filter(before).rfind(|x| text(x, "thread_root_message_id") == thread);
        let answer = same.or_else(|| cloud.messages.iter().filter(after).find(before)).map(|x| text(x, "text")).unwrap_or("");
        let said = turn(text(m, "created_at"), text(m, "text"), answer, "");
        let bit = (said, mark(&["message", id, text(m, "text"), answer]));
        match talks.iter_mut().find(|(c, _)| c == channel) {
            Some((_, t)) => t.push(bit),
            None => talks.push((channel.into(), vec![bit])),
        }
    }
    for (channel, texts) in talks {
        *found.entry("cloud").or_default() += 1;
        out.push(item(format!("channel:{channel}"), "CLOUD CONVERSATION", texts));
    }

    // The sessions, line by line as a transcript has them. Most are runs of
    // a routine, in which nobody typed anything.
    let mut sessions: Vec<(String, Vec<&Value>)> = Vec::new();
    for line in &cloud.sessions {
        let id = text(line, "session_id");
        match sessions.iter_mut().find(|(s, _)| s == id) {
            Some((_, l)) => l.push(line),
            None => sessions.push((id.into(), vec![line])),
        }
    }
    *found.entry("cloud").or_default() += sessions.len();
    for (id, lines) in sessions {
        out.push(item(format!("session:{id}"), "CLOUD SESSION", session(&id, &lines)));
    }
    if found.get("cloud") == Some(&0) && out.iter().all(|i| i.texts.is_empty()) {
        found.remove("cloud");
    }
    out
}

fn turn(at: &str, said: &str, answer: &str, failed: &str) -> String {
    let mut out = format!("--- {} ---\nUSER: {}{failed}", day(at), cut(said, SAID, ""));
    if !answer.is_empty() {
        out.push_str(&format!("\nCLAUDE: {}", cut(answer, ANSWER, "")));
    }
    out
}

/// What was typed in a cloud session, what failed and how each turn ended.
fn session(id: &str, lines: &[&Value]) -> Vec<(String, String)> {
    let mut turns: Vec<(String, String, String, String)> = Vec::new();
    let (mut tools, mut skill) = (HashMap::new(), false);
    for line in lines {
        let person = text(line, "role") == "user";
        for b in line["content"].as_array().into_iter().flatten() {
            let goes_on = b["continues_previous_block"] == true || b["continues_previous_item"] == true;
            match (text(b, "type"), person) {
                ("tool_use", _) => {
                    skill |= text(b, "name") == "Skill";
                    tools.insert(text(b, "tool_use_id"), text(b, "name"));
                }
                ("tool_result", _) if b["is_error"] == true => {
                    let why: String = b["content"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(" ");
                    if let Some(t) = turns.last_mut().filter(|t| t.3.matches("FAILED").count() < 5) {
                        t.3.push_str(&format!("\nFAILED {}: {}", tools.get(text(b, "tool_use_id")).unwrap_or(&"a tool"), cut(&why, 300, "")));
                    }
                }
                ("text", true) => {
                    let said = crate::digest::typed(text(b, "text"));
                    // What a skill says comes as if the user had typed it.
                    if std::mem::take(&mut skill) || said.is_empty() {
                        continue;
                    }
                    match turns.last_mut().filter(|_| goes_on) {
                        Some(t) => t.1.push_str(&said),
                        None => turns.push((text(line, "created_at").into(), said, String::new(), String::new())),
                    }
                }
                ("text", false) => {
                    if let Some(t) = turns.last_mut().filter(|_| !text(b, "text").is_empty()) {
                        if !goes_on {
                            t.2.clear();
                        }
                        t.2.push_str(text(b, "text"));
                    }
                }
                _ => {}
            }
        }
    }
    turns.iter().map(|(at, said, answer, failed)| (turn(at, said, answer, failed), mark(&["session", id, at, said, answer]))).collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;
    use std::io::Write;

    pub(crate) fn zipped(path: &Path, files: &[(&str, &Value)]) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut w = zip::ZipWriter::new(fs::File::create(path).unwrap());
        for (name, v) in files {
            w.start_file(*name, zip::write::SimpleFileOptions::default()).unwrap();
            w.write_all(v.to_string().as_bytes()).unwrap();
        }
        w.finish().unwrap();
    }

    fn block(t: &str) -> Value {
        json!({ "type": "text", "text": t, "citations": [], "flags": null, "start_timestamp": null })
    }

    fn message(id: &str, parent: &str, human: bool, content: Value, at: &str) -> Value {
        json!({ "uuid": id, "text": "", "content": content, "sender": if human { "human" } else { "assistant" }, "created_at": at, "updated_at": at, "attachments": [], "files": [], "parent_message_uuid": parent })
    }

    /// Made up, in the form of a real export.
    pub(crate) fn chats() -> Value {
        let mut bread = json!({ "uuid": "c-bread", "name": "Bread", "summary": "Baking bread with sourdough.", "created_at": "2026-03-01T10:00:00Z", "updated_at": "2026-03-02T09:00:00Z", "account": { "uuid": "ACCOUNT" }, "chat_messages": [
            message("m1", "root", true, json!([block("How long does it rise?")]), "2026-03-01T10:00:00Z"),
            message("m2", "m1", false, json!([{ "type": "thinking", "thinking": "THOUGHT" }, block("Let me look."), { "type": "tool_use", "name": "web_search", "input": { "query": "QUERY" } }, { "type": "tool_result", "content": [{ "type": "text", "text": "RESULT" }] }, block("First answer.")]), "2026-03-01T10:01:00Z"),
            // Asked again: the last one counts.
            message("m3", "root", true, json!([block("How long does it rise?")]), "2026-03-01T10:02:00Z"),
            message("m4", "m3", false, json!([block("Let me look."), block("Two hours."), { "type": "tool_result", "content": [{ "type": "local_resource", "name": "plan.md", "file_path": "/mnt/x/plan.md" }] }]), "2026-03-01T10:03:00Z"),
            message("m5", "m4", true, json!([block("Thanks")]), "2026-03-02T09:00:00Z"),
        ] });
        bread["chat_messages"][2]["attachments"] = json!([{ "file_name": "", "file_type": "txt", "extracted_content": "PASTED" }]);
        bread["chat_messages"][2]["files"] = json!([{ "file_uuid": "f", "file_name": "dough.jpg" }]);
        json!([
            bread,
            { "uuid": "c-empty", "name": "", "summary": "", "created_at": "2026-03-01T10:00:00Z", "chat_messages": [] },
            { "uuid": "c-css", "name": "Grid", "summary": "A css grid layout.", "created_at": "2026-03-03T10:00:00Z", "chat_messages": [message("g1", "root", true, json!([block("Why does the css grid overflow?")]), "2026-03-03T10:00:00Z")] },
            { "uuid": "c-rye", "name": "Rye", "summary": "Baking rye bread with sourdough.", "created_at": "2026-04-03T10:00:00Z", "chat_messages": [message("r1", "root", true, json!([block("And rye?")]), "2026-04-03T10:00:00Z")] },
            { "uuid": "c-shop", "name": "Shop", "summary": "", "created_at": "2026-05-03T10:00:00Z", "chat_messages": [
                message("s1", "root", true, json!([block("Add a basket")]), "2026-05-03T10:00:00Z"),
                message("s2", "s1", false, json!([{ "type": "tool_use", "name": "bash", "input": { "command": "cat '/mnt/project/Shop_Plan.md' | head" } }, block("Added.")]), "2026-05-03T10:01:00Z"),
            ] },
        ])
    }

    pub(crate) fn shop() -> Value {
        json!({ "uuid": "11111111-aaaa", "name": "Plant shop", "description": "Sells plants.", "is_private": true, "is_starter_project": false, "prompt_template": "Answer briefly.", "created_at": "2026-01-01", "updated_at": "2026-05-01T00:00:00Z", "creator": { "uuid": "ACCOUNT", "full_name": "A NAME" }, "docs": [
            { "uuid": "d1", "filename": "Shop Plan.md", "content": "# Plan\nBaskets first.\n" },
            { "uuid": "d2", "filename": "app.js", "content": format!("let a = 1;{}", "x".repeat(5000)) },
        ] })
    }

    /// The folder as it is downloaded, with what must never be read.
    pub(crate) fn whole(dir: &Path) {
        let all = chats();
        let (one, two) = all.as_array().unwrap().split_at(2);
        zipped(&dir.join("conversations-000.zip"), &[("conversations.json", &json!(one))]);
        zipped(&dir.join("conversations-001.zip"), &[("conversations.json", &json!(two))]);
        zipped(&dir.join("projects-000.zip"), &[("projects/11111111-aaaa.json", &shop()), ("projects/2.json", &json!({ "uuid": "2", "name": "Empty", "docs": [] })), ("projects/3.json", &json!({ "uuid": "3", "name": "Example", "is_starter_project": true, "docs": [{ "uuid": "x", "filename": "a.md", "content": "EXAMPLE" }] }))]);
        zipped(&dir.join("memories-000.zip"), &[("memories/u.json", &json!({ "account_uuid": "ACCOUNT", "conversations_memory": "Bakes at the weekend.", "project_memories": { "11111111-aaaa": "Uses Astro." }, "memory_files": [
            { "path": "/topics/ovens.md", "content": "Has a gas oven.", "updated_at": "2026-04-01T00:00:00Z" },
            { "path": "/projects/11111111-aaaa/notes.md", "content": "Ships on Fridays.", "updated_at": "2026-04-02T00:00:00Z" },
        ] }))]);
        let cloud = |v: Value| json!({ "claude_code_cloud": v });
        let line = |s: &str, role: &str, b: Value| json!({ "session_id": s, "created_at": "2026-12-01T08:00:00Z", "role": role, "content": [b], "part": 1, "parts": 1 });
        zipped(&dir.join("claude_code_cloud-000.zip"), &[
            ("claude_code_cloud/channel_memory_files.json", &cloud(json!([
                { "channel": "main", "path": "/open/2026-12-01.md", "content": "OLDER" },
                { "channel": "main", "path": "/open/2026-12-02.md", "content": "Order flour." },
                { "channel": "main", "path": "/how.md", "content": "Short reports." },
            ]))),
            ("claude_code_cloud/routines.json", &cloud(json!([{ "routine_id": "r", "name": "Morning", "prompt": "Say what is due.", "enabled": true, "schedule": { "cron": "0 7 * * *", "run_once_at": null } }]))),
            ("claude_code_cloud/channels/messages.json", &cloud(json!([
                { "message_id": "1", "channel_id": "k", "thread_root_message_id": "1", "author_account_uuid": null, "author_agent_id": "a", "author_routine_id": "r", "text": "REPORT", "created_at": "2026-12-01T07:00:00Z" },
                { "message_id": "2", "channel_id": "k", "thread_root_message_id": "2", "author_account_uuid": "ACCOUNT", "author_agent_id": null, "author_routine_id": null, "text": "Is the oven on?", "created_at": "2026-12-01T08:00:00Z" },
                { "message_id": "3", "channel_id": "k", "thread_root_message_id": "2", "author_account_uuid": null, "author_agent_id": "a", "author_routine_id": null, "text": "It is.", "created_at": "2026-12-01T08:01:00Z" },
            ]))),
            ("claude_code_cloud/channel_session_transcripts.json", &cloud(json!([
                line("run", "assistant", json!({ "type": "tool_use", "tool_use_id": "t", "name": "Skill", "input": "{}" })),
                line("run", "user", json!({ "type": "text", "text": "SKILL TEXT" })),
                line("run", "user", json!({ "type": "text", "text": "<system-reminder>\nREMINDER\n</system-reminder>" })),
                line("held", "user", json!({ "type": "text", "text": "Deploy it" })),
                line("held", "assistant", json!({ "type": "tool_use", "tool_use_id": "b", "name": "Bash", "input": "{}" })),
                line("held", "user", json!({ "type": "tool_result", "tool_use_id": "b", "is_error": true, "content": ["no such host"] })),
                line("held", "assistant", json!({ "type": "text", "text": "Deployed, the host name was wrong." })),
            ]))),
            ("claude_code_cloud/project_files.json", &cloud(json!([{ "path": "PATH" }]))),
        ]);
        zipped(&dir.join("frames-000.zip"), &[("artifacts/artifacts.json", &json!({ "artifacts": [{ "id": "p", "title": "Oven plan", "type": "claude_design", "kind": "artifact", "link": "LINK", "owner_account": "ACCOUNT", "updated_at": "2026-12-03T00:00:00Z" }] }))]);
        zipped(&dir.join("claude_profile-000.zip"), &[("claude_profile/profile.json", &json!({ "claude_profile": [{ "username": "USERNAME", "name": "A NAME", "bio": "", "phrase": "", "links": [] }] }))]);
        zipped(&dir.join("light_metadata-000.zip"), &[("users.json", &json!([{ "email": "EMAIL" }])), ("login_history.json", &json!([{ "ip": "ADDRESS" }])), ("payments.json", &json!([{ "amount": "PAID" }]))]);
        zipped(&dir.join("reflections-000.zip"), &[("reflections/u/time_spent.json", &json!({ "reflections": [{ "seconds": 5 }] }))]);
    }

    #[test]
    fn a_name_is_short_and_plain() {
        assert_eq!(place("Plant shop"), "claude.ai/Plant shop");
        assert_eq!(place("a \"b\" ===\n c/d"), "claude.ai/a b c d");
        assert!(place(&"long name ".repeat(40)).chars().count() <= PLACE.len() + MAX_NAME);
        // One that says something private is a number, always the same.
        let hidden = place("the password is hunter22");
        assert!(!hidden.contains("hunter22") && hidden.starts_with("claude.ai/project ") && hidden == place("the password is hunter22") && evened(&hidden) == hidden);
        assert_eq!((evened("C:/Work/a=b").as_str(), place("\"\"").as_str()), ("C:/Work/a=b", CHATS));
    }

    #[test]
    fn links_in_the_chosen_folder_are_left_alone() {
        let (f, other) = (Folder::new("links"), Folder::new("links-other"));
        fs::create_dir_all(other.0.join("projects")).unwrap();
        fs::write(other.0.join("projects/a.json"), "{}").unwrap();
        fs::write(other.0.join("conversations.json"), "[]").unwrap();
        let link = |to: &Path, at: &Path| {
            #[cfg(windows)]
            let made = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(at).arg(to).output().is_ok_and(|o| o.status.success());
            #[cfg(not(windows))]
            let made = std::os::unix::fs::symlink(to, at).is_ok();
            assert!(made);
        };
        fs::create_dir_all(&f.0).unwrap();
        link(&other.0.join("projects"), &f.0.join("projects"));
        link(&other.0, &f.0.join("export"));
        assert!(inputs(&f.0).is_err());
        // The chosen folder itself may be one.
        let chosen = f.0.join("export");
        assert_eq!(inputs(&chosen).unwrap().len(), 2);
    }

    struct Folder(PathBuf);
    impl Folder {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ct-export-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Folder(dir)
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn all(e: &Export) -> String {
        e.items.iter().map(|i| format!("{}\n{}\n", i.head, i.texts.iter().map(|(t, _)| t.as_str()).collect::<Vec<_>>().join("\n"))).collect()
    }

    #[test]
    fn the_folder_gives_everything_but_the_account() {
        let f = Folder::new("whole");
        whole(&f.0);
        let e = read(&f.0).unwrap();
        assert_eq!(e.found.iter().map(|(k, n)| (*k, *n)).collect::<Vec<_>>(), [("chats", 5), ("cloud", 3), ("memories", 4), ("pages", 1), ("projects", 2)]);
        let text = all(&e);
        for never in ["ACCOUNT", "A NAME", "USERNAME", "EMAIL", "ADDRESS", "PAID", "LINK", "EXAMPLE", "THOUGHT", "QUERY", "RESULT", "PASTED", "REPORT", "SKILL TEXT", "REMINDER", "OLDER", "PATH", "First answer", "Let me look"] {
            assert!(!text.contains(never), "{never}");
        }
        let of = |id: &str| e.items.iter().find(|i| i.id == id).unwrap_or_else(|| panic!("{id}"));
        let bread = of("c-bread");
        assert_eq!(bread.head, "CHAT \"Bread\" 2026-03-01 to 2026-03-02");
        assert_eq!(bread.texts.iter().map(|(t, _)| t.as_str()).collect::<Vec<_>>(), ["USER: How long does it rise? (with a pasted text, dough.jpg)\nCLAUDE: Two hours.\nFILES: plan.md", "--- 2026-03-02 ---\nUSER: Thanks"]);
        // Its project, from the file its tools read.
        assert_eq!((of("c-shop").cwd.as_str(), bread.cwd.as_str()), ("claude.ai/Plant shop", CHATS));
        let shop = of("claude-projects:11111111-aaaa");
        assert_eq!((shop.cwd.as_str(), shop.texts.len()), ("claude.ai/Plant shop", 3));
        assert!(shop.texts[0].0 == "About: Sells plants.\nInstructions: Answer briefly." && shop.texts[1].0.contains("# Plan\nBaskets first.") && shop.texts[2].0.chars().count() < 600);
        assert!(of("claude-memories:11111111-aaaa").texts.iter().any(|(t, _)| t.contains("Ships on Fridays.")) && of("claude-memories:").texts.iter().any(|(t, _)| t == "FILE topics/ovens.md (changed 2026-04-01):\nHas a gas oven."));
        assert!(text.contains("Order flour.") && text.contains("Short reports.") && text.contains("- Morning (cron: 0 7 * * *): Say what is due."));
        assert!(text.contains("USER: Is the oven on?\nCLAUDE: It is.") && text.contains("USER: Deploy it\nFAILED Bash: no such host\nCLAUDE: Deployed, the host name was wrong."));
        assert!(text.contains("- Oven plan (claude design, artifact, 2026-12-03)"));
        // Like next to like: the two on bread, not in the order of their dates.
        let order: Vec<&str> = e.items.iter().filter(|i| i.kind == CHATS).map(|i| i.id.as_str()).collect();
        assert_eq!(order, ["c-shop", "c-bread", "c-rye", "c-css"]);
        assert_eq!(e.items.iter().map(|i| kind_of(&i.id)).collect::<Vec<_>>(), e.items.iter().map(|i| i.kind).collect::<Vec<_>>());
    }

    #[test]
    fn it_is_found_however_it_lies_there() {
        let f = Folder::new("places");
        let dir = f.0.join("claude-export");
        whole(&dir);
        let count = |at: &Path| read(at).map(|e| (e.found.get(CHATS).copied().unwrap_or(0), e.found.get("projects").copied().unwrap_or(0)));
        fs::write(dir.join("manifest-1.json"), "{}").unwrap();
        fs::write(f.0.join("manifest-1.json"), "{}").unwrap();
        for at in [dir.clone(), dir.join("manifest-1.json"), f.0.clone(), f.0.join("manifest-1.json")] {
            assert_eq!(count(&at), Ok((5, 2)), "{}", at.display());
        }
        // One zip, with the other parts of the same.
        assert_eq!(count(&dir.join("conversations-001.zip")), Ok((5, 0)));
        // Downloaded twice: nothing counts twice.
        fs::copy(dir.join("conversations-000.zip"), dir.join("conversations-000 (1).zip")).unwrap();
        assert_eq!(count(&dir), Ok((5, 2)));
        // Unpacked, all in one place or each in a folder.
        for name in ["flat", "parts"] {
            let to = f.0.join(name);
            for zip in listed(&dir).iter().filter(|p| is_zip(p) && !name_of(p).contains('(')) {
                let into = if name == "flat" { to.clone() } else { to.join(name_of(zip).trim_end_matches(".zip")) };
                // Two parts have a file of the same name.
                if name == "flat" && name_of(zip) == "conversations-001.zip" {
                    continue;
                }
                zip::ZipArchive::new(fs::File::open(zip).unwrap()).unwrap().extract(into).unwrap();
            }
            assert_eq!(count(&to), Ok((if name == "flat" { 2 } else { 5 }, 2)), "{name}");
        }
        // What is no export, and a part that is broken.
        let other = f.0.join("other");
        fs::create_dir_all(other.join("projects")).unwrap();
        fs::write(other.join("projects/a.json"), "{\"a\":1}").unwrap();
        fs::write(other.join("notes.json"), "{\"a\":1}").unwrap();
        for at in [other.clone(), other.join("notes.json")] {
            assert!(read(&at).unwrap_err().contains("not a data export"));
        }
        assert!(read(&f.0.join("gone")).unwrap_err().contains("not there"));
        fs::write(dir.join("memories-000.zip"), "broken").unwrap();
        assert!(read(&dir).unwrap_err().starts_with("memories-000.zip could not be read"));
        // The form of an older export.
        let old = f.0.join("data-2025-batch-0000.zip");
        zipped(&old, &[("users.json", &json!([])), ("conversations.json", &json!([{ "uuid": "o", "name": null, "chat_messages": [{ "sender": "human", "text": "old form" }, { "sender": "assistant", "text": "Yes." }] }])), ("projects.json", &json!([shop()]))]);
        let e = read(&old).unwrap();
        assert!(all(&e).contains("USER: old form\nCLAUDE: Yes.") && e.found["projects"] == 1);
    }

    /// Counts and sizes of a real export, never what it says:
    /// CT_TEST_EXPORT=<folder> cargo test a_real_export -- --ignored --nocapture
    #[test]
    #[ignore]
    fn a_real_export() {
        let begun = std::time::Instant::now();
        let e = read(Path::new(&std::env::var("CT_TEST_EXPORT").unwrap())).unwrap();
        println!("{:?} in {} ms", e.found, begun.elapsed().as_millis());
        for kind in KINDS {
            let of: Vec<&Item> = e.items.iter().filter(|i| i.kind == kind).collect();
            println!("{kind}: {} items, {} texts, {} chars, {} in projects", of.len(), of.iter().map(|i| i.texts.len()).sum::<usize>(), of.iter().flat_map(|i| &i.texts).map(|(t, _)| t.chars().count()).sum::<usize>(), of.iter().filter(|i| i.cwd != CHATS).count());
        }
    }
}
