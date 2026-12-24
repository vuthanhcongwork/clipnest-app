// App settings in settings.json; OAuth tokens and the sync passphrase are
// encrypted through Electron's safeStorage (Windows DPAPI, macOS Keychain).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { safeStorage } = require('electron');

const DEFAULTS = {
  hotkey: process.platform === 'darwin' ? 'Command+Shift+V' : 'Control+Shift+V',
  overrideWinV: false, // use Win+V instead of hotkey (frees it from Windows)
  maxItems: 500,
  maxFileCopyMB: 20,
  launchAtLogin: true,
  pasteOnSelect: true,
  ignoredApps: ['KeePass', 'KeePassXC', '1Password', 'Bitwarden', 'Passwords'],
  sync: {
    provider: null, // 'onedrive' | 'gdrive' | 'dropbox'
    intervalMin: 2,
    syncFiles: true,
    clients: {
      onedrive: { clientId: '' },
      gdrive: { clientId: '', clientSecret: '' },
      dropbox: { clientId: '' },
    },
  },
};

class Settings {
  constructor(dir) {
    this.file = path.join(dir, 'settings.json');
    this.secretsFile = path.join(dir, 'secrets.bin');
    this.data = structuredClone(DEFAULTS);
    try {
      const saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = merge(this.data, saved);
    } catch { /* defaults */ }
    if (!this.data.deviceId) {
      this.data.deviceId = crypto.randomUUID();
      this.save();
    }
    this.secrets = this.loadSecrets();
  }

  get() {
    return this.data;
  }

  update(patch) {
    this.data = merge(this.data, patch);
    this.save();
    return this.data;
  }

  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }

  loadSecrets() {
    try {
      return JSON.parse(safeStorage.decryptString(fs.readFileSync(this.secretsFile)));
    } catch {
      return {};
    }
  }

  getSecret(key) {
    return this.secrets[key];
  }

  setSecret(key, value) {
    if (value == null) delete this.secrets[key];
    else this.secrets[key] = value;
    fs.writeFileSync(this.secretsFile, safeStorage.encryptString(JSON.stringify(this.secrets)));
  }
}

function merge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object'
      ? merge(base[k], v)
      : v;
  }
  return out;
}

module.exports = { Settings };
