// Takes over the history and settings of the first version of Clipnest, which
// was built on Electron. Its sign-in is encrypted in another way, so the user
// signs in again. The old folder is left as it is.
use std::path::Path;
use std::{fs, io};

use serde_json::Value;

// Folder name of the old version inside the user's application data.
pub const OLD_FOLDER: &str = if cfg!(windows) { "Clipboard Sync" } else { "Clipnest" };

fn copy_files(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_files(&entry.path(), &target)?;
        } else {
            fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

// Runs once: afterwards the new folder has its own settings.json, which is
// written last so that an interrupted copy starts over.
pub fn from_old_version(old: &Path, new: &Path) -> io::Result<bool> {
    if new.join("settings.json").exists() || !old.join("settings.json").exists() {
        return Ok(false);
    }
    if old.join("history").exists() {
        copy_files(&old.join("history"), &new.join("history"))?;
    }
    fs::create_dir_all(new)?;
    let mut settings: Value = serde_json::from_slice(&fs::read(old.join("settings.json"))?)?;
    if let Some(sync) = settings["sync"].as_object_mut() {
        sync.remove("provider");
        sync.remove("clients");
    }
    fs::write(new.join("settings.json"), settings.to_string())?;
    Ok(true)
}

#[test]
fn takes_over_history_and_settings_once() {
    let root = std::env::temp_dir().join(format!("clipnest-import-{}", uuid::Uuid::new_v4()));
    let (old, new) = (root.join("old"), root.join("new"));
    fs::create_dir_all(old.join("history/blobs")).unwrap();
    assert!(!from_old_version(&old, &new).unwrap());

    fs::write(old.join("history/items.json"), r#"{"version":1,"items":[{"id":"a","type":"text","text":"cũ"}]}"#).unwrap();
    fs::write(old.join("history/blobs/a.png"), "x").unwrap();
    fs::write(
        old.join("settings.json"),
        r#"{"hotkey":"Control+Alt+C","maxItems":42,"sync":{"provider":"gdrive","intervalMin":7,"clients":{"gdrive":{"clientSecret":"s"}}}}"#,
    ).unwrap();
    assert!(from_old_version(&old, &new).unwrap());
    let (settings, first_run) = crate::settings::Settings::open(new.clone());
    assert!(!first_run);
    assert_eq!(settings.text("hotkey"), "Control+Alt+C");
    assert_eq!(settings.number("maxItems", 0), 42);
    assert_eq!(settings.data()["sync"]["intervalMin"], 7);
    assert_eq!(settings.provider(), None);
    assert!(settings.data()["sync"]["clients"].is_null());
    let store = crate::store::Store::open(new.join("history"), "d".into());
    assert_eq!(store.full_text(store.get("a").unwrap()), "cũ");
    assert!(store.blob("a.png").exists());

    assert!(!from_old_version(&old, &new).unwrap());
    assert!(old.join("history/blobs/a.png").exists());
    fs::remove_dir_all(root).unwrap();
}
