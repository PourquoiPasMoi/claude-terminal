//! The part of the memory that only its owner can read.
//!
//! What is personal, financial or a credential is kept like any other
//! knowledge, but sealed: one file per note, `vault/<random id>.enc`, whose
//! name, title and text are all inside the sealed part. These files are
//! synced, kept in `.history` and deleted like other notes; nothing that
//! travels or lies on a disk says what they hold.
//!
//! One file is: "CTV1", the id of the vault (8 bytes), a nonce (24 bytes),
//! and the note as JSON, sealed with XChaCha20-Poly1305. Everything before
//! the sealed part, and the file's own name, is bound to it, so a file that
//! was changed, renamed or put in place of another one does not open.
//!
//! The key is random and the same for the whole memory. `vault/vault.json`
//! holds it sealed in turn with a key made from the passphrase (Argon2id);
//! that it opens is also how a wrong passphrase is told from the right one.
//! Once opened, a computer keeps the key in the system's credential store.
//! Nobody can bring back a lost passphrase.
//!
//! A key file is never simply replaced: the old one is kept beside it, and
//! one from another computer only takes its place when the vault's own key
//! shows that it is genuine, or the user gives its passphrase. Each sealed
//! note counts its versions, so an old one cannot pass for the newest.

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chacha20poly1305::aead::{rand_core::RngCore, Aead, KeyInit, OsRng, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;
use zeroize::Zeroizing;

use crate::journal::now_ms;
use crate::{brief, deleted, journal, memops};

pub(crate) const FOLDER: &str = "vault/";
pub(crate) const KEYS: &str = "vault/vault.json";
const MAGIC: &[u8; 4] = b"CTV1";
const HEAD: usize = 4 + 8 + 24;
/// Sealed notes are padded to steps of this, so their length says little.
const STEP: usize = 512;
const SHORTEST: usize = 8;
/// The highest version seen of each sealed note. Not synced.
const SEEN: &str = ".vault-seen.json";
/// Key files that were replaced and are tried again when a passphrase fits
/// no other: each takes a moment.
const MAX_OLDER: usize = 8;
/// What RFC 9106 advises for a computer with little memory to spare.
#[cfg(not(test))]
const COST: (u32, u32, u32) = (64 * 1024, 3, 4);
#[cfg(test)]
const COST: (u32, u32, u32) = (64, 1, 1);

pub(crate) const LOCKED: &str = "The vault is locked on this computer. The user can unlock it in Claude Terminal's Brain view.";
pub(crate) const NONE: &str = "There is no vault yet. The user can make one in Claude Terminal's Brain view.";
const WARNING: &str = "The passphrase cannot be recovered. If it is lost and no computer has the vault unlocked, the protected notes are lost for good.";

type Key = Zeroizing<[u8; 32]>;

// ---- the key file --------------------------------------------------------------------------

#[derive(Clone, Serialize, Deserialize)]
struct Kdf {
    name: String,
    memory: u32,
    passes: u32,
    lanes: u32,
    salt: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct KeyFile {
    version: u32,
    /// Which vault: 8 random bytes, also at the start of each of its notes.
    id: String,
    kdf: Kdf,
    nonce: String,
    /// The vault's key, sealed with the one made from the passphrase.
    key: String,
    created: u64,
    /// When the passphrase was last changed.
    changed: u64,
    /// The key files this one took the place of.
    #[serde(default)]
    before: Vec<String>,
    /// Made with the vault's key over all the rest: only a computer that had
    /// the vault open can have written this file.
    #[serde(default)]
    check: String,
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    (text.len() % 2 == 0 && text.bytes().all(|b| b.is_ascii_hexdigit())).then(|| (0..text.len()).step_by(2).filter_map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok()).collect())
}

pub(crate) fn random<const N: usize>() -> [u8; N] {
    let mut out = [0; N];
    OsRng.fill_bytes(&mut out);
    out
}

fn seal(key: &Key, nonce: &[u8; 24], bound: &[u8], plain: &[u8]) -> Result<Vec<u8>, String> {
    XChaCha20Poly1305::new((&**key).into()).encrypt(XNonce::from_slice(nonce), Payload { msg: plain, aad: bound }).map_err(|_| "could not be sealed".to_string())
}

fn unseal(key: &Key, nonce: &[u8], bound: &[u8], sealed: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    (nonce.len() == 24).then(|| XChaCha20Poly1305::new((&**key).into()).decrypt(XNonce::from_slice(nonce), Payload { msg: sealed, aad: bound }).ok()).flatten().map(Zeroizing::new)
}

/// The key a passphrase makes. Limits keep a damaged file from asking for
/// all of the computer's memory.
fn derive(passphrase: &str, kdf: &Kdf) -> Result<Key, String> {
    let bad = || "vault.json is damaged".to_string();
    let salt = unhex(&kdf.salt).filter(|s| s.len() >= 16).ok_or_else(bad)?;
    if kdf.name != "argon2id" || kdf.memory > 1024 * 1024 || kdf.passes > 20 || kdf.lanes > 16 {
        return Err(bad());
    }
    let params = argon2::Params::new(kdf.memory, kdf.passes, kdf.lanes, Some(32)).map_err(|_| bad())?;
    let mut out = Key::default();
    argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params).hash_password_into(passphrase.as_bytes(), &salt, &mut *out).map_err(|_| bad())?;
    Ok(out)
}

impl KeyFile {
    fn read(path: &Path) -> Option<KeyFile> {
        serde_json::from_slice::<KeyFile>(&fs::read(path).ok()?).ok().filter(|k| k.version == 1 && k.id.len() == 16 && unhex(&k.id).is_some())
    }

    /// What the sealed key is bound to: everything else that matters here.
    fn bound(&self) -> Vec<u8> {
        let k = &self.kdf;
        format!("ct-vault-key|{}|{}|{}|{}|{}|{}|{}", self.version, self.id, k.name, k.memory, k.passes, k.lanes, k.salt).into_bytes()
    }

    /// What this file is known by.
    fn mark(&self) -> String {
        blake3::hash(format!("{}|{}|{}", self.id, self.nonce, self.key).as_bytes()).to_hex()[..16].to_string()
    }

    fn checked(&self, key: &Key) -> String {
        let all = [String::from_utf8_lossy(&self.bound()).as_ref(), &self.nonce, &self.key, &self.created.to_string(), &self.changed.to_string(), &self.before.join(",")].join("|");
        blake3::keyed_hash(&blake3::derive_key("Claude Terminal: check of vault.json", &**key), all.as_bytes()).to_hex().to_string()
    }

    /// Whether it was written by somebody who has the vault's key.
    fn genuine(&self, key: &Key) -> bool {
        !self.check.is_empty() && self.check == self.checked(key)
    }

    fn with(id: String, created: u64, before: Vec<String>, key: &Key, passphrase: &str) -> Result<KeyFile, String> {
        if passphrase.chars().count() < SHORTEST {
            return Err(format!("The passphrase needs at least {SHORTEST} characters."));
        }
        let kdf = Kdf { name: "argon2id".into(), memory: COST.0, passes: COST.1, lanes: COST.2, salt: hex(&random::<16>()) };
        let nonce = random::<24>();
        let mut file = KeyFile { version: 1, id, kdf, nonce: hex(&nonce), key: String::new(), created, changed: now_ms(), before, check: String::new() };
        file.key = hex(&seal(&derive(passphrase, &file.kdf)?, &nonce, &file.bound(), &**key)?);
        file.check = file.checked(key);
        Ok(file)
    }

