// Two-way sync between the local store and one cloud provider. Remote layout,
// flat inside the app's private folder:
//   index.json   metadata of every item (+ tombstones), newest updatedAt wins
//   keyinfo.json salt + check value when end-to-end encryption is on
//   <blob key>   images, long text, copied files; immutable once uploaded
// Version 0.1 of the app (Electron) uses the same layout and encryption.
pub mod oauth;
pub mod providers;

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::sync::Mutex;

use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::{Aead, OsRng};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};

use crate::native;
use crate::store::{blob_keys, deleted, now, safe_name, Store, THUMB_WIDTH, TOMBSTONE_TTL};

const MAGIC: &[u8] = b"CBE1";
const CHECK: &[u8] = b"clipboard-sync";

pub trait Cloud {
    fn get(&mut self, name: &str) -> Result<Option<Vec<u8>>, String>;
    fn put(&mut self, name: &str, data: &[u8]) -> Result<(), String>;
    fn delete(&mut self, name: &str) -> Result<(), String>;
    // True when it is known, without asking for each file, that `name` is gone.
    fn lacks(&mut self, _name: &str) -> Result<bool, String> {
        Ok(false)
    }
}

pub type Key = [u8; 32];

// scrypt with Node's default cost.
fn derive(passphrase: &str, salt: &[u8]) -> Result<Key, String> {
    let params = scrypt::Params::new(14, 8, 1, 32).map_err(|e| e.to_string())?;
    let mut key = [0; 32];
    scrypt::scrypt(passphrase.as_bytes(), salt, &params, &mut key).map_err(|e| e.to_string())?;
    Ok(key)
}

// CBE1, iv (12), tag (16), data.
fn encrypt(key: &Key, data: &[u8]) -> Result<Vec<u8>, String> {
    let mut iv = [0; 12];
    OsRng.fill_bytes(&mut iv);
    let sealed = Aes256Gcm::new(key.into())
        .encrypt(Nonce::from_slice(&iv), data)
        .map_err(|_| "Không mã hoá được")?;
    let (body, tag) = sealed.split_at(sealed.len() - 16);
    Ok([MAGIC, &iv, tag, body].concat())
}

fn decrypt(key: &Key, data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() < 32 || !data.starts_with(MAGIC) {
        return Err("Dữ liệu mã hoá không hợp lệ".into());
    }
    let sealed = [&data[32..], &data[16..32]].concat();
    Aes256Gcm::new(key.into())
        .decrypt(Nonce::from_slice(&data[4..16]), sealed.as_slice())
        .map_err(|_| "Không giải mã được dữ liệu trên cloud".into())
}

pub fn prepare_key(cloud: &mut dyn Cloud, passphrase: Option<&str>) -> Result<Option<Key>, String> {
    let raw = cloud.get("keyinfo.json")?;
    let Some(passphrase) = passphrase.filter(|p| !p.is_empty()) else { return Ok(None) };
    let decode = |v: &Value| STANDARD.decode(v.as_str().unwrap_or_default()).map_err(|e| e.to_string());
    if let Some(raw) = raw {
        let info: Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
        let key = derive(passphrase, &decode(&info["salt"])?)?;
        if decrypt(&key, &decode(&info["check"])?).ok().as_deref() != Some(CHECK) {
            return Err("Mật khẩu mã hoá không khớp với dữ liệu trên cloud".into());
        }
        return Ok(Some(key));
    }
    let mut salt = [0; 16];
    OsRng.fill_bytes(&mut salt);
    let key = derive(passphrase, &salt)?;
    let info = json!({ "salt": STANDARD.encode(salt), "check": STANDARD.encode(encrypt(&key, CHECK)?) });
    cloud.put("keyinfo.json", info.to_string().as_bytes())?;
    Ok(Some(key))
}

fn encode(key: Option<&Key>, data: Vec<u8>) -> Result<Vec<u8>, String> {
    key.map_or_else(|| Ok(data.clone()), |k| encrypt(k, &data))
}

fn decode(key: Option<&Key>, data: Vec<u8>) -> Result<Vec<u8>, String> {
    if !data.starts_with(MAGIC) {
        return Ok(data);
    }
    let key = key.ok_or("Dữ liệu trên cloud đã mã hoá — nhập mật khẩu mã hoá trong Cài đặt")?;
    decrypt(key, &data)
}

fn updated(item: &Value) -> u64 {
    item["updatedAt"].as_u64().unwrap_or(0)
}

fn remote_blobs(item: &Value) -> Vec<String> {
    item["remoteBlobs"].as_array().into_iter().flatten()
        .filter_map(Value::as_str).map(String::from).collect()
}

// Local is newer: upload its blobs (if new) and return the remote metadata.
fn push(
    cloud: &mut dyn Cloud,
    store: &Mutex<Store>,
    key: Option<&Key>,
    local: &Value,
    remote: Option<&Value>,
    sync_files: bool,
) -> Result<Value, String> {
    let remote = remote.filter(|r| !deleted(r));
    if deleted(local) {
        for blob in remote.map(remote_blobs).unwrap_or_default() {
            let _ = cloud.delete(&blob);
        }
        return Ok(json!({ "id": local["id"], "deleted": true, "updatedAt": local["updatedAt"] }));
    }
    let mut uploaded = remote.map(remote_blobs).unwrap_or_default();
    for blob in blob_keys(local) {
        if uploaded.contains(&blob) || (local["type"] == "files" && !sync_files) {
            continue;
        }
        let path = store.lock().unwrap().blob(&blob);
        let Ok(data) = fs::read(path) else { continue };
        cloud.put(&blob, &encode(key, data)?)?;
        uploaded.push(blob);
    }
    let mut item = local.clone();
    item["remoteBlobs"] = uploaded.into();
    Ok(item)
}

