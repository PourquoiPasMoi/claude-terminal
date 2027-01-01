//! The secure link between a person's own computers.
//!
//! Every computer has a key pair made on first use; the public half is its
//! identity. Computers talk over QUIC (TLS 1.3), dialled by that identity, so
//! a connection is always encrypted end to end and always to the computer it
//! was meant for, on the local network or across the internet. Across the
//! internet the two sides find each other through public discovery and relay
//! servers and then connect directly when the routers allow it; a relay only
//! ever passes on encrypted packets.
//!
//! A computer only answers computers it was connected to by its owner:
//! - on the same network, one asks, both show the same six digits, and the
//!   owner confirms on both;
//! - anywhere else, one shows a one-time invite code and the other types it.
//!
//! Requests are small frames on a stream: a path with an optional body one
//! way, a status and a body the other way (see `netsync::handle`).

use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use iroh::endpoint::{presets, Connection, RecvStream, SendStream};
use iroh::{Endpoint, EndpointAddr, EndpointId, SecretKey, TransportAddr};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::oneshot;
use tokio::time::timeout;

const ALPN: &[u8] = b"claude-terminal/link/1";
const ALPN_PAIR: &[u8] = b"claude-terminal/pair/1";
const ALPN_INVITE: &[u8] = b"claude-terminal/invite/1";

const DIAL_TIMEOUT: Duration = Duration::from_secs(12);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// How long the owner has to confirm a connection request.
const CONFIRM_TIMEOUT: Duration = Duration::from_secs(120);
/// How long an invite code can be used.
const INVITE_LIFE: Duration = Duration::from_secs(600);
const INVITE_TRIES: u32 = 5;
/// The shortest time between two connection requests from other computers.
const PAIR_GAP: Duration = Duration::from_secs(3);
/// After a refusal, how long that computer's requests are ignored.
const REFUSED_FOR: Duration = Duration::from_secs(60);
const TURNED_AWAY: &str = "It is not taking a request right now: it may not have noticed this computer on the network yet, be answering another request, or have refused this one a moment ago. Try again shortly, or use an invite code.";
const HINTS_MAX: usize = 300;
const HINT_PLACES: usize = 3;
const PATH_MAX: usize = 64 * 1024;
const BODY_MAX: usize = 80 * 1024 * 1024;
const ANSWER_MAX: usize = 512 * 1024 * 1024;
/// Letters and digits that are hard to mix up when read out or typed.
const CODE_CHARS: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_LEN: usize = 12;

/// A computer this one is connected to (trusted by its owner).
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Device {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub os: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub added: u64,
}

/// What a request came back with.
pub(crate) struct Answer(Vec<u8>);

impl Answer {
    pub(crate) async fn json<T: serde::de::DeserializeOwned>(self) -> Result<T, String> {
        serde_json::from_slice(&self.0).map_err(|e| e.to_string())
    }
    pub(crate) async fn bytes(self) -> Result<Vec<u8>, String> {
        Ok(self.0)
    }
    pub(crate) async fn text(self) -> Result<String, String> {
        Ok(String::from_utf8_lossy(&self.0).into_owned())
    }
}

/// The answer to a request served by this computer.
pub(crate) struct Reply {
    pub status: u16,
    pub body: Vec<u8>,
}

impl Reply {
    pub(crate) fn new(status: u16, body: impl AsRef<[u8]>) -> Self {
        Reply { status, body: body.as_ref().to_vec() }
    }
    pub(crate) fn ok(body: Vec<u8>) -> Self {
        Reply { status: 200, body }
    }
}

/// What the link needs from the app around it.
pub(crate) trait Host: Send + Sync + 'static {
    /// Tell the interface something happened.
    fn emit(&self, event: &str, payload: Value);
    /// Answer a request from a connected computer.
    fn handle(&self, path: &str, body: &[u8]) -> Reply;
    fn version(&self) -> String;
}

struct Retry {
    at: Instant,
    fails: u32,
}

pub(crate) struct Link {
    host: Arc<dyn Host>,
    /// Where this computer's key and its list of computers are kept.
    dir: PathBuf,
    endpoint: Endpoint,
    internet: bool,
    alive: AtomicBool,
    name: Mutex<String>,
    devices: Mutex<Vec<Device>>,
    conns: Mutex<HashMap<EndpointId, Connection>>,
    /// Where a computer was last heard on the local network.
    hints: Mutex<HashMap<EndpointId, Vec<SocketAddr>>>,
    dialing: Mutex<HashSet<EndpointId>>,
    retry: Mutex<HashMap<EndpointId, Retry>>,
    /// Connection requests waiting for the owner's answer, by computer id.
    pending: Mutex<HashMap<String, oneshot::Sender<bool>>>,
    invite: Mutex<Option<Endpoint>>,
    /// When the last connection request from another computer came in.
    asked: Mutex<Option<Instant>>,
    /// Computers whose request was refused here, and when.
    refused: Mutex<HashMap<EndpointId, Instant>>,
    /// Computers known to unpack a compressed request body (newer versions).
    packs: Mutex<HashSet<String>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// `path` with `flag=1` added to its query.
fn with_flag(path: &str, flag: &str) -> String {
    format!("{path}{}{flag}=1", if path.contains('?') { '&' } else { '?' })
}

/// Whether the query of `path` carries `flag=1`.
fn has_flag(path: &str, flag: &str) -> bool {
    let Some((_, query)) = path.split_once('?') else { return false };
    query.split('&').any(|pair| pair.split_once('=').map(|(k, v)| k == flag && v == "1").unwrap_or(false))
}

/// A zstd copy of `bytes`, when it is at least a tenth smaller.
fn pack_if_smaller(bytes: &[u8]) -> Option<Vec<u8>> {
    let small = zstd::encode_all(bytes, 3).ok()?;
    (small.len() * 10 < bytes.len() * 9).then_some(small)
}

/// The text a packed body unpacks to, refused when it would be bigger than `max`.
fn unpack(bytes: &[u8], max: usize) -> Option<Vec<u8>> {
    use std::io::Read;
    let mut out = Vec::new();
    let decoder = zstd::stream::read::Decoder::new(bytes).ok()?;
    decoder.take(max as u64 + 1).read_to_end(&mut out).ok()?;
    (out.len() <= max).then_some(out)
}

/// An answer, packed (status 203) when it is big enough to be worth it.
fn packed_reply(reply: Reply) -> Reply {
    if reply.status != 200 || reply.body.len() < 600 {
        return reply;
    }
    match pack_if_smaller(&reply.body) {
        Some(body) => Reply { status: 203, body },
        None => reply,
    }
}

fn random32() -> [u8; 32] {
    SecretKey::generate().to_bytes()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    let text = text.trim();
    if text.len() % 2 != 0 {
        return None;
    }
    (0..text.len()).step_by(2).map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok()).collect()
}