    /// The vault's key, or None when the passphrase is wrong.
    fn open(&self, passphrase: &str) -> Result<Option<Key>, String> {
        let (Some(nonce), Some(sealed)) = (unhex(&self.nonce), unhex(&self.key)) else { return Err("vault.json is damaged".into()) };
        let plain = unseal(&derive(passphrase, &self.kdf)?, &nonce, &self.bound(), &sealed);
        Ok(plain.filter(|p| p.len() == 32).map(|p| {
            let mut key = Key::default();
            key.copy_from_slice(&p);
            key
        }))
    }

    fn write(&self, path: &Path) -> Result<(), String> {
        memops::write_whole(path, &serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?)
    }

    /// Write it in place of another one, which is kept beside it.
    fn install(&self, path: &Path) -> Result<(), String> {
        retire(path)?;
        self.write(path)
    }
}

/// Keep a key file under another name, which is not synced.
fn retire(path: &Path) -> Result<(), String> {
    let Ok(old) = fs::read(path) else { return Ok(()) };
    let mut at = now_ms();
    let name = |at: u64| PathBuf::from(format!("{}.{at}", path.display()));
    while name(at).exists() {
        at += 1;
    }
    memops::write_whole(&name(at), &old)
}

/// Keep a key file of another computer until it can be told whether it is genuine.
fn park(memory: &Path, file: &KeyFile) -> Result<(), String> {
    let path = memory.join(format!("{KEYS}.new-{}", file.mark()));
    if path.exists() { Ok(()) } else { file.write(&path) }
}

/// Key files that wait, and those that were replaced, newest first.
fn set_by(memory: &Path) -> (Vec<(PathBuf, KeyFile)>, Vec<KeyFile>) {
    let (mut waiting, mut older) = (Vec::new(), Vec::new());
    for path in fs::read_dir(memory.join(FOLDER)).into_iter().flatten().flatten().map(|e| e.path()) {
        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let Some((_, rest)) = name.split_once(".json.").filter(|_| name.starts_with("vault")) else { continue };
        let Some(file) = KeyFile::read(&path) else { continue };
        if rest.starts_with("new-") {
            waiting.push((path, file));
        } else {
            older.push(file);
        }
    }
    waiting.sort_by(|a, b| a.0.cmp(&b.0));
    older.sort_by(|a, b| b.changed.cmp(&a.changed));
    older.truncate(MAX_OLDER);
    (waiting, older)
}

/// The key files here: the one in use, others that open the same vault with
/// another passphrase, and those of vaults that were made on another
/// computer before the two met.
fn key_files(memory: &Path) -> Vec<KeyFile> {
    let others = fs::read_dir(memory.join(FOLDER)).into_iter().flatten().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("vault-") && n.ends_with(".json"));
    let mut names: Vec<String> = others.collect();
    names.sort();
    let main = KeyFile::read(&memory.join(KEYS));
    let past = main.as_ref().map(|m| m.before.clone()).unwrap_or_default();
    let others = names.iter().filter_map(|n| KeyFile::read(&memory.join(FOLDER).join(n))).filter(|k| !past.contains(&k.mark()));
    main.clone().into_iter().chain(others).collect()
}

/// Whether a path is one of the key files.
pub(crate) fn is_keys(rel: &str) -> bool {
    rel.strip_prefix(FOLDER).is_some_and(|n| n == "vault.json" || (n.starts_with("vault-") && n.ends_with(".json") && !n.contains('/')))
}

fn aside(memory: &Path, name: &str) -> PathBuf {
    memory.join(format!("{FOLDER}vault-{name}.json"))
}

/// Two genuine key files of one vault. The one that came after the other is
/// used. When the passphrase was changed on two computers at once neither
/// did: then both are kept, and either passphrase opens the vault. True when
/// something here changed.
fn join(memory: &Path, mine: &KeyFile, theirs: &KeyFile) -> Result<bool, String> {
    if mine.mark() == theirs.mark() || mine.before.contains(&theirs.mark()) {
        return Ok(false);
    }
    let main = memory.join(KEYS);
    if theirs.before.contains(&mine.mark()) {
        theirs.install(&main)?;
        drop_past(memory, theirs);
        return Ok(true);
    }
    let order = |k: &KeyFile| (k.changed, k.mark());
    let (first, second) = if order(mine) >= order(theirs) { (mine, theirs) } else { (theirs, mine) };
    let path = aside(memory, &format!("{}-{}", second.id, second.mark()));
    let new = !path.exists();
    if new {
        second.write(&path)?;
    }
    if first.mark() != mine.mark() {
        first.install(&main)?;
    }
    Ok(new || first.mark() != mine.mark())
}

/// Put away the second passphrases that `main` replaced.
fn drop_past(memory: &Path, main: &KeyFile) {
    for mark in &main.before {
        let path = aside(memory, &format!("{}-{mark}", main.id));
        if path.exists() && retire(&path).is_ok() {
            let _ = fs::remove_file(&path);
        }
    }
}

/// Take in a key file of another computer. The first one is taken as it is.
/// Later ones must be genuine, which only the vault's key can tell: what
/// cannot be told yet is kept aside until the user gives a passphrase that
/// opens it. The file of another vault lies beside the one in use, so that
/// its notes can be read once it was opened. True when something changed.
pub(crate) fn adopt(memory: &Path, bytes: &[u8]) -> Result<bool, String> {
    let theirs: KeyFile = serde_json::from_slice(bytes).map_err(|e| format!("vault.json: {e}"))?;
    if theirs.version != 1 || theirs.id.len() != 16 || unhex(&theirs.id).is_none() {
        return Err("vault.json is of a newer version of the app".into());
    }
    let main = memory.join(KEYS);
    let Some(mine) = KeyFile::read(&main) else {
        // What lies there cannot be read: the user's passphrase decides.
        return if main.exists() { park(memory, &theirs).map(|()| false) } else { theirs.write(&main).map(|()| true) };
    };
    let known = key_of(&theirs.id).filter(|k| theirs.genuine(k));
    if mine.id != theirs.id {
        let path = aside(memory, &theirs.id);
        return match KeyFile::read(&path) {
            None => theirs.write(&path).map(|()| true),
            Some(there) if there.mark() == theirs.mark() || there.before.contains(&theirs.mark()) => Ok(false),
            Some(there) if known.is_some() && theirs.before.contains(&there.mark()) => theirs.install(&path).map(|()| true),
            Some(_) => park(memory, &theirs).map(|()| false),
        };
    }
    if mine.mark() == theirs.mark() || mine.before.contains(&theirs.mark()) {
        return Ok(false);
    }
    if known.is_some() { join(memory, &mine, &theirs) } else { park(memory, &theirs).map(|()| false) }
}

// ---- the system's credential store -----------------------------------------------------------

/// Windows Credential Manager or the macOS Keychain.
#[cfg_attr(test, allow(dead_code))]
mod system {
    fn entry(id: &str) -> Option<keyring::Entry> {
        keyring::Entry::new("Claude Terminal vault", id).ok()
    }

    pub fn keep(id: &str, key: &[u8]) -> bool {
        entry(id).is_some_and(|e| match e.set_secret(key) {
            Ok(()) => true,
            Err(e) => {
                eprintln!("vault: the key could not be kept: {e}");
                false
            }
        })
    }

    pub fn find(id: &str) -> Option<Vec<u8>> {
        entry(id)?.get_secret().ok()
    }

    pub fn forget(id: &str) -> bool {
        entry(id).is_some_and(|e| matches!(e.delete_credential(), Ok(()) | Err(keyring::Error::NoEntry)))
    }
}

/// Tests never touch the real one.
#[cfg(test)]
mod pretend {
    use std::collections::HashMap;
    use std::sync::Mutex;
    static KEPT: Mutex<Option<HashMap<String, Vec<u8>>>> = Mutex::new(None);

