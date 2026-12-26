// AppKit and CoreGraphics calls, the counterpart of win.rs.
// Everything that touches windows must run on the main thread.
use std::ffi::c_void;
use std::sync::OnceLock;

use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
use objc2::{class, msg_send, sel};
use objc2_foundation::{NSData, NSPoint, NSRect, NSSize, NSString};
use tauri::WebviewWindow;

use crate::clip::Content;

#[link(name = "AppKit", kind = "framework")]
extern "C" {}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventCreateKeyboardEvent(source: *const c_void, key: u16, down: bool) -> *mut c_void;
    fn CGEventSetFlags(event: *mut c_void, flags: u64);
    fn CGEventPost(tap: u32, event: *mut c_void);
    fn CGWindowListCopyWindowInfo(options: u32, window: u32) -> *mut c_void;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(object: *mut c_void);
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
}

const TEXT: &str = "public.utf8-plain-text";
const HTML: &str = "public.html";
const PNG: &str = "public.png";
const TIFF: &str = "public.tiff";
const FILE_URL: &str = "public.file-url";
const PRIVATE_TYPES: [&str; 3] = [
    "org.nspasteboard.ConcealedType",
    "org.nspasteboard.TransientType",
    "com.agilebits.onepassword",
];

type Obj = Retained<AnyObject>;

fn ns(s: &str) -> Retained<NSString> {
    NSString::from_str(s)
}

fn pasteboard() -> Obj {
    unsafe { msg_send![class!(NSPasteboard), generalPasteboard] }
}

pub fn sequence_number() -> isize {
    autoreleasepool(|_| unsafe { msg_send![&*pasteboard(), changeCount] })
}

fn has_type(kind: &str) -> bool {
    let types: Option<Obj> = unsafe { msg_send![&*pasteboard(), types] };
    types.is_some_and(|t| unsafe { msg_send![&*t, containsObject: &*ns(kind)] })
}

fn string_for(kind: &str) -> Option<String> {
    let value: Option<Retained<NSString>> =
        unsafe { msg_send![&*pasteboard(), stringForType: &*ns(kind)] };
    value.map(|s| s.to_string())
}

fn data_for(kind: &str) -> Option<Vec<u8>> {
    let value: Option<Retained<NSData>> =
        unsafe { msg_send![&*pasteboard(), dataForType: &*ns(kind)] };
    value.map(|d| d.to_vec())
}

fn file_list() -> Vec<String> {
    let items: Option<Obj> = unsafe { msg_send![&*pasteboard(), pasteboardItems] };
    let Some(items) = items else { return vec![] };
    let count: usize = unsafe { msg_send![&*items, count] };
    (0..count)
        .filter_map(|i| unsafe {
            let item: Obj = msg_send![&*items, objectAtIndex: i];
            let text: Option<Retained<NSString>> =
                msg_send![&*item, stringForType: &*ns(FILE_URL)];
            let url: Option<Obj> = msg_send![class!(NSURL), URLWithString: &*text?];
            // Finder may use file-reference URLs; filePathURL turns them into real paths.
            let file: Option<Obj> = msg_send![&*url?, filePathURL];
            let path: Option<Retained<NSString>> = msg_send![&*file?, path];
            path.map(|p| p.to_string())
        })
        .collect()
}

// Any image data NSBitmapImageRep reads, as PNG with its pixel size.
fn to_png(data: &[u8]) -> Option<(Vec<u8>, isize, isize)> {
    let data = NSData::with_bytes(data);
    unsafe {
        let rep: Option<Obj> = msg_send![class!(NSBitmapImageRep), imageRepWithData: &*data];
        let rep = rep?;
        let width: isize = msg_send![&*rep, pixelsWide];
        let height: isize = msg_send![&*rep, pixelsHigh];
        let props: Obj = msg_send![class!(NSDictionary), dictionary];
        let png: Option<Retained<NSData>> =
            msg_send![&*rep, representationUsingType: 4usize, properties: &*props];
        Some((png?.to_vec(), width, height))
    }
}

// Browsers do not mark incognito copies here in a way that keeps them out.
pub fn read_clipboard(_incognito: bool) -> Option<Content> {
    autoreleasepool(|_| {
        if PRIVATE_TYPES.iter().any(|t| has_type(t)) {
            return None;
        }
        if has_type(FILE_URL) {
            let files = file_list();
            return (!files.is_empty()).then_some(Content::Files(files));
        }
        if let Some(text) = string_for(TEXT).filter(|t| !t.trim().is_empty()) {
            return Some(Content::Text(text, string_for(HTML)));
        }
        let data = data_for(PNG).or_else(|| data_for(TIFF))?;
        to_png(&data).map(|(png, w, h)| Content::Image(png, w, h))
    })
}

