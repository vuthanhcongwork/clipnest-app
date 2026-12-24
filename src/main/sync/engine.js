// Two-way sync between the local store and one cloud provider.
//
// Remote layout (flat, inside the app's private folder):
//   index.json   metadata of every item (+ tombstones), newest updatedAt wins
//   keyinfo.json salt + check value when end-to-end encryption is on
//   <blob key>   images, long text, copied files; immutable once uploaded
//
// With a passphrase, index and blobs are AES-256-GCM encrypted before upload.
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { nativeImage } = require('electron');
const { PROVIDERS } = require('./providers');
const oauth = require('./oauth');
const BUILTIN_CLIENTS = require('./builtin-clients');

const MAGIC = Buffer.from('CBE1');
const TOMBSTONE_TTL = 30 * 24 * 3600 * 1000;
const THUMB_WIDTH = 440;

class SyncEngine extends EventEmitter {
  constructor(store, settings) {
    super();
    this.store = store;
    this.settings = settings;
    this.status = { state: 'off', lastSync: null, error: null };
    this.running = null;
    this.pending = false;
    this.key = null;
    this.store.on('changed', () => this.schedule(5000));
    this.restart();
  }

  get providerId() {
    return this.settings.get().sync.provider;
  }

  setStatus(patch) {
    this.status = { ...this.status, ...patch };
    this.emit('status', this.status);
  }

  restart() {
    clearInterval(this.interval);
    this.client = null;
    this.key = null;
    if (!this.providerId || !this.settings.getSecret(`tokens.${this.providerId}`)) {
      this.setStatus({ state: 'off', error: null });
      return;
    }
    this.setStatus({ state: 'idle', error: null });
    const minutes = Math.max(1, this.settings.get().sync.intervalMin);
    this.interval = setInterval(() => this.sync(), minutes * 60 * 1000);
    this.schedule(1000);
  }