    pub fn keep(id: &str, key: &[u8]) -> bool {
        KEPT.lock().unwrap().get_or_insert_default().insert(id.into(), key.into());
        true
    }
    pub fn find(id: &str) -> Option<Vec<u8>> {
        KEPT.lock().unwrap().get_or_insert_default().get(id).cloned()
    }
    pub fn forget(id: &str) -> bool {
        KEPT.lock().unwrap().get_or_insert_default().remove(id);
        true
    }
}

#[cfg(test)]
use pretend as store;
#[cfg(not(test))]
use system as store;

/// The keys known since the app started, by vault. None: looked for in the
/// credential store and not found there.
static OPEN: Mutex<Option<HashMap<String, Option<Key>>>> = Mutex::new(None);

fn key_of(id: &str) -> Option<Key> {
    let mut open = OPEN.lock().unwrap_or_else(|e| e.into_inner());
    let known = open.get_or_insert_default().entry(id.to_string()).or_insert_with(|| {
        let bytes = Zeroizing::new(store::find(id)?);
        (bytes.len() == 32).then(|| {
            let mut key = Key::default();
            key.copy_from_slice(&bytes);
            key
        })
    });
    known.clone()
}

fn set_key(id: &str, key: Option<Key>) {
    OPEN.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_default().insert(id.to_string(), key);
}

// ---- notes -----------------------------------------------------------------------------------

/// A protected note, opened.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Secret {
    /// What it is called among the notes, such as "projects/x.md".
    pub path: String,
    pub title: String,
    pub text: String,
    /// It holds the protected lines of the ordinary note of that name.
    pub companion: bool,
    /// Goes up with every change.
    #[serde(default)]
    pub revision: u64,
}

impl Secret {
    /// Whether both say the same, whichever version they are.
    pub(crate) fn says(&self, other: &Secret) -> bool {
        (&self.path, &self.title, &self.text, self.companion) == (&other.path, &other.title, &other.text, other.companion)
    }
}

static SEEING: Mutex<()> = Mutex::new(());

