// macOS counterpart of win32.js: the same functions on top of AppKit and
// CoreGraphics, called through the Objective-C runtime with koffi. "Windows"
// are identified by the process id of the app that owns them.
const koffi = require('koffi');

const objc = koffi.load('/usr/lib/libobjc.A.dylib');
koffi.load('/System/Library/Frameworks/AppKit.framework/AppKit');
const graphics = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics');
const foundation = koffi.load('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation');

const getClass = objc.func('intptr_t objc_getClass(const char *name)');
const selector = objc.func('intptr_t sel_registerName(const char *name)');
const poolPush = objc.func('intptr_t objc_autoreleasePoolPush()');
const poolPop = objc.func('void objc_autoreleasePoolPop(intptr_t pool)');

// objc_msgSend must be called with the exact signature of each method.
const msgSend = (ret, ...args) => objc.func('objc_msgSend', ret, ['intptr_t', 'intptr_t', ...args]);
const sendId = msgSend('intptr_t');
const sendIdId = msgSend('intptr_t', 'intptr_t');
const sendIdStr = msgSend('intptr_t', 'const char *');
const sendIdIndex = msgSend('intptr_t', 'size_t');
const sendIdPid = msgSend('intptr_t', 'int');
const sendLong = msgSend('long');
const sendPid = msgSend('int');
const sendStr = msgSend('const char *');
const sendBoolId = msgSend('bool', 'intptr_t');
const sendBoolLong = msgSend('bool', 'unsigned long');

const CGEventCreateKeyboardEvent = graphics.func('intptr_t CGEventCreateKeyboardEvent(intptr_t source, uint16_t key, bool down)');
const CGEventSetFlags = graphics.func('void CGEventSetFlags(intptr_t event, uint64_t flags)');
const CGEventPost = graphics.func('void CGEventPost(uint32_t tap, intptr_t event)');
const CFRelease = foundation.func('void CFRelease(intptr_t ref)');

const KEY_V = 9;
const FLAG_SHIFT = 0x20000;
const FLAG_COMMAND = 0x100000;
const SESSION_EVENT_TAP = 1;
const ACTIVATE_IGNORING_OTHER_APPS = 2;

const FILE_URL = 'public.file-url';
const PLAIN_TEXT = 'public.utf8-plain-text';

// Types that password managers and similar apps set to ask clipboard history
// tools not to record the content (see nspasteboard.org).
const PRIVATE_TYPES = [
  'org.nspasteboard.ConcealedType',
  'org.nspasteboard.TransientType',
  'com.agilebits.onepassword',
];

const selectors = new Map();
function sel(name) {
  if (!selectors.has(name)) selectors.set(name, selector(name));
  return selectors.get(name);
}

// Runs fn and releases the temporary Objective-C objects it created.
function pooled(fn) {
  return (...args) => {
    const pool = poolPush();
    try {
      return fn(...args);
    } finally {
      poolPop(pool);
    }
  };
}

const nsString = (s) => sendIdStr(getClass('NSString'), sel('stringWithUTF8String:'), s);
const jsString = (ref) => (ref ? sendStr(ref, sel('UTF8String')) : null);
const pasteboard = () => sendId(getClass('NSPasteboard'), sel('generalPasteboard'));

function hasType(type) {
  const types = sendId(pasteboard(), sel('types'));
  return !!types && sendBoolId(types, sel('containsObject:'), nsString(type));
}

function sequenceNumber() {
  return Number(sendLong(pasteboard(), sel('changeCount')));
}

function isPrivateContent() {
  return PRIVATE_TYPES.some(hasType);
}

function readFileList() {
  const items = sendId(pasteboard(), sel('pasteboardItems'));
  if (!items) return [];
  const files = [];
  const count = Number(sendLong(items, sel('count')));
  for (let i = 0; i < count; i++) {
    const item = sendIdIndex(items, sel('objectAtIndex:'), i);
    const text = sendIdId(item, sel('stringForType:'), nsString(FILE_URL));
    const url = text && sendIdId(getClass('NSURL'), sel('URLWithString:'), text);
    // Finder may use file-reference URLs; filePathURL turns them into real paths.
    const fileUrl = url && sendId(url, sel('filePathURL'));
    if (fileUrl) files.push(jsString(sendId(fileUrl, sel('path'))));
  }
  return files;
}

function writeFileList(paths) {
  const urls = sendId(getClass('NSMutableArray'), sel('array'));
  for (const p of paths) {
    sendIdId(urls, sel('addObject:'), sendIdId(getClass('NSURL'), sel('fileURLWithPath:'), nsString(p)));
  }
  const board = pasteboard();
  sendLong(board, sel('clearContents'));
  if (!sendBoolId(board, sel('writeObjects:'), urls)) throw new Error('NSPasteboard writeObjects failed');
}

function hasFiles() {
  return hasType(FILE_URL);
}

function hasText() {
  return hasType(PLAIN_TEXT);
}

function foregroundWindow() {
  const front = sendId(sendId(getClass('NSWorkspace'), sel('sharedWorkspace')), sel('frontmostApplication'));
  return front ? sendPid(front, sel('processIdentifier')) : 0;
}

function runningApp(pid) {
  return pid ? sendIdPid(getClass('NSRunningApplication'), sel('runningApplicationWithProcessIdentifier:'), pid) : 0;
}

// Path of the .app bundle, e.g. /Applications/Safari.app
function processPathOfWindow(pid) {
  const running = runningApp(pid);
  if (!running) return null;
  const url = sendId(running, sel('bundleURL')) || sendId(running, sel('executableURL'));
  return url ? jsString(sendId(url, sel('path'))) : null;
}

function focusWindow(pid) {
  const running = runningApp(pid);
  if (running) sendBoolLong(running, sel('activateWithOptions:'), ACTIVATE_IGNORING_OTHER_APPS);
}

// True while the left or right mouse button is held down anywhere on screen.
function mouseButtonDown() {
  return (Number(sendLong(getClass('NSEvent'), sel('pressedMouseButtons'))) & 3) !== 0;
}

// Needs the Accessibility permission; macOS silently drops the keys without it.
function sendPaste({ shift = false } = {}) {
  for (const down of [true, false]) {
    const event = CGEventCreateKeyboardEvent(0, KEY_V, down);
    CGEventSetFlags(event, FLAG_COMMAND | (shift ? FLAG_SHIFT : 0));
    CGEventPost(SESSION_EVENT_TAP, event);
    CFRelease(event);
  }
}

module.exports = {
  sequenceNumber: pooled(sequenceNumber),
  isPrivateContent: pooled(isPrivateContent),
  readFileList: pooled(readFileList),
  writeFileList: pooled(writeFileList),
  hasFiles: pooled(hasFiles),
  hasText: pooled(hasText),
  foregroundWindow: pooled(foregroundWindow),
  processPathOfWindow: pooled(processPathOfWindow),
  focusWindow: pooled(focusWindow),
  mouseButtonDown: pooled(mouseButtonDown),
  sendPaste,
};
