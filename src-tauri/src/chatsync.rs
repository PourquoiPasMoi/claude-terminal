//! Keeping the conversations of a project the same on connected computers.
//!
//! Conversation files only ever grow, so a round only has to find the files
//! that are longer on one side and append the missing end to the other.
//!
//! What a round costs when nothing happened is the point of this module: each
//! computer keeps a short fingerprint of every project's conversation files
//! (names and sizes), and a round asks the other one for those fingerprints
//! first. When they match, nothing else is asked; when only a few differ, only
//! those projects' file lists are asked for. Even the fingerprints are asked
//! with the fingerprint of the last answer (`etag`), and an unchanged answer
//! is one byte. A computer that does not know these routes (an older version)
//! gets the whole list, as before.

use std::collections::{BTreeMap, HashMap};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::link::Link;
use crate::netsync::{enc, projects_root, safe, sizes, tail_part, walk};

type Sizes = HashMap<String, HashMap<String, u64>>;

/// What one round with one computer did.
#[derive(Default, Debug, Clone)]
pub(crate) struct ChatRound {
    pub files_in: usize,
    pub files_out: usize,
    pub bytes_in: u64,
    pub bytes_out: u64,
    pub errors: Vec<String>,
    /// The other computer only syncs when its owner presses SYNC.
    pub peer_manual: bool,
}

/// The fingerprint of one project's conversation files: names and sizes.
pub(crate) fn digest(files: &HashMap<String, u64>) -> String {
    let mut names: Vec<&String> = files.keys().collect();
    names.sort();
    let mut h = blake3::Hasher::new();
    for name in names {
        h.update(name.as_bytes());
        h.update(&[0]);
        h.update(&files[name].to_be_bytes());
    }
    // Sixteen hex digits are plenty to tell two states of one project apart.
    h.finalize().to_hex()[..16].to_string()
}

/// The fingerprint of every project (an empty project has the fingerprint of nothing).
pub(crate) fn digests(sizes: &Sizes) -> BTreeMap<String, String> {
    sizes.iter().map(|(key, files)| (key.clone(), digest(files))).collect()
}

/// What this computer answers to "/chats/digest": the fingerprints, as JSON,
/// and the fingerprint of that answer.
pub(crate) fn digest_answer(dirs: &HashMap<String, String>, manual: bool, etag: &str) -> Vec<u8> {
    let by = digests(&sizes(dirs));
    let body = serde_json::to_string(&serde_json::json!({ "by": by, "manual": manual })).unwrap_or_default();
    let tag = blake3::hash(body.as_bytes()).to_hex()[..16].to_string();
    if !etag.is_empty() && etag == tag {
        return b"=".to_vec();
    }
    serde_json::json!({ "by": by, "manual": manual, "etag": tag }).to_string().into_bytes()
}

/// For each project, the keys on both sides whose fingerprints differ.
pub(crate) fn differing(mine: &BTreeMap<String, String>, theirs: &BTreeMap<String, String>, wanted: Option<&str>) -> Vec<String> {
    mine.iter()
        .filter(|(key, _)| wanted.map(|w| w == key.as_str()).unwrap_or(true))
        .filter(|(key, mine)| theirs.get(*key).map(|t| t != *mine).unwrap_or(false))
        .map(|(key, _)| key.clone())
        .collect()
}

/// What the last "/chats/digest" answer of each computer said, and the pairs
/// of fingerprints that differ but have nothing to transfer (a file with a
/// name that cannot travel): not asked about again until one changes.
#[derive(Default)]
struct Memory {
    answers: HashMap<String, (String, BTreeMap<String, String>, bool)>,
    nothing_to_do: HashMap<(String, String), (String, String)>,
}

static MEMORY: Mutex<Option<Memory>> = Mutex::new(None);

fn memory<T>(f: impl FnOnce(&mut Memory) -> T) -> T {
    f(MEMORY.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(Memory::default))
}

