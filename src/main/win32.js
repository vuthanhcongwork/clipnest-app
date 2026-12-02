// Thin Win32 bindings (via koffi) for what Electron's clipboard API cannot do:
// sequence numbers, file lists (CF_HDROP), privacy formats, the source app and
// sending Ctrl+V to the window that was active before the panel opened.
const koffi = require('koffi');

const user32 = koffi.load('user32.dll');
const kernel32 = koffi.load('kernel32.dll');
const shell32 = koffi.load('shell32.dll');

const CF_UNICODETEXT = 13;
const CF_HDROP = 15;
const GMEM_MOVEABLE = 0x0002;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const VK_CONTROL = 0x11;
const VK_SHIFT = 0x10;
const VK_V = 0x56;
const KEYEVENTF_KEYUP = 0x0002;

const GetClipboardSequenceNumber = user32.func('uint32 __stdcall GetClipboardSequenceNumber()');
const OpenClipboard = user32.func('int __stdcall OpenClipboard(intptr_t hWnd)');
const CloseClipboard = user32.func('int __stdcall CloseClipboard()');
const EmptyClipboard = user32.func('int __stdcall EmptyClipboard()');
const GetClipboardData = user32.func('intptr_t __stdcall GetClipboardData(uint32 format)');
const SetClipboardData = user32.func('intptr_t __stdcall SetClipboardData(uint32 format, intptr_t hMem)');
const IsClipboardFormatAvailable = user32.func('int __stdcall IsClipboardFormatAvailable(uint32 format)');
const RegisterClipboardFormatW = user32.func('uint32 __stdcall RegisterClipboardFormatW(const char16_t *name)');
const GetForegroundWindow = user32.func('intptr_t __stdcall GetForegroundWindow()');
const SetForegroundWindow = user32.func('int __stdcall SetForegroundWindow(intptr_t hWnd)');
const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr_t hWnd, _Out_ uint32 *pid)');
const keybd_event = user32.func('void __stdcall keybd_event(uint8 vk, uint8 scan, uint32 flags, uintptr_t extra)');
const GetAsyncKeyState = user32.func('int16 __stdcall GetAsyncKeyState(int vKey)');

const GlobalAlloc = kernel32.func('intptr_t __stdcall GlobalAlloc(uint32 flags, size_t bytes)');
const GlobalLock = kernel32.func('intptr_t __stdcall GlobalLock(intptr_t hMem)');
const GlobalUnlock = kernel32.func('int __stdcall GlobalUnlock(intptr_t hMem)');
const GlobalFree = kernel32.func('intptr_t __stdcall GlobalFree(intptr_t hMem)');
const RtlMoveMemory = kernel32.func('void __stdcall RtlMoveMemory(intptr_t dest, const uint8_t *src, size_t len)');
const OpenProcess = kernel32.func('intptr_t __stdcall OpenProcess(uint32 access, int inherit, uint32 pid)');
const CloseHandle = kernel32.func('int __stdcall CloseHandle(intptr_t h)');
const QueryFullProcessImageNameW = kernel32.func('int __stdcall QueryFullProcessImageNameW(intptr_t h, uint32 flags, _Out_ uint16_t *buf, _Inout_ uint32 *size)');

const DragQueryFileW = shell32.func('uint32 __stdcall DragQueryFileW(intptr_t hDrop, uint32 iFile, _Out_ uint16_t *buf, uint32 cch)');

// Formats that password managers and similar apps set to ask clipboard
// history tools not to record the content.
const PRIVATE_FORMATS = [
  'ExcludeClipboardContentFromMonitorProcessing',
  'Clipboard Viewer Ignore',
  'CanIncludeInClipboardHistory',
].map((name) => RegisterClipboardFormatW(name));

function sequenceNumber() {
  return GetClipboardSequenceNumber();
}

function isPrivateContent() {
  return PRIVATE_FORMATS.some((f) => IsClipboardFormatAvailable(f));
}

