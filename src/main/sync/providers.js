// Cloud backends. Each stores flat-named files in an app-private folder:
//   OneDrive  -> Apps/<app name> (special approot)
//   Google    -> appDataFolder (hidden, only this app can see it)
//   Dropbox   -> Apps/<app name> (App folder access type)
// All expose get(name) -> Buffer|null, put(name, buf), del(name).

const MB = 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function check(res, what) {
  if (res.ok) return res;
  const text = await res.text().catch(() => '');
  throw new HttpError(res.status, `${what} failed (${res.status}): ${text.slice(0, 300)}`);
}

class OneDrive {
  static id = 'onedrive';
  static label = 'OneDrive';

  static oauth(cfg) {
    return {
      authUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      clientId: cfg.clientId,
      scope: 'Files.ReadWrite.AppFolder offline_access',
      redirectHost: 'localhost',
    };
  }

  constructor(token) {
    this.token = token;
    this.base = 'https://graph.microsoft.com/v1.0/me/drive/special/approot';
  }

  async headers() {
    return { Authorization: `Bearer ${await this.token()}` };
  }

  itemUrl(name) {
    return `${this.base}:/${encodeURIComponent(name)}:`;
  }

  async get(name) {
    const res = await fetch(`${this.itemUrl(name)}/content`, { headers: await this.headers() });
    if (res.status === 404) return null;
    await check(res, `OneDrive download ${name}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async put(name, buf) {
    if (buf.length <= 4 * MB) {
      const res = await fetch(`${this.itemUrl(name)}/content`, {
        method: 'PUT',
        headers: { ...(await this.headers()), 'Content-Type': 'application/octet-stream' },
        body: buf,
      });
      await check(res, `OneDrive upload ${name}`);
      return;
    }
    // Large files need an upload session, sent in chunks that are multiples of 320 KiB.
    const sessionRes = await fetch(`${this.itemUrl(name)}/createUploadSession`, {
      method: 'POST',
      headers: { ...(await this.headers()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'replace' } }),
    });
    await check(sessionRes, `OneDrive upload session ${name}`);
    const { uploadUrl } = await sessionRes.json();
    const chunk = 320 * 1024 * 20;
    for (let start = 0; start < buf.length; start += chunk) {
      const end = Math.min(start + chunk, buf.length);
      const res = await fetch(uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Range': `bytes ${start}-${end - 1}/${buf.length}` },
        body: buf.subarray(start, end),
      });
      await check(res, `OneDrive upload chunk ${name}`);
    }
  }

  async del(name) {
    const res = await fetch(this.itemUrl(name), { method: 'DELETE', headers: await this.headers() });
    if (res.status !== 404) await check(res, `OneDrive delete ${name}`);
  }
}

class GoogleDrive {
  static id = 'gdrive';
  static label = 'Google Drive';

  static oauth(cfg) {
    return {
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      clientId: cfg.clientId,
      // Google issues a non-confidential secret for "Desktop app" clients.
      clientSecret: cfg.clientSecret,
      scope: 'https://www.googleapis.com/auth/drive.appdata',
      redirectHost: '127.0.0.1',
      extraAuthParams: { access_type: 'offline', prompt: 'consent' },
    };
  }

  constructor(token) {
    this.token = token;
    this.ids = null;
  }

  async headers() {
    return { Authorization: `Bearer ${await this.token()}` };
  }

  // Drive addresses files by id, so keep a name -> id map of appDataFolder.
  async fileId(name) {
    if (!this.ids) {
      this.ids = new Map();
      let pageToken = '';
      do {
        const params = new URLSearchParams({
          spaces: 'appDataFolder',
          fields: 'nextPageToken, files(id, name)',
          pageSize: '1000',
          ...(pageToken ? { pageToken } : {}),
        });
        const res = await fetch(`https://www.googleapis.com/drive/v3/files?${params}`, { headers: await this.headers() });
        await check(res, 'Google Drive list');
        const json = await res.json();
        for (const f of json.files) this.ids.set(f.name, f.id);
        pageToken = json.nextPageToken;
      } while (pageToken);
    }
    return this.ids.get(name) || null;
  }

  async get(name) {
    const id = await this.fileId(name);
    if (!id) return null;
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { headers: await this.headers() });
    if (res.status === 404) {
      this.ids.delete(name);
      return null;
    }
    await check(res, `Google Drive download ${name}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async put(name, buf) {
    const id = await this.fileId(name);
    const boundary = `cbsync${Date.now()}`;
    const meta = id ? {} : { name, parents: ['appDataFolder'] };
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
      buf,
      Buffer.from(`\r\n--${boundary}--`),
    ]);
    const url = id
      ? `https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=multipart`
      : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id';
    const res = await fetch(url, {
      method: id ? 'PATCH' : 'POST',
      headers: { ...(await this.headers()), 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
    await check(res, `Google Drive upload ${name}`);
    if (!id) this.ids.set(name, (await res.json()).id);
  }

  async del(name) {
    const id = await this.fileId(name);
    if (!id) return;
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${id}`, { method: 'DELETE', headers: await this.headers() });
    if (res.status !== 404) await check(res, `Google Drive delete ${name}`);
    this.ids.delete(name);
  }
}

class Dropbox {
  static id = 'dropbox';
  static label = 'Dropbox';

  static oauth(cfg) {
    return {
      authUrl: 'https://www.dropbox.com/oauth2/authorize',
      tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
      clientId: cfg.clientId,
      redirectHost: '127.0.0.1',
      extraAuthParams: { token_access_type: 'offline' },
    };
  }

  constructor(token) {
    this.token = token;
  }

  // Dropbox-API-Arg must be ASCII; escape everything else as \uXXXX.
  static arg(obj) {
    return JSON.stringify(obj).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  }

  async get(name) {
    const res = await fetch('https://content.dropboxapi.com/2/files/download', {
      method: 'POST',
      headers: { Authorization: `Bearer ${await this.token()}`, 'Dropbox-API-Arg': Dropbox.arg({ path: `/${name}` }) },
    });
    if (res.status === 409) return null; // path/not_found
    await check(res, `Dropbox download ${name}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async put(name, buf) {
    const res = await fetch('https://content.dropboxapi.com/2/files/upload', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        'Content-Type': 'application/octet-stream',
        'Dropbox-API-Arg': Dropbox.arg({ path: `/${name}`, mode: 'overwrite', mute: true }),
      },
      body: buf,
    });
    await check(res, `Dropbox upload ${name}`);
  }

  async del(name) {
    const res = await fetch('https://api.dropboxapi.com/2/files/delete_v2', {
      method: 'POST',
      headers: { Authorization: `Bearer ${await this.token()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: `/${name}` }),
    });
    if (res.status !== 409) await check(res, `Dropbox delete ${name}`);
  }
}

const PROVIDERS = { onedrive: OneDrive, gdrive: GoogleDrive, dropbox: Dropbox };

module.exports = { PROVIDERS, HttpError };
