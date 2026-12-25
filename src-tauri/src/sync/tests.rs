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
    fn lacks(&mut self, name: &str) -> Result<bool, String> {
        Ok(!self.0.join(name).exists())
    }
    fn put(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
        fs::write(self.0.join(name), data).map_err(|e| e.to_string())
    }
    fn delete(&mut self, name: &str) -> Result<(), String> {
        let _ = fs::remove_file(self.0.join(name));
        Ok(())
    }
}

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("clipnest-{name}-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn device(name: &str) -> Mutex<Store> {
    Mutex::new(Store::open(temp(name).join("history"), name.into()))
}

fn add(store: &Mutex<Store>, content: Content) {
    store.lock().unwrap().add(content, Value::Null, 0);
}

fn tick() {
    std::thread::sleep(std::time::Duration::from_millis(5));
}

#[test]
fn two_devices_share_an_encrypted_cloud() {
    let mut cloud = Folder(temp("cloud"));
    let (a, b) = (device("a"), device("b"));
    let key = prepare_key(&mut cloud, Some("mật khẩu chung")).unwrap();
    add(&a, Content::Text("xin chào".into(), None));
    add(&a, Content::Text("x".repeat(20000), None));
    assert!(!run(&mut cloud, &a, key.as_ref(), true).unwrap());
    assert!(fs::read(cloud.0.join("index.json")).unwrap().starts_with(MAGIC));

    // Without the right passphrase nothing can be read.
    assert!(prepare_key(&mut cloud, Some("wrong")).unwrap_err().contains("không khớp"));
    assert!(run(&mut cloud, &b, None, true).unwrap_err().contains("đã mã hoá"));

    let key_b = prepare_key(&mut cloud, Some("mật khẩu chung")).unwrap();
    assert!(run(&mut cloud, &b, key_b.as_ref(), true).unwrap());
    let (hello, long, blob) = {
        let s = b.lock().unwrap();
        let list = s.list();
        assert_eq!(list.len(), 2);
        let hello = list.iter().find(|i| i["text"] == "xin chào").unwrap();
        let long = list.iter().find(|i| i["length"] == 20000).unwrap();
        assert_eq!(s.full_text(long), "x".repeat(20000));
        let id = |i: &Value| i["id"].as_str().unwrap().to_string();
        (id(hello), id(long), blob_keys(long)[0].clone())
    };
    assert!(cloud.0.join(&blob).exists());

    // Pinning, deleting and adding on one device reach the other.
    tick();
    {
        let mut s = b.lock().unwrap();
        s.set(&hello, "pinned", true.into());
        s.remove(&long);
    }
    add(&b, Content::Text("trả lời".into(), None));
    assert!(!run(&mut cloud, &b, key_b.as_ref(), true).unwrap());
    assert!(!cloud.0.join(&blob).exists());
    assert!(run(&mut cloud, &a, key.as_ref(), true).unwrap());
    let s = a.lock().unwrap();
    assert_eq!(s.list().len(), 2);
    assert_eq!(s.get(&hello).unwrap()["pinned"], true);
    assert!(s.get(&long).is_err());
    assert!(!s.blob(&blob).exists());
    assert!(s.list().iter().any(|i| i["text"] == "trả lời"));
}

#[test]
fn missing_pictures_are_made_up_for() {
    let mut cloud = Folder(temp("cloud"));
    let (a, b) = (device("a"), device("b"));
    let picture = temp("pictures").join("ảnh.png");
    fs::write(&picture, "PNGDATA").unwrap();
    let path = picture.to_string_lossy().into_owned();
    a.lock().unwrap().add(Content::Files(vec![path]), Value::Null, 1024);

    // Sent without its file: the other device knows the item, not the picture.
    run(&mut cloud, &a, None, false).unwrap();
    assert!(run(&mut cloud, &b, None, true).unwrap());
    let blob = blob_keys(&b.lock().unwrap().list()[0])[0].clone();
    let here = |s: &Mutex<Store>| s.lock().unwrap().blob(&blob).exists();
    assert!(!here(&b));

    // The next rounds send and fetch it although the item did not change.
    run(&mut cloud, &a, None, true).unwrap();
    assert!(run(&mut cloud, &b, None, true).unwrap());
    assert_eq!(fs::read(b.lock().unwrap().blob(&blob)).unwrap(), b"PNGDATA");
    assert!(!run(&mut cloud, &b, None, true).unwrap());

    // Lost in the cloud and on one device: the other one sends it again.
    fs::remove_file(cloud.0.join(&blob)).unwrap();
    fs::remove_file(b.lock().unwrap().blob(&blob)).unwrap();
    run(&mut cloud, &b, None, true).unwrap();
    assert!(!here(&b));
    run(&mut cloud, &a, None, true).unwrap();
    run(&mut cloud, &b, None, true).unwrap();
    assert!(here(&b));
}

// Written by version 0.1 (Electron) with the passphrase below.
#[test]
fn reads_the_cloud_of_the_old_version() {
    let mut cloud = Folder(temp("old-cloud"));
    let keyinfo = r#"{"salt":"BwcHBwcHBwcHBwcHBwcHBw==","check":"Q0JFMQEBAQEBAQEBAQEBAR8AGgHNKtT9RxnG8bZBFWfNHgSVYGOPd6KUSEAB6w=="}"#;
    let index = "Q0JFMQICAgICAgICAgICAv7/a/Cb2aXxncMSAbFsIe4+5GX8aSeeo4JiCPGtCY5y7MxEfOM3nNLMDJMPnSWN2mK3U2q7IbJKuuGxnAJfsWcHGST4L3QdBLFQOLknVDAJw60LsyXYyuOcAF351MzQw19pkMaOtD04GmfSV6Af0VUkrYmb+k/1lnp1eLfsejk1H1nntocDhAyyGouEfpiNZjAr4Y+PNTOUCFMIm6wr0Tuspk3cLQclDg==";
    cloud.put("keyinfo.json", keyinfo.as_bytes()).unwrap();
    cloud.put("index.json", &STANDARD.decode(index).unwrap()).unwrap();
    let store = device("new");
    let key = prepare_key(&mut cloud, Some("mật khẩu chung")).unwrap();
    assert!(run(&mut cloud, &store, key.as_ref(), true).unwrap());
    assert_eq!(store.lock().unwrap().get("a").unwrap()["text"], "xin chào từ Electron");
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
            // A reload repeats the result instead of being refused.
            assert_eq!(visit(format!("state={state}&code=the-code")), 200);
        }));
    })
    .unwrap();
    browser.unwrap().join().unwrap();
    assert!(endpoint.join().unwrap().contains("code=the-code"));
    assert_eq!(tokens["accessToken"], "a");
    assert_eq!(tokens["refreshToken"], "r");
}
