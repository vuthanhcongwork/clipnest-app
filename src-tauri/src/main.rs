// Clipnest on Tauri: history, panel, paste, settings and cloud sync.
// mac.rs and win.rs give the same functions for the two systems.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod clip;
mod import;
#[cfg_attr(windows, path = "win.rs")]
#[cfg_attr(target_os = "macos", path = "mac.rs")]
mod native;
mod settings;
mod store;
mod sync;
#[cfg(windows)]
mod winkey;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use clip::Content;
use settings::Settings;
use store::{blob_keys, safe_name, Store};

const PANEL_HEIGHT: f64 = 340.0;

enum Job {
    Soon(Duration), // sync after this delay
    Restart,        // provider, passphrase or interval changed
}

struct TrayItems {
    open: MenuItem<tauri::Wry>,
    status: MenuItem<tauri::Wry>,
    sync_now: MenuItem<tauri::Wry>,
}

struct Shared {
    store: Mutex<Store>,
    settings: Mutex<Settings>,
    status: Mutex<Value>,
    hotkey_error: Mutex<Option<String>>,
    tray: Mutex<Option<TrayItems>>,
    jobs: Sender<Job>,
    previous: AtomicIsize,
    ignore_seq: AtomicIsize,
    paused: AtomicBool,
}

// ---------------------------------------------------------------- windows

fn panel(app: &AppHandle) -> WebviewWindow {
    app.get_webview_window("panel").expect("panel window")
}

fn show(app: &AppHandle) {
    let window = panel(app);
    if window.is_visible().unwrap_or(false) {
        return;
    }
    app.state::<Shared>().previous.store(native::foreground(), Ordering::SeqCst);
    native::place_panel(&window, PANEL_HEIGHT, false);
    let _ = app.emit_to("panel", "panel:shown", ());
    native::show_panel(&window);
    #[cfg(windows)]
    win_panel::opened(app);
}

fn hide(app: &AppHandle) {
    let window = panel(app);
    if window.is_visible().unwrap_or(false) {
        #[cfg(windows)]
        win_panel::closed(app);
        let _ = app.emit_to("panel", "panel:hidden", ());
        native::hide_panel(&window);
    }
}

fn toggle(app: &AppHandle) {
    if panel(app).is_visible().unwrap_or(false) { hide(app) } else { show(app) }
}

fn open_settings(app: &AppHandle) {
    hide(app);
    // Creating a window from a command or menu handler freezes the app on
    // Windows: WebView2 waits for the event loop, which waits for the handler.
    #[cfg(windows)]
    {
        let app = app.clone();
        std::thread::spawn(move || show_settings(&app));
    }
    #[cfg(not(windows))]
    show_settings(app);
}

fn show_settings(app: &AppHandle) {
    let window = app.get_webview_window("settings").map_or_else(
        || {
            WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("settings.html".into()))
                .title("Clipnest — Cài đặt")
                .inner_size(760.0, 720.0)
                .build()
        },
        Ok,
    );
    match window {
        Ok(window) => {
            native::activate_self();
            let _ = window.show();
            let _ = window.set_focus();
        }
        Err(e) => eprintln!("cannot open settings: {e}"),
    }
}

// The Windows panel never takes focus on its own (like Win+V), so the app being
// typed in keeps its caret. While it is open, these keys are taken as hotkeys
// and forwarded to the page.
#[cfg(windows)]
mod win_panel {
    use super::*;
    use std::sync::atomic::AtomicU64;
    use tauri_plugin_global_shortcut::Shortcut;

    static OPENING: AtomicU64 = AtomicU64::new(0);
    static TYPING: AtomicBool = AtomicBool::new(false);