  schedule(delay) {
    if (this.status.state === 'off') return;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.sync(), delay);
  }

  // A Client ID saved in settings by an older version wins over the shipped one.
  clientOf(id) {
    const own = this.settings.get().sync.clients[id] || {};
    return own.clientId ? own : BUILTIN_CLIENTS[id] || {};
  }

  hasClient(id) {
    return !!this.clientOf(id).clientId;
  }

  oauthConfig(id) {
    const Provider = PROVIDERS[id];
    const cfg = this.clientOf(id);
    if (!cfg.clientId) throw new Error(`Bản cài này chưa hỗ trợ ${Provider.label}`);
    return Provider.oauth(cfg);
  }

  async connect(id) {
    if (!PROVIDERS[id]) throw new Error(`Unknown provider ${id}`);
    const tokens = await oauth.authorize(this.oauthConfig(id));
    this.settings.setSecret(`tokens.${id}`, tokens);
    this.settings.update({ sync: { provider: id } });
    this.restart();
  }

  disconnect() {
    const id = this.providerId;
    if (id) this.settings.setSecret(`tokens.${id}`, null);
    this.settings.update({ sync: { provider: null } });
    this.restart();
  }

  async accessToken() {
    const id = this.providerId;
    let tokens = this.settings.getSecret(`tokens.${id}`);
    if (!tokens) throw new Error('Chưa đăng nhập');
    if (Date.now() >= tokens.expiresAt) {
      tokens = await oauth.refresh(this.oauthConfig(id), tokens.refreshToken);
      this.settings.setSecret(`tokens.${id}`, tokens);
    }
    return tokens.accessToken;
  }

  getClient() {
    if (!this.client) this.client = new PROVIDERS[this.providerId](() => this.accessToken());
    return this.client;
  }

  // --- encryption -------------------------------------------------------

  async prepareKey(client) {
    const passphrase = this.settings.getSecret('passphrase');
    const raw = await client.get('keyinfo.json');
    if (!passphrase) {
      this.key = null;
      return;
    }
    if (this.key) return;
    if (raw) {
      const info = JSON.parse(raw.toString('utf8'));
      const key = crypto.scryptSync(passphrase, Buffer.from(info.salt, 'base64'), 32);
      try {
        if (decrypt(key, Buffer.from(info.check, 'base64')).toString() !== 'clipboard-sync') throw new Error();
      } catch {
        throw new Error('Mật khẩu mã hoá không khớp với dữ liệu trên cloud');
      }
      this.key = key;
    } else {
      const salt = crypto.randomBytes(16);
      const key = crypto.scryptSync(passphrase, salt, 32);
      const info = { salt: salt.toString('base64'), check: encrypt(key, Buffer.from('clipboard-sync')).toString('base64') };
      await client.put('keyinfo.json', Buffer.from(JSON.stringify(info)));
      this.key = key;
    }
  }

  encode(buf) {
    return this.key ? encrypt(this.key, buf) : buf;
  }

  decode(buf) {
    if (!buf) return null;
    if (buf.subarray(0, 4).equals(MAGIC)) {
      if (!this.key) throw new Error('Dữ liệu trên cloud đã mã hoá — nhập mật khẩu mã hoá trong Cài đặt');
      return decrypt(this.key, buf);
    }
    return buf;
  }

  // --- sync -------------------------------------------------------------

  sync() {
    if (this.status.state === 'off') return Promise.resolve();
    if (this.running) {
      this.pending = true;
      return this.running;
    }
    this.running = this.doSync()
      .then(() => this.setStatus({ state: 'idle', lastSync: Date.now(), error: null }))
      .catch((err) => {
        console.error('sync failed:', err);
        this.client = null; // drop cached ids/tokens on error
        this.setStatus({ state: 'error', error: err.message });
      })
      .finally(() => {
        this.running = null;
        if (this.pending) {
          this.pending = false;
          this.schedule(1000);
        }
      });
    return this.running;
  }

  async doSync() {
    this.setStatus({ state: 'syncing' });
    const client = this.getClient();
    await this.prepareKey(client);
    const syncFiles = this.settings.get().sync.syncFiles;

    const remoteRaw = this.decode(await client.get('index.json'));
    const remote = remoteRaw ? JSON.parse(remoteRaw.toString('utf8')) : { version: 1, items: {} };
    const merged = {};
    let localChanged = false;
    let dirty = false;

    const ids = new Set([...this.store.items.keys(), ...Object.keys(remote.items)]);
    for (const id of ids) {
      const l = this.store.items.get(id);
      const r = remote.items[id];
      if (l && (!r || l.updatedAt > r.updatedAt)) {
        merged[id] = await this.push(client, l, r, syncFiles);
        dirty = true;
      } else if (r && (!l || r.updatedAt > l.updatedAt)) {
        await this.pull(client, r);
        merged[id] = r;
        localChanged = true;
      } else {
        merged[id] = r;
      }
    }

    const cutoff = Date.now() - TOMBSTONE_TTL;
    for (const [id, item] of Object.entries(merged)) {
      if (item.deleted && item.updatedAt < cutoff) {
        delete merged[id];
        dirty = true;
      }
    }

    if (dirty) {
      await client.put('index.json', this.encode(Buffer.from(JSON.stringify({ version: 1, items: merged }))));
    }
    if (localChanged) {
      this.store.flush();
      this.store.emit('changed', null);
    }
  }

  // Local is newer: upload its blobs (if new) and return the remote metadata.
  async push(client, local, remote, syncFiles) {
    if (local.deleted) {
      if (remote && !remote.deleted) {
        for (const key of remote.remoteBlobs || []) await client.del(key).catch(() => {});
      }
      return { id: local.id, deleted: true, updatedAt: local.updatedAt };
    }
    const uploaded = new Set(remote && !remote.deleted ? remote.remoteBlobs || [] : []);
    for (const key of local.blobs) {
      if (uploaded.has(key) || !this.store.hasBlob(key)) continue;
      if (local.type === 'files' && !syncFiles) continue;
      await client.put(key, this.encode(this.store.readBlob(key)));
      uploaded.add(key);
    }
    return { ...local, remoteBlobs: [...uploaded] };
  }

  // Remote is newer: download missing blobs and store the item locally.
  async pull(client, remote) {
    const { remoteBlobs = [], ...item } = remote;
    if (!item.deleted) {
      for (const key of remoteBlobs) {
        if (this.store.hasBlob(key)) continue;
        const buf = this.decode(await client.get(key));
        if (buf) this.store.writeBlob(key, buf);
      }
      if (item.type === 'image' && this.store.hasBlob(item.blobs[0])) {
        const img = nativeImage.createFromBuffer(this.store.readBlob(item.blobs[0]));
        const small = img.getSize().width > THUMB_WIDTH ? img.resize({ width: THUMB_WIDTH, quality: 'good' }) : img;
        this.store.writeThumb(item.id, small.toPNG());
      }
    }
    this.store.applyRemote(item);
  }
}

function encrypt(key, buf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(buf), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), data]);
}

function decrypt(key, buf) {
  const iv = buf.subarray(4, 16);
  const tag = buf.subarray(16, 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(buf.subarray(32)), decipher.final()]);
}

module.exports = { SyncEngine };
