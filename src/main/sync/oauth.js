// OAuth 2.0 authorization-code flow with PKCE for desktop apps: opens the
// system browser and receives the code on a loopback HTTP server.
const http = require('http');
const crypto = require('crypto');
const { shell } = require('electron');

const PORT = 53682;
const TIMEOUT_MS = 15 * 60 * 1000;

// Browsers may request the callback again (retry, reload, back button), so the
// server keeps repeating the result for a while instead of refusing them.
const LINGER_MS = 10 * 60 * 1000;

let closePrevious = null; // stops the previous sign-in and frees the port

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
}

function page(title, body) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:Segoe UI,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#16161c;color:#eee">
<div style="text-align:center"><h2>${title}</h2><p>${body}</p></div></body>`;
}

// provider: { authUrl, tokenUrl, clientId, clientSecret?, scope?, redirectHost, extraAuthParams? }
async function authorize(provider) {
  // Signing in again replaces an attempt left waiting in some browser tab.
  if (closePrevious) await closePrevious();

  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  const state = base64url(crypto.randomBytes(16));
  const redirectUri = `http://${provider.redirectHost}:${PORT}/callback`;

  return new Promise((resolve, reject) => {
    let reply = null; // promise of the result page, set by the first valid callback

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, redirectUri);
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      let result;
      if (url.searchParams.get('state') !== state) {
        // A tab from an earlier attempt: keep waiting for the current one.
        result = [400, 'Trang đăng nhập đã cũ', 'Hãy đóng tab này và dùng tab đăng nhập mới nhất, hoặc bấm đăng nhập lại trong Clipnest.'];
      } else {
        // The code works only once, so repeated requests share one exchange.
        reply = reply || complete(url.searchParams);
        result = await reply;
      }
      const [status, title, body] = result;
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
      res.end(page(title, body));
    });

    async function complete(params) {
      try {
        const code = params.get('code');
        if (!code) throw new Error(params.get('error') || 'Phản hồi không hợp lệ');
        const tokens = await exchange(provider, {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        });
        finish(null, tokens);
        return [200, 'Đã kết nối', 'Bạn có thể đóng tab này và quay lại Clipnest.'];
      } catch (err) {
        finish(err);
        return [400, 'Đăng nhập thất bại', escapeHtml(err.message)];
      }
    }

    let timer = setTimeout(() => {
      finish(new Error('Hết thời gian chờ đăng nhập'));
      close();
    }, TIMEOUT_MS);

    function finish(err, tokens) {
      clearTimeout(timer);
      timer = setTimeout(close, LINGER_MS);
      if (err) reject(err);
      else resolve(tokens);
    }
    function close() {
      clearTimeout(timer);
      if (closePrevious === replace) closePrevious = null;
      return new Promise((done) => {
        server.close(done);
        server.closeAllConnections();
      });
    }
    function replace() {
      finish(new Error('Đã huỷ vì có lần đăng nhập mới')); // no effect once settled
      return close();
    }
    closePrevious = replace;

    server.on('error', (err) => {
      finish(err);
      close();
    });
    server.listen(PORT, '127.0.0.1', () => {
      const params = new URLSearchParams({
        client_id: provider.clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        ...(provider.scope ? { scope: provider.scope } : {}),
        ...(provider.extraAuthParams || {}),
      });
      shell.openExternal(`${provider.authUrl}?${params}`);
    });
  });
}

async function exchange(provider, params) {
  const body = new URLSearchParams({ client_id: provider.clientId, ...params });
  if (provider.clientSecret) body.set('client_secret', provider.clientSecret);
  const res = await fetch(provider.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error_description || json.error || `Token request failed (${res.status})`);
  return {
    accessToken: json.access_token,
    // Some providers do not rotate the refresh token; keep the old one then.
    refreshToken: json.refresh_token || params.refresh_token,
    expiresAt: Date.now() + (json.expires_in || 3600) * 1000 - 60 * 1000,
  };
}

function refresh(provider, refreshToken) {
  return exchange(provider, { grant_type: 'refresh_token', refresh_token: refreshToken });
}

module.exports = { authorize, refresh };
