// The Electron sync engine and the Tauri (Rust) one share one encrypted "cloud"
// folder, to prove they read each other's data. Run: node test/interop.js
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const fakeElectron = {
  nativeImage: { createFromBuffer: () => ({ getSize: () => ({ width: 10 }), toPNG: () => Buffer.from('thumb') }) },
  shell: { openExternal() {} },
  safeStorage: { encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() },
};
const resolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'electron' ? 'electron-stub' : resolve.call(this, req, ...rest);
};
require.cache['electron-stub'] = { id: 'electron-stub', filename: 'electron-stub', loaded: true, exports: fakeElectron };

const { Store, hashOf } = require('../src/main/store');
const { Settings } = require('../src/main/settings');
const { SyncEngine } = require('../src/main/sync/engine');
const { PROVIDERS } = require('../src/main/sync/providers');

const temp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `clipnest-${name}-`));
const cloud = temp('cloud');
PROVIDERS.fake = class {
  async get(name) { try { return fs.readFileSync(path.join(cloud, name)); } catch { return null; } }
  async put(name, buf) { fs.writeFileSync(path.join(cloud, name), buf); }
  async del(name) { fs.rmSync(path.join(cloud, name), { force: true }); }
};

(async () => {
  const dir = temp('electron');
  const settings = new Settings(dir);
  settings.update({ sync: { provider: 'fake', intervalMin: 60 } });
  settings.setSecret('tokens.fake', { accessToken: 'x', refreshToken: 'y', expiresAt: Date.now() + 1e9 });
  settings.setSecret('passphrase', 'mật khẩu chung');
  const store = new Store(path.join(dir, 'history'), settings.get().deviceId);
  const engine = new SyncEngine(store, settings);
  clearInterval(engine.interval);

  store.add({ type: 'text', hash: hashOf('t1'), text: 'xin chào từ Electron' });
  store.add({ type: 'text', hash: hashOf('t2'), text: 'x'.repeat(20000) });
  store.add({ type: 'image', hash: hashOf('i1'), png: Buffer.from('PNGDATA'), width: 10, height: 10 });
  const image = store.list().find((i) => i.type === 'image');
  await engine.sync();
  assert.strictEqual(engine.status.state, 'idle', engine.status.error);

  execFileSync('cargo', ['test', '--quiet', '--', '--ignored', 'interop_with_electron'], {
    cwd: path.join(__dirname, '..', 'src-tauri'),
    env: { ...process.env, CLIPNEST_CLOUD: cloud, CLIPNEST_LOCAL: temp('rust') },
    stdio: 'inherit',
  });

  await engine.sync();
  assert.strictEqual(engine.status.state, 'idle', engine.status.error);
  const items = store.list();
  assert.strictEqual(items.length, 3);
  assert.strictEqual(items.find((i) => i.text === 'xin chào từ Electron').pinned, true);
  assert.ok(items.some((i) => i.text === 'trả lời từ Tauri'), 'item made by Tauri arrived');
  assert.strictEqual(store.get(image.id), null);
  assert.ok(!fs.existsSync(path.join(cloud, image.blobs[0])), 'remote blob removed');
  console.log('interop test passed: Electron <-> Tauri');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