/// This computer's key, made the first time and kept readable by its owner only.
fn load_key(dir: &Path) -> Result<SecretKey, String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = dir.join("link.key");
    if let Some(bytes) = fs::read_to_string(&file).ok().and_then(|t| unhex(&t)).and_then(|b| <[u8; 32]>::try_from(b).ok()) {
        return Ok(SecretKey::from_bytes(&bytes));
    }
    let key = SecretKey::generate();
    // Readable by its owner only, from the moment it exists.
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options
        .open(&file)
        .and_then(|mut f| std::io::Write::write_all(&mut f, hex(&key.to_bytes()).as_bytes()))
        .map_err(|e| format!("Cannot save this computer's key: {e}"))?;
    Ok(key)
}

fn load_devices(dir: &Path) -> Vec<Device> {
    fs::read(dir.join("devices.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

/// The six digits both computers show when one asks to connect. Each side
/// commits to its random part before seeing the other's, so someone in the
/// middle cannot steer the two computers to the same digits.
fn short_code(asker: &EndpointId, asked: &EndpointId, nonce_a: &[u8], nonce_b: &[u8]) -> String {
    let mut h = blake3::Hasher::new_derive_key("claude-terminal connect code v1");
    h.update(asker.as_bytes());
    h.update(asked.as_bytes());
    h.update(nonce_a);
    h.update(nonce_b);
    let d = h.finalize();
    let n = u32::from_be_bytes([d.as_bytes()[0], d.as_bytes()[1], d.as_bytes()[2], d.as_bytes()[3]]) % 1_000_000;
    format!("{:03} {:03}", n / 1000, n % 1000)
}

fn new_invite_code() -> String {
    random32().iter().take(CODE_LEN).map(|b| CODE_CHARS[(b % 32) as usize] as char).collect()
}

fn pretty_code(code: &str) -> String {
    code.as_bytes().chunks(4).map(|c| String::from_utf8_lossy(c).into_owned()).collect::<Vec<_>>().join("-")
}

fn clean_code(typed: &str) -> Option<String> {
    let code: String = typed.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect();
    (code.len() == CODE_LEN && code.bytes().all(|b| CODE_CHARS.contains(&b))).then_some(code)
}

/// The meeting point an invite code stands for: a key only the two computers
/// that know the code can make (slow to guess on purpose), and a second key
/// to prove the code was known.
fn invite_keys(code: &str) -> Result<(SecretKey, [u8; 32]), String> {
    let mut seed = [0u8; 32];
    argon2::Argon2::default()
        .hash_password_into(code.as_bytes(), b"claude-terminal invite v1", &mut seed)
        .map_err(|e| e.to_string())?;
    Ok((SecretKey::from_bytes(&seed), blake3::derive_key("claude-terminal invite proof v1", &seed)))
}

fn invite_proof(key: &[u8; 32], joiner: &EndpointId, host: &EndpointId) -> String {
    let mut h = blake3::Hasher::new_keyed(key);
    h.update(joiner.as_bytes());
    h.update(host.as_bytes());
    hex(h.finalize().as_bytes())
}

async fn write_msg(send: &mut SendStream, msg: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(msg).map_err(|e| e.to_string())?;
    send.write_all(&(bytes.len() as u32).to_be_bytes()).await.map_err(|e| e.to_string())?;
    send.write_all(&bytes).await.map_err(|e| e.to_string())
}

async fn read_msg(recv: &mut RecvStream) -> Result<Value, String> {
    let mut len = [0u8; 4];
    recv.read_exact(&mut len).await.map_err(|e| e.to_string())?;
    let len = u32::from_be_bytes(len) as usize;
    if len > PATH_MAX {
        return Err("message too long".into());
    }
    let mut bytes = vec![0u8; len];
    recv.read_exact(&mut bytes).await.map_err(|e| e.to_string())?;
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

/// An address on the same local network (or this very computer).
fn local_address(addr: &SocketAddr) -> bool {
    match addr.ip().to_canonical() {
        std::net::IpAddr::V4(ip) => ip.is_private() || ip.is_loopback() || ip.is_link_local(),
        std::net::IpAddr::V6(ip) => ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00 || (ip.segments()[0] & 0xffc0) == 0xfe80,
    }
}

fn text(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or("").chars().take(80).collect()
}

/// Let the other side read what was sent before the stream goes away.
async fn settle(send: &mut SendStream) {
    let _ = send.finish();
    let _ = timeout(Duration::from_secs(3), send.stopped()).await;
}

impl Link {
    /// Open this computer's end of the link.
    pub(crate) async fn start(host: Arc<dyn Host>, dir: PathBuf, name: String, internet: bool) -> Result<Arc<Link>, String> {
        let key = load_key(&dir)?;
        let alpns = vec![ALPN.to_vec(), ALPN_PAIR.to_vec()];
        let builder = if internet { Endpoint::builder(presets::N0) } else { Endpoint::builder(presets::Minimal) };
        let endpoint = builder.secret_key(key).alpns(alpns).bind().await.map_err(|e| format!("Cannot open the secure link: {e}"))?;
        let link = Arc::new(Link {
            devices: Mutex::new(load_devices(&dir)),
            host,
            dir,
            endpoint,
            internet,
            alive: AtomicBool::new(true),
            name: Mutex::new(name),
            conns: Mutex::new(HashMap::new()),
            hints: Mutex::new(HashMap::new()),
            dialing: Mutex::new(HashSet::new()),
            retry: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            invite: Mutex::new(None),
            asked: Mutex::new(None),
            refused: Mutex::new(HashMap::new()),
            packs: Mutex::new(HashSet::new()),
        });
        tauri::async_runtime::spawn(link.clone().accept_loop());
        tauri::async_runtime::spawn(link.clone().keep_connected());
        Ok(link)
    }

    pub(crate) async fn stop(&self) {
        self.alive.store(false, Ordering::Relaxed);
        self.invite_stop().await;
        lock(&self.pending).clear();
        lock(&self.conns).clear();
        lock(&self.packs).clear();
        self.endpoint.close().await;
    }

    pub(crate) fn id(&self) -> String {
        self.endpoint.id().to_string()
    }

    pub(crate) fn internet(&self) -> bool {
        self.internet
    }

    /// The UDP port the link listens on, for computers on the same network.
    pub(crate) fn port(&self) -> u16 {
        let sockets = self.endpoint.bound_sockets();
        sockets.iter().find(|a| a.is_ipv4()).or(sockets.first()).map(SocketAddr::port).unwrap_or(0)
    }

    /// This computer's name, as the others list it.
    pub(crate) fn name(&self) -> String {
        lock(&self.name).clone()
    }

    pub(crate) fn set_name(&self, name: &str) {
        *lock(&self.name) = name.to_string();
    }

    fn me(&self) -> Value {
        json!({ "name": lock(&self.name).clone(), "os": crate::netsync::os_name(), "version": self.host.version() })
    }

    pub(crate) fn devices(&self) -> Vec<Device> {
        lock(&self.devices).clone()
    }

    fn trusted(&self, id: &EndpointId) -> bool {
        let id = id.to_string();
        lock(&self.devices).iter().any(|d| d.id == id)
    }

    fn save_devices(&self) {
        let list = lock(&self.devices).clone();
        if let Ok(bytes) = serde_json::to_vec_pretty(&list) {
            let _ = fs::write(self.dir.join("devices.json"), bytes);
        }
        self.host.emit("link-changed", Value::Null);
    }

    fn trust(&self, id: &EndpointId, info: &Value) {
        let id_text = id.to_string();
        {
            let mut devices = lock(&self.devices);
            devices.retain(|d| d.id != id_text);
            devices.push(Device { id: id_text, name: text(info, "name"), os: text(info, "os"), version: text(info, "version"), added: now_ms() });
        }
        lock(&self.retry).remove(id);
        self.save_devices();
    }

    /// Stop trusting a computer: it can no longer connect or read anything.
    pub(crate) fn forget(&self, id: &str) {
        lock(&self.devices).retain(|d| d.id != id);
        self.set_can_unpack(id, false);
        if let Ok(key) = id.parse::<EndpointId>() {
            if let Some(conn) = lock(&self.conns).remove(&key) {
                conn.close(2u32.into(), b"disconnected");
            }
        }
        self.save_devices();
    }

    /// A computer announced itself on the local network.
    pub(crate) fn heard(&self, id: &str, addr: SocketAddr) {
        let Ok(key) = id.parse::<EndpointId>() else { return };
        // An announcement proves nothing, so it never replaces what is
        // known: the last few places are all tried, and the connection
        // itself proves which one is the real computer.
        let fresh = {
            let mut hints = lock(&self.hints);
            if hints.len() >= HINTS_MAX && !hints.contains_key(&key) {
                let trusted: HashSet<String> = lock(&self.devices).iter().map(|d| d.id.clone()).collect();
                hints.retain(|id, _| trusted.contains(&id.to_string()));
            }
            let places = hints.entry(key).or_default();
            let fresh = !places.contains(&addr);
            places.retain(|a| a != &addr);
            places.insert(0, addr);
            places.truncate(HINT_PLACES);
            fresh
        };
        if fresh {
            // It is here now: no need to wait before trying it again.
            lock(&self.retry).remove(&key);
        }
    }

    /// How this computer reaches another right now: "lan", "direct" (across
    /// the internet, straight to it), "relay", or None when not connected.
    pub(crate) fn route(&self, id: &str) -> Option<&'static str> {
        let key = id.parse::<EndpointId>().ok()?;
        let conn = lock(&self.conns).get(&key).cloned()?;
        if conn.close_reason().is_some() {
            return None;
        }
        let paths = conn.paths();
        let selected = paths.iter().find(|p| p.is_selected()).map(|p| p.remote_addr().clone());
        Some(match selected {
            Some(TransportAddr::Relay(_)) => "relay",
            Some(TransportAddr::Ip(addr)) if local_address(&addr) => "lan",
            _ => "direct",
        })
    }

    // ---- connections ------------------------------------------------------------------

    async fn accept_loop(self: Arc<Self>) {
        while let Some(incoming) = self.endpoint.accept().await {
            let link = self.clone();
            tauri::async_runtime::spawn(async move {
                let Ok(conn) = incoming.await else { return };
                if conn.alpn() == ALPN_PAIR {
                    // One request at a time, and not in bursts: nobody gets
                    // to bury the owner in prompts.
                    // Only a computer heard on this network may ask at all (from
                    // further away there are invite codes), and one that was
                    // refused stays quiet for a while.
                    let from = conn.remote_id();
                    let nearby = lock(&link.hints).contains_key(&from);
                    let refused = {
                        let mut refused = lock(&link.refused);
                        refused.retain(|_, at| at.elapsed() < REFUSED_FOR);
                        refused.contains_key(&from)
                    };
                    let busy = !lock(&link.pending).is_empty() || lock(&link.asked).replace(Instant::now()).map(|t| t.elapsed() < PAIR_GAP).unwrap_or(false);
                    if !nearby || refused || busy {
                        conn.close(3u32.into(), b"busy");
                        return;
                    }
                    let id = conn.remote_id().to_string();
                    if let Err(reason) = link.pair_incoming(&conn).await {
                        link.host.emit("link-pair-done", json!({ "id": id, "ok": false, "reason": reason }));
                    }
                    conn.close(0u32.into(), b"done");
                } else if link.trusted(&conn.remote_id()) {
                    link.adopt(conn);
                } else {
                    conn.close(1u32.into(), b"not connected to this computer");
                }
            });
        }
    }

    /// Keep a connection: answer what the other side asks on it, and use it
    /// for this side's requests too.
    fn adopt(self: &Arc<Self>, conn: Connection) {
        let id = conn.remote_id();
        lock(&self.conns).insert(id, conn.clone());
        lock(&self.retry).remove(&id);
        self.host.emit("link-changed", Value::Null);
        let link = self.clone();
        let serving = conn.clone();
        tauri::async_runtime::spawn(async move {
            while let Ok((send, recv)) = serving.accept_bi().await {
                let link = link.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = link.serve(&id.to_string(), send, recv).await;
                });
            }
            let mut conns = lock(&link.conns);
            if conns.get(&id).map(|c| c.stable_id() == serving.stable_id()).unwrap_or(false) {
                conns.remove(&id);
                // Whatever it runs when it is back is learned again from its summary.
                lock(&link.packs).remove(&id.to_string());
            }
            drop(conns);
            link.host.emit("link-changed", Value::Null);
        });
        // Its current name and version.
        let link = self.clone();
        tauri::async_runtime::spawn(async move {
            let Ok(answer) = link.request(&id.to_string(), "/hello", &[]).await else { return };
            let Ok(info) = answer.json::<Value>().await else { return };
            let changed = {
                let mut devices = lock(&link.devices);
                let id = id.to_string();
                match devices.iter_mut().find(|d| d.id == id) {
                    Some(d) => {
                        let before = (d.name.clone(), d.os.clone(), d.version.clone());
                        let name = text(&info, "name");
                        if !name.is_empty() {
                            d.name = name;
                        }
                        d.os = text(&info, "os");
                        d.version = text(&info, "version");
                        before != (d.name.clone(), d.os.clone(), d.version.clone())
                    }
                    None => false,
                }
            };
            if changed {
                link.save_devices();
            }
        });
    }

    async fn serve(self: &Arc<Self>, peer: &str, mut send: SendStream, mut recv: RecvStream) -> Result<(), String> {
        let mut len = [0u8; 4];
        recv.read_exact(&mut len).await.map_err(|e| e.to_string())?;
        let len = u32::from_be_bytes(len) as usize;
        if len > PATH_MAX {
            return Err("path too long".into());
        }
        let mut path = vec![0u8; len];
        recv.read_exact(&mut path).await.map_err(|e| e.to_string())?;
        let path = String::from_utf8_lossy(&path).into_owned();
        let mut body = recv.read_to_end(BODY_MAX).await.map_err(|e| e.to_string())?;
        // A body packed by a newer computer that knows this one can unpack it.
        if has_flag(&path, "bz") {
            // The same ceiling as a plain body: packing is no way round it.
            body = unpack(&body, BODY_MAX).ok_or("bad packed body")?;
        }
        let wants_packed = has_flag(&path, "z");
        if path.starts_with("/bundle") {
            return crate::bundle::serve(&path, &body, &mut send).await;
        }
        let reply = if path.starts_with("/sync/now") {
            // The other computer's owner pressed SYNC and this one is in charge of the pair.
            crate::filesync::serve_now(self, peer, &path).await
        } else if path.starts_with("/sync/fetch") {
            // The other computer has newer files: this one goes and gets them.
            crate::filesync::serve_fetch(self, peer, &path, &body).await
        } else {
            let host = self.host.clone();
            tauri::async_runtime::spawn_blocking(move || host.handle(&path, &body)).await.unwrap_or_else(|_| Reply::new(500, b"failed"))
        };
        // Text answers shrink a lot. Only a computer that asked for it
        // (`z=1`) gets one, flagged by status 203, so an older one never does.
        let reply = if wants_packed { packed_reply(reply) } else { reply };
        send.write_all(&reply.status.to_be_bytes()).await.map_err(|e| e.to_string())?;
        send.write_all(&reply.body).await.map_err(|e| e.to_string())?;
        send.finish().map_err(|e| e.to_string())
    }

    fn live(&self, id: &EndpointId) -> Option<Connection> {
        let mut conns = lock(&self.conns);
        match conns.get(id) {
            Some(c) if c.close_reason().is_none() => Some(c.clone()),
            Some(_) => {
                conns.remove(id);
                None
            }
            None => None,
        }
    }

    fn addr(&self, id: &EndpointId) -> EndpointAddr {
        let places = lock(&self.hints).get(id).cloned().unwrap_or_default();
        places.into_iter().fold(EndpointAddr::new(*id), |addr, place| addr.with_ip_addr(place))
    }

    async fn connection(self: &Arc<Self>, id: &EndpointId) -> Result<Connection, String> {
        if let Some(conn) = self.live(id) {
            return Ok(conn);
        }
        if !self.trusted(id) {
            return Err("This computer is not connected to that one any more.".into());
        }
        let name = self.name_of(id);
        let conn = timeout(DIAL_TIMEOUT, self.endpoint.connect(self.addr(id), ALPN))
            .await
            .map_err(|_| format!("{name} did not answer"))?
            .map_err(|e| format!("{name} could not be reached: {e}"))?;
        self.adopt(conn.clone());
        Ok(conn)
    }

    fn name_of(&self, id: &EndpointId) -> String {
        let id = id.to_string();
        lock(&self.devices).iter().find(|d| d.id == id).map(|d| d.name.clone()).filter(|n| !n.is_empty()).unwrap_or_else(|| "The other computer".into())
    }

    /// Ask a connected computer something, and get the answer's stream once
    /// it said yes (status 200).
    pub(crate) async fn open(self: &Arc<Self>, id: &str, path: &str, body: &[u8]) -> Result<RecvStream, String> {
        let (status, recv) = self.open_within(id, path, body, REQUEST_TIMEOUT).await?;
        if status != 200 {
            return Err(format!("{} answered {status}", self.name_of_text(id)));
        }
        Ok(recv)
    }

    fn name_of_text(&self, id: &str) -> String {
        id.parse::<EndpointId>().map(|key| self.name_of(&key)).unwrap_or_else(|_| "The other computer".into())
    }

    /// The answer's status (200, or 203 for a packed body) and its stream.
    async fn open_within(self: &Arc<Self>, id: &str, path: &str, body: &[u8], patience: Duration) -> Result<(u16, RecvStream), String> {
        let key = id.parse::<EndpointId>().map_err(|_| "That computer is not on the list any more.".to_string())?;
        let name = self.name_of(&key);
        let ask = async {
            let mut tries = 0;
            let (mut send, mut recv) = loop {
                let conn = self.connection(&key).await?;
                match conn.open_bi().await {
                    Ok(streams) => break streams,
                    Err(e) => {
                        // A connection that died quietly: dial again once.
                        lock(&self.conns).remove(&key);
                        tries += 1;
                        if tries > 1 {
                            return Err(format!("{name} could not be reached: {e}"));
                        }
                    }
                }
            };
            send.write_all(&(path.len() as u32).to_be_bytes()).await.map_err(|e| e.to_string())?;
            send.write_all(path.as_bytes()).await.map_err(|e| e.to_string())?;
            send.write_all(body).await.map_err(|e| e.to_string())?;
            send.finish().map_err(|e| e.to_string())?;
            let mut status = [0u8; 2];
            recv.read_exact(&mut status).await.map_err(|e| format!("{name} did not answer: {e}"))?;
            Ok::<_, String>((u16::from_be_bytes(status), recv))
        };
        let (status, recv) = timeout(patience, ask).await.map_err(|_| format!("{name} did not answer"))??;
        if status != 200 && status != 203 {
            return Err(format!("{name} answered {status}"));
        }
        Ok((status, recv))
    }

    /// Tell the interface something happened.
    pub(crate) fn emit(&self, event: &str, payload: Value) {
        self.host.emit(event, payload);
    }

    /// Ask a connected computer something and read the whole answer.
    pub(crate) async fn request(self: &Arc<Self>, id: &str, path: &str, body: &[u8]) -> Result<Answer, String> {
        self.request_slow(id, path, body, REQUEST_TIMEOUT).await
    }

    /// The same, for work that takes the other computer a while to answer.
    pub(crate) async fn request_slow(self: &Arc<Self>, id: &str, path: &str, body: &[u8], patience: Duration) -> Result<Answer, String> {
        // Ask for a packed answer; an older computer ignores it and sends plain text.
        let (status, mut recv) = self.open_within(id, &with_flag(path, "z"), body, patience).await?;
        let bytes = timeout(REQUEST_TIMEOUT * 5, recv.read_to_end(ANSWER_MAX))
            .await
            .map_err(|_| "the answer took too long".to_string())?
            .map_err(|e| e.to_string())?;
        Ok(Answer(if status == 203 { unpack(&bytes, ANSWER_MAX).ok_or("the answer could not be unpacked")? } else { bytes }))
    }

    /// Like `request`, with the body packed when that computer is known to
    /// unpack it (see `can_unpack`), so a newer one never breaks an older one.
    pub(crate) async fn request_packed(self: &Arc<Self>, id: &str, path: &str, body: &[u8]) -> Result<Answer, String> {
        if body.len() > 1024 && self.can_unpack(id) {
            if let Some(small) = pack_if_smaller(body) {
                return self.request_slow(id, &with_flag(path, "bz"), &small, REQUEST_TIMEOUT).await;
            }
        }
        self.request(id, path, body).await
    }

    /// This computer unpacks a packed request body (it said so in its status summary).
    pub(crate) fn can_unpack(&self, id: &str) -> bool {
        lock(&self.packs).contains(id)
    }

    pub(crate) fn set_can_unpack(&self, id: &str, yes: bool) {
        let mut packs = lock(&self.packs);
        if yes {
            packs.insert(id.to_string());
        } else {
            packs.remove(id);
        }
    }

    /// Stay connected to every trusted computer that can be reached; one
    /// that is away is tried again, less and less often.
    async fn keep_connected(self: Arc<Self>) {
        while self.alive.load(Ordering::Relaxed) {
            for device in self.devices() {
                let Ok(id) = device.id.parse::<EndpointId>() else { continue };
                if self.live(&id).is_some() || lock(&self.retry).get(&id).map(|r| Instant::now() < r.at).unwrap_or(false) {
                    continue;
                }
                if !self.internet && !lock(&self.hints).contains_key(&id) {
                    continue;
                }
                if !lock(&self.dialing).insert(id) {
                    continue;
                }
                let link = self.clone();
                tauri::async_runtime::spawn(async move {
                    if link.connection(&id).await.is_err() {
                        let mut retry = lock(&link.retry);
                        let fails = retry.get(&id).map(|r| r.fails).unwrap_or(0) + 1;
                        let wait = Duration::from_secs((5u64 << fails.min(4)).min(60));
                        retry.insert(id, Retry { at: Instant::now() + wait, fails });
                    }
                    lock(&link.dialing).remove(&id);
                });
            }
            tokio::time::sleep(Duration::from_secs(4)).await;
        }
    }

    // ---- connecting two computers on the same network -----------------------------------

    /// Ask a computer heard on this network to connect. Both show the same
    /// digits; it is done when the owner confirmed on both.
    pub(crate) async fn pair(self: &Arc<Self>, id: &str) -> Result<(), String> {
        let key = id.parse::<EndpointId>().map_err(|_| "That computer is not on the network any more.".to_string())?;
        let conn = timeout(DIAL_TIMEOUT, self.endpoint.connect(self.addr(&key), ALPN_PAIR))
            .await
            .map_err(|_| "It did not answer. Is Claude Terminal open there, with this turned on?".to_string())?
            .map_err(|e| format!("It could not be reached: {e}"))?;
        let result = self.pair_outgoing(&conn).await;
        conn.close(0u32.into(), b"done");
        if let Err(reason) = &result {
            self.host.emit("link-pair-done", json!({ "id": id, "ok": false, "reason": reason }));
        }
        result
    }

    async fn pair_outgoing(self: &Arc<Self>, conn: &Connection) -> Result<(), String> {
        let (mut send, mut recv) = conn.open_bi().await.map_err(|_| TURNED_AWAY.to_string())?;
        let nonce = random32();
        let mut hello = self.me();
        hello["commit"] = json!(hex(blake3::hash(&nonce).as_bytes()));
        // Turned away at the door shows up here or at the first answer.
        write_msg(&mut send, &hello).await.map_err(|_| TURNED_AWAY.to_string())?;
        let theirs = timeout(DIAL_TIMEOUT, read_msg(&mut recv)).await.map_err(|_| "It did not answer.".to_string())?.map_err(|_| TURNED_AWAY.to_string())?;
        let their_nonce = unhex(&text(&theirs, "nonce")).filter(|n| n.len() == 32).ok_or("bad answer")?;
        write_msg(&mut send, &json!({ "nonce": hex(&nonce) })).await?;
        let code = short_code(&self.endpoint.id(), &conn.remote_id(), &nonce, &their_nonce);
        self.confirm(conn, &theirs, &code, false, send, recv).await
    }

    async fn pair_incoming(self: &Arc<Self>, conn: &Connection) -> Result<(), String> {
        let (mut send, mut recv) = timeout(DIAL_TIMEOUT, conn.accept_bi()).await.map_err(|_| "no request".to_string())?.map_err(|e| e.to_string())?;
        let theirs = timeout(DIAL_TIMEOUT, read_msg(&mut recv)).await.map_err(|_| "no request".to_string())??;
        let commit = text(&theirs, "commit");
        let nonce = random32();
        let mut hello = self.me();
        hello["nonce"] = json!(hex(&nonce));
        write_msg(&mut send, &hello).await?;
        let reveal = timeout(DIAL_TIMEOUT, read_msg(&mut recv)).await.map_err(|_| "no request".to_string())??;
        let their_nonce = unhex(&text(&reveal, "nonce")).filter(|n| n.len() == 32).ok_or("bad request")?;
        if hex(blake3::hash(&their_nonce).as_bytes()) != commit {
            return Err("The request did not add up. Nothing was connected.".into());
        }
        let code = short_code(&conn.remote_id(), &self.endpoint.id(), &their_nonce, &nonce);
        self.confirm(conn, &theirs, &code, true, send, recv).await
    }

    /// Show the digits, wait for the owner here and for the other side, and
    /// trust the computer only when both said yes.
    async fn confirm(self: &Arc<Self>, conn: &Connection, theirs: &Value, code: &str, incoming: bool, mut send: SendStream, mut recv: RecvStream) -> Result<(), String> {
        let id = conn.remote_id();
        let id_text = id.to_string();
        let name = text(theirs, "name");
        let (tx, rx) = oneshot::channel();
        lock(&self.pending).insert(id_text.clone(), tx);
        self.host.emit("link-pair", json!({ "id": id_text, "name": name, "os": text(theirs, "os"), "code": code, "incoming": incoming, "nearby": lock(&self.hints).contains_key(&id) }));
        let mine = async {
            let yes = timeout(CONFIRM_TIMEOUT, rx).await.ok().and_then(Result::ok).unwrap_or(false);
            let _ = write_msg(&mut send, &json!({ "ok": yes })).await;
            (yes, send)
        };
        let other = async { timeout(CONFIRM_TIMEOUT + Duration::from_secs(5), read_msg(&mut recv)).await.ok().and_then(Result::ok).map(|v| v["ok"] == json!(true)).unwrap_or(false) };
        tokio::pin!(mine);
        tokio::pin!(other);
        let refused = format!("{name} did not confirm. Nothing was connected.");
        let result = tokio::select! {
            (yes, mut send) = &mut mine => {
                if !yes {
                    if incoming {
                        lock(&self.refused).insert(id, Instant::now());
                    }
                    settle(&mut send).await;
                    Err("Cancelled. Nothing was connected.".to_string())
                } else if other.await {
                    settle(&mut send).await;
                    Ok(())
                } else {
                    Err(refused)
                }
            }
            yes = &mut other => {
                if !yes {
                    Err(refused)
                } else {
                    let (mine_yes, mut send) = mine.await;
                    if !mine_yes && incoming {
                        lock(&self.refused).insert(id, Instant::now());
                    }
                    settle(&mut send).await;
                    if mine_yes { Ok(()) } else { Err("Cancelled. Nothing was connected.".to_string()) }
                }
            }
        };
        lock(&self.pending).remove(&id_text);
        result?;
        self.trust(&id, theirs);
        self.host.emit("link-pair-done", json!({ "id": id_text, "ok": true, "name": name }));
        Ok(())
    }

    /// The owner's answer to the digits on screen.
    pub(crate) fn answer(&self, id: &str, yes: bool) {
        if let Some(tx) = lock(&self.pending).remove(id) {
            let _ = tx.send(yes);
        }
    }

    // ---- connecting two computers anywhere: an invite code --------------------------------

    /// Make a one-time code another computer can type to connect, from
    /// anywhere. Returns it grouped for reading ("ABCD-EFGH-JKLM").
    pub(crate) async fn invite_start(self: &Arc<Self>) -> Result<String, String> {
        if !self.internet {
            return Err("Turn on \"Reach my computers over the internet\" first.".into());
        }
        self.invite_stop().await;
        let code = new_invite_code();
        let derive = code.clone();
        let (key, proof_key) = tauri::async_runtime::spawn_blocking(move || invite_keys(&derive)).await.map_err(|e| e.to_string())??;
        let host = Endpoint::builder(presets::N0)
            .secret_key(key)
            .alpns(vec![ALPN_INVITE.to_vec()])
            .bind()
            .await
            .map_err(|e| format!("Cannot open the invite: {e}"))?;
        if timeout(Duration::from_secs(15), host.online()).await.is_err() {
            host.close().await;
            return Err("No internet connection: the invite could not be published.".into());
        }
        *lock(&self.invite) = Some(host.clone());
        let link = self.clone();
        tauri::async_runtime::spawn(async move {
            // Each caller is handled on its own, so one that stalls holds
            // nobody up; only wrong codes count against the invite.
            let (tx, mut rx) = tokio::sync::mpsc::channel::<Option<String>>(8);
            let serve = async {
                let mut bad = 0;
                loop {
                    tokio::select! {
                        incoming = host.accept() => {
                            let Some(incoming) = incoming else { break };
                            let (link, tx, host_id) = (link.clone(), tx.clone(), host.id());
                            tauri::async_runtime::spawn(async move {
                                let Ok(Ok(conn)) = timeout(DIAL_TIMEOUT, incoming).await else { return };
                                match link.invite_accept(&conn, &host_id, &proof_key).await {
                                    Ok(name) => {
                                        let _ = tx.send(Some(name)).await;
                                    }
                                    Err(wrong_code) => {
                                        conn.close(1u32.into(), b"wrong code");
                                        if wrong_code {
                                            let _ = tx.send(None).await;
                                        }
                                    }
                                }
                            });
                        }
                        outcome = rx.recv() => match outcome {
                            Some(Some(name)) => {
                                link.host.emit("link-invite", json!({ "state": "used", "name": name }));
                                break;
                            }
                            _ => {
                                bad += 1;
                                if bad >= INVITE_TRIES {
                                    link.host.emit("link-invite", json!({ "state": "expired" }));
                                    break;
                                }
                            }
                        },
                    }
                }
            };
            if timeout(INVITE_LIFE, serve).await.is_err() {
                link.host.emit("link-invite", json!({ "state": "expired" }));
            }
            {
                let mut slot = lock(&link.invite);
                if slot.as_ref().map(|e| e.id() == host.id()).unwrap_or(false) {
                    *slot = None;
                }
            }
            host.close().await;
        });
        Ok(pretty_code(&code))
    }

    pub(crate) async fn invite_stop(&self) {
        let host = lock(&self.invite).take();
        if let Some(host) = host {
            host.close().await;
        }
    }

    /// One caller on an invite: its name when it knew the code. The error
    /// says whether it gave a wrong code (true) or just went quiet (false).
    async fn invite_accept(self: &Arc<Self>, conn: &Connection, host: &EndpointId, proof_key: &[u8; 32]) -> Result<String, bool> {
        let (mut send, mut recv) = timeout(DIAL_TIMEOUT, conn.accept_bi()).await.map_err(|_| false)?.map_err(|_| false)?;
        let hello = timeout(DIAL_TIMEOUT, read_msg(&mut recv)).await.map_err(|_| false)?.map_err(|_| false)?;
        let joiner = conn.remote_id();
        if text(&hello, "proof") != invite_proof(proof_key, &joiner, host) || joiner == self.endpoint.id() {
            return Err(true);
        }
        self.trust(&joiner, &hello);
        let mut me = self.me();
        me["id"] = json!(self.id());
        write_msg(&mut send, &me).await.map_err(|_| false)?;
        settle(&mut send).await;
        Ok(text(&hello, "name"))
    }

    /// Connect to the computer showing this invite code. Returns its name.
    pub(crate) async fn invite_join(self: &Arc<Self>, typed: &str) -> Result<String, String> {
        if !self.internet {
            return Err("Turn on \"Reach my computers over the internet\" first.".into());
        }
        let code = clean_code(typed).ok_or("That is not an invite code: it has 12 letters and digits.")?;
        let (key, proof_key) = tauri::async_runtime::spawn_blocking(move || invite_keys(&code)).await.map_err(|e| e.to_string())??;
        let host = key.public();
        let mut conn = None;
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
            if let Ok(Ok(c)) = timeout(Duration::from_secs(8), self.endpoint.connect(EndpointAddr::new(host), ALPN_INVITE)).await {
                conn = Some(c);
                break;
            }
        }
        let conn = conn.ok_or("No computer is waiting with that code. Check the code, and that the invite is still open on the other computer.")?;
        let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        let mut hello = self.me();
        hello["proof"] = json!(invite_proof(&proof_key, &self.endpoint.id(), &host));
        write_msg(&mut send, &hello).await?;
        let theirs = timeout(DIAL_TIMEOUT, read_msg(&mut recv)).await.map_err(|_| "The other computer did not answer.".to_string())?.map_err(|_| "The code was not accepted.".to_string())?;
        let id = text(&theirs, "id").parse::<EndpointId>().map_err(|_| "bad answer".to_string())?;
        if id == self.endpoint.id() {
            return Err("That is this computer's own invite.".into());
        }
        self.trust(&id, &theirs);
        conn.close(0u32.into(), b"done");
        Ok(text(&theirs, "name"))
    }
}

