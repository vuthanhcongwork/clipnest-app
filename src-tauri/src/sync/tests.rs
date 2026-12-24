use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;

use super::*;
use crate::clip::Content;

struct Folder(PathBuf);

impl Cloud for Folder {
    fn get(&mut self, name: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(fs::read(self.0.join(name)).ok())
    }
    fn put(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
        fs::write(self.0.join(name), data).map_err(|e| e.to_string())
    }
    fn delete(&mut self, name: &str) -> Result<(), String> {
        let _ = fs::remove_file(self.0.join(name));
        Ok(())
    }
}

// Run by test/interop.js, after the Electron engine has filled the folder.
#[test]
#[ignore]
fn interop_with_electron() {
    let cloud_dir = PathBuf::from(std::env::var("CLIPNEST_CLOUD").unwrap());
    let dir = PathBuf::from(std::env::var("CLIPNEST_LOCAL").unwrap());
    let mut cloud = Folder(cloud_dir);
    let store = Mutex::new(Store::open(dir.join("history"), "rust-device".into()));

    assert!(prepare_key(&mut cloud, Some("wrong")).unwrap_err().contains("không khớp"));
    assert!(run(&mut cloud, &store, None, true).unwrap_err().contains("đã mã hoá"));

    let key = prepare_key(&mut cloud, Some("mật khẩu chung")).unwrap();
    assert!(run(&mut cloud, &store, key.as_ref(), true).unwrap());
    let (hello, image) = {
        let s = store.lock().unwrap();
        let list = s.list();
        assert_eq!(list.len(), 3);
        let long = list.iter().find(|i| i["length"] == 20000).unwrap();
        assert_eq!(s.full_text(long), "x".repeat(20000));
        let image = list.iter().find(|i| i["type"] == "image").unwrap().clone();
        assert!(s.blob(&blob_keys(&image)[0]).exists());
        let hello = list.iter().find(|i| i["text"] == "xin chào từ Electron").unwrap();
        (hello["id"].as_str().unwrap().to_string(), image["id"].as_str().unwrap().to_string())
    };

    std::thread::sleep(std::time::Duration::from_millis(5));
    {
        let mut s = store.lock().unwrap();
        s.set(&hello, "pinned", true.into());
        s.remove(&image);
        s.add(Content::Text("trả lời từ Tauri".into(), None), Value::Null, 0);
    }
    assert!(!run(&mut cloud, &store, key.as_ref(), true).unwrap());
}

#[test]
fn sign_in_with_loopback_redirect() {
    // A stand-in for the token endpoint.
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let token_url = format!("http://{}/token", server.local_addr().unwrap());
    let endpoint = std::thread::spawn(move || {
        let (mut stream, _) = server.accept().unwrap();
        let mut request = String::new();
        let mut chunk = [0; 4096];
        while !request.contains("code_verifier=") {
            let n = stream.read(&mut chunk).unwrap();
            request.push_str(&String::from_utf8_lossy(&chunk[..n]));
        }
        let body = r#"{"access_token":"a","refresh_token":"r","expires_in":3600}"#;
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        request
    });
    let provider = oauth::Provider {
        auth_url: "https://example.test/auth".into(),
        token_url,
        client_id: "test-client".into(),
        client_secret: None,
        scope: Some("files"),
        redirect_host: "127.0.0.1",
        extra: &[],
    };
    let mut browser = None;
    let tokens = oauth::authorize(&provider, |link| {
        let url = url::Url::parse(link).unwrap();
        let state = url.query_pairs().find(|p| p.0 == "state").unwrap().1.into_owned();
        browser = Some(std::thread::spawn(move || {
            let visit = |query: String| {
                providers::agent()
                    .get(format!("http://127.0.0.1:{}/callback?{query}", oauth::PORT))
                    .call().unwrap().status().as_u16()
            };
            assert_eq!(visit("state=old&code=zzz".into()), 400);
            assert_eq!(visit(format!("state={state}&code=the-code")), 200);
        }));
    })
    .unwrap();
    browser.unwrap().join().unwrap();
    assert!(endpoint.join().unwrap().contains("code=the-code"));
    assert_eq!(tokens["accessToken"], "a");
    assert_eq!(tokens["refreshToken"], "r");
}