/// The other computer's fingerprints: (fingerprints, it only syncs on request).
/// None when it does not know the route (an older version).
async fn theirs(link: &Arc<Link>, peer: &str) -> Result<Option<(BTreeMap<String, String>, bool)>, String> {
    let etag = memory(|m| m.answers.get(peer).map(|a| a.0.clone())).unwrap_or_default();
    let answer = match link.request(peer, &format!("/chats/digest?etag={etag}"), &[]).await {
        Ok(answer) => answer.text().await?,
        Err(e) if e.contains("404") => return Ok(None),
        Err(e) => return Err(e),
    };
    if answer == "=" {
        if let Some((_, by, manual)) = memory(|m| m.answers.get(peer).cloned()) {
            return Ok(Some((by, manual)));
        }
        // It thinks we know its answer and we do not: ask again from scratch.
        memory(|m| m.answers.remove(peer));
        return Box::pin(theirs(link, peer)).await;
    }
    let v: Value = serde_json::from_str(&answer).map_err(|e| e.to_string())?;
    let by: BTreeMap<String, String> = serde_json::from_value(v["by"].clone()).unwrap_or_default();
    let manual = v["manual"] == Value::Bool(true);
    let tag = v["etag"].as_str().unwrap_or("").to_string();
    memory(|m| m.answers.insert(peer.to_string(), (tag, by.clone(), manual)));
    Ok(Some((by, manual)))
}

/// Make the conversations the same here and on one other computer.
/// `only`: one project (the SYNC button); `now`: the owner asked for it.
pub(crate) async fn chats_with(link: &Arc<Link>, peer: &str, dirs: &HashMap<String, String>, only: Option<&str>, now: bool) -> ChatRound {
    let mut round = ChatRound::default();
    let Some(root) = projects_root() else {
        round.errors.push("No Claude folder".into());
        return round;
    };
    let mut mine = sizes(dirs);
    if let Some(only) = only {
        mine.retain(|key, _| key == only);
    }
    let my_by = digests(&mine);

    // Which projects to look at: asked for one, or those whose fingerprints differ.
    let keys: Vec<String> = if now {
        my_by.keys().cloned().collect()
    } else {
        match theirs(link, peer).await {
            Ok(Some((by, manual))) => {
                round.peer_manual = manual;
                if manual {
                    return round;
                }
                differing(&my_by, &by, only)
                    .into_iter()
                    .filter(|key| memory(|m| m.nothing_to_do.get(&(peer.to_string(), key.clone())).cloned()) != Some((my_by[key].clone(), by[key].clone())))
                    .collect()
            }
            Ok(None) => my_by.keys().cloned().collect(),
            Err(e) => {
                round.errors.push(e);
                return round;
            }
        }
    };
    if keys.is_empty() {
        return round;
    }

    // Their file lists, for those projects only (an older computer sends all of them).
    let path = format!("/sizes?only={}&go=1", enc(&keys.join(",")));
    let their_sizes: Sizes = match link.request(peer, &path, &[]).await {
        Ok(answer) => answer.json().await.unwrap_or_default(),
        Err(e) => {
            round.errors.push(e);
            return round;
        }
    };
    for key in &keys {
        let (Some(dir), Some(remote_files)) = (dirs.get(key), their_sizes.get(key)) else { continue };
        let local_files = mine.get(key).cloned().unwrap_or_default();
        let before = (round.files_in, round.files_out, round.errors.len());
        // Pull: grown over there.
        for (rel, size) in remote_files {
            if !rel.split('/').all(safe) || !rel.ends_with(".jsonl") {
                continue;
            }
            let have = local_files.get(rel).copied().unwrap_or(0);
            if *size <= have {
                continue;
            }
            let target = root.join(dir).join(rel);
            let path = format!("/pull?folder={}&path={}&from={have}&go=1", enc(key), enc(rel));
            match link.request(peer, &path, &[]).await {
                Ok(res) => {
                    if let Ok(bytes) = res.bytes().await {
                        if !bytes.is_empty() && fs::metadata(&target).map(|m| m.len()).unwrap_or(0) == have {
                            if let Some(parent) = target.parent() {
                                let _ = fs::create_dir_all(parent);
                            }
                            if OpenOptions::new().create(true).append(true).open(&target).and_then(|mut f| f.write_all(&bytes)).is_ok() {
                                round.files_in += 1;
                                round.bytes_in += bytes.len() as u64;
                            }
                        }
                    }
                }
                Err(e) => round.errors.push(e),
            }
        }
        // Push: grown here.
        for (rel, size) in &local_files {
            let have = remote_files.get(rel).copied().unwrap_or(0);
            if *size <= have {
                continue;
            }
            let Some(bytes) = tail_part(&root.join(dir).join(rel), have, *size) else { continue };
            let path = format!("/append?folder={}&path={}&from={have}&go=1", enc(key), enc(rel));
            match link.request_packed(peer, &path, &bytes).await {
                Ok(_) => {
                    round.files_out += 1;
                    round.bytes_out += bytes.len() as u64;
                }
                Err(e) => round.errors.push(e),
            }
        }
        // Different, and nothing could be done about it: leave it until it changes.
        if (round.files_in, round.files_out, round.errors.len()) == before {
            let (m, t) = (my_by.get(key).cloned().unwrap_or_default(), digest(remote_files));
            if m != t {
                memory(|mem| mem.nothing_to_do.insert((peer.to_string(), key.clone()), (m, t)));
            }
        }
    }
    round
}