    fn keys() -> Vec<(String, Value)> {
        let mut keys: Vec<(String, Value)> = [
            ("ArrowLeft", json!({ "key": "ArrowLeft" })),
            ("ArrowRight", json!({ "key": "ArrowRight" })),
            ("Home", json!({ "key": "Home" })),
            ("End", json!({ "key": "End" })),
            ("Enter", json!({ "key": "Enter" })),
            ("Shift+Enter", json!({ "key": "Enter", "shiftKey": true })),
            ("Space", json!({ "key": " " })),
            ("Escape", json!({ "key": "Escape" })),
            ("Delete", json!({ "key": "Delete" })),
            ("Tab", json!({ "key": "Tab" })),
            ("Shift+Tab", json!({ "key": "Tab", "shiftKey": true })),
            ("Control+P", json!({ "key": "p", "ctrlKey": true })),
            ("Control+C", json!({ "key": "c", "ctrlKey": true })),
        ]
        .into_iter()
        .map(|(a, k)| (a.to_string(), k))
        .collect();
        for n in 1..=9 {
            keys.push((format!("Control+{n}"), json!({ "key": n.to_string(), "ctrlKey": true })));
        }
        // Letters and digits start a search, which needs real keyboard focus.
        for c in ('A'..='Z').chain('0'..='9') {
            keys.push((c.to_string(), json!({ "key": c.to_ascii_lowercase().to_string() })));
        }
        keys
    }

    // Registering from inside the hotkey handler would deadlock, so this runs
    // on its own thread.
    fn set_keys(app: &AppHandle, on: bool) {
        let app = app.clone();
        std::thread::spawn(move || {
            for (accelerator, _) in keys() {
                let shortcuts = app.global_shortcut();
                let _ = if on {
                    shortcuts.register(accelerator.as_str())
                } else {
                    shortcuts.unregister(accelerator.as_str())
                };
            }
        });
    }

    // Forwards a navigation key to the page. False for the main hotkey.
    pub fn navigate(app: &AppHandle, shortcut: &Shortcut) -> bool {
        let found = keys().into_iter().find(|(a, _)| a.parse::<Shortcut>().ok().as_ref() == Some(shortcut));
        let Some((_, key)) = found else { return false };
        let _ = app.emit_to("panel", "panel:key", key);
        true
    }

