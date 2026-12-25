// End-to-end check of the packaged macOS app, run by GitHub Actions on a Mac:
// takes over the old history, records copied text and files, opens with the
// hotkey and pastes over only the selected text in TextEdit.
// Usage: node test/mac-e2e.js <Clipnest.app> <arm64|x86_64>
const { execFileSync, spawn } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const appPath = path.resolve(process.argv[2]);
const arch = process.argv[3];
const shots = path.join(__dirname, '..', 'dist', 'shots', arch);
fs.mkdirSync(shots, { recursive: true });
const support = path.join(os.homedir(), 'Library/Application Support');
const dataDir = path.join(support, 'com.vuthanhcong.clipnest.tauri');
const oldDir = path.join(support, 'Clipnest'); // the Electron version
const history = path.join(dataDir, 'history/items.json');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const osa = (...lines) => execFileSync('osascript', lines.flatMap((l) => ['-e', l]), { timeout: 20000 }).toString().trim();
const keys = (...lines) => osa('tell application "System Events"', ...lines, 'end tell');
const editorText = () => keys('get value of text area 1 of scroll area 1 of window 1 of process "TextEdit"');
const shot = (name) => execFileSync('screencapture', ['-x', path.join(shots, `${name}.png`)]);

async function until(what, fn, ms = 10000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      last = fn();
      if (last) return last;
    } catch (err) { last = err.message; }
    await wait(250);
  }
  throw new Error(`Timed out: ${what} (last: ${last})`);
}

(async () => {
  if (!process.env.CI) throw new Error('This test deletes Clipnest data; run it only on a CI machine');
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(oldDir, 'history'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'settings.json'), JSON.stringify({ launchAtLogin: false, sync: { provider: 'gdrive' } }));
  fs.writeFileSync(path.join(oldDir, 'history/items.json'), JSON.stringify({
    version: 1,
    items: [{ id: 'old', type: 'text', text: 'từ bản cũ', preview: 'từ bản cũ', length: 9, hash: 'h', copiedAt: 1000, updatedAt: 1000, pinned: false, blobs: [] }],
  }));
  const log = fs.openSync(path.join(shots, 'app.log'), 'w');
  const child = spawn('arch', [`-${arch}`, path.join(appPath, 'Contents/MacOS/clipnest')], { stdio: ['ignore', log, log] });
  let exited = null;
  child.on('exit', (code, signal) => { exited = `${code} ${signal}`; });
  try {
    // The first start under Rosetta translates the whole app and is slow.
    await until('app started', () => exited || fs.readFileSync(path.join(shots, 'app.log'), 'utf8').includes('watching the clipboard'), 90000);
    await wait(4000);
    assert.strictEqual(exited, null, `app exited: ${exited}`);
    shot('1-started');
    assert.ok(fs.readFileSync(history, 'utf8').includes('từ bản cũ'));
    console.log('ok: old history taken over');

    const file = path.join(os.tmpdir(), 'tài liệu.txt');
    fs.writeFileSync(file, 'x');
    const copied = Date.now();
    // Now and then the clipboard is still empty after this on a CI machine.
    await until('test file on the clipboard', () => {
      osa(`set the clipboard to (POSIX file "${file}")`);
      const kinds = osa('clipboard info');
      console.log('clipboard:', kinds || 'empty');
      return kinds;
    }, 30000);
    await until('file recorded', () => fs.readFileSync(history, 'utf8').normalize('NFC').includes('tài liệu.txt'), 60000);
    console.log(`ok: copied file recorded after ${Date.now() - copied} ms`);

    execFileSync('pbcopy', { input: 'XIN CHÀO', env: { ...process.env, LANG: 'en_US.UTF-8' } });
    await until('text recorded', () => fs.readFileSync(history, 'utf8').includes('XIN CHÀO'));
    console.log('ok: copied text recorded');

    const doc = path.join(os.tmpdir(), 'doc.txt');
    fs.writeFileSync(doc, 'AAA BBB CCC');
    execFileSync('open', ['-a', 'TextEdit', doc]);
    await until('TextEdit in front', () => editorText() === 'AAA BBB CCC');
    await wait(1500);
    // Select only "BBB".
    keys('key code 126 using command down', 'repeat 4 times', 'key code 124', 'end repeat', 'repeat 3 times', 'key code 124 using shift down', 'end repeat');
    keys('keystroke "v" using {command down, shift down}');
    await wait(1500);
    shot('2-panel');
    const front = keys('get name of first process whose frontmost is true');
    console.log('in front while the panel is open:', front);
    keys('key code 36');
    await wait(1500);
    shot('3-pasted');
    const text = editorText();
    assert.strictEqual(text.normalize('NFC'), 'AAA XIN CHÀO CCC');
    assert.strictEqual(front, 'TextEdit');
    console.log('ok: paste replaced only the selection');

    execFileSync('open', [appPath]);
    await wait(2500);
    shot('4-settings');
    assert.strictEqual(exited, null, `app exited: ${exited}`);
  } catch (err) {
    try { shot('error'); } catch { /* no screen */ }
    try {
      console.log('clipboard:', osa('clipboard info'));
      console.log('history:', fs.readFileSync(history, 'utf8').slice(0, 2000));
      console.log(execFileSync('sample', ['clipnest', '2'], { timeout: 30000 }).toString().slice(0, 6000));
    } catch (e) { console.log('no details:', e.message); }
    throw err;
  } finally {
    child.kill();
    try { execFileSync('pkill', ['-9', 'TextEdit']); } catch { /* not running */ }
    console.log(fs.readFileSync(path.join(shots, 'app.log'), 'utf8'));
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
