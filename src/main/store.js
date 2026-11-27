// Local history store: items.json holds the metadata of every item (tombstones
// included, so deletes can sync), blobs/ holds images, long text and file copies.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const INLINE_TEXT_LIMIT = 8 * 1024;
const TOMBSTONE_TTL = 30 * 24 * 3600 * 1000;

class Store extends EventEmitter {
  constructor(dir, deviceId) {
    super();
    this.dir = dir;
    this.blobDir = path.join(dir, 'blobs');
    this.thumbDir = path.join(dir, 'thumbs'); // local cache, never synced
    this.indexFile = path.join(dir, 'items.json');
    this.deviceId = deviceId;
    fs.mkdirSync(this.blobDir, { recursive: true });
    fs.mkdirSync(this.thumbDir, { recursive: true });
    this.items = new Map();
    this.load();
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      for (const item of data.items || []) this.items.set(item.id, item);
    } catch {
      // first run or unreadable index: start empty
    }
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 300);
  }

  flush() {
    clearTimeout(this.saveTimer);
    const tmp = this.indexFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, items: [...this.items.values()] }));
    fs.renameSync(tmp, this.indexFile);
  }

  changed(item) {
    this.save();
    this.emit('changed', item);
  }

  blobPath(key) {
    return path.join(this.blobDir, key);
  }

  hasBlob(key) {
    return fs.existsSync(this.blobPath(key));
  }

  readBlob(key) {
    return fs.readFileSync(this.blobPath(key));
  }

  writeBlob(key, buf) {
    fs.writeFileSync(this.blobPath(key), buf);
  }

  removeBlobs(item) {
    for (const key of item.blobs || []) fs.rmSync(this.blobPath(key), { force: true });
    fs.rmSync(this.thumbPath(item.id), { force: true });
  }

  thumbPath(id) {
    return path.join(this.thumbDir, `${id}.png`);
  }

  writeThumb(id, png) {
    if (png) fs.writeFileSync(this.thumbPath(id), png);
  }

  // Visible items, newest first, pinned ones before the rest.
  list() {
    return [...this.items.values()]
      .filter((i) => !i.deleted)
      .sort((a, b) => (b.pinned - a.pinned) || (b.copiedAt - a.copiedAt));
  }

  get(id) {
    const item = this.items.get(id);
    return item && !item.deleted ? item : null;
  }

  // Adds a captured entry. Re-copying identical content moves the existing card
  // to the front instead of creating a duplicate.
  add(entry) {
    const existing = [...this.items.values()].find((i) => !i.deleted && i.hash === entry.hash);
    const now = Date.now();
    if (existing) {
      existing.copiedAt = now;
      existing.updatedAt = now;
      existing.source = entry.source || existing.source;
      this.changed(existing);
      return existing;
    }
    const id = crypto.randomUUID();
    const item = {
      id,
      type: entry.type,
      hash: entry.hash,
      copiedAt: now,
      updatedAt: now,
      pinned: false,
      device: this.deviceId,
      source: entry.source || null,
      blobs: [],
    };
    if (entry.type === 'text') {
      item.length = entry.text.length;
      item.preview = entry.text.slice(0, 600);
      if (Buffer.byteLength(entry.text) > INLINE_TEXT_LIMIT) {
        const key = `${id}.txt`;
        this.writeBlob(key, Buffer.from(entry.text, 'utf8'));
        item.blobs.push(key);
      } else {
        item.text = entry.text;
      }
      if (entry.html && entry.html.length < 256 * 1024) item.html = entry.html;
    } else if (entry.type === 'image') {
      const key = `${id}.png`;
      this.writeBlob(key, entry.png);
      item.blobs.push(key);
      item.width = entry.width;
      item.height = entry.height;
    } else if (entry.type === 'files') {
      item.files = entry.files.map((f, idx) => {
        const out = { name: f.name, path: f.path, size: f.size, isDir: f.isDir };
        if (f.copy) {
          const key = `${id}_${idx}`;
          fs.copyFileSync(f.path, this.blobPath(key));
          item.blobs.push(key);
          out.blob = key;
        }
        return out;
      });
    }
    this.writeThumb(id, entry.thumbPng);
    this.items.set(id, item);
    this.changed(item);
    return item;
  }

  fullText(item) {
    if (item.type !== 'text') return null;
    if (item.text != null) return item.text;
    return this.readBlob(item.blobs[0]).toString('utf8');
  }

  update(id, patch) {
    const item = this.get(id);
    if (!item) return null;
    Object.assign(item, patch, { updatedAt: Date.now() });
    this.changed(item);
    return item;
  }

  remove(id) {
    const item = this.items.get(id);
    if (!item || item.deleted) return;
    this.removeBlobs(item);
    this.items.set(id, { id, deleted: true, updatedAt: Date.now(), blobs: item.blobs });
    this.changed(null);
  }

  clear({ keepPinned = true } = {}) {
    for (const item of this.list()) {
      if (keepPinned && item.pinned) continue;
      this.remove(item.id);
    }
  }

  // Drops the oldest unpinned items above the limit and expired tombstones.
  prune(maxItems) {
    const visible = this.list().filter((i) => !i.pinned);
    for (const item of visible.slice(maxItems)) this.remove(item.id);
    const cutoff = Date.now() - TOMBSTONE_TTL;
    for (const item of this.items.values()) {
      if (item.deleted && item.updatedAt < cutoff) this.items.delete(item.id);
    }
    this.save();
  }

  // Used by sync: replace or insert an item that came from the cloud.
  applyRemote(item) {
    const local = this.items.get(item.id);
    if (item.deleted && local && !local.deleted) this.removeBlobs(local);
    this.items.set(item.id, item);
  }
}

function hashOf(...parts) {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(p == null ? '' : p);
  return h.digest('hex');
}

module.exports = { Store, hashOf };