pub fn write_clipboard(content: &Content) -> Result<(), String> {
    autoreleasepool(|_| unsafe {
        let board = pasteboard();
        let _: isize = msg_send![&*board, clearContents];
        let ok: bool = match content {
            Content::Text(text, html) => {
                if let Some(html) = html {
                    let _: bool = msg_send![&*board, setString: &*ns(html), forType: &*ns(HTML)];
                }
                msg_send![&*board, setString: &*ns(text), forType: &*ns(TEXT)]
            }
            Content::Image(png, _, _) => {
                let data = NSData::with_bytes(png);
                msg_send![&*board, setData: &*data, forType: &*ns(PNG)]
            }
            Content::Files(paths) => {
                let urls: Obj = msg_send![class!(NSMutableArray), array];
                for path in paths {
                    let url: Obj = msg_send![class!(NSURL), fileURLWithPath: &*ns(path)];
                    let _: () = msg_send![&*urls, addObject: &*url];
                }
                msg_send![&*board, writeObjects: &*urls]
            }
        };
        ok.then_some(()).ok_or_else(|| "Không ghi được clipboard".into())
    })
}

// A picture scaled down to at most `width` points, as PNG.
pub fn thumbnail(data: &[u8], width: f64) -> Option<Vec<u8>> {
    autoreleasepool(|_| unsafe {
        let (png, pixels_wide, pixels_high) = to_png(data)?;
        if pixels_wide as f64 <= width {
            return Some(png);
        }
        let image: Option<Obj> =
            msg_send![msg_send![class!(NSImage), alloc], initWithData: &*NSData::with_bytes(&png)];
        let height = (pixels_high as f64 * width / pixels_wide as f64).max(1.0).round();
        draw(&*image?, NSSize::new(width, height))
    })
}

unsafe fn draw(image: &AnyObject, size: NSSize) -> Option<Vec<u8>> {
    let small: Obj = msg_send![msg_send![class!(NSImage), alloc], initWithSize: size];
    let _: () = msg_send![&*small, lockFocus];
    let _: () = msg_send![image, drawInRect: NSRect::new(NSPoint::new(0.0, 0.0), size)];
    let _: () = msg_send![&*small, unlockFocus];
    let tiff: Option<Retained<NSData>> = msg_send![&*small, TIFFRepresentation];
    to_png(&tiff?.to_vec()).map(|p| p.0)
}

// Asks a yes/no question. Main thread only.
pub fn confirm(message: &str, button: &str) -> bool {
    autoreleasepool(|_| unsafe {
        let app: Obj = msg_send![class!(NSApplication), sharedApplication];
        let _: () = msg_send![&*app, activateIgnoringOtherApps: true];
        let alert: Obj = msg_send![class!(NSAlert), new];
        let _: () = msg_send![&*alert, setMessageText: &*ns(message)];
        let _: Obj = msg_send![&*alert, addButtonWithTitle: &*ns(button)];
        let _: Obj = msg_send![&*alert, addButtonWithTitle: &*ns("Huỷ")];
        let answer: isize = msg_send![&*alert, runModal];
        answer == 1000 // first button
    })
}

pub fn activate_self() {
    autoreleasepool(|_| unsafe {
        let app: Obj = msg_send![class!(NSApplication), sharedApplication];
        let _: () = msg_send![&*app, activateIgnoringOtherApps: true];
    })
}

// The icon Finder shows for a path, as a small PNG.
pub fn file_icon(path: &str) -> Option<Vec<u8>> {
    autoreleasepool(|_| unsafe {
        let workspace: Obj = msg_send![class!(NSWorkspace), sharedWorkspace];
        let icon: Obj = msg_send![&*workspace, iconForFile: &*ns(path)];
        draw(&icon, NSSize::new(32.0, 32.0))
    })
}

// "Windows" are identified by the process id of the app that owns them.
pub fn foreground() -> isize {
    autoreleasepool(|_| unsafe {
        let workspace: Obj = msg_send![class!(NSWorkspace), sharedWorkspace];
        let app: Option<Obj> = msg_send![&*workspace, frontmostApplication];
        app.map_or(0, |a| {
            let pid: i32 = msg_send![&*a, processIdentifier];
            pid as isize
        })
    })
}