    // An unfocused window never gets a blur event, so watch for clicks outside
    // the panel and for another window coming to the front.
    pub fn opened(app: &AppHandle) {
        TYPING.store(false, Ordering::SeqCst);
        set_keys(app, true);
        let opening = OPENING.fetch_add(1, Ordering::SeqCst) + 1;
        let app = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(100));
            if OPENING.load(Ordering::SeqCst) != opening {
                return;
            }
            let window = panel(&app);
            let front = native::foreground();
            let other = front != 0
                && front != native::handle(&window)
                && front != app.state::<Shared>().previous.load(Ordering::SeqCst);
            if other || (native::mouse_button_down() && !native::mouse_inside(&window)) {
                let handle = app.clone();
                let _ = app.run_on_main_thread(move || hide(&handle));
                return;
            }
        });
    }

    pub fn closed(app: &AppHandle) {
        OPENING.fetch_add(1, Ordering::SeqCst);
        if !TYPING.swap(false, Ordering::SeqCst) {
            set_keys(app, false);
        }
        native::make_panel(&panel(app));
    }

    pub fn activate(app: &AppHandle) {
        let window = panel(app);
        if window.is_visible().unwrap_or(false) && !TYPING.swap(true, Ordering::SeqCst) {
            set_keys(app, false);
            native::focus_panel(&window);
        }
    }

    pub async fn override_win_v(app: AppHandle, enable: bool) -> Result<Value, String> {
        tauri::async_runtime::spawn_blocking(move || {
            let changed = winkey::set_win_v_freed(enable)?;
            app.state::<Shared>().settings.lock().unwrap().update(&json!({ "overrideWinV": enable }));
            let mut restarted = false;
            let question = "Windows chỉ áp dụng thay đổi này sau khi khởi động lại Explorer \
                (thanh taskbar và các cửa sổ File Explorer đang mở sẽ đóng rồi mở lại), \
                hoặc sau khi bạn đăng xuất. Khởi động lại Explorer ngay?";
            if changed && native::confirm(question, "") {
                winkey::restart_explorer();
                restarted = true;
            }
            // Explorer takes a few seconds to come back and release the hotkey.
            let mut error = register_hotkey(&app);
            for _ in 0..8 {
                if !restarted || error.is_none() {
                    break;
                }
                std::thread::sleep(Duration::from_secs(1));
                error = register_hotkey(&app);
            }
            Ok(json!({ "error": error, "pendingRestart": changed && !restarted }))
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

// ---------------------------------------------------------------- history

fn changed(app: &AppHandle) {
    let _ = app.emit("items:changed", ());
    let _ = app.state::<Shared>().jobs.send(Job::Soon(Duration::from_secs(5)));
}

fn is_browser(path: &str) -> bool {
    const BROWSERS: [&str; 8] = ["chrome", "msedge", "brave", "vivaldi", "opera", "browser", "chromium", "firefox"];
    let name = path.rsplit(['/', '\\']).next().unwrap_or_default().to_lowercase();
    BROWSERS.contains(&name.strip_suffix(".exe").unwrap_or(&name))
}

#[test]
fn knows_browsers_from_other_apps() {
    assert!(is_browser(r"C:\Program Files\Google\Chrome\Application\chrome.exe"));
    assert!(is_browser(r"C:\x\MSEDGE.EXE"));
    assert!(!is_browser(r"C:\Program Files\KeePassXC\KeePassXC.exe"));
}

fn capture(app: &AppHandle, icons: &Mutex<HashMap<String, Value>>) {
    let path = native::app_path(native::foreground());
    let incognito = path.as_deref().is_some_and(is_browser)
        && app.state::<Shared>().settings.lock().unwrap().flag("recordIncognito");
    let Some(content) = native::read_clipboard(incognito) else { return };
    let source = path.map_or(Value::Null, |path| {
        let name = std::path::Path::new(&path).file_stem()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let icon = icons.lock().unwrap().entry(path.clone()).or_insert_with(|| {
            native::file_icon(&path)
                .map(|png| format!("data:image/png;base64,{}", STANDARD.encode(png)))
                .into()
        }).clone();
        json!({ "name": name, "icon": icon })
    });
    let shared = app.state::<Shared>();
    let (ignored, max_items, max_file) = {
        let settings = shared.settings.lock().unwrap();
        let name = source["name"].as_str().unwrap_or_default().to_lowercase();
        let ignored = settings.data()["ignoredApps"].as_array().into_iter().flatten()
            .filter_map(Value::as_str)
            .any(|a| a.to_lowercase() == name);
        (ignored, settings.number("maxItems", 500) as usize, settings.number("maxFileCopyMB", 20))
    };
    if ignored {
        return;
    }
    {
        let mut store = shared.store.lock().unwrap();
        store.add(content, source, max_file * 1024 * 1024);
        store.prune(max_items);
    }
    changed(app);
}

// Polls the change count and captures only when it moves.
fn watch(app: AppHandle) {
    std::thread::spawn(move || {
        let icons = std::sync::Arc::new(Mutex::new(HashMap::new()));
        let mut last = native::sequence_number();
        eprintln!("watching the clipboard"); // test/windows-e2e.ps1 waits for this
        loop {
            std::thread::sleep(Duration::from_millis(400));
            let seq = native::sequence_number();
            if seq == last {
                continue;
            }
            last = seq;
            let shared = app.state::<Shared>();
            if shared.paused.load(Ordering::SeqCst) || seq == shared.ignore_seq.load(Ordering::SeqCst) {
                continue;
            }
            // Give the copying app a moment to finish putting all formats on.
            std::thread::sleep(Duration::from_millis(120));
            let handle = app.clone();
            let icons = icons.clone();
            let _ = app.run_on_main_thread(move || capture(&handle, &icons));
        }
    });
}

#[tauri::command]
fn items_list(shared: State<Shared>) -> Vec<Value> {
    shared.store.lock().unwrap().list()
}

#[tauri::command]
fn item_fulltext(shared: State<Shared>, id: String) -> Result<String, String> {
    let store = shared.store.lock().unwrap();
    Ok(store.full_text(store.get(&id)?))
}

fn content_of(store: &Store, id: &str, plain: bool) -> Result<Content, String> {
    let item = store.get(id)?;
    Ok(match item["type"].as_str() {
        Some("text") => Content::Text(
            store.full_text(item),
            item["html"].as_str().filter(|_| !plain).map(String::from),
        ),
        Some("image") => {
            let key = blob_keys(item).into_iter().next().ok_or("Không có ảnh")?;
            Content::Image(std::fs::read(store.blob(&key)).map_err(|e| e.to_string())?, 0, 0)
        }
        _ => {
            // The original file, else our copy (e.g. synced from another machine).
            let paths: Vec<String> = item["files"].as_array().into_iter().flatten()
                .filter_map(|f| {
                    let original = f["path"].as_str().filter(|p| std::path::Path::new(p).exists());
                    original.map(String::from).or_else(|| {
                        store.restored(id, f["blob"].as_str()?, f["name"].as_str()?)
                            .map(|p| p.to_string_lossy().into_owned())
                    })
                })
                .collect();
            if paths.is_empty() {
                return Err("Các file này không còn tồn tại trên máy".into());
            }
            Content::Files(paths)
        }
    })
}

#[tauri::command]
fn item_paste(app: AppHandle, id: String, plain: bool, copy_only: bool) -> Result<(), String> {
    let shared = app.state::<Shared>();
    {
        let mut store = shared.store.lock().unwrap();
        native::write_clipboard(&content_of(&store, &id, plain)?)?;
        shared.ignore_seq.store(native::sequence_number(), Ordering::SeqCst);
        store.set(&id, "copiedAt", store::now().into());
    }
    changed(&app);
    hide(&app);
    let paste = shared.settings.lock().unwrap().flag("pasteOnSelect");
    if copy_only || !paste || !native::can_paste() {
        return Ok(());
    }
    let previous = shared.previous.load(Ordering::SeqCst);
    if native::foreground() != previous {
        native::activate(previous);
    }
    // The keyboard returns to the app in front once the panel is gone.
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_millis(120));
        native::send_paste();
    });
    Ok(())
}

