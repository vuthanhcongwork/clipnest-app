// settings.json, plus the secrets (OAuth tokens and the sync passphrase), which
// are kept in one Keychain item on macOS and in a file encrypted with DPAPI on
// Windows.
use std::fs;
use std::path::PathBuf;

use serde_json::{json, Map, Value};

use crate::native;

const HOTKEY: &str = if cfg!(windows) { "Control+Shift+V" } else { "Command+Shift+V" };
// Used by the trial version, which ran next to the old app.
const TRIAL_HOTKEY: &str = if cfg!(windows) { "Control+Shift+B" } else { "Command+Shift+B" };

pub struct Settings {
    file: PathBuf,
    data: Value,
    // Read on first use, so the Keychain is not touched while sync is off.
    secrets: Option<Map<String, Value>>,
}

fn defaults() -> Value {
    json!({
        "hotkey": HOTKEY,
        "overrideWinV": false,
        "maxItems": 500,
        "maxFileCopyMB": 20,
        "launchAtLogin": true,
        "pasteOnSelect": true,
        "recordIncognito": false,
        "ignoredApps": ["KeePass", "KeePassXC", "1Password", "Bitwarden", "Passwords"],
        "sync": { "provider": null, "intervalMin": 2, "syncFiles": true },
    })
}

fn merge(base: &mut Value, patch: &Value) {
    match (base, patch) {
        (Value::Object(base), Value::Object(patch)) => {
            for (key, value) in patch {
                merge(base.entry(key.clone()).or_insert(Value::Null), value);
            }
        }
        (base, patch) => *base = patch.clone(),
    }
}

impl Settings {
    pub fn open(dir: PathBuf) -> (Self, bool) {
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("settings.json");
        let saved = fs::read(&file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        let first_run = saved.is_none();
        let mut data = defaults();
        if let Some(saved) = saved {
            merge(&mut data, &saved);
            if data["hotkey"] == TRIAL_HOTKEY {
                data["hotkey"] = HOTKEY.into();
            }
        }
        if !data["deviceId"].is_string() {
            data["deviceId"] = uuid::Uuid::new_v4().to_string().into();
        }
        let settings = Settings { file, data, secrets: None };
        settings.save();
        (settings, first_run)
    }

    pub fn data(&self) -> &Value {
        &self.data
    }

    pub fn update(&mut self, patch: &Value) {
        merge(&mut self.data, patch);
        self.save();
    }

    fn save(&self) {
        let text = serde_json::to_string_pretty(&self.data).unwrap_or_default();
        if fs::write(&self.file, text).is_err() {
            eprintln!("cannot save settings");
        }
    }

    pub fn number(&self, key: &str, fallback: u64) -> u64 {
        self.data[key].as_u64().unwrap_or(fallback)
    }

    pub fn flag(&self, key: &str) -> bool {
        self.data[key].as_bool().unwrap_or(false)
    }

    pub fn text(&self, key: &str) -> String {
        self.data[key].as_str().unwrap_or_default().into()
    }

    pub fn provider(&self) -> Option<String> {
        self.data["sync"]["provider"].as_str().map(String::from)
    }

    fn secrets(&mut self) -> &mut Map<String, Value> {
        let dir = self.file.parent().map(PathBuf::from).unwrap_or_default();
        self.secrets.get_or_insert_with(|| {
            native::load_secrets(&dir)
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default()
        })
    }

    pub fn secret(&mut self, key: &str) -> Option<Value> {
        self.secrets().get(key).cloned()
    }

    pub fn set_secret(&mut self, key: &str, value: Option<Value>) -> Result<(), String> {
        let dir = self.file.parent().map(PathBuf::from).unwrap_or_default();
        let secrets = self.secrets();
        match value {
            Some(value) => secrets.insert(key.into(), value),
            None => secrets.remove(key),
        };
        let bytes = serde_json::to_vec(secrets).map_err(|e| e.to_string())?;
        native::save_secrets(&dir, &bytes)
    }

    // Kept next to the secrets so the panel can show a flag without the Keychain.
    pub fn has_passphrase(&self) -> bool {
        self.flag("hasPassphrase")
    }
}
