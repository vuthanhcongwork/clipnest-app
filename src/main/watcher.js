// Polls the clipboard sequence number (cheap) and captures the content only
// when it changes.
const fs = require('fs');
const path = require('path');
const { clipboard, app } = require('electron');
const native = require('./native');
const { hashOf } = require('./store');

const POLL_MS = 400;
const THUMB_WIDTH = 440;

class Watcher {
  constructor(store, getSettings) {
    this.store = store;
    this.getSettings = getSettings;
    this.lastSeq = native.sequenceNumber();
    this.ignoreSeq = null;
    this.paused = false;
    this.iconCache = new Map();
  }

  start() {
    this.timer = setInterval(() => this.tick(), POLL_MS);
  }

  stop() {
    clearInterval(this.timer);
  }

  // Called after the app itself writes to the clipboard so it is not recaptured.
  skipCurrent() {
    this.ignoreSeq = native.sequenceNumber();
    this.lastSeq = this.ignoreSeq;
  }

  async tick() {
    const seq = native.sequenceNumber();
    if (seq === this.lastSeq) return;
    this.lastSeq = seq;
    if (this.paused || seq === this.ignoreSeq) return;
    // Give the copying app a moment to finish putting all formats on.
    await new Promise((r) => setTimeout(r, 120));
    try {
      await this.capture();
    } catch (err) {
      console.error('capture failed:', err.message);
    }
  }

  async source() {
    const exe = native.processPathOfWindow(native.foregroundWindow());
    if (!exe) return null;
    const settings = this.getSettings();
    const name = path.basename(exe, path.extname(exe));
    if (settings.ignoredApps.some((a) => a.toLowerCase() === name.toLowerCase())) return { ignored: true };
    if (!this.iconCache.has(exe)) {
      try {
        const icon = await app.getFileIcon(exe, { size: 'normal' });
        this.iconCache.set(exe, icon.toDataURL());
      } catch {
        this.iconCache.set(exe, null);
      }
    }
    return { name, icon: this.iconCache.get(exe) };
  }

  async capture() {
    if (native.isPrivateContent()) return;
    const source = await this.source();
    if (source && source.ignored) return;
    const settings = this.getSettings();

    if (native.hasFiles()) {
      const paths = native.readFileList();
      if (!paths.length) return;
      const limit = settings.maxFileCopyMB * 1024 * 1024;
      let budget = limit;
      const files = paths.map((p) => {
        let stat = null;
        try { stat = fs.statSync(p); } catch { /* vanished */ }
        const isDir = !!stat && stat.isDirectory();
        const size = stat && !isDir ? stat.size : 0;
        const copy = !!stat && !isDir && size <= budget;
        if (copy) budget -= size;
        return { path: p, name: path.basename(p), size, isDir, copy };
      });
      let thumbPng = null;
      try {
        thumbPng = (await app.getFileIcon(paths[0], { size: process.platform === 'darwin' ? 'normal' : 'large' })).toPNG();
      } catch { /* no icon */ }
      this.store.add({ type: 'files', hash: hashOf('files', paths.join('|')), files, thumbPng, source });
      return;
    }

    const text = clipboard.readText();
    if (text && text.trim()) {
      const html = clipboard.availableFormats().includes('text/html') ? clipboard.readHTML() : null;
      this.store.add({ type: 'text', hash: hashOf('text', text), text, html, source });
      return;
    }

    const image = clipboard.readImage();
    if (!image.isEmpty()) {
      const png = image.toPNG();
      const { width, height } = image.getSize();
      const thumbImg = width > THUMB_WIDTH ? image.resize({ width: THUMB_WIDTH, quality: 'good' }) : image;
      this.store.add({
        type: 'image',
        hash: hashOf('image', png),
        png,
        width,
        height,
        thumbPng: thumbImg.toPNG(),
        source,
      });
    }
  }
}

module.exports = { Watcher };
