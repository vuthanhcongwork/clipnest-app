// Win32 side of the app, the counterpart of mac.rs.
use std::ffi::c_void;
use std::io::Cursor;
use std::path::Path;
use std::ptr::null;

use clipboard_win::{options, raw, Clipboard};
use image::ImageFormat;
use tauri::WebviewWindow;
use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, POINT, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    DeleteObject, GetDC, GetDIBits, ReleaseDC, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS,
};
use windows_sys::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB,
};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, keybd_event, KEYEVENTF_KEYUP, VK_CONTROL, VK_LBUTTON, VK_MENU,
    VK_RBUTTON, VK_SHIFT,
};
use windows_sys::Win32::UI::Shell::{SHGetFileInfoW, ShellExecuteW, SHFILEINFOW, SHGFI_ICON};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    DestroyIcon, GetCursorPos, GetForegroundWindow, GetIconInfo, GetWindowRect,
    GetWindowThreadProcessId,
    MessageBoxW, SetForegroundWindow, SetWindowPos, ShowWindow, HWND_TOPMOST, ICONINFO, IDYES,
    MB_ICONQUESTION, MB_SETFOREGROUND, MB_TOPMOST, MB_YESNO, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOSIZE, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE, SW_SHOWNORMAL,
};

use crate::clip::Content;

const CF_DIB: u32 = 8;
const CF_HDROP: u32 = 15;
// Set by password managers to ask clipboard history tools not to record.
const PRIVATE_FORMATS: [&str; 2] = [
    "ExcludeClipboardContentFromMonitorProcessing",
    "Clipboard Viewer Ignore",
];
// A zero here asks the same. Chromium sets it alike for incognito tabs and for
// passwords copied from its own password manager, so the two look the same.
const HISTORY_FORMAT: &str = "CanIncludeInClipboardHistory";

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn format(name: &str) -> u32 {
    raw::register_format(name).map_or(0, |f| f.get())
}

pub fn sequence_number() -> isize {
    raw::seq_num().map_or(0, |n| n.get() as isize)
}

fn open_clipboard() -> Option<Clipboard> {
    Clipboard::new_attempts(10).ok()
}

fn kept_out_of_history() -> bool {
    let id = format(HISTORY_FORMAT);
    if !raw::is_format_avail(id) {
        return false;
    }
    let mut value = vec![];
    // Unreadable counts as a no.
    raw::get_vec(id, &mut value).is_err() || value.iter().take(4).all(|b| *b == 0)
}

// `incognito`: also take what a browser wants kept out of the history.
pub fn read_clipboard(incognito: bool) -> Option<Content> {
    let _open = open_clipboard()?;
    if PRIVATE_FORMATS.iter().any(|f| raw::is_format_avail(format(f))) {
        return None;
    }
    if !incognito && kept_out_of_history() {
        return None;
    }
    if raw::is_format_avail(CF_HDROP) {
        let mut files: Vec<String> = vec![];
        raw::get_file_list(&mut files).ok()?;
        return (!files.is_empty()).then_some(Content::Files(files));
    }
    let mut text = vec![];
    if raw::get_string(&mut text).is_ok() {
        let text = String::from_utf8_lossy(&text).into_owned();
        if !text.trim().is_empty() {
            let mut html = vec![];
            let html = raw::get_html(format("HTML Format"), &mut html)
                .ok()
                .map(|_| String::from_utf8_lossy(&html).into_owned());
            return Some(Content::Text(text, html));
        }
    }
    let mut data = vec![];
    if raw::get_vec(format("PNG"), &mut data).is_err() {
        data.clear();
        raw::get_bitmap(&mut data).ok()?;
    }
    let picture = image::load_from_memory(&data).ok()?;
    let (width, height) = (picture.width() as isize, picture.height() as isize);
    Some(Content::Image(png(&picture)?, width, height))
}

pub fn write_clipboard(content: &Content) -> Result<(), String> {
    let _open = open_clipboard().ok_or("Clipboard đang bận")?;
    let failed = |_| "Không ghi được clipboard".to_string();
    raw::empty().map_err(failed)?;
    match content {
        Content::Text(text, html) => {
            raw::set_string_with(text, options::NoClear).map_err(failed)?;
            if let Some(html) = html {
                let _ = raw::set_html_with(format("HTML Format"), html, options::NoClear);
            }
        }
        Content::Image(data, _, _) => {
            raw::set_without_clear(format("PNG"), data).map_err(failed)?;
            // Most apps read the classic bitmap: the BMP file minus its header.
            if let Ok(picture) = image::load_from_memory(data) {
                let mut bmp = Cursor::new(vec![]);
                if picture.to_rgb8().write_to(&mut bmp, ImageFormat::Bmp).is_ok() {
                    let _ = raw::set_without_clear(CF_DIB, &bmp.into_inner()[14..]);
                }
            }
        }
        Content::Files(paths) => {
            raw::set_file_list_with(paths, options::NoClear).map_err(failed)?;
        }
    }
    Ok(())
}

