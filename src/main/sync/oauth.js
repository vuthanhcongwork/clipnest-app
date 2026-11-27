// OAuth 2.0 authorization-code flow with PKCE for desktop apps: opens the
// system browser and receives the code on a loopback HTTP server.
const http = require('http');
const crypto = require('crypto');
const { shell } = require('electron');

const PORT = 53682;
const TIMEOUT_MS = 5 * 60 * 1000;

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function page(title, body) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font-family:Segoe UI,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#16161c;color:#eee">
<div style="text-align:center"><h2>${title}</h2><p>${body}</p></div></body>`;
}

// provider: { authUrl, tokenUrl, clientId, clientSecret?, scope?, redirectHost, extraAuthParams? }
function authorize(provider) {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());
  const state = base64url(crypto.randomBytes(16));
  const redirectUri = `http://${provider.redirectHost}:${PORT}/callback`;

  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, redirectUri);
      if (url.pathname !== '/callback') {
        res.writeHead(404).end();
        return;
      }
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      if (error || !code || url.searchParams.get('state') !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('Đăng nhập thất bại', error || 'Phản hồi không hợp lệ'));
        finish(new Error(error || 'Invalid OAuth response'));
        return;
      }
      try {
        const tokens = await exchange(provider, {
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('Đã kết nối', 'Bạn có thể đóng tab này và quay lại Clipboard Sync.'));
        finish(null, tokens);
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page('Đăng nhập thất bại', err.message));
        finish(err);
      }
    });

    const timer = setTimeout(() => finish(new Error('Hết thời gian chờ đăng nhập')), TIMEOUT_MS);
    function finish(err, tokens) {
      clearTimeout(timer);
      server.close();
      if (err) reject(err);
      else resolve(tokens);
    }

    server.on('error', (err) => finish(err));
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