/// Two or more computers in one process, for tests.
#[cfg(test)]
pub(crate) mod testing {
    use super::*;

    pub(crate) struct FakeHost {
        pub name: String,
        pub events: Mutex<Vec<(String, Value)>>,
    }

    impl Host for FakeHost {
        fn emit(&self, event: &str, payload: Value) {
            lock(&self.events).push((event.to_string(), payload));
        }
        fn handle(&self, path: &str, body: &[u8]) -> Reply {
            let q = crate::netsync::query(path);
            match path.split('?').next().unwrap_or("") {
                "/hello" => Reply::ok(json!({ "name": self.name, "os": "TestOS", "version": "9.9.9" }).to_string().into_bytes()),
                "/echo" => Reply::ok(body.to_vec()),
                route if route.starts_with("/sync/") => crate::filesync::handle(&|| {}, route, &q, body),
                "/tree" => {
                    let base = PathBuf::from(q.get("project").cloned().unwrap_or_default());
                    let mut files = Vec::new();
                    crate::netsync::tree(&base, &base, false, &mut files);
                    let list: Vec<Value> = files.iter().map(|(p, s, m)| json!({ "path": p, "size": s, "modified": m })).collect();
                    Reply::ok(json!({ "files": list }).to_string().into_bytes())
                }
                _ => Reply::new(404, b""),
            }
        }
        fn version(&self) -> String {
            "9.9.9".into()
        }
    }

