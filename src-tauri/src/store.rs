// History in items.json plus blobs/ and thumbs/, in the layout of
// src/main/store.js. Items stay as JSON so fields written by the Electron app
// survive a round trip through sync.
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::clip::Content;
use crate::native;

const INLINE_TEXT_LIMIT: usize = 8 * 1024;
pub const TOMBSTONE_TTL: u64 = 30 * 24 * 3600 * 1000;
pub const THUMB_WIDTH: f64 = 440.0;

pub struct Store {
    dir: PathBuf,
    device: String,
    pub items: Vec<Value>,
}

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

// Names that come from the cloud must not leave their folder.
pub fn safe_name(name: &str) -> bool {
    !name.is_empty() && !name.contains(['/', '\\']) && name != "." && name != ".."
}

pub fn blob_keys(item: &Value) -> Vec<String> {
    item["blobs"].as_array().into_iter().flatten()
        .filter_map(Value::as_str)
        .filter(|k| safe_name(k))
        .map(String::from)
        .collect()
}

pub fn deleted(item: &Value) -> bool {
    item["deleted"] == true
}

impl Store {
    pub fn open(dir: PathBuf, device: String) -> Self {
        let _ = fs::create_dir_all(dir.join("blobs"));
        let _ = fs::create_dir_all(dir.join("thumbs"));
        let items = fs::read(dir.join("items.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|v| v["items"].as_array().cloned())
            .unwrap_or_default();
        Store { dir, device, items }
    }

    pub fn save(&self) {
        let tmp = self.dir.join("items.json.tmp");
        let data = json!({ "version": 1, "items": self.items }).to_string();
        if fs::write(&tmp, data).and_then(|_| fs::rename(&tmp, self.dir.join("items.json"))).is_err() {
            eprintln!("cannot save history");
        }
    }

    pub fn blob(&self, name: &str) -> PathBuf {
        self.dir.join("blobs").join(name)
    }

    pub fn thumb(&self, id: &str) -> PathBuf {
        self.dir.join("thumbs").join(format!("{id}.png"))
    }

    // A copy of a synced file under its own name, for pasting.
    pub fn restored(&self, id: &str, blob: &str, name: &str) -> Option<PathBuf> {
        let name = Path::new(name).file_name()?;
        if !safe_name(id) || !safe_name(blob) || !self.blob(blob).exists() {
            return None;
        }
        let dir = self.dir.parent()?.join("restored").join(id);
        fs::create_dir_all(&dir).ok()?;
        let out = dir.join(name);
        if !out.exists() {
            fs::copy(self.blob(blob), &out).ok()?;
        }
        Some(out)
    }

    // Visible items, newest first, pinned ones before the rest.
    fn visible(&self) -> Vec<&Value> {
        let mut list: Vec<&Value> = self.items.iter().filter(|i| !deleted(i)).collect();
        list.sort_by_key(|i| {
            std::cmp::Reverse((i["pinned"].as_bool(), i["copiedAt"].as_u64()))
        });
        list
    }

    pub fn list(&self) -> Vec<Value> {
        let mut list: Vec<Value> = self.visible().into_iter().cloned().collect();
        for item in &mut list {
            if let Some(o) = item.as_object_mut() {
                o.remove("html");
            }
        }
        list
    }

    pub fn position(&self, id: &str) -> Option<usize> {
        self.items.iter().position(|i| i["id"] == id)
    }

    pub fn get(&self, id: &str) -> Result<&Value, String> {
        self.position(id)
            .map(|i| &self.items[i])
            .filter(|i| !deleted(i))
            .ok_or_else(|| "Không tìm thấy mục".into())
    }

    pub fn add(&mut self, content: Content, source: Value, max_file_bytes: u64) {
        let hash = {
            let mut h = Sha256::new();
            match &content {
                Content::Text(t, _) => { h.update("text"); h.update(t) }
                Content::Image(png, _, _) => { h.update("image"); h.update(png) }
                Content::Files(f) => { h.update("files"); h.update(f.join("|")) }
            }
            format!("{:x}", h.finalize())
        };
        if let Some(item) = self.items.iter_mut().find(|i| !deleted(i) && i["hash"] == hash.as_str()) {
            item["copiedAt"] = now().into();
            item["updatedAt"] = now().into();
            if !source.is_null() {
                item["source"] = source;
            }
            return self.save();
        }
        let id = uuid::Uuid::new_v4().to_string();
        let mut item = json!({
            "id": id, "hash": hash, "copiedAt": now(), "updatedAt": now(), "pinned": false,
            "device": self.device, "source": source, "blobs": [],
        });
        match content {
            Content::Text(text, html) => {
                item["type"] = "text".into();
                item["length"] = text.encode_utf16().count().into();
                item["preview"] = text.chars().take(600).collect::<String>().into();
                if let Some(html) = html.filter(|h| h.len() < 256 * 1024) {
                    item["html"] = html.into();
                }
                if text.len() > INLINE_TEXT_LIMIT {
                    let key = format!("{id}.txt");
                    let _ = fs::write(self.blob(&key), &text);
                    item["blobs"] = json!([key]);
                } else {
                    item["text"] = text.into();
                }
            }
            Content::Image(png, width, height) => {
                item["type"] = "image".into();
                item["width"] = width.into();
                item["height"] = height.into();
                let key = format!("{id}.png");
                let _ = fs::write(self.blob(&key), &png);
                if let Some(small) = native::thumbnail(&png, THUMB_WIDTH) {
                    let _ = fs::write(self.thumb(&id), small);
                }
                item["blobs"] = json!([key]);
            }
            Content::Files(paths) => {
                item["type"] = "files".into();
                if let Some(icon) = native::file_icon(&paths[0]) {
                    let _ = fs::write(self.thumb(&id), icon);
                }
                // Small files are copied, so they can be pasted later and synced.
                let mut budget = max_file_bytes;
                let mut blobs = vec![];
                let mut files = vec![];
                for (index, p) in paths.iter().enumerate() {
                    let meta = fs::metadata(p).ok();
                    let is_dir = meta.as_ref().is_some_and(|m| m.is_dir());
                    let exists = meta.is_some();
                    let size = meta.filter(|_| !is_dir).map_or(0, |m| m.len());
                    let mut file = json!({
                        "name": Path::new(p).file_name().map(|n| n.to_string_lossy()),
                        "path": p, "size": size, "isDir": is_dir,
                    });
                    if exists && !is_dir && size <= budget {
                        let key = format!("{id}_{index}");
                        if fs::copy(p, self.blob(&key)).is_ok() {
                            budget -= size;
                            file["blob"] = key.clone().into();
                            blobs.push(key);
                        }
                    }
                    files.push(file);
                }
                item["files"] = files.into();
                item["blobs"] = blobs.into();
            }
        }
        self.items.push(item);
        self.save();
    }

    pub fn full_text(&self, item: &Value) -> String {
        if let Some(text) = item["text"].as_str() {
            return text.into();
        }
        blob_keys(item)
            .first()
            .and_then(|key| fs::read_to_string(self.blob(key)).ok())
            .unwrap_or_default()
    }

    pub fn set(&mut self, id: &str, key: &str, value: Value) {
        if let Some(i) = self.position(id).filter(|&i| !deleted(&self.items[i])) {
            self.items[i][key] = value;
            self.items[i]["updatedAt"] = now().into();
            self.save();
        }
    }

    pub fn remove_files(&self, item: &Value) {
        for key in blob_keys(item) {
            let _ = fs::remove_file(self.blob(&key));
        }
        if let Some(id) = item["id"].as_str().filter(|id| safe_name(id)) {
            let _ = fs::remove_file(self.thumb(id));
            if let Some(dir) = self.dir.parent() {
                let _ = fs::remove_dir_all(dir.join("restored").join(id));
            }
        }
    }

    // Leaves a tombstone so that sync deletes the item on other machines too.
    pub fn remove(&mut self, id: &str) {
        let Some(i) = self.position(id).filter(|&i| !deleted(&self.items[i])) else { return };
        self.remove_files(&self.items[i]);
        self.items[i] = json!({
            "id": id, "deleted": true, "updatedAt": now(), "blobs": self.items[i]["blobs"],
        });
        self.save();
    }

    pub fn clear_unpinned(&mut self) {
        let ids: Vec<String> = self.visible().into_iter()
            .filter(|i| i["pinned"] != true)
            .filter_map(|i| i["id"].as_str().map(String::from))
            .collect();
        for id in ids {
            self.remove(&id);
        }
    }

    // Drops the oldest unpinned items above the limit and expired tombstones.
    pub fn prune(&mut self, max_items: usize) {
        let old: Vec<String> = self.visible().into_iter()
            .filter(|i| i["pinned"] != true)
            .skip(max_items)
            .filter_map(|i| i["id"].as_str().map(String::from))
            .collect();
        for id in old {
            self.remove(&id);
        }
        let cutoff = now().saturating_sub(TOMBSTONE_TTL);
        self.items.retain(|i| !deleted(i) || i["updatedAt"].as_u64().unwrap_or(0) >= cutoff);
        self.save();
    }
}