#[tauri::command]
fn item_reveal(app: AppHandle, id: String) -> Result<(), String> {
    {
        let shared = app.state::<Shared>();
        let store = shared.store.lock().unwrap();
        let item = store.get(&id)?;
        if item["type"] == "files" {
            let path = item["files"].as_array().into_iter().flatten()
                .filter_map(|f| f["path"].as_str())
                .find(|p| std::path::Path::new(p).exists());
            if let Some(path) = path {
                native::reveal(path);
            }
        } else if let Some(key) = blob_keys(item).first() {
            native::open(&store.blob(key).to_string_lossy());
        }
    }
    hide(&app);
    Ok(())
}

#[tauri::command]
fn item_pin(app: AppHandle, id: String, pinned: bool) {
    app.state::<Shared>().store.lock().unwrap().set(&id, "pinned", pinned.into());
    changed(&app);
}

#[tauri::command]
fn item_delete(app: AppHandle, id: String) {
    app.state::<Shared>().store.lock().unwrap().remove(&id);
    changed(&app);
}

#[tauri::command]
fn items_clear(app: AppHandle) {
    app.state::<Shared>().store.lock().unwrap().clear_unpinned();
    changed(&app);
}

#[tauri::command]
fn confirm_clear(message: String) -> bool {
    native::confirm(&message, "Xoá lịch sử")
}

#[tauri::command]
fn panel_hide(app: AppHandle) {
    hide(&app);
}

#[tauri::command]
fn panel_preview(app: AppHandle, open: bool) {
    let window = panel(&app);
    if !window.is_visible().unwrap_or(false) {
        return;
    }
    native::place_panel(&window, PANEL_HEIGHT, open);
}

// Gives the panel the keyboard, for typing a search.
#[tauri::command]
fn panel_activate(app: AppHandle) {
    #[cfg(windows)]
    win_panel::activate(&app);
    let _ = app;
}

#[tauri::command]
async fn settings_winv(app: AppHandle, enable: bool) -> Result<Value, String> {
    #[cfg(windows)]
    return win_panel::override_win_v(app, enable).await;
    #[cfg(not(windows))]
    {
        let _ = (app, enable);
        Err("Chỉ có trên Windows".into())
    }
}

// ---------------------------------------------------------------- settings

fn hotkey_label(hotkey: &str) -> String {
    hotkey.replace("Command", "Cmd").replace("Control", "Ctrl").replace("Super", "Win")
}