// Same version on both sides: upload blobs this device has and the cloud does
// not, e.g. after an interrupted upload or once file sync is turned on.
fn push_missing(
    cloud: &mut dyn Cloud,
    store: &Mutex<Store>,
    key: Option<&Key>,
    local: &Value,
    remote: &mut Value,
    sync_files: bool,
) -> Result<bool, String> {
    if local["type"] == "files" && !sync_files {
        return Ok(false);
    }
    let mut uploaded = remote_blobs(remote);
    let mut sent = false;
    for blob in blob_keys(local) {
        let listed = uploaded.contains(&blob);
        if listed && !cloud.lacks(&blob)? {
            continue;
        }
        let path = store.lock().unwrap().blob(&blob);
        let Ok(data) = fs::read(path) else { continue };
        cloud.put(&blob, &encode(key, data)?)?;
        if !listed {
            uploaded.push(blob);
        }
        sent = true;
    }
    if sent {
        remote["remoteBlobs"] = uploaded.into();
    }
    Ok(sent)
}

// Downloads the blobs this device does not have yet and draws the thumbnail of
// a picture. Returns true when something new arrived.
fn fetch_blobs(
    cloud: &mut dyn Cloud,
    store: &Mutex<Store>,
    key: Option<&Key>,
    remote: &Value,
) -> Result<bool, String> {
    let mut arrived = false;
    for name in remote_blobs(remote).iter().filter(|n| safe_name(n)) {
        let path = store.lock().unwrap().blob(name);
        if path.exists() {
            continue;
        }
        if let Some(data) = cloud.get(name)? {
            fs::write(path, decode(key, data)?).map_err(|e| e.to_string())?;
            arrived = true;
        }
    }
    if remote["type"] == "image" {
        let id = remote["id"].as_str().filter(|i| safe_name(i));
        if let (Some(id), Some(blob)) = (id, blob_keys(remote).first()) {
            let (from, to) = {
                let store = store.lock().unwrap();
                (store.blob(blob), store.thumb(id))
            };
            if arrived || !to.exists() {
                if let Some(small) = fs::read(from).ok().and_then(|d| native::thumbnail(&d, THUMB_WIDTH)) {
                    arrived |= fs::write(to, small).is_ok();
                }
            }
        }
    }
    Ok(arrived)
}

// Remote is newer: download missing blobs. The caller stores the item.
fn pull(
    cloud: &mut dyn Cloud,
    store: &Mutex<Store>,
    key: Option<&Key>,
    remote: &Value,
) -> Result<Value, String> {
    if !deleted(remote) {
        fetch_blobs(cloud, store, key, remote)?;
    }
    let mut item = remote.clone();
    if let Some(fields) = item.as_object_mut() {
        fields.remove("remoteBlobs");
    }
    Ok(item)
}

// One round. Returns true when the local history changed. The store is only
// locked between network calls, so copying and pasting stay responsive.
pub fn run(
    cloud: &mut dyn Cloud,
    store: &Mutex<Store>,
    key: Option<&Key>,
    sync_files: bool,
) -> Result<bool, String> {
    let remote: Map<String, Value> = match cloud.get("index.json")? {
        Some(raw) => {
            let data = decode(key, raw)?;
            let mut index: Value = serde_json::from_slice(&data).map_err(|e| e.to_string())?;
            index["items"].as_object_mut().map(std::mem::take).ok_or("index.json không hợp lệ")?
        }
        None => Map::new(),
    };
    let local: HashMap<String, Value> = store.lock().unwrap().items.iter()
        .filter_map(|i| Some((i["id"].as_str()?.to_string(), i.clone())))
        .collect();

    let ids: BTreeSet<&String> = local.keys().chain(remote.keys()).collect();
    let mut merged = Map::new();
    let mut incoming = vec![];
    let mut dirty = false;
    let mut arrived = false;
    for id in ids {
        let (l, r) = (local.get(id), remote.get(id));
        match (l, r) {
            (Some(l), r) if r.is_none_or(|r| updated(l) > updated(r)) => {
                merged.insert(id.clone(), push(cloud, store, key, l, r, sync_files)?);
                dirty = true;
            }
            (Some(l), Some(r)) if updated(l) == updated(r) && !deleted(l) && !deleted(r) => {
                let mut item = r.clone();
                dirty |= push_missing(cloud, store, key, l, &mut item, sync_files)?;
                arrived |= fetch_blobs(cloud, store, key, &item)?;
                merged.insert(id.clone(), item);
            }
            (l, Some(r)) => {
                if l.is_none_or(|l| updated(r) > updated(l)) {
                    incoming.push(pull(cloud, store, key, r)?);
                }
                merged.insert(id.clone(), r.clone());
            }
            _ => {}
        }
    }

    let cutoff = now().saturating_sub(TOMBSTONE_TTL);
    let before = merged.len();
    merged.retain(|_, i| !deleted(i) || updated(i) >= cutoff);
    dirty |= merged.len() != before;

    if dirty {
        let text = json!({ "version": 1, "items": merged }).to_string();
        cloud.put("index.json", &encode(key, text.into_bytes())?)?;
    }

    let mut changed = arrived;
    let mut store = store.lock().unwrap();
    for item in incoming {
        let Some(id) = item["id"].as_str().map(String::from) else { continue };
        match store.position(&id) {
            // Changed here while downloading: the next round sends it.
            Some(i) if updated(&store.items[i]) >= updated(&item) => continue,
            Some(i) => {
                if deleted(&item) && !deleted(&store.items[i]) {
                    store.remove_files(&store.items[i]);
                }
                store.items[i] = item;
            }
            None => store.items.push(item),
        }
        changed = true;
    }
    if changed {
        store.save();
    }
    Ok(changed)
}

#[cfg(test)]
mod tests;