function withClipboard(fn) {
  for (let i = 0; i < 10; i++) {
    if (OpenClipboard(0)) {
      try {
        return fn();
      } finally {
        CloseClipboard();
      }
    }
    // Another process holds the clipboard; spin briefly.
    const until = Date.now() + 15;
    while (Date.now() < until) { /* wait */ }
  }
  throw new Error('Clipboard is busy');
}

function readFileList() {
  if (!IsClipboardFormatAvailable(CF_HDROP)) return [];
  return withClipboard(() => {
    const hDrop = GetClipboardData(CF_HDROP);
    if (!hDrop) return [];
    const count = DragQueryFileW(hDrop, 0xffffffff, null, 0);
    const files = [];
    for (let i = 0; i < count; i++) {
      const len = DragQueryFileW(hDrop, i, null, 0);
      const buf = new Uint16Array(len + 1);
      DragQueryFileW(hDrop, i, buf, len + 1);
      files.push(String.fromCharCode(...buf.subarray(0, len)));
    }
    return files;
  });
}

// Puts a CF_HDROP (DROPFILES + double-null-terminated UTF-16 paths) on the clipboard.
function writeFileList(paths) {
  const list = Buffer.from(paths.join('\0') + '\0\0', 'utf16le');
  const header = Buffer.alloc(20);
  header.writeUInt32LE(20, 0); // pFiles: offset of the list
  header.writeUInt32LE(1, 16); // fWide
  const data = Buffer.concat([header, list]);
  withClipboard(() => {
    EmptyClipboard();
    const hMem = GlobalAlloc(GMEM_MOVEABLE, data.length);
    const ptr = GlobalLock(hMem);
    RtlMoveMemory(ptr, data, data.length);
    GlobalUnlock(hMem);
    if (!SetClipboardData(CF_HDROP, hMem)) {
      GlobalFree(hMem);
      throw new Error('SetClipboardData failed');
    }
  });
}

function hasFiles() {
  return !!IsClipboardFormatAvailable(CF_HDROP);
}

function hasText() {
  return !!IsClipboardFormatAvailable(CF_UNICODETEXT);
}

function foregroundWindow() {
  return GetForegroundWindow();
}

function processPathOfWindow(hwnd) {
  if (!hwnd) return null;
  const pid = [0];
  GetWindowThreadProcessId(hwnd, pid);
  if (!pid[0]) return null;
  const h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid[0]);
  if (!h) return null;
  try {
    const buf = new Uint16Array(1024);
    const size = [buf.length];
    if (!QueryFullProcessImageNameW(h, 0, buf, size)) return null;
    return String.fromCharCode(...buf.subarray(0, size[0]));
  } finally {
    CloseHandle(h);
  }
}

function focusWindow(hwnd) {
  if (hwnd) SetForegroundWindow(hwnd);
}

// True while the left or right mouse button is held down anywhere on screen.
function mouseButtonDown() {
  return (GetAsyncKeyState(0x01) & 0x8000) !== 0 || (GetAsyncKeyState(0x02) & 0x8000) !== 0;
}

function sendPaste({ shift = false } = {}) {
  keybd_event(VK_CONTROL, 0, 0, 0);
  if (shift) keybd_event(VK_SHIFT, 0, 0, 0);
  keybd_event(VK_V, 0, 0, 0);
  keybd_event(VK_V, 0, KEYEVENTF_KEYUP, 0);
  if (shift) keybd_event(VK_SHIFT, 0, KEYEVENTF_KEYUP, 0);
  keybd_event(VK_CONTROL, 0, KEYEVENTF_KEYUP, 0);
}

module.exports = {
  sequenceNumber,
  isPrivateContent,
  readFileList,
  writeFileList,
  hasFiles,
  hasText,
  foregroundWindow,
  processPathOfWindow,
  focusWindow,
  mouseButtonDown,
  sendPaste,
};