fn png(picture: &image::DynamicImage) -> Option<Vec<u8>> {
    let mut out = Cursor::new(vec![]);
    picture.write_to(&mut out, ImageFormat::Png).ok()?;
    Some(out.into_inner())
}

pub fn thumbnail(data: &[u8], width: f64) -> Option<Vec<u8>> {
    let picture = image::load_from_memory(data).ok()?;
    if picture.width() as f64 <= width {
        return png(&picture);
    }
    png(&picture.thumbnail(width as u32, u32::MAX))
}

// The icon Explorer shows for a path, as PNG.
pub fn file_icon(path: &str) -> Option<Vec<u8>> {
    unsafe {
        let mut info: SHFILEINFOW = std::mem::zeroed();
        let size = size_of::<SHFILEINFOW>() as u32;
        if SHGetFileInfoW(wide(path).as_ptr(), 0, &mut info, size, SHGFI_ICON) == 0 {
            return None;
        }
        let mut parts: ICONINFO = std::mem::zeroed();
        let ok = GetIconInfo(info.hIcon, &mut parts);
        DestroyIcon(info.hIcon);
        if ok == 0 {
            return None;
        }
        let side = 32i32;
        let mut header: BITMAPINFO = std::mem::zeroed();
        header.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
        header.bmiHeader.biWidth = side;
        header.bmiHeader.biHeight = -side; // top-down
        header.bmiHeader.biPlanes = 1;
        header.bmiHeader.biBitCount = 32;
        let mut pixels = vec![0u8; (side * side * 4) as usize];
        let screen = GetDC(std::ptr::null_mut());
        let lines = GetDIBits(
            screen, parts.hbmColor, 0, side as u32, pixels.as_mut_ptr().cast(),
            &mut header, DIB_RGB_COLORS,
        );
        ReleaseDC(std::ptr::null_mut(), screen);
        DeleteObject(parts.hbmColor);
        DeleteObject(parts.hbmMask);
        if lines == 0 {
            return None;
        }
        // BGRA to RGBA; icons without an alpha channel are opaque.
        let opaque = pixels.chunks(4).all(|p| p[3] == 0);
        for p in pixels.chunks_mut(4) {
            p.swap(0, 2);
            if opaque {
                p[3] = 255;
            }
        }
        let picture = image::RgbaImage::from_raw(side as u32, side as u32, pixels)?;
        png(&picture.into())
    }
}

// Windows are identified by their handle.
pub fn foreground() -> isize {
    unsafe { GetForegroundWindow() as isize }
}

pub fn app_path(window: isize) -> Option<String> {
    unsafe {
        let mut pid = 0;
        GetWindowThreadProcessId(window as *mut c_void, &mut pid);
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let mut name = [0u16; 1024];
        let mut length = name.len() as u32;
        let ok = QueryFullProcessImageNameW(process, 0, name.as_mut_ptr(), &mut length);
        CloseHandle(process);
        (ok != 0).then(|| String::from_utf16_lossy(&name[..length as usize]))
    }
}

pub fn activate(window: isize) {
    unsafe { SetForegroundWindow(window as *mut c_void) };
}

pub fn can_paste() -> bool {
    true
}

fn key(code: u16, up: bool) {
    let flags = if up { KEYEVENTF_KEYUP } else { 0 };
    unsafe { keybd_event(code as u8, 0, flags, 0) };
}

pub fn send_paste() {
    // Keys still held from the hotkey or Shift+Enter would change Ctrl+V.
    for held in [VK_SHIFT, VK_MENU] {
        key(held, true);
    }
    key(VK_CONTROL, false);
    key(b'V' as u16, false);
    key(b'V' as u16, true);
    key(VK_CONTROL, true);
}

pub fn mouse_button_down() -> bool {
    unsafe {
        [VK_LBUTTON, VK_RBUTTON].iter().any(|&k| GetAsyncKeyState(k as i32) < 0)
    }
}