fn seen(memory: &Path) -> BTreeMap<String, u64> {
    fs::read(memory.join(SEEN)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// A vault whose key is known.
pub(crate) struct Vault {
    memory: PathBuf,
    id: String,
    key: Key,
    /// Keys of other vaults that were opened too: only for reading.
    others: Vec<(String, Key)>,
}

/// Whether a path is that of a sealed note.
pub(crate) fn sealed(rel: &str) -> bool {
    rel.strip_prefix(FOLDER).and_then(|n| n.strip_suffix(".enc")).is_some_and(|s| s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}

/// Whether a path lies in the vault's folder, however it is written.
pub(crate) fn inside(rel: &str) -> bool {
    crate::brain::own_file(rel) == Some(crate::brain::Own::Vault)
}

/// The sealed notes here: path and time.
pub(crate) fn files(memory: &Path) -> Vec<(String, u64)> {
    crate::brain::notes(memory).into_iter().filter(|(n, ..)| sealed(n)).map(|(n, _, m)| (n, m)).collect()
}

/// What a note may be called in the vault.
fn logical(path: &str) -> Result<String, String> {
    let path = path.trim().trim_start_matches(['/', '\\']).replace('\\', "/");
    let part = |p: &str| !p.is_empty() && p.len() <= 80 && !p.starts_with('.') && !p.contains("..") && p.chars().all(|c| c.is_alphanumeric() || "-_. ".contains(c));
    if !path.ends_with(".md") || crate::brain::reserved(&path) || path.split('/').count() > 4 || !path.split('/').all(|p| part(p) && crate::brain::plain_part(p)) {
        return Err(format!("Not a name for a protected note: {path}. Use one such as personal/finances.md or projects/x.md."));
    }
    Ok(path)
}

/// The line in an ordinary note that says there is more in the vault.
pub(crate) fn pointer(note: &str) -> String {
    format!("- Protected details: see the vault note for this one (vault_read \"{note}\").")
}

/// Make sure an ordinary note points to what the vault holds of it.
pub(crate) fn point(memory: &Path, note: &str) -> Result<(), String> {
    if crate::brain::reserved(note) || crate::brain::note_path(memory, note).is_none() {
        return Ok(());
    }
    let line = pointer(note);
    match memops::read(&memory.join(note)) {
        Some(text) if !text.lines().any(|l| l.trim() == line) => memops::save_note(memory, note, &memops::appended(&text, None, &line)),
        _ => Ok(()),
    }
}

/// The vault of a memory, when its key is known on this computer.
pub(crate) fn open(memory: &Path) -> Option<Vault> {
    let main = KeyFile::read(&memory.join(KEYS))?;
    let key = key_of(&main.id)?;
    let others = key_files(memory).into_iter().filter(|k| k.id != main.id).filter_map(|k| Some((k.id.clone(), key_of(&k.id)?))).collect();
    Some(Vault { memory: memory.to_path_buf(), id: main.id, key, others })
}

/// Why there is no open vault.
pub(crate) fn closed(memory: &Path) -> String {
    if memory.join(KEYS).is_file() { LOCKED } else { NONE }.to_string()
}

impl Vault {
    /// For the marks of erased versions, which only the vault can check.
    pub(crate) fn marks_key(&self) -> [u8; 32] {
        blake3::derive_key("Claude Terminal: marks of an erased note, by the vault", &*self.key)
    }

    /// Whether this is an older version of a note than one seen here.
    pub(crate) fn outdated(&self, rel: &str, bytes: &[u8]) -> bool {
        self.unseal(rel, bytes).is_ok_and(|n| n.revision < seen(&self.memory).get(rel).copied().unwrap_or(0))
    }

    /// Remember which version of a note is here.
    pub(crate) fn saw(&self, rel: &str) {
        let Ok(note) = self.read(rel) else { return };
        let _one = SEEING.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = seen(&self.memory);
        if all.get(rel).copied().unwrap_or(0) < note.revision {
            all.insert(rel.to_string(), note.revision);
            if let Err(e) = serde_json::to_vec(&all).map_err(|e| e.to_string()).and_then(|b| memops::write_whole(&self.memory.join(SEEN), &b)) {
                eprintln!("{SEEN}: {e}");
            }
        }
    }

    fn bound(id: &[u8], rel: &str) -> Vec<u8> {
        [MAGIC.as_slice(), id, rel.as_bytes()].concat()
    }

    pub(crate) fn seal(&self, rel: &str, note: &Secret) -> Result<Vec<u8>, String> {
        let id = unhex(&self.id).ok_or("vault.json is damaged")?;
        let mut plain = Zeroizing::new(serde_json::to_vec(note).map_err(|e| e.to_string())?);
        let padded = (plain.len() / STEP + 1) * STEP;
        // In one go: a buffer that grows leaves its old copy behind.
        let mut whole = Zeroizing::new(Vec::with_capacity(padded));
        whole.append(&mut plain);
        whole.resize(padded, b' ');
        let nonce = random::<24>();
        let sealed = seal(&self.key, &nonce, &Self::bound(&id, rel), &whole)?;
        Ok([MAGIC.as_slice(), &id, &nonce, &sealed].concat())
    }

    /// Open the bytes of the sealed note `rel`.
    pub(crate) fn unseal(&self, rel: &str, bytes: &[u8]) -> Result<Secret, String> {
        let damaged = || format!("{rel} is damaged, or is not the file it says it is");
        if bytes.len() <= HEAD || &bytes[..4] != MAGIC {
            return Err(damaged());
        }
        let id = hex(&bytes[4..12]);
        let key = if id == self.id { Some(&self.key) } else { self.others.iter().find(|(o, _)| *o == id).map(|(_, k)| k) };
        let key = key.ok_or_else(|| format!("{rel} belongs to another vault: unlock with the passphrase of that one too"))?;
        let plain = unseal(key, &bytes[12..HEAD], &Self::bound(&bytes[4..12], rel), &bytes[HEAD..]).ok_or_else(damaged)?;
        serde_json::from_slice(&plain).map_err(|_| damaged())
    }

    pub(crate) fn read(&self, rel: &str) -> Result<Secret, String> {
        self.unseal(rel, &fs::read(self.memory.join(rel)).map_err(|e| format!("{rel}: {e}"))?)
    }

    /// Every note that opens: its file, its time and what it holds.
    pub(crate) fn list(&self) -> Vec<(String, u64, Secret)> {
        let mut out: Vec<(String, u64, Secret)> = files(&self.memory)
            .into_iter()
            .filter_map(|(rel, modified)| match self.read(&rel) {
                Ok(note) => Some((rel, modified, note)),
                Err(e) => {
                    eprintln!("vault: {e}");
                    None
                }
            })
            .collect();
        out.sort_by(|a, b| a.2.path.cmp(&b.2.path).then_with(|| a.0.cmp(&b.0)));
        out
    }

    pub(crate) fn find(&self, path: &str) -> Option<(String, Secret)> {
        self.list().into_iter().find(|(_, _, n)| n.path.eq_ignore_ascii_case(path)).map(|(rel, _, n)| (rel, n))
    }

    /// Write one note and make sure that it can be read again.
    fn put(&self, rel: &str, note: &Secret) -> Result<(), String> {
        let last = self.read(rel).map(|n| n.revision).unwrap_or(0).max(seen(&self.memory).get(rel).copied().unwrap_or(0));
        let note = &Secret { revision: last.saturating_add(1), ..note.clone() };
        let bytes = self.seal(rel, note)?;
        memops::keep_old(&self.memory, rel)?;
        memops::write_whole(&self.memory.join(rel), &bytes)?;
        if self.read(rel)? != *note {
            return Err(format!("{rel} was not written as it should be"));
        }
        self.saw(rel);
        Ok(())
    }

    /// Take in a version of an ordinary note that is not kept in plain any
    /// more: with what is here already under its name, no line is lost.
    pub(crate) fn take_in(&self, path: &str, text: &str) -> Result<(), String> {
        let path = logical(path)?;
        match self.find(&path) {
            Some((_, n)) if crate::merge::holds(&n.text, text) => Ok(()),
            Some((rel, n)) => self.put(&rel, &Secret { text: crate::merge::both(&n.text, text), ..n }),
            None => self.put(&format!("{FOLDER}{}.enc", hex(&random::<16>())), &Secret { title: crate::braingraph::title_of(&path, text), path, text: text.to_string(), companion: false, revision: 0 }),
        }
    }

    /// Keep a text under a name, in place of what that name held. Gives its file.
    pub(crate) fn save(&self, path: &str, text: &str) -> Result<String, String> {
        let (path, text) = (logical(path)?, text.replace("\r\n", "\n"));
        let (rel, path) = self.find(&path).map(|(rel, n)| (rel, n.path)).unwrap_or_else(|| (format!("{FOLDER}{}.enc", hex(&random::<16>())), path));
        let companion = self.memory.join(&path).is_file();
        self.put(&rel, &Secret { title: crate::braingraph::title_of(&path, &text), path, text, companion, revision: 0 })?;
        Ok(rel)
    }

    /// Add lines to the note of that name, those it does not have yet.
    pub(crate) fn add(&self, path: &str, section: Option<&str>, text: &str) -> Result<String, String> {
        let path = logical(path)?;
        let old = self.find(&path).map(|(_, n)| n.text);
        let known: std::collections::HashSet<&str> = old.as_deref().unwrap_or("").lines().map(str::trim).collect();
        let fresh: Vec<&str> = text.lines().filter(|l| l.trim().is_empty() || !known.contains(l.trim())).collect();
        let fresh = fresh.join("\n");
        if let (Some((rel, _)), true) = (self.find(&path), fresh.trim().is_empty()) {
            return Ok(rel);
        }
        let name = path.rsplit('/').next().unwrap_or(&path).trim_end_matches(".md").replace('-', " ");
        self.save(&path, &memops::appended(&old.unwrap_or_else(|| format!("# {name}: protected details\n")), section, fresh.trim_matches('\n')))
    }
}

/// Bring the vault in order after another computer's part came in: notes of
/// a vault that is no longer used are sealed anew with the key in use, and
/// two notes of one name become one. Gives the files that are to be deleted,
/// each with the one it is part of now.
pub(crate) fn tidy(memory: &Path) -> Vec<(String, String)> {
    let Some(vault) = open(memory) else { return Vec::new() };
    for (rel, _) in files(memory) {
        let old = fs::read(memory.join(&rel)).ok().filter(|b| b.len() > HEAD && hex(&b[4..12]) != vault.id);
        if let Some(note) = old.and_then(|b| vault.unseal(&rel, &b).ok()) {
            if let Err(e) = vault.put(&rel, &note) {
                eprintln!("vault: {e}");
            }
        }
    }
    // An older version that came in while the vault was closed: the newest
    // one seen here comes back, and the other one is kept as an old version.
    let seen = seen(memory);
    for (rel, _) in files(memory) {
        let Some(now) = vault.read(&rel).ok().filter(|n| n.revision < seen.get(&rel).copied().unwrap_or(0)) else {
            vault.saw(&rel);
            continue;
        };
        let old = memops::versions(memory, &rel).into_iter().filter_map(|p| fs::read(p).ok()).filter_map(|b| vault.unseal(&rel, &b).ok()).max_by_key(|n| n.revision);
        if let Some(Err(e)) = old.filter(|o| o.revision > now.revision).map(|o| vault.put(&rel, &o)) {
            eprintln!("vault: {e}");
        }
    }
    let (mut kept, mut gone) = (HashMap::<String, String>::new(), Vec::new());
    // By file name within one path: every computer keeps the same one.
    for (rel, _, note) in vault.list() {
        match kept.get(&note.path.to_lowercase()) {
            None => {
                kept.insert(note.path.to_lowercase(), rel);
            }
            Some(first) => {
                let Ok(mut whole) = vault.read(first) else { continue };
                whole.text = crate::merge::both(&whole.text, &note.text);
                if vault.put(first, &whole).is_ok() {
                    gone.push((rel, first.clone()));
                }
            }
        }
    }
    gone
}

// ---- protecting and releasing notes --------------------------------------------------------------

/// What a description in the index keeps when its private parts are taken out.
fn plainer(about: &str) -> String {
    let rest: Vec<&str> = about.split("; ").filter(|p| memops::private(p).is_none()).collect();
    if rest.is_empty() || rest.len() == about.split("; ").count() { "its details are protected in the vault".into() } else { rest.join("; ") }
}

/// Move a note, or some of its lines (counted from 1), into the vault.
/// Nothing is taken out of the plain note before the vault has it. `tell`
/// keeps the event that makes the other computers erase their old copies.
/// Gives the file of the protected note.
pub(crate) fn protect(memory: &Path, computer: &str, id: &str, lines: Option<&[usize]>, tell: &mut dyn FnMut(Value)) -> Result<String, String> {
    let vault = open(memory).ok_or_else(|| closed(memory))?;
    let path = crate::brain::note_path(memory, id).filter(|_| id.ends_with(".md") && (id == memops::INDEX || !crate::brain::reserved(id))).ok_or("Not a note of the memory.")?;
    let note = crate::brain::note_id(memory, &path);
    let text = memops::read(&path).ok_or_else(|| format!("There is no note {note}."))?;
    let Some(lines) = lines else {
        if !deleted::deletable(&note) {
            return Err(format!("{note} belongs to the memory itself: only lines of it can be protected."));
        }
        // What the vault holds of it already stays.
        let whole = match vault.find(&note) {
            Some((_, old)) => crate::merge::both(&text, &old.text),
            None => text,
        };
        let whole = whole.lines().filter(|l| l.trim() != pointer(&note)).collect::<Vec<_>>().join("\n");
        let rel = vault.save(&note, &whole)?;
        deleted::purge(memory, computer, &note, true, &mut *tell)?;
        // It stands alone now.
        vault.save(&note, &whole)?;
        return Ok(rel);
    };
    let all: Vec<&str> = text.lines().collect();
    let chosen: Vec<usize> = lines.iter().filter_map(|n| n.checked_sub(1)).filter(|n| all.get(*n).is_some_and(|l| !l.trim().is_empty())).collect();
    if chosen.is_empty() {
        return Err("The note has no such lines.".into());
    }
    if note == memops::INDEX {
        return protect_listed(memory, &vault, computer, &all, &chosen, tell);
    }
    // Under the headings they stood in.
    let mut rel = String::new();
    for n in &chosen {
        let heading = all[..*n].iter().rev().find(|l| l.starts_with("## ") || l.starts_with("### ")).map(|l| l.trim_start_matches('#').trim());
        rel = vault.add(&note, heading, all[*n])?;
    }
    let mut left: Vec<&str> = all.iter().enumerate().filter(|(i, _)| !chosen.contains(i)).map(|(_, l)| *l).collect();
    let line = pointer(&note);
    if !left.iter().any(|l| l.trim() == line) {
        // Where the first of them was.
        left.insert(chosen.iter().min().copied().unwrap_or(0).min(left.len()), &line);
    }
    deleted::scrub(memory, computer, &note, Some(&(left.join("\n") + "\n")), tell)?;
    Ok(rel)
}

/// Lines of the index: what they say goes to the vault note of the note
/// they are about, and a plainer description stays.
fn protect_listed(memory: &Path, vault: &Vault, computer: &str, all: &[&str], chosen: &[usize], tell: &mut dyn FnMut(Value)) -> Result<String, String> {
    let listed: Vec<(usize, &str, &str)> = chosen.iter().filter_map(|n| memops::entry(all[*n]).map(|(p, d)| (*n, p, d))).collect();
    if listed.len() < chosen.len() {
        return Err("Only lines of the index that describe a note can be protected.".into());
    }
    let mut out: Vec<String> = all.iter().map(|l| l.to_string()).collect();
    let mut rel = String::new();
    for (n, path, about) in &listed {
        rel = vault.add(path, None, &format!("- {about}"))?;
        out[*n] = all[*n].replace(about, &plainer(about));
    }
    memops::write_plain(memory, memops::INDEX, &(out.join("\n") + "\n"))?;
    for (_, path, _) in &listed {
        deleted::scrub(memory, computer, path, None, tell)?;
        point(memory, path)?;
    }
    Ok(rel)
}

/// Make a protected note an ordinary one again. Gives the note's name.
pub(crate) fn unprotect(memory: &Path, computer: &str, rel: &str, tell: &mut dyn FnMut(Value)) -> Result<String, String> {
    let vault = open(memory).ok_or_else(|| closed(memory))?;
    if !sealed(rel) {
        return Err("Not a protected note.".into());
    }
    let secret = vault.read(rel)?;
    let path = crate::brain::note_path(memory, &secret.path).filter(|_| !crate::brain::reserved(&secret.path)).ok_or("Not a note of the memory.")?;
    match memops::read(&path) {
        Some(plain) => {
            let plain: Vec<&str> = plain.lines().filter(|l| l.trim() != pointer(&secret.path)).collect();
            let body: Vec<&str> = secret.text.lines().filter(|l| !l.starts_with("# ")).collect();
            memops::save_note(memory, &secret.path, &crate::merge::both(&(plain.join("\n") + "\n"), &body.join("\n")))?;
        }
        None => {
            memops::save_note(memory, &secret.path, &secret.text)?;
            memops::index(memory, &secret.path, &secret.title)?;
        }
    }
    tell(deleted::delete(memory, computer, rel, "unprotect")?);
    Ok(secret.path)
}

// ---- commands ----------------------------------------------------------------------------------

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    exists: bool,
    unlocked: bool,
    notes: usize,
    /// Notes of a vault made on another computer, whose passphrase is needed too.
    unreadable: usize,
    /// The key is in the system's credential store: it opens by itself.
    remembered: bool,
    /// How many passphrases open it: two, after it was changed on two
    /// computers at once.
    passphrases: usize,
    /// Key files of another computer that wait for their passphrase.
    pending: usize,
    /// To be shown where the passphrase is chosen.
    warning: String,
}

const TWO: &str = " The passphrase was changed on two computers at once: both open the vault until you choose a new one.";

pub(crate) fn status(memory: &Path) -> Status {
    let open = open(memory);
    let files = files(memory);
    let unreadable = open.as_ref().map(|v| files.iter().filter(|(rel, _)| v.read(rel).is_err()).count()).unwrap_or(0);
    let keys = key_files(memory);
    let passphrases = keys.iter().filter(|k| k.id == keys[0].id).count();
    let warning = format!("{WARNING}{}", if passphrases > 1 { TWO } else { "" });
    Status { exists: memory.join(KEYS).is_file(), unlocked: open.is_some(), notes: files.len(), unreadable, remembered: open.is_some_and(|v| store::find(&v.id).is_some()), passphrases, pending: set_by(memory).0.len(), warning }
}

fn create(memory: &Path, passphrase: &str) -> Result<(), String> {
    if memory.join(KEYS).exists() {
        return Err("There is a vault already: unlock it with its passphrase.".into());
    }
    let (id, key) = (hex(&random::<8>()), Zeroizing::new(random::<32>()));
    KeyFile::with(id.clone(), now_ms(), Vec::new(), &key, passphrase)?.write(&memory.join(KEYS))?;
    store::keep(&id, &*key);
    set_key(&id, Some(key));
    Ok(())
}

/// Whether a key opens a sealed note that is here.
fn opens_notes(memory: &Path, id: &str, key: &Key) -> bool {
    let vault = Vault { memory: memory.to_path_buf(), id: id.to_string(), key: key.clone(), others: Vec::new() };
    files(memory).iter().any(|(rel, _)| vault.read(rel).is_ok())
}

/// Open every vault here that this passphrase fits.
fn unlock(memory: &Path, passphrase: &str) -> Result<(), String> {
    let main = memory.join(KEYS);
    let (files, (waiting, older)) = (key_files(memory), set_by(memory));
    if files.is_empty() && waiting.is_empty() && older.is_empty() {
        return Err(if main.exists() { "vault.json cannot be read.".into() } else { NONE.to_string() });
    }
    let (mut any, mut outdated) = (false, false);
    let mut keep = |id: &str, key: Key| {
        store::keep(id, &*key);
        set_key(id, Some(key));
        any = true;
    };
    for file in files {
        // One that is damaged does not stand in the way of the others.
        if let Some(key) = file.open(passphrase).unwrap_or(None) {
            if KeyFile::read(&main).is_some_and(|m| m.mark() == file.mark()) && !file.genuine(&key) {
                KeyFile { check: file.checked(&key), ..file.clone() }.write(&main)?;
            }
            keep(&file.id, key);
        }
    }
    // Then those that wait, and those that were replaced.
    for (file, new) in waiting.iter().map(|(_, f)| (f, true)).chain(older.iter().map(|f| (f, false))) {
        let Some(key) = file.open(passphrase).unwrap_or(None) else { continue };
        let file = KeyFile { check: file.checked(&key), ..file.clone() };
        match KeyFile::read(&main) {
            Some(mine) if mine.id == file.id && (mine.genuine(&key) || key_of(&mine.id).is_some_and(|k| *k == *key)) => {
                if !new || mine.before.contains(&file.mark()) {
                    // It did open the vault, until the passphrase was changed.
                    outdated = true;
                    continue;
                }
                join(memory, &mine, &file)?;
            }
            // The one in use does not go with the notes that are here: this one does.
            Some(mine) if mine.id == file.id => {
                if !opens_notes(memory, &file.id, &key) {
                    continue;
                }
                file.install(&main)?;
            }
            // Of another vault: it lies beside the one in use already.
            Some(_) => continue,
            None => file.install(&main)?,
        }
        keep(&file.id, key);
    }
    // What another computer sent can be told from a false one now.
    for (path, file) in waiting {
        if let (Some(mine), Some(key)) = (KeyFile::read(&main).filter(|m| m.id == file.id), key_of(&file.id)) {
            if file.genuine(&key) {
                join(memory, &mine, &file)?;
            }
            let _ = fs::remove_file(path);
        }
    }
    // Of two vaults the older one is used on both computers, once it is open here.
    if let Some(mine) = KeyFile::read(&main) {
        let first = key_files(memory).into_iter().filter(|k| k.id != mine.id && key_of(&k.id).is_some()).min_by(|a, b| (a.created, &a.id).cmp(&(b.created, &b.id)));
        if let Some(first) = first.filter(|k| (k.created, &k.id) < (mine.created, &mine.id)) {
            mine.write(&aside(memory, &mine.id))?;
            first.install(&main)?;
        }
    }
    match (any, outdated) {
        (true, _) => Ok(()),
        (false, true) => Err("That passphrase was changed since: use the new one.".into()),
        _ => Err("That is not the passphrase.".into()),
    }
}

fn lock(memory: &Path) -> Result<(), String> {
    let mut well = true;
    for file in key_files(memory) {
        set_key(&file.id, None);
        well &= store::forget(&file.id);
    }
    if well { Ok(()) } else { Err("The vault is locked, but its key could not be taken out of the system's credential store.".into()) }
}

/// The notes stay as they are: only the key they share is sealed anew.
fn change(memory: &Path, old: &str, new: &str) -> Result<(), String> {
    let file = KeyFile::read(&memory.join(KEYS)).ok_or_else(|| closed(memory))?;
    // Any passphrase that opens it will do; the new one replaces them all.
    let all: Vec<KeyFile> = key_files(memory).into_iter().filter(|k| k.id == file.id).collect();
    let key = all.iter().find_map(|k| k.open(old).unwrap_or(None)).ok_or("That is not the passphrase.")?;
    let mut before: Vec<String> = all.iter().flat_map(|k| k.before.iter().cloned().chain([k.mark()])).collect();
    before.sort();
    before.dedup();
    let next = KeyFile::with(file.id.clone(), file.created, before, &key, new)?;
    next.install(&memory.join(KEYS))?;
    drop_past(memory, &next);
    set_key(&file.id, Some(key));
    Ok(())
}

/// Whether there is a vault, whether it is open here, and how many notes it has.
#[tauri::command(async)]
pub fn vault_status(app: AppHandle) -> Status {
    status(&crate::brain::dir(&app))
}

/// Make the vault. Its passphrase cannot be recovered.
#[tauri::command(async)]
pub fn vault_create(app: AppHandle, passphrase: String) -> Result<Status, String> {
    let (memory, passphrase) = (crate::brain::dir(&app), Zeroizing::new(passphrase));
    create(&memory, &passphrase)?;
    Ok(status(&memory))
}

/// Open the vault on this computer, from now on also after a restart.
#[tauri::command(async)]
pub fn vault_unlock(app: AppHandle, passphrase: String) -> Result<Status, String> {
    let (memory, passphrase) = (crate::brain::dir(&app), Zeroizing::new(passphrase));
    unlock(&memory, &passphrase)?;
    // What another computer erased can be told from what only this one knows now.
    deleted::follow(&app, &memory);
    put_in_order(&app, &memory);
    brief::keep(&memory);
    Ok(status(&memory))
}

/// Close the vault on this computer and forget its key.
#[tauri::command(async)]
pub fn vault_lock(app: AppHandle) -> Result<Status, String> {
    let memory = crate::brain::dir(&app);
    lock(&memory)?;
    Ok(status(&memory))
}

/// Choose another passphrase. Computers where the vault is open stay so.
#[tauri::command(async)]
pub fn vault_change_passphrase(app: AppHandle, old: String, new: String) -> Result<Status, String> {
    let (memory, old, new) = (crate::brain::dir(&app), Zeroizing::new(old), Zeroizing::new(new));
    change(&memory, &old, &new)?;
    Ok(status(&memory))
}

/// `tidy`, telling the other computers about the files that go.
pub(crate) fn put_in_order(app: &AppHandle, memory: &Path) {
    for (rel, into) in tidy(memory) {
        let computer = crate::netsync::paired(app).0;
        match deleted::merged(memory, &computer, &rel, &into) {
            Ok(event) => journal::record(app, memory, &computer, event),
            Err(e) => eprintln!("vault: {e}"),
        }
    }
}

/// What the journal keeps of a change to a protected note: that there was one.
pub(crate) fn changed(rel: &str, op: &str) -> Value {
    json!({ "note": rel, "op": op, "added": "", "learned": "", "why": "", "kind": "protected", "protected": true })
}

fn record(app: &AppHandle, memory: &Path, event: Value) {
    let computer = crate::netsync::paired(app).0;
    journal::record(app, memory, &computer, event);
}

fn event(app: &AppHandle, changes: Value) -> Value {
    json!({ "time": now_ms(), "kind": "write", "computer": crate::netsync::paired(app).0, "project": "", "cwd": "", "session": "", "protected": true, "changes": changes })
}

/// Move a note, or some of its lines, into the vault and erase every plain
/// copy of them. `hash` is what the scan gave: lines are only taken from
/// the text that was scanned. Gives the id of the protected note.
#[tauri::command(async)]
pub fn vault_protect(app: AppHandle, id: String, lines: Option<Vec<usize>>, hash: Option<String>) -> Result<String, String> {
    let memory = crate::brain::dir(&app);
    if hash.is_some_and(|h| crate::privacy::hash_of(&memory, &id) != Some(h)) {
        return Err("The note changed since it was scanned: scan again.".into());
    }
    let computer = crate::netsync::paired(&app).0;
    let rel = protect(&memory, &computer, &id, lines.as_deref(), &mut |e| journal::record(&app, &memory, &computer, e))?;
    record(&app, &memory, event(&app, json!([changed(&rel, "protect")])));
    brief::keep(&memory);
    Ok(rel)
}

/// Make a protected note an ordinary one again. Gives the note's id.
#[tauri::command(async)]
pub fn vault_unprotect(app: AppHandle, id: String) -> Result<String, String> {
    let memory = crate::brain::dir(&app);
    let computer = crate::netsync::paired(&app).0;
    let note = unprotect(&memory, &computer, &id, &mut |e| journal::record(&app, &memory, &computer, e))?;
    brief::keep(&memory);
    Ok(note)
}

#[cfg(test)]
pub(crate) fn for_test(memory: &Path) -> Vault {
    create(memory, "correct horse battery").unwrap();
    open(memory).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);
    impl Folder {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ct-vault-{name}-{}", hex(&random::<4>())));
            fs::create_dir_all(dir.join("projects")).unwrap();
            fs::write(dir.join("INDEX.md"), "# Index\n\n## Projects\n- [x](projects/x.md) — an app; the password is hunter22\n").unwrap();
            Folder(dir)
        }
        /// Whether any file of the folder, hidden ones too, has these words.
        fn anywhere(&self, words: &str) -> Vec<String> {
            fn walk(dir: &Path, words: &str, out: &mut Vec<String>) {
                for e in fs::read_dir(dir).unwrap().flatten() {
                    if e.path().is_dir() {
                        walk(&e.path(), words, out);
                    } else if String::from_utf8_lossy(&fs::read(e.path()).unwrap()).contains(words) || e.file_name().to_string_lossy().contains(words) {
                        out.push(e.path().to_string_lossy().into_owned());
                    }
                }
            }
            let mut out = Vec::new();
            walk(&self.0, words, &mut out);
            out
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_note_comes_back_as_it_was_and_shows_nothing_on_disk() {
        let f = Folder::new("round");
        let v = for_test(&f.0);
        let rel = v.save("personal/finances.md", "# Money matters\n\n- balance 1234.56\n").unwrap();
        assert!(sealed(&rel) && !rel.contains("finances"));
        let n = v.read(&rel).unwrap();
        assert_eq!((n.path.as_str(), n.title.as_str(), n.companion), ("personal/finances.md", "Money matters", false));
        for words in ["1234.56", "Money matters", "finances"] {
            assert!(f.anywhere(words).is_empty(), "{words}");
        }
        // The same text is never sealed the same way, and its old version stays sealed.
        let one = fs::read(f.0.join(&rel)).unwrap();
        assert_eq!(v.save("Personal/Finances.md", "# Money matters\n\n- balance 1234.56\n").unwrap(), rel);
        assert_ne!(one, fs::read(f.0.join(&rel)).unwrap());
        assert_eq!((one.len() - HEAD - 16) % STEP, 0);
        assert!(f.anywhere("1234.56").is_empty() && f.0.join(".history").join(&rel).is_dir());
        assert!(v.save("../x.md", "x").is_err() && v.save("INDEX.md", "x").is_err() && v.save("vault/x.md", "x").is_err());
    }

    #[test]
    fn only_the_right_passphrase_opens_it() {
        let f = Folder::new("pass");
        assert!(create(&f.0, "short").unwrap_err().contains("at least"));
        assert_eq!(status(&f.0).exists, false);
        let rel = for_test(&f.0).save("personal/a.md", "secret").unwrap();
        assert!(create(&f.0, "another passphrase").is_err());
        lock(&f.0).unwrap();
        let s = status(&f.0);
        assert_eq!((s.exists, s.unlocked, s.notes, s.remembered), (true, false, 1, false));
        assert!(open(&f.0).is_none() && closed(&f.0) == LOCKED);
        assert!(unlock(&f.0, "correct horse").unwrap_err().contains("not the passphrase"));
        assert!(open(&f.0).is_none());
        unlock(&f.0, "correct horse battery").unwrap();
        assert_eq!(open(&f.0).unwrap().read(&rel).unwrap().text, "secret");
        // After a restart the key comes from the credential store.
        let id = KeyFile::read(&f.0.join(KEYS)).unwrap().id;
        OPEN.lock().unwrap().as_mut().unwrap().remove(&id);
        assert!(open(&f.0).is_some());
        // Another passphrase: the notes are not touched, the old one is of no use.
        let bytes = fs::read(f.0.join(&rel)).unwrap();
        assert!(change(&f.0, "wrong one", "a new passphrase").is_err());
        change(&f.0, "correct horse battery", "a new passphrase").unwrap();
        lock(&f.0).unwrap();
        assert!(unlock(&f.0, "correct horse battery").is_err());
        unlock(&f.0, "a new passphrase").unwrap();
        assert!(open(&f.0).unwrap().read(&rel).is_ok() && bytes == fs::read(f.0.join(&rel)).unwrap());
    }

    #[test]
    fn a_file_that_was_changed_or_renamed_does_not_open() {
        let f = Folder::new("tamper");
        let v = for_test(&f.0);
        let rel = v.save("personal/a.md", "secret").unwrap();
        let other = v.save("personal/b.md", "another").unwrap();
        let bytes = fs::read(f.0.join(&rel)).unwrap();
        // One bit anywhere: mark, vault, nonce, text, tag.
        for at in [0, 5, 20, HEAD + 3, bytes.len() - 1] {
            let mut bad = bytes.clone();
            bad[at] ^= 1;
            assert!(v.unseal(&rel, &bad).is_err(), "{at}");
        }
        assert!(v.unseal(&rel, &bytes[..bytes.len() - 1]).is_err() && v.unseal(&rel, b"").is_err());
        // In the place of another note.
        assert!(v.unseal(&other, &bytes).unwrap_err().contains("not the file it says it is"));
        fs::write(f.0.join(&other), &bytes).unwrap();
        assert_eq!(v.list().len(), 1);
        // A key file with other costs, or another id, does not open either.
        let file = KeyFile::read(&f.0.join(KEYS)).unwrap();
        for bad in [KeyFile { id: "00".repeat(8), ..file.clone() }, KeyFile { kdf: Kdf { passes: 2, ..file.kdf.clone() }, ..file.clone() }] {
            assert!(bad.open("correct horse battery").unwrap().is_none());
        }
        assert!(KeyFile { kdf: Kdf { memory: u32::MAX, ..file.kdf.clone() }, ..file.clone() }.open("correct horse battery").is_err());
        assert!(file.open("correct horse battery").unwrap().is_some());
    }

    #[test]
    fn protecting_a_note_leaves_no_plain_copy() {
        let f = Folder::new("whole");
        let v = for_test(&f.0);
        for text in ["# X\n- the password is hunter22\n", "# X\n- the password is hunter22\n- more\n"] {
            memops::save_note(&f.0, "projects/x.md", text).unwrap();
        }
        journal::append(&f.0, "PC", &json!({ "time": 5, "kind": "learn", "computer": "PC", "session": "s", "summary": "password is hunter22", "changes": [{ "note": "projects/x.md", "op": "append", "added": "the password is hunter22", "learned": "", "why": "" }] })).unwrap();
        assert!(f.anywhere("hunter22").len() >= 4);
        let mut told = Vec::new();
        let rel = protect(&f.0, "PC", "projects/x.md", None, &mut |e| told.push(e)).unwrap();
        assert_eq!(f.anywhere("hunter22"), Vec::<String>::new());
        assert!(!f.0.join("projects/x.md").exists() && told.len() == 1 && told[0]["by"] == "purge" && !told[0].to_string().contains("hunter22"));
        let n = v.read(&rel).unwrap();
        assert!(n.text.ends_with("- more") && !n.companion);
        // And back.
        assert_eq!(unprotect(&f.0, "PC", &rel, &mut |_| ()).unwrap(), "projects/x.md");
        assert!(memops::read(&f.0.join("projects/x.md")).unwrap().contains("hunter22") && !f.0.join(&rel).exists());
    }

    #[test]
    fn protecting_some_lines_leaves_a_pointer() {
        let f = Folder::new("lines");
        let v = for_test(&f.0);
        for text in ["# X\n\n## Access\n- the password is hunter22\n- on Vercel\n", "# X\n\n## Access\n- the password is hunter22\n- on Vercel\n\n## Next\n- ship\n"] {
            memops::save_note(&f.0, "projects/x.md", text).unwrap();
        }
        let mut told = Vec::new();
        let rel = protect(&f.0, "PC", "projects/x.md", Some(&[4]), &mut |e| told.push(e)).unwrap();
        let plain = memops::read(&f.0.join("projects/x.md")).unwrap();
        assert_eq!(plain, format!("# X\n\n## Access\n{}\n- on Vercel\n\n## Next\n- ship\n", pointer("projects/x.md")));
        let n = v.read(&rel).unwrap();
        assert!(n.companion && n.text.contains("## Access") && n.text.contains("hunter22"));
        // Its line in the index says it too: that one is asked for by itself.
        assert_eq!(f.anywhere("hunter22").len(), 1);
        protect(&f.0, "PC", "INDEX.md", Some(&[4]), &mut |e| told.push(e)).unwrap();
        assert_eq!(f.anywhere("hunter22"), Vec::<String>::new());
        assert!(memops::read(&f.0.join("INDEX.md")).unwrap().contains("- [x](projects/x.md) — an app\n"));
        assert!(told.iter().all(|e| e["by"] == "protect"));
        // Back into the note, without the pointer.
        unprotect(&f.0, "PC", &rel, &mut |_| ()).unwrap();
        let plain = memops::read(&f.0.join("projects/x.md")).unwrap();
        assert!(plain.contains("hunter22") && plain.contains("- ship") && !plain.contains("vault_read"));
    }

    #[test]
    fn nothing_is_protected_while_it_is_locked() {
        let f = Folder::new("locked");
        memops::save_note(&f.0, "projects/x.md", "# X\n- the password is hunter22\n").unwrap();
        let no = protect(&f.0, "PC", "projects/x.md", None, &mut |_| panic!("told")).unwrap_err();
        assert_eq!(no, NONE);
        for_test(&f.0);
        lock(&f.0).unwrap();
        assert_eq!(protect(&f.0, "PC", "projects/x.md", None, &mut |_| panic!("told")).unwrap_err(), LOCKED);
        assert!(f.0.join("projects/x.md").exists() && files(&f.0).is_empty());
    }

    #[test]
    fn a_false_key_file_does_not_take_the_place_of_the_real_one() {
        let (a, b) = (Folder::new("false-a"), Folder::new("false-b"));
        let v = for_test(&a.0);
        let rel = v.save("personal/x.md", "# X\n- kept\n").unwrap();
        let real = fs::read(a.0.join(KEYS)).unwrap();
        let mut bad: serde_json::Value = serde_json::from_slice(&real).unwrap();
        bad["key"] = hex(&random::<48>()).into();
        bad["changed"] = (now_ms() + 99_999_999).into();
        let bad = bad.to_string().into_bytes();
        assert!(!adopt(&a.0, &bad).unwrap() && fs::read(a.0.join(KEYS)).unwrap() == real);
        lock(&a.0).unwrap();
        assert!(!adopt(&a.0, &bad).unwrap() && fs::read(a.0.join(KEYS)).unwrap() == real && status(&a.0).pending == 1);
        unlock(&a.0, "correct horse battery").unwrap();
        // It could be told from the real one now, and is gone.
        assert!(open(&a.0).unwrap().read(&rel).is_ok() && status(&a.0).pending == 0);
        // Where the false one came first, the passphrase finds the real one.
        fs::create_dir_all(b.0.join(FOLDER)).unwrap();
        lock(&a.0).unwrap();
        assert!(adopt(&b.0, &bad).unwrap() && !adopt(&b.0, &real).unwrap());
        fs::copy(a.0.join(&rel), b.0.join(&rel)).unwrap();
        assert!(unlock(&b.0, "not the passphrase").is_err());
        unlock(&b.0, "correct horse battery").unwrap();
        assert!(open(&b.0).unwrap().read(&rel).unwrap().text.contains("kept") && KeyFile::read(&b.0.join(KEYS)).unwrap().mark() == KeyFile::read(&a.0.join(KEYS)).unwrap().mark());
        // Written over by something else: the one before it is still there.
        retire(&a.0.join(KEYS)).unwrap();
        fs::write(a.0.join(KEYS), "nonsense").unwrap();
        lock(&b.0).unwrap();
        unlock(&a.0, "correct horse battery").unwrap();
        assert!(open(&a.0).unwrap().read(&rel).is_ok());
    }

    #[test]
    fn a_passphrase_changed_on_two_computers_at_once_locks_nobody_out() {
        let (a, b) = (Folder::new("twice-a"), Folder::new("twice-b"));
        let v = for_test(&a.0);
        let rel = v.save("personal/x.md", "# X\n- kept\n").unwrap();
        let meet = |from: &Folder, to: &Folder| {
            for (rel, ..) in crate::brain::notes(&from.0).iter().filter(|(rel, ..)| is_keys(rel)) {
                adopt(&to.0, &fs::read(from.0.join(rel)).unwrap()).unwrap();
            }
        };
        fs::create_dir_all(b.0.join(FOLDER)).unwrap();
        fs::copy(a.0.join(&rel), b.0.join(&rel)).unwrap();
        meet(&a, &b);
        change(&a.0, "correct horse battery", "chosen on the first").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
        change(&b.0, "correct horse battery", "chosen on the second").unwrap();
        meet(&a, &b);
        meet(&b, &a);
        for f in [&a, &b] {
            assert!(status(&f.0).passphrases == 2 && status(&f.0).warning.contains("two computers"));
            for passphrase in ["chosen on the first", "chosen on the second"] {
                lock(&f.0).unwrap();
                unlock(&f.0, passphrase).unwrap();
                assert!(open(&f.0).unwrap().read(&rel).is_ok());
            }
            lock(&f.0).unwrap();
            assert!(unlock(&f.0, "correct horse battery").unwrap_err().contains("changed since") && open(&f.0).is_none());
            unlock(&f.0, "chosen on the first").unwrap();
        }
        // A new one replaces both, everywhere.
        change(&a.0, "chosen on the first", "one for all of them").unwrap();
        meet(&a, &b);
        meet(&b, &a);
        for f in [&a, &b] {
            assert!(status(&f.0).passphrases == 1 && !status(&f.0).warning.contains("two computers"));
            lock(&f.0).unwrap();
            assert!(unlock(&f.0, "chosen on the second").is_err());
            unlock(&f.0, "one for all of them").unwrap();
        }
    }

    #[test]
    fn two_vaults_become_one() {
        let (a, b) = (Folder::new("two-a"), Folder::new("two-b"));
        create(&a.0, "the first passphrase").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(3));
        create(&b.0, "the second passphrase").unwrap();
        let one = open(&a.0).unwrap().save("projects/x.md", "# X\n- a says\n").unwrap();
        let two = open(&b.0).unwrap().save("projects/x.md", "# X\n- b says\n").unwrap();
        // B meets A: the older vault is used on both, B's own notes still open.
        assert!(adopt(&b.0, &fs::read(a.0.join(KEYS)).unwrap()).unwrap());
        assert!(!adopt(&b.0, &fs::read(a.0.join(KEYS)).unwrap()).unwrap());
        fs::copy(a.0.join(&one), b.0.join(&one)).unwrap();
        assert!(adopt(&a.0, &fs::read(b.0.join(KEYS)).unwrap()).is_ok());
        unlock(&b.0, "the first passphrase").unwrap();
        let gone = tidy(&b.0);
        let v = open(&b.0).unwrap();
        let kept = if gone[0].0 == one { &two } else { &one };
        assert!(gone.len() == 1 && gone[0].1 == *kept);
        assert_eq!(gone.len(), 1);
        let n = v.read(kept).unwrap();
        assert!(n.text.contains("a says") && n.text.contains("b says"));
        // Sealed with the key in use, so A can read it without B's passphrase.
        assert_eq!(hex(&fs::read(b.0.join(kept)).unwrap()[4..12]), v.id);
        fs::copy(b.0.join(kept), a.0.join(kept)).unwrap();
        assert!(open(&a.0).unwrap().read(kept).is_ok());
    }

    /// Writes one entry into this computer's credential store and removes it.
    #[test]
    #[ignore]
    fn the_real_credential_store() {
        let id = format!("test-{}", hex(&random::<8>()));
        assert!(system::find(&id).is_none());
        assert!(system::keep(&id, &[7; 32]));
        assert_eq!(system::find(&id).unwrap(), [7; 32]);
        assert!(system::forget(&id) && system::find(&id).is_none());
    }
}
