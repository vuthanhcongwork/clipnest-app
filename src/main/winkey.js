// Frees Win+V from Windows' own clipboard history so this app can register it.
// Explorer skips every Win+<letter> listed in the per-user DisabledHotkeys
// value; it reads the value at startup, so Explorer must restart to apply it.
const { execFile, spawn } = require('child_process');

const ADVANCED_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Advanced';
const VALUE = 'DisabledHotkeys';

function reg(args) {
  return new Promise((resolve, reject) => {
    execFile('reg.exe', args, { windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

async function readDisabled(key = ADVANCED_KEY) {
  try {
    const out = await reg(['query', key, '/v', VALUE]);
    const m = out.match(new RegExp(`${VALUE}\\s+REG_\\w+\\s+(.*)`));
    return m ? m[1].trim() : '';
  } catch {
    return ''; // value not set
  }
}

async function writeDisabled(value, key = ADVANCED_KEY) {
  if (value) await reg(['add', key, '/v', VALUE, '/t', 'REG_EXPAND_SZ', '/d', value, '/f']);
  else await reg(['delete', key, '/v', VALUE, '/f']).catch(() => {});
}

async function isWinVFreed(key) {
  return (await readDisabled(key)).toUpperCase().includes('V');
}

// Adds or removes "V" while leaving other letters the user may have set alone.
async function setWinVFreed(freed, key) {
  const current = await readDisabled(key);
  const others = current.replace(/v/gi, '');
  const next = freed ? others + 'V' : others;
  if (next === current) return false;
  await writeDisabled(next, key);
  return true;
}

function restartExplorer() {
  return new Promise((resolve) => {
    execFile('taskkill.exe', ['/f', '/im', 'explorer.exe'], { windowsHide: true }, () => {
      spawn('explorer.exe', [], { detached: true, stdio: 'ignore' }).unref();
      resolve();
    });
  });
}

module.exports = { isWinVFreed, setWinVFreed, restartExplorer };