pub fn mouse_inside(window: &WebviewWindow) -> bool {
    let mut p = POINT { x: 0, y: 0 };
    unsafe { GetCursorPos(&mut p) };
    let (Ok(at), Ok(size)) = (window.outer_position(), window.outer_size()) else { return true };
    p.x >= at.x && p.x < at.x + size.width as i32 && p.y >= at.y && p.y < at.y + size.height as i32
}

pub fn handle(window: &WebviewWindow) -> isize {
    window.hwnd().map_or(0, |h| h.0 as isize)
}

// The panel stays on top and out of the taskbar, and does not take focus.
pub fn make_panel(window: &WebviewWindow) {
    let _ = window.set_skip_taskbar(true);
    let _ = window.set_always_on_top(true);
    let _ = window.set_focusable(false);
}

// Docks the panel to the bottom of the work area of the screen under the mouse,
// or of the screen it is already on when it is open.
pub fn place_panel(window: &WebviewWindow, height: f64, preview: bool) {
    let monitor = if window.is_visible().unwrap_or(false) {
        window.current_monitor().ok().flatten()
    } else {
        window.cursor_position().ok().and_then(|p| window.monitor_from_point(p.x, p.y).ok().flatten())
    };
    let monitor = monitor.or_else(|| window.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let area = monitor.work_area();
    let scale = monitor.scale_factor();
    let room = area.size.height as f64 / scale;
    let extra = if preview { (room * 0.6).round().min(560.0) } else { 0.0 };
    let pixels = ((height + extra).min(room) * scale).round() as u32;
    let top = area.position.y + area.size.height as i32 - pixels as i32;
    // Position and size change in one step: in between, the panel could lie
    // mostly on a screen below with another scale, and Windows would rescale it.
    let (left, right) = (area.position.x, area.position.x + area.size.width as i32);
    let bottom = top + pixels as i32;
    let hwnd = handle(window) as *mut c_void;
    // Arriving from a screen with another scale still rescales it once.
    for _ in 0..3 {
        unsafe {
            SetWindowPos(
                hwnd, std::ptr::null_mut(), left, top, right - left, bottom - top,
                SWP_NOACTIVATE | SWP_NOZORDER,
            );
            let mut now: RECT = std::mem::zeroed();
            GetWindowRect(hwnd, &mut now);
            if (now.left, now.top, now.right, now.bottom) == (left, top, right, bottom) {
                break;
            }
        }
    }
}

pub fn show_panel(window: &WebviewWindow) {
    let hwnd = handle(window) as *mut c_void;
    unsafe {
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
    }
}

pub fn hide_panel(window: &WebviewWindow) {
    unsafe { ShowWindow(handle(window) as *mut c_void, SW_HIDE) };
}

pub fn focus_panel(window: &WebviewWindow) {
    let _ = window.set_focusable(true);
    let _ = window.set_focus();
}

pub fn activate_self() {}

// `button` is unused: Windows labels the buttons Yes and No.
pub fn confirm(message: &str, _button: &str) -> bool {
    let style = MB_YESNO | MB_ICONQUESTION | MB_TOPMOST | MB_SETFOREGROUND;
    unsafe {
        MessageBoxW(std::ptr::null_mut(), wide(message).as_ptr(), wide("Clipnest").as_ptr(), style)
            == IDYES
    }
}

pub fn open(target: &str) {
    unsafe {
        ShellExecuteW(
            std::ptr::null_mut(), wide("open").as_ptr(), wide(target).as_ptr(),
            null(), null(), SW_SHOWNORMAL,
        );
    }
}

// Shows a file in Explorer.
pub fn reveal(path: &str) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("explorer.exe")
        .raw_arg(format!("/select,\"{path}\""))
        .spawn();
}

// DPAPI ties the file to the Windows account.
fn crypt(data: &[u8], protect: bool) -> Option<Vec<u8>> {
    unsafe {
        let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = if protect {
            CryptProtectData(&input, null(), null(), null(), null(), 0, &mut output)
        } else {
            CryptUnprotectData(&input, std::ptr::null_mut(), null(), null(), null(), 0, &mut output)
        };
        if ok == 0 {
            return None;
        }
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Some(result)
    }
}

pub fn load_secrets(dir: &Path) -> Option<Vec<u8>> {
    crypt(&std::fs::read(dir.join("secrets.bin")).ok()?, false)
}

pub fn save_secrets(dir: &Path, data: &[u8]) -> Result<(), String> {
    let sealed = crypt(data, true).ok_or("Không mã hoá được bí mật (DPAPI)")?;
    std::fs::write(dir.join("secrets.bin"), sealed).map_err(|e| e.to_string())
}