fn running_app(pid: i32) -> Option<Obj> {
    unsafe {
        msg_send![class!(NSRunningApplication), runningApplicationWithProcessIdentifier: pid]
    }
}

pub fn app_path(pid: isize) -> Option<String> {
    autoreleasepool(|_| unsafe {
        let url: Option<Obj> = msg_send![&*running_app(pid as i32)?, bundleURL];
        let path: Option<Retained<NSString>> = msg_send![&*url?, path];
        path.map(|p| p.to_string())
    })
}

pub fn activate(pid: isize) {
    autoreleasepool(|_| {
        if let Some(app) = running_app(pid as i32) {
            let _: bool = unsafe { msg_send![&*app, activateWithOptions: 2usize] };
        }
    })
}

// Needs the Accessibility permission; asking with the prompt option shows the
// system dialog the first time.
pub fn can_paste() -> bool {
    autoreleasepool(|_| unsafe {
        let yes: Obj = msg_send![class!(NSNumber), numberWithBool: true];
        let options: Obj = msg_send![
            class!(NSDictionary),
            dictionaryWithObject: &*yes,
            forKey: &*ns("AXTrustedCheckOptionPrompt")
        ];
        AXIsProcessTrustedWithOptions(Retained::as_ptr(&options).cast())
    })
}

pub fn send_paste() {
    const KEY_V: u16 = 9;
    const COMMAND: u64 = 0x10_0000;
    for down in [true, false] {
        unsafe {
            let event = CGEventCreateKeyboardEvent(std::ptr::null(), KEY_V, down);
            CGEventSetFlags(event, COMMAND);
            CGEventPost(1, event); // session event tap
            CFRelease(event);
        }
    }
}

const SERVICE: &str = "com.vuthanhcong.clipnest.tauri";
const ACCOUNT: &str = "secrets";

pub fn load_secrets(_dir: &std::path::Path) -> Option<Vec<u8>> {
    security_framework::passwords::get_generic_password(SERVICE, ACCOUNT).ok()
}

pub fn save_secrets(_dir: &std::path::Path, data: &[u8]) -> Result<(), String> {
    security_framework::passwords::set_generic_password(SERVICE, ACCOUNT, data)
        .map_err(|e| format!("Keychain: {e}"))
}

pub fn open(target: &str) {
    let _ = std::process::Command::new("/usr/bin/open").arg(target).spawn();
}

// Shows a file in Finder.
pub fn reveal(path: &str) {
    let _ = std::process::Command::new("/usr/bin/open").arg("-R").arg(path).spawn();
}

extern "C-unwind" fn yes(_: &AnyObject, _: Sel) -> Bool {
    Bool::YES
}

fn ns_window(window: &WebviewWindow) -> *mut c_void {
    window.ns_window().expect("NSWindow")
}

// Turns Tauri's window into a panel that takes the keyboard without activating
// this app, so the app being typed in stays in front.
pub fn make_panel(window: &WebviewWindow) {
    static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
    let class = CLASS.get_or_init(|| unsafe {
        let mut builder = ClassBuilder::new(c"ClipnestPanel", class!(NSPanel)).unwrap();
        builder.add_method(
            sel!(canBecomeKeyWindow),
            yes as extern "C-unwind" fn(_, _) -> _,
        );
        builder.register()
    });
    unsafe {
        let window: &AnyObject = &*ns_window(window).cast();
        AnyObject::set_class(window, class);
        let mask: usize = msg_send![window, styleMask];
        let _: () = msg_send![window, setStyleMask: mask | (1 << 7)]; // nonactivating panel
        // Changing the mask after creation does not update the window server's
        // "do not activate" flag, so set it directly where the method exists.
        let private = sel!(_setPreventsActivation:);
        let responds: bool = msg_send![window, respondsToSelector: private];
        if responds {
            let _: () = msg_send![window, _setPreventsActivation: true];
        }
        let _: () = msg_send![window, setHidesOnDeactivate: false];
        let _: () = msg_send![window, setLevel: 101isize]; // pop-up menu level
        // All spaces, and above full screen apps.
        let _: () = msg_send![window, setCollectionBehavior: (1usize | 256usize)];
    }
}