/// This computer's conversation files of a project: (fingerprint, newest
/// change, bytes). A project with none has the fingerprint of nothing.
pub(crate) fn info(dirs: &HashMap<String, String>, key: &str) -> (String, u64, u64) {
    let (Some(dir), Some(root)) = (dirs.get(key), projects_root()) else { return (digest(&HashMap::new()), 0, 0) };
    let mut files = Vec::new();
    walk(&root.join(dir), &root.join(dir), &mut files);
    let changed = files.iter().map(|(_, _, m)| *m).max().unwrap_or(0);
    let bytes = files.iter().map(|(_, s, _)| *s).sum();
    let sizes: HashMap<String, u64> = files.into_iter().map(|(rel, size, _)| (rel, size)).collect();
    (digest(&sizes), changed, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(list: &[(&str, u64)]) -> HashMap<String, u64> {
        list.iter().map(|(n, s)| (n.to_string(), *s)).collect()
    }

    #[test]
    fn a_fingerprint_follows_names_and_sizes_only() {
        let a = files(&[("a.jsonl", 10), ("b/c.jsonl", 5)]);
        let b = files(&[("b/c.jsonl", 5), ("a.jsonl", 10)]);
        assert_eq!(digest(&a), digest(&b));
        assert_ne!(digest(&a), digest(&files(&[("a.jsonl", 11), ("b/c.jsonl", 5)])));
        assert_ne!(digest(&a), digest(&files(&[("a.jsonl", 10)])));
        assert_eq!(digest(&HashMap::new()).len(), 16);
    }

    #[test]
    fn only_projects_both_have_and_that_differ_are_looked_at() {
        let by = |list: &[(&str, &str)]| list.iter().map(|(k, d)| (k.to_string(), d.to_string())).collect::<BTreeMap<_, _>>();
        let mine = by(&[("same", "1"), ("grew", "2"), ("mine-only", "3")]);
        let theirs = by(&[("same", "1"), ("grew", "9"), ("theirs-only", "4")]);
        assert_eq!(differing(&mine, &theirs, None), vec!["grew".to_string()]);
        assert!(differing(&mine, &theirs, Some("same")).is_empty());
        assert_eq!(differing(&mine, &theirs, Some("grew")), vec!["grew".to_string()]);
    }

    #[test]
    fn an_unchanged_answer_is_one_byte() {
        let dirs = HashMap::new();
        let first = digest_answer(&dirs, false, "");
        let tag = serde_json::from_slice::<Value>(&first).unwrap()["etag"].as_str().unwrap().to_string();
        assert_eq!(digest_answer(&dirs, false, &tag), b"=".to_vec());
        assert_ne!(digest_answer(&dirs, false, "stale"), b"=".to_vec());
        // Turning manual mode on is a change worth telling.
        assert_ne!(digest_answer(&dirs, true, &tag), b"=".to_vec());
    }
}