fn register_hotkey(app: &AppHandle) -> Option<String> {
    let shared = app.state::<Shared>();
    let (hotkey, win_v) = {
        let settings = shared.settings.lock().unwrap();
        let win_v = cfg!(windows) && settings.flag("overrideWinV");
        (if win_v { "Super+V".to_string() } else { settings.text("hotkey") }, win_v)
    };
    let shortcuts = app.global_shortcut();
    let _ = shortcuts.unregister_all();
    let error = shortcuts
        .register(hotkey.as_str())
        .err()
        .map(|e| format!("Không đặt được phím tắt {}: {e}", hotkey_label(&hotkey)));
    // Keep the regular hotkey working until Windows lets go of Win+V.
    if win_v && error.is_some() {
        let regular = shared.settings.lock().unwrap().text("hotkey");
        let _ = shortcuts.register(regular.as_str());
    }
    *shared.hotkey_error.lock().unwrap() = error.clone();
    if let Some(tray) = shared.tray.lock().unwrap().as_ref() {
        let _ = tray.open.set_text(format!("Mở lịch sử ({})", hotkey_label(&hotkey)));
    }
    error
}

fn apply_login_item(app: &AppHandle) {
    let wanted = app.state::<Shared>().settings.lock().unwrap().flag("launchAtLogin");
    let login = app.autolaunch();
    if login.is_enabled().unwrap_or(false) != wanted {
        let result = if wanted { login.enable() } else { login.disable() };
        if let Err(e) = result {
            eprintln!("cannot change the login item: {e}");
        }
    }
}

fn clients() -> Value {
    serde_json::from_str(include_str!(concat!(env!("OUT_DIR"), "/clients.json"))).unwrap_or_default()
}

#[tauri::command]
fn settings_open(app: AppHandle) {
    open_settings(&app);
}

#[tauri::command]
fn settings_get(app: AppHandle) -> Value {
    let shared = app.state::<Shared>();
    let settings = shared.settings.lock().unwrap();
    let mut data = settings.data().clone();
    let clients = clients();
    data["hasPassphrase"] = settings.has_passphrase().into();
    data["connectable"] = ["onedrive", "gdrive", "dropbox"].into_iter()
        .filter(|id| sync::providers::oauth(id, &clients[*id]).is_some())
        .collect::<Vec<_>>()
        .into();
    data["hotkeyError"] = shared.hotkey_error.lock().unwrap().clone().into();
    data["version"] = app.package_info().version.to_string().into();
    data["dataDir"] = app.path().app_data_dir().map(|p| p.display().to_string()).unwrap_or_default().into();
    data
}

#[tauri::command]
fn settings_update(app: AppHandle, patch: Value) -> Value {
    let shared = app.state::<Shared>();
    let old_hotkey = shared.settings.lock().unwrap().text("hotkey");
    shared.settings.lock().unwrap().update(&patch);
    let mut error = None;
    if patch["hotkey"].as_str().is_some_and(|h| h != old_hotkey) {
        error = register_hotkey(&app);
        if error.is_some() {
            shared.settings.lock().unwrap().update(&json!({ "hotkey": old_hotkey }));
            register_hotkey(&app);
        }
    }
    if !patch["launchAtLogin"].is_null() {
        apply_login_item(&app);
    }
    if !patch["sync"].is_null() {
        let _ = shared.jobs.send(Job::Restart);
    }
    json!({ "error": error })
}

#[tauri::command]
fn settings_passphrase(app: AppHandle, value: String) -> Result<(), String> {
    let shared = app.state::<Shared>();
    {
        let mut settings = shared.settings.lock().unwrap();
        settings.set_secret("passphrase", Some(value.clone().into()).filter(|_| !value.is_empty()))?;
        settings.update(&json!({ "hasPassphrase": !value.is_empty() }));
    }
    let _ = shared.jobs.send(Job::Restart);
    Ok(())
}

// ---------------------------------------------------------------- sync