    pub(crate) struct Computer {
        pub link: Arc<Link>,
        pub host: Arc<FakeHost>,
        dir: PathBuf,
    }

    impl Computer {
        pub(crate) async fn new(name: &str, internet: bool) -> Computer {
            let dir = std::env::temp_dir().join(format!("ct-link-{name}-{}-{}", std::process::id(), hex(&random32()[..4])));
            let host = Arc::new(FakeHost { name: name.to_string(), events: Mutex::new(Vec::new()) });
            let link = Link::start(host.clone(), dir.clone(), name.to_string(), internet).await.unwrap();
            Computer { link, host, dir }
        }

        pub(crate) fn event(&self, name: &str) -> Option<Value> {
            lock(&self.host.events).iter().rev().find(|(e, _)| e == name).map(|(_, v)| v.clone())
        }

        pub(crate) async fn close(self) {
            self.link.stop().await;
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    /// As if both heard each other's announcement on the local network.
    pub(crate) fn meet(a: &Computer, b: &Computer) {
        let at = |c: &Computer| SocketAddr::from(([127, 0, 0, 1], c.link.port()));
        a.link.heard(&b.link.id(), at(b));
        b.link.heard(&a.link.id(), at(a));
    }

    pub(crate) async fn until(what: &str, check: impl Fn() -> bool) {
        for _ in 0..200 {
            if check() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("never happened: {what}");
    }

    /// Connect two computers the way their owner would: one asks, both confirm.
    pub(crate) async fn connect(a: &Computer, b: &Computer) {
        meet(a, b);
        let (asker, asked) = (a.link.clone(), b.link.id());
        let asking = tauri::async_runtime::spawn(async move { asker.pair(&asked).await });
        until("both show the digits", || a.event("link-pair").is_some() && b.event("link-pair").is_some()).await;
        a.link.answer(&b.link.id(), true);
        b.link.answer(&a.link.id(), true);
        asking.await.unwrap().unwrap();
        until("both trust each other", || a.link.trusted_text(&b.link.id()) && b.link.trusted_text(&a.link.id())).await;
    }

    impl Link {
        pub(crate) fn trusted_text(&self, id: &str) -> bool {
            lock(&self.devices).iter().any(|d| d.id == id)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::testing::*;
    use super::*;

    fn run<F: std::future::Future<Output = ()>>(test: F) {
        tauri::async_runtime::block_on(test);
    }

    #[test]
    fn two_computers_connect_after_both_confirm_and_then_talk() {
        run(async {
            let (a, b) = (Computer::new("alpha", false).await, Computer::new("beta", false).await);
            connect(&a, &b).await;

            // Both showed the same digits, and each saw the other's name.
            let (shown_a, shown_b) = (a.event("link-pair").unwrap(), b.event("link-pair").unwrap());
            assert_eq!(shown_a["code"], shown_b["code"]);
            assert_eq!(shown_a["code"].as_str().unwrap().len(), 7);
            assert_eq!((shown_a["name"].as_str(), shown_a["incoming"].as_bool()), (Some("beta"), Some(false)));
            assert_eq!((shown_b["name"].as_str(), shown_b["incoming"].as_bool()), (Some("alpha"), Some(true)));

            // Requests work both ways, with a body.
            let hello: Value = a.link.request(&b.link.id(), "/hello", &[]).await.unwrap().json().await.unwrap();
            assert_eq!(hello["name"], "beta");
            let big = vec![7u8; 300_000];
            assert_eq!(b.link.request(&a.link.id(), "/echo", &big).await.unwrap().bytes().await.unwrap(), big);
            let missing = a.link.request(&b.link.id(), "/nothing", &[]).await.err().unwrap();
            assert!(missing.contains("404"), "{missing}");
            assert_eq!(a.link.route(&b.link.id()), Some("lan"));

            // The list survives a restart (it is on disk).
            assert_eq!(load_devices(&a.link.dir).len(), 1);
            assert_eq!(load_key(&a.link.dir).unwrap().public().to_string(), a.link.id());

            // Once forgotten on one side, neither can ask the other anything.
            b.link.forget(&a.link.id());
            until("the connection is closed", || a.link.route(&b.link.id()).is_none()).await;
            assert!(a.link.request(&b.link.id(), "/hello", &[]).await.is_err());
            assert!(b.link.request(&a.link.id(), "/hello", &[]).await.is_err());
            a.close().await;
            b.close().await;
        });
    }

    #[test]
    fn nothing_is_connected_when_one_side_says_no() {
        one_side_says_no(Duration::ZERO);
    }

    #[test]
    fn a_no_after_the_others_yes_is_remembered_too() {
        one_side_says_no(Duration::from_millis(500));
    }

    /// `later`: how long after alpha's yes beta's owner says no.
    fn one_side_says_no(later: Duration) {
        run(async move {
            let (a, b) = (Computer::new("alpha", false).await, Computer::new("beta", false).await);
            meet(&a, &b);
            let (asker, asked) = (a.link.clone(), b.link.id());
            let asking = tauri::async_runtime::spawn(async move { asker.pair(&asked).await });
            until("both show the digits", || a.event("link-pair").is_some() && b.event("link-pair").is_some()).await;
            a.link.answer(&b.link.id(), true);
            tokio::time::sleep(later).await;
            b.link.answer(&a.link.id(), false);
            assert!(asking.await.unwrap().is_err());
            // Having been refused, alpha cannot make beta's owner look at it again right away.
            tokio::time::sleep(PAIR_GAP).await;
            let shown = lock(&b.host.events).iter().filter(|(e, _)| e == "link-pair").count();
            let again = a.link.pair(&b.link.id()).await.err().unwrap();
            assert!(again.contains("invite code"), "{again}");
            assert_eq!(lock(&b.host.events).iter().filter(|(e, _)| e == "link-pair").count(), shown);
            until("both were told", || a.event("link-pair-done").is_some() && b.event("link-pair-done").is_some()).await;
            assert_eq!(a.event("link-pair-done").unwrap()["ok"], false);
            assert!(!a.link.trusted_text(&b.link.id()) && !b.link.trusted_text(&a.link.id()));
            assert!(a.link.request(&b.link.id(), "/hello", &[]).await.is_err());
            a.close().await;
            b.close().await;
        });
    }

    #[test]
    fn a_computer_that_was_never_connected_gets_no_answer() {
        run(async {
            let (b, stranger) = (Computer::new("beta", false).await, Computer::new("stranger", false).await);
            meet(&b, &stranger);
            // The stranger decides on its own to trust beta; beta never agreed.
            let beta: EndpointId = b.link.id().parse().unwrap();
            stranger.link.trust(&beta, &json!({ "name": "beta" }));
            assert!(stranger.link.request(&b.link.id(), "/hello", &[]).await.is_err());
            assert!(b.event("link-pair").is_none());
            // A computer beta never heard on its network cannot even ask to connect.
            let far = Computer::new("far", false).await;
            far.link.heard(&b.link.id(), SocketAddr::from(([127, 0, 0, 1], b.link.port())));
            assert!(far.link.pair(&b.link.id()).await.is_err());
            assert!(b.event("link-pair").is_none());
            // A false announcement in a trusted computer's name does not hide the real one.
            b.link.heard(&stranger.link.id(), SocketAddr::from(([10, 255, 255, 1], 9)));
            assert!(lock(&b.link.hints)[&stranger.link.id().parse::<EndpointId>().unwrap()].len() == 2);
            far.close().await;
            b.close().await;
            stranger.close().await;
        });
    }

    /// Needs the internet (public discovery and relay servers):
    /// cargo test invite_code -- --ignored
    #[test]
    #[ignore]
    fn an_invite_code_connects_two_computers_and_works_once() {
        run(async {
            let (a, b, c) = (Computer::new("alpha", true).await, Computer::new("beta", true).await, Computer::new("gamma", true).await);
            let code = a.link.invite_start().await.unwrap();
            assert!(b.link.invite_join("AAAA-BBBB-CCCC").await.is_err());
            assert_eq!(b.link.invite_join(&code.to_lowercase()).await.unwrap(), "alpha");
            until("alpha trusts beta", || a.link.trusted_text(&b.link.id())).await;
            assert!(b.link.trusted_text(&a.link.id()));
            until("alpha's owner is told", || a.event("link-invite").is_some()).await;
            assert_eq!(a.event("link-invite").unwrap()["name"], "beta");
            let hello: Value = b.link.request(&a.link.id(), "/hello", &[]).await.unwrap().json().await.unwrap();
            assert_eq!(hello["name"], "alpha");
            // The code is used up.
            assert!(c.link.invite_join(&code).await.is_err());
            assert!(!a.link.trusted_text(&c.link.id()));
            a.close().await;
            b.close().await;
            c.close().await;
        });
    }

    #[test]
    fn invite_codes_survive_typing() {
        let code = new_invite_code();
        assert_eq!(code.len(), CODE_LEN);
        let shown = pretty_code(&code);
        assert_eq!(shown.len(), CODE_LEN + 2);
        assert_eq!(clean_code(&shown.to_lowercase()), Some(code.clone()));
        assert_eq!(clean_code(&format!(" {} ", shown.replace('-', " "))), Some(code));
        assert_eq!(clean_code("ABCD-EFGH"), None);
        assert_eq!(clean_code("ABCD-EFGH-JKL0"), None);
    }

    #[test]
    fn invite_keys_are_the_same_on_both_computers() {
        let (a, proof_a) = invite_keys("ABCDEFGHJKLM").unwrap();
        let (b, proof_b) = invite_keys("ABCDEFGHJKLM").unwrap();
        let (c, proof_c) = invite_keys("ABCDEFGHJKLN").unwrap();
        assert_eq!(a.public(), b.public());
        assert_eq!(proof_a, proof_b);
        assert_ne!(a.public(), c.public());
        assert_ne!(proof_a, proof_c);
    }

    #[test]
    fn invite_proof_is_bound_to_both_computers() {
        let (host, key) = invite_keys("ABCDEFGHJKLM").unwrap();
        let (joiner, other) = (SecretKey::generate().public(), SecretKey::generate().public());
        let proof = invite_proof(&key, &joiner, &host.public());
        assert_eq!(proof, invite_proof(&key, &joiner, &host.public()));
        assert_ne!(proof, invite_proof(&key, &other, &host.public()));
        assert_ne!(proof, invite_proof(&[7u8; 32], &joiner, &host.public()));
    }

    #[test]
    fn short_code_matches_on_both_sides_and_changes_with_the_keys() {
        let (a, b, m) = (SecretKey::generate().public(), SecretKey::generate().public(), SecretKey::generate().public());
        let (na, nb) = (random32(), random32());
        let code = short_code(&a, &b, &na, &nb);
        assert_eq!(code.len(), 7);
        assert_eq!(code, short_code(&a, &b, &na, &nb));
        // Someone in the middle gives each side a different pair of keys.
        assert_ne!(short_code(&a, &m, &na, &nb), short_code(&m, &b, &na, &nb));
    }

    #[test]
    fn hex_round_trips() {
        let bytes = random32();
        assert_eq!(unhex(&hex(&bytes)), Some(bytes.to_vec()));
        assert_eq!(unhex("abc"), None);
        assert_eq!(unhex("zz"), None);
    }

    #[test]
    fn flags_in_a_path_are_found_and_added() {
        assert_eq!(with_flag("/hello", "z"), "/hello?z=1");
        assert_eq!(with_flag("/x?a=1", "z"), "/x?a=1&z=1");
        assert!(has_flag("/x?a=1&z=1", "z") && has_flag("/x?z=1", "z"));
        assert!(!has_flag("/x?z=0", "z") && !has_flag("/x", "z") && !has_flag("/x?bz=1", "z") && !has_flag("/x?a=z", "z"));
        assert!(has_flag("/x?bz=1", "bz"));
    }

    #[test]
    fn only_text_that_shrinks_is_packed_and_it_unpacks_the_same() {
        let text = "a line of a conversation\n".repeat(400).into_bytes();
        let small = pack_if_smaller(&text).unwrap();
        assert!(small.len() * 5 < text.len());
        assert_eq!(unpack(&small, BODY_MAX).unwrap(), text);
        // A packed body is held to the same ceiling as a plain one.
        assert!(unpack(&small, text.len() - 1).is_none());
        assert_eq!(unpack(&small, text.len()).unwrap(), text);
        // Noise does not shrink: it is sent as it is.
        let mut noise = vec![0u8; 4000];
        blake3::Hasher::new().update(b"noise").finalize_xof().fill(&mut noise);
        assert!(pack_if_smaller(&noise).is_none());
        assert!(unpack(b"not zstd", BODY_MAX).is_none());
        // Small answers and failures are never packed.
        assert_eq!(packed_reply(Reply::ok(vec![b'a'; 100])).status, 200);
        assert_eq!(packed_reply(Reply::new(404, vec![b'a'; 5000])).status, 404);
        assert_eq!(packed_reply(Reply::ok(text)).status, 203);
    }

    #[test]
    fn big_answers_and_bodies_travel_packed_and_arrive_whole() {
        run(async {
            let (a, b) = (Computer::new("alpha", false).await, Computer::new("beta", false).await);
            connect(&a, &b).await;
            let text = "{\"path\":\"projects/x/abc.jsonl\",\"size\":12345}\n".repeat(2000).into_bytes();
            // The answer comes back packed (the request asks) and is unpacked for the caller.
            assert_eq!(b.link.request(&a.link.id(), "/echo", &text).await.unwrap().bytes().await.unwrap(), text);
            // A body is packed only for a computer known to unpack it.
            assert!(!b.link.can_unpack(&a.link.id()));
            assert_eq!(b.link.request_packed(&a.link.id(), "/echo", &text).await.unwrap().bytes().await.unwrap(), text);
            b.link.set_can_unpack(&a.link.id(), true);
            assert!(b.link.can_unpack(&a.link.id()));
            assert_eq!(b.link.request_packed(&a.link.id(), "/echo", &text).await.unwrap().bytes().await.unwrap(), text);
            // A request without the flag (an older computer) gets plain bytes.
            let (status, mut recv) = b.link.open_within(&a.link.id(), "/echo", &text, REQUEST_TIMEOUT).await.unwrap();
            assert_eq!(status, 200);
            assert_eq!(recv.read_to_end(ANSWER_MAX).await.unwrap(), text);
            // What it can unpack is learned again: forgotten when it goes away or is no longer heard.
            b.link.set_can_unpack(&a.link.id(), false);
            assert!(!b.link.can_unpack(&a.link.id()));
            b.link.set_can_unpack(&a.link.id(), true);
            b.link.forget(&a.link.id());
            assert!(!b.link.can_unpack(&a.link.id()));
            a.close().await;
            b.close().await;
        });
    }
}
