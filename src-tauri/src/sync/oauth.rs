// OAuth 2.0 authorization code flow with PKCE: the
// system browser signs in and returns the code to a loopback server.
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::OsRng;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::providers::agent;
use crate::store::now;

pub const PORT: u16 = 53682;
const TIMEOUT: Duration = Duration::from_secs(15 * 60);
// Browsers may request the callback again (retry, reload, back button), so the
// result is repeated for a while instead of refusing the connection.
const LINGER: Duration = Duration::from_secs(10 * 60);

// A new sign-in replaces the one still waiting.
static ATTEMPT: AtomicU64 = AtomicU64::new(0);

pub struct Provider {
    pub auth_url: String,
    pub token_url: String,
    pub client_id: String,
    pub client_secret: Option<String>,
    pub scope: Option<&'static str>,
    pub redirect_host: &'static str,
    pub extra: &'static [(&'static str, &'static str)],
}

fn random(bytes: usize) -> String {
    let mut data = vec![0; bytes];
    OsRng.fill_bytes(&mut data);
    URL_SAFE_NO_PAD.encode(data)
}

fn exchange(provider: &Provider, params: &[(&str, &str)]) -> Result<Value, String> {
    let mut form = vec![("client_id", provider.client_id.as_str())];
    form.extend_from_slice(params);
    if let Some(secret) = &provider.client_secret {
        form.push(("client_secret", secret));
    }
    let mut res = agent()
        .post(&provider.token_url)
        .send_form(form.iter().copied())
        .map_err(|e| e.to_string())?;
    let body: Value = res.body_mut().read_to_string().ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    if !res.status().is_success() {
        let reason = body["error_description"].as_str().or(body["error"].as_str());
        return Err(reason.map_or_else(|| format!("Token request failed ({})", res.status().as_u16()), String::from));
    }
    let previous = params.iter().find(|p| p.0 == "refresh_token").map(|p| p.1);
    Ok(json!({
        "accessToken": body["access_token"],
        // Some providers do not rotate the refresh token; keep the old one then.
        "refreshToken": body["refresh_token"].as_str().or(previous),
        "expiresAt": now() + body["expires_in"].as_u64().unwrap_or(3600) * 1000 - 60_000,
    }))
}

pub fn refresh(provider: &Provider, token: &str) -> Result<Value, String> {
    exchange(provider, &[("grant_type", "refresh_token"), ("refresh_token", token)])
}

fn answer(mut stream: TcpStream, status: &str, title: &str, text: &str) {
    let text = text.replace('&', "&amp;").replace('<', "&lt;");
    let page = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>{title}</title>\
         <body style=\"font-family:system-ui;display:grid;place-items:center;height:100vh;margin:0\">\
         <div style=\"text-align:center\"><h2>{title}</h2><p>{text}</p></div></body>"
    );
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\n\
         Content-Length: {}\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
}

fn stale(stream: TcpStream) {
    answer(stream, "400 Bad Request", "Trang đăng nhập đã cũ", "Hãy dùng tab đăng nhập mới nhất.");
}

// The path and query of the request line.
fn request_target(stream: &mut TcpStream) -> Option<String> {
    stream.set_nonblocking(false).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let mut data = vec![];
    let mut chunk = [0; 2048];
    while !data.windows(4).any(|w| w == b"\r\n\r\n") && data.len() < 64 * 1024 {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            break;
        }
        data.extend_from_slice(&chunk[..n]);
    }
    String::from_utf8_lossy(&data).split_whitespace().nth(1).map(String::from)
}

// The callback URL a browser asked for; anything else gets a 404.
fn callback(stream: &mut TcpStream, redirect: &str) -> Option<url::Url> {
    let target = request_target(stream)?;
    url::Url::parse(redirect).ok()?.join(&target).ok().filter(|u| u.path() == "/callback")
}

fn param(url: &url::Url, name: &str) -> Option<String> {
    url.query_pairs().find(|p| p.0 == name).map(|p| p.1.into_owned())
}

fn listen() -> Result<TcpListener, String> {
    // The replaced attempt lets go of the port once it has read its last request.
    let mut last = String::new();
    for _ in 0..60 {
        match TcpListener::bind(("127.0.0.1", PORT)) {
            Ok(listener) => return Ok(listener),
            Err(e) => last = e.to_string(),
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(format!("Không mở được cổng {PORT}: {last}"))
}

pub fn authorize(provider: &Provider, open: impl FnOnce(&str)) -> Result<Value, String> {
    let attempt = ATTEMPT.fetch_add(1, Ordering::SeqCst) + 1;
    let verifier = random(32);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let state = random(16);
    let redirect = format!("http://{}:{PORT}/callback", provider.redirect_host);
    let listener = listen()?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;

    let mut url = url::Url::parse(&provider.auth_url).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("client_id", &provider.client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", &redirect)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", &state)
        .extend_pairs(provider.scope.map(|s| ("scope", s)))
        .extend_pairs(provider.extra);
    open(url.as_str());

    let start = Instant::now();
    loop {
        if ATTEMPT.load(Ordering::SeqCst) != attempt {
            return Err("Đã huỷ vì có lần đăng nhập mới".into());
        }
        if start.elapsed() > TIMEOUT {
            return Err("Hết thời gian chờ đăng nhập".into());
        }
        let Ok((mut stream, _)) = listener.accept() else {
            std::thread::sleep(Duration::from_millis(100));
            continue;
        };
        let Some(callback) = callback(&mut stream, &redirect) else {
            answer(stream, "404 Not Found", "Không tìm thấy", "");
            continue;
        };
        if param(&callback, "state").as_deref() != Some(state.as_str()) {
            // A tab from an earlier attempt: keep waiting for the current one.
            stale(stream);
            continue;
        }
        let result = match param(&callback, "code") {
            Some(code) => exchange(provider, &[
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("redirect_uri", &redirect),
                ("code_verifier", &verifier),
            ]),
            None => Err(param(&callback, "error").unwrap_or_else(|| "Phản hồi không hợp lệ".into())),
        };
        let (status, title, text) = match &result {
            Ok(_) => ("200 OK", "Đã kết nối", "Bạn có thể đóng tab này và quay lại Clipnest.".to_string()),
            Err(e) => ("400 Bad Request", "Đăng nhập thất bại", e.clone()),
        };
        answer(stream, status, title, &text);
        std::thread::spawn(move || {
            let start = Instant::now();
            while ATTEMPT.load(Ordering::SeqCst) == attempt && start.elapsed() < LINGER {
                let Ok((mut stream, _)) = listener.accept() else {
                    std::thread::sleep(Duration::from_millis(100));
                    continue;
                };
                match callback_state(&mut stream, &redirect) {
                    Some(s) if s == state => answer(stream, status, title, &text),
                    _ => stale(stream),
                }
            }
        });
        return result;
    }
}

fn callback_state(stream: &mut TcpStream, redirect: &str) -> Option<String> {
    param(&callback(stream, redirect)?, "state")
}