fn set_status(app: &AppHandle, state: &str, error: Option<&str>) {
    let shared = app.state::<Shared>();
    let status = {
        let mut status = shared.status.lock().unwrap();
        status["state"] = state.into();
        status["error"] = error.into();
        if state == "idle" && status["pendingIdle"] == true {
            status["lastSync"] = store::now().into();
        }
        status["pendingIdle"] = (state == "syncing").into();
        status.clone()
    };
    let _ = app.emit("sync:status", &status);
    if let Some(tray) = shared.tray.lock().unwrap().as_ref() {
        let label = match state {
            "syncing" => "Đồng bộ: đang chạy…".to_string(),
            "error" => format!("Đồng bộ lỗi: {}", error.unwrap_or("").chars().take(60).collect::<String>()),
            "idle" => "Đồng bộ: OK".into(),
            _ => "Đồng bộ: chưa bật".into(),
        };
        let _ = tray.status.set_text(label);
        let _ = tray.sync_now.set_enabled(state != "off");
    };
}

fn connected(app: &AppHandle) -> bool {
    let shared = app.state::<Shared>();
    let mut settings = shared.settings.lock().unwrap();
    let signed_in = settings.provider().is_some_and(|id| settings.secret(&format!("tokens.{id}")).is_some());
    signed_in
}

// A valid access token, refreshed when the old one has expired.
fn access_token(app: &AppHandle, id: &str) -> Result<String, String> {
    let shared = app.state::<Shared>();
    let key = format!("tokens.{id}");
    let mut tokens = shared.settings.lock().unwrap().secret(&key).ok_or("Chưa đăng nhập")?;
    if store::now() >= tokens["expiresAt"].as_u64().unwrap_or(0) {
        let provider = sync::providers::oauth(id, &clients()[id])
            .ok_or("Bản cài này chưa hỗ trợ dịch vụ đã kết nối")?;
        tokens = sync::oauth::refresh(&provider, tokens["refreshToken"].as_str().unwrap_or_default())?;
        shared.settings.lock().unwrap().set_secret(&key, Some(tokens.clone()))?;
    }
    tokens["accessToken"].as_str().map(String::from).ok_or_else(|| "Chưa đăng nhập".into())
}

fn sync_once(app: &AppHandle, key: &mut Option<sync::Key>) -> Result<(), String> {
    let shared = app.state::<Shared>();
    let (id, passphrase, sync_files, max_items) = {
        let mut settings = shared.settings.lock().unwrap();
        let id = settings.provider().ok_or("Chưa đăng nhập")?;
        let passphrase = settings.secret("passphrase").and_then(|v| v.as_str().map(String::from));
        let files = settings.data()["sync"]["syncFiles"] != false;
        (id, passphrase, files, settings.number("maxItems", 500) as usize)
    };
    let mut cloud = sync::providers::Client::new(&id, access_token(app, &id)?);
    if key.is_none() {
        *key = sync::prepare_key(&mut cloud, passphrase.as_deref())?;
    }
    if sync::run(&mut cloud, &shared.store, key.as_ref(), sync_files)? {
        shared.store.lock().unwrap().prune(max_items);
        let _ = app.emit("items:changed", ());
    }
    Ok(())
}