// Whether a window of the app `pid` reaches the bottom of `screen`, as in full
// screen. Half the width is enough, for the two halves of a split view.
unsafe fn fills_bottom(pid: i32, screen: NSRect, primary_height: f64) -> bool {
    const ON_SCREEN_WITHOUT_DESKTOP: u32 = 1 | 16;
    let list = CGWindowListCopyWindowInfo(ON_SCREEN_WITHOUT_DESKTOP, 0);
    // The array is ours to release, which Retained does.
    let Some(list) = Retained::from_raw(list.cast::<AnyObject>()) else {
        return false;
    };
    // Window bounds count from the top of the primary screen, downwards.
    let bottom = primary_height - screen.origin.y;
    let count: usize = msg_send![&*list, count];
    (0..count).any(|i| {
        let info: Obj = msg_send![&*list, objectAtIndex: i];
        let value = |dict: &AnyObject, key: &str| -> f64 {
            let number: Option<Obj> = msg_send![dict, objectForKey: &*ns(key)];
            number.map_or(0.0, |n| msg_send![&*n, doubleValue])
        };
        if value(&info, "kCGWindowOwnerPID") != f64::from(pid) || value(&info, "kCGWindowLayer") != 0.0 {
            return false;
        }
        let bounds: Option<Obj> = msg_send![&*info, objectForKey: &*ns("kCGWindowBounds")];
        let Some(bounds) = bounds else { return false };
        let (x, y) = (value(&bounds, "X"), value(&bounds, "Y"));
        let (width, height) = (value(&bounds, "Width"), value(&bounds, "Height"));
        let overlap = (x + width).min(screen.origin.x + screen.size.width) - x.max(screen.origin.x);
        (y + height - bottom).abs() <= 2.0
            && overlap >= screen.size.width / 2.0 - 8.0
            && height >= screen.size.height * 0.8
    })
}

// Docks the panel to the bottom of the screen the mouse is on, or of the one it
// is already on when it is open. It is `height` points tall plus, when `preview` is on, room for the preview.
// It stays clear of the Dock, except when the app in front fills the screen down
// to its bottom: then it goes to the bottom too, over the room kept for the Dock.
pub fn place_panel(window: &WebviewWindow, height: f64, preview: bool) {
    autoreleasepool(|_| unsafe {
        let window: &AnyObject = &*ns_window(window).cast();
        let visible: bool = msg_send![window, isVisible];
        let at: NSPoint = if visible {
            let f: NSRect = msg_send![window, frame];
            NSPoint::new(f.origin.x + f.size.width / 2.0, f.origin.y + f.size.height / 2.0)
        } else {
            msg_send![class!(NSEvent), mouseLocation]
        };
        let screens: Obj = msg_send![class!(NSScreen), screens];
        let count: usize = msg_send![&*screens, count];
        for i in 0..count {
            let screen: Obj = msg_send![&*screens, objectAtIndex: i];
            let f: NSRect = msg_send![&*screen, frame];
            let inside = at.x >= f.origin.x
                && at.x <= f.origin.x + f.size.width
                && at.y >= f.origin.y
                && at.y <= f.origin.y + f.size.height;
            if inside || i + 1 == count {
                let visible: NSRect = msg_send![&*screen, visibleFrame];
                let primary: Obj = msg_send![&*screens, objectAtIndex: 0usize];
                let primary: NSRect = msg_send![&*primary, frame];
                let area = if fills_bottom(foreground() as i32, f, primary.size.height) {
                    f
                } else {
                    visible
                };
                // From there up to the menu bar.
                let room = visible.origin.y + visible.size.height - area.origin.y;
                let extra = if preview { (room * 0.6).round().min(560.0) } else { 0.0 };
                let size = NSSize::new(area.size.width, (height + extra).min(room));
                let frame = NSRect::new(area.origin, size);
                let _: () = msg_send![window, setFrame: frame, display: true];
                break;
            }
        }
    })
}

pub fn show_panel(window: &WebviewWindow) {
    let address = ns_window(window) as usize;
    let _ = window.with_webview(move |webview| unsafe {
        let window: &AnyObject = &*(address as *const AnyObject);
        let webview: &AnyObject = &*webview.inner().cast::<AnyObject>();
        let _: () = msg_send![window, orderFrontRegardless];
        let _: () = msg_send![window, makeKeyWindow];
        let _: bool = msg_send![window, makeFirstResponder: webview];
    });
}

pub fn hide_panel(window: &WebviewWindow) {
    unsafe {
        let window: &AnyObject = &*ns_window(window).cast();
        let _: () = msg_send![window, orderOut: std::ptr::null::<AnyObject>()];
    }
}
