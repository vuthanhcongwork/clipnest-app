// Sync engine test with two devices sharing an in-memory "cloud".
// Run: node test/sync.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

// Stub the bits of electron the engine touches.
const fakeElectron = {
  nativeImage: {
    createFromBuffer: () => ({ getSize: () => ({ width: 10 }), toPNG: () => Buffer.from('thumb') }),
  },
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

const cloud = new Map();
PROVIDERS.fake = class {
  async get(name) { return cloud.has(name) ? Buffer.from(cloud.get(name)) : null; }
  async put(name, buf) { cloud.set(name, Buffer.from(buf)); }
  async del(name) { cloud.delete(name); }
};

function device(name, passphrase) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cbsync-${name}-`));
  const settings = new Settings(dir);
  settings.update({ sync: { provider: 'fake', intervalMin: 60 } });
  settings.setSecret('tokens.fake', { accessToken: 'x', refreshToken: 'y', expiresAt: Date.now() + 1e9 });
  if (passphrase) settings.setSecret('passphrase', passphrase);
  const store = new Store(path.join(dir, 'history'), settings.get().deviceId);
  const engine = new SyncEngine(store, settings);
  clearInterval(engine.interval);
  return { store, engine, settings };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const a = device('a', 'secret pass');
  const b = device('b', 'secret pass');

  a.store.add({ type: 'text', hash: hashOf('t1'), text: 'hello from A' });
  a.store.add({ type: 'text', hash: hashOf('t2'), text: 'x'.repeat(20000) }); // blob-backed text
  a.store.add({ type: 'image', hash: hashOf('i1'), png: Buffer.from('PNGDATA'), width: 10, height: 10 });
  await a.engine.sync();
  assert.strictEqual(a.engine.status.state, 'idle', a.engine.status.error);

  // Everything in the cloud is encrypted.
  for (const [name, buf] of cloud) {
    if (name === 'keyinfo.json') continue;
    assert.strictEqual(buf.subarray(0, 4).toString(), 'CBE1', `${name} not encrypted`);
  }

  await b.engine.sync();
  assert.strictEqual(b.engine.status.state, 'idle', b.engine.status.error);
  const bItems = b.store.list();
  assert.strictEqual(bItems.length, 3);
  const long = bItems.find((i) => i.length === 20000);
  assert.strictEqual(b.store.fullText(long), 'x'.repeat(20000));
  const img = bItems.find((i) => i.type === 'image');
  assert.strictEqual(b.store.readBlob(img.blobs[0]).toString(), 'PNGDATA');
  assert.ok(fs.existsSync(b.store.thumbPath(img.id)), 'thumbnail rebuilt');

  // B pins one and deletes another; A picks both up.
  await sleep(5);
  const hello = bItems.find((i) => i.text === 'hello from A');
  b.store.update(hello.id, { pinned: true });
  b.store.remove(img.id);
  await b.engine.sync();
  await a.engine.sync();
  assert.strictEqual(a.store.get(hello.id).pinned, true);
  assert.strictEqual(a.store.get(img.id), null);
  assert.ok(!a.store.hasBlob(img.blobs[0]), 'local blob removed');
  assert.ok(!cloud.has(img.blobs[0]), 'remote blob removed');

  // Wrong passphrase is rejected.
  const c = device('c', 'wrong');
  await c.engine.sync();
  assert.strictEqual(c.engine.status.state, 'error');
  assert.match(c.engine.status.error, /không khớp/);

  // No passphrase on encrypted data is rejected too.
  const d = device('d', null);
  await d.engine.sync();
  assert.strictEqual(d.engine.status.state, 'error');

  console.log('sync tests passed');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