// The only thread that talks to the cloud.
fn sync_worker(app: AppHandle, jobs: Receiver<Job>) {
    std::thread::spawn(move || {
        let mut key = None;
        let mut due: Option<Instant> = None;
        let mut enabled = false;
        let mut restart = true;
        loop {
            if restart {
                restart = false;
                key = None;
                enabled = connected(&app);
                set_status(&app, if enabled { "idle" } else { "off" }, None);
                due = enabled.then(|| Instant::now() + Duration::from_secs(1));
            }
            let wait = due.map_or(Duration::from_secs(3600), |d| d.saturating_duration_since(Instant::now()));
            match jobs.recv_timeout(wait) {
                Ok(Job::Restart) => restart = true,
                Ok(Job::Soon(delay)) => {
                    if enabled {
                        let at = Instant::now() + delay;
                        due = Some(due.map_or(at, |d| d.min(at)));
                    }
                }
                Err(RecvTimeoutError::Timeout) if due.is_some() => {
                    set_status(&app, "syncing", None);
                    match sync_once(&app, &mut key) {
                        Ok(()) => set_status(&app, "idle", None),
                        Err(e) => {
                            eprintln!("sync failed: {e}");
                            key = None;
                            set_status(&app, "error", Some(&e));
                        }
                    }
                    let minutes = app.state::<Shared>().settings.lock().unwrap().data()["sync"]["intervalMin"]
                        .as_u64().unwrap_or(2).max(1);
                    due = Some(Instant::now() + Duration::from_secs(minutes * 60));
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
    });
}

#[tauri::command]
fn sync_status(shared: State<Shared>) -> Value {
    shared.status.lock().unwrap().clone()
}

#[tauri::command]
fn sync_now(shared: State<Shared>) {
    let _ = shared.jobs.send(Job::Soon(Duration::ZERO));
}

#[tauri::command]
async fn sync_connect(app: AppHandle, id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let label = sync::providers::label(&id).ok_or("Dịch vụ không hợp lệ")?;
        let provider = sync::providers::oauth(&id, &clients()[&id])
            .ok_or_else(|| format!("Bản cài này chưa hỗ trợ {label}"))?;
        let tokens = sync::oauth::authorize(&provider, native::open)?;
        let shared = app.state::<Shared>();
        {
            let mut settings = shared.settings.lock().unwrap();
            settings.set_secret(&format!("tokens.{id}"), Some(tokens))?;
            settings.update(&json!({ "sync": { "provider": id } }));
        }
        let _ = shared.jobs.send(Job::Restart);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn sync_disconnect(shared: State<Shared>) -> Result<(), String> {
    {
        let mut settings = shared.settings.lock().unwrap();
        if let Some(id) = settings.provider().filter(|id| safe_name(id)) {
            settings.set_secret(&format!("tokens.{id}"), None)?;
        }
        settings.update(&json!({ "sync": { "provider": null } }));
    }
    let _ = shared.jobs.send(Job::Restart);
    Ok(())
}

// ---------------------------------------------------------------- start

fn tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Mở lịch sử", true, None::<&str>)?;
    let pause = CheckMenuItem::with_id(app, "pause", "Tạm dừng ghi clipboard", true, false, None::<&str>)?;
    let status = MenuItem::with_id(app, "status", "Đồng bộ: chưa bật", false, None::<&str>)?;
    let sync_now = MenuItem::with_id(app, "sync", "Đồng bộ ngay", false, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "Cài đặt…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Thoát", true, None::<&str>)?;
    let line = || PredefinedMenuItem::separator(app);
    let menu = Menu::with_items(
        app,
        &[&open, &pause, &line()?, &status, &sync_now, &line()?, &settings, &quit],
    )?;
    *app.state::<Shared>().tray.lock().unwrap() =
        Some(TrayItems { open, status, sync_now });
    TrayIconBuilder::new()
        .icon(app.default_window_icon().cloned().expect("icon"))
        .tooltip("Clipnest")
        .menu(&menu)
        // On Windows a left click opens the panel; macOS opens the menu.
        .show_menu_on_left_click(!cfg!(windows))
        .on_tray_icon_event(|tray, event| {
            use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
            let clicked = matches!(event, TrayIconEvent::Click {
                button: MouseButton::Left, button_state: MouseButtonState::Up, ..
            });
            if cfg!(windows) && clicked {
                toggle(tray.app_handle());
            }
        })
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open" => show(app),
            "pause" => app.state::<Shared>().paused.store(pause.is_checked().unwrap_or(false), Ordering::SeqCst),
            "sync" => {
                let _ = app.state::<Shared>().jobs.send(Job::Soon(Duration::ZERO));
            }
            "settings" => open_settings(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

fn image_type(path: &str) -> Option<&'static str> {
    let extension = std::path::Path::new(path).extension()?.to_str()?.to_ascii_lowercase();
    Some(match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "heic" => "image/heic",
        "tif" | "tiff" => "image/tiff",
        _ => return None,
    })
}

// Splits a request into its kind and name. macOS asks for clip://thumb/<id>; on
// Windows http://clip.localhost/thumb/<id> arrives as clip://localhost/thumb/<id>.
fn resource(uri: &tauri::http::Uri) -> Option<(&str, &str)> {
    let path = uri.path().trim_start_matches('/');
    let (kind, name) = match uri.host() {
        Some("localhost" | "clip.localhost") => path.split_once('/')?,
        host => (host?, path),
    };
    safe_name(name).then_some((kind, name))
}

#[test]
fn reads_picture_addresses_of_both_systems() {
    for address in ["clip://thumb/a", "clip://localhost/thumb/a", "http://clip.localhost/thumb/a"] {
        assert_eq!(resource(&address.parse().unwrap()), Some(("thumb", "a")), "{address}");
    }
    assert_eq!(resource(&"clip://localhost/blob/../a".parse().unwrap()), None);
}

// clip://thumb/<id> serves thumbnails, clip://blob/<key> full images and
// clip://file/<id> the picture of a copied image file.
fn serve(app: &AppHandle, uri: &tauri::http::Uri) -> Option<(&'static str, Vec<u8>)> {
    let (kind, name) = resource(uri)?;
    let shared = app.state::<Shared>();
    let (file, kind) = {
        let store = shared.store.lock().unwrap();
        match kind {
            "thumb" => (store.thumb(name), "image/png"),
            "blob" => (store.blob(name), "image/png"),
            // Only what is recorded for this item can be read, and only an image.
            "file" => {
                let first = &store.get(name).ok()?["files"][0];
                let path = std::path::PathBuf::from(first["path"].as_str()?);
                let kind = image_type(first["name"].as_str()?)?;
                // Our copy first: on another device the same path may be another file.
                let copy = first["blob"].as_str().filter(|b| safe_name(b)).map(|b| store.blob(b));
                (copy.filter(|c| c.exists()).unwrap_or(path), kind)
            }
            _ => return None,
        }
    };
    std::fs::read(file).ok().map(|body| (kind, body))
}

fn main() {
    let app = tauri::Builder::default()
        // A second launch opens the settings of the one already running.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| open_settings(app)))
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        #[cfg(windows)]
                        if win_panel::navigate(app, shortcut) {
                            return;
                        }
                        let _ = shortcut;
                        toggle(app);
                    }
                })
                .build(),
        )
        .register_uri_scheme_protocol("clip", |ctx, request| {
            let body = serve(ctx.app_handle(), request.uri());
            let status = if body.is_some() { 200 } else { 404 };
            let (kind, body) = body.unwrap_or(("text/plain", vec![]));
            tauri::http::Response::builder()
                .status(status)
                .header("Content-Type", kind)
                .body(body)
                .unwrap()
        })
        .invoke_handler(tauri::generate_handler![
            items_list, item_fulltext, item_paste, item_reveal, item_pin, item_delete,
            items_clear, confirm_clear, panel_hide, panel_preview, panel_activate, settings_winv, settings_open, settings_get,
            settings_update, settings_passphrase, sync_status, sync_now, sync_connect,
            sync_disconnect
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            let dir = app.path().app_data_dir()?;
            let old = app.path().data_dir()?.join(import::OLD_FOLDER);
            let imported = import::from_old_version(&old, &dir).unwrap_or_else(|e| {
                eprintln!("cannot take over the old history: {e}");
                false
            });
            let (settings, first_run) = Settings::open(dir.clone());
            let store = Store::open(dir.join("history"), settings.text("deviceId"));
            let (jobs, receiver) = mpsc::channel();
            app.manage(Shared {
                store: Mutex::new(store),
                settings: Mutex::new(settings),
                status: Mutex::new(json!({ "state": "off", "lastSync": null, "error": null })),
                hotkey_error: Mutex::new(None),
                tray: Mutex::new(None),
                jobs,
                previous: AtomicIsize::new(0),
                ignore_seq: AtomicIsize::new(-1),
                paused: AtomicBool::new(false),
            });
            native::make_panel(&panel(app.handle()));
            tray(app)?;
            register_hotkey(app.handle());
            watch(app.handle().clone());
            sync_worker(app.handle().clone(), receiver);
            if first_run || imported {
                apply_login_item(app.handle());
            }
            // Only a menu bar icon shows, so greet new users with settings.
            if first_run {
                open_settings(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Windows watches the foreground window instead (win_panel).
            if cfg!(target_os = "macos")
                && window.label() == "panel"
                && matches!(event, WindowEvent::Focused(false))
            {
                hide(window.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("cannot start Clipnest");
    app.run(|_app, _event| {
        // Opening the app again from Finder or Launchpad.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = _event {
            open_settings(_app);
        }
    });
}
