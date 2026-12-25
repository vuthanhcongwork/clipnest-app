// Cloud backends: flat-named files in an
// app-private folder of OneDrive, Google Drive or Dropbox.
use std::collections::HashMap;

use serde_json::{json, Value};
use ureq::http::Response;
use ureq::{Agent, Body};

use super::oauth::Provider;
use super::Cloud;

const MB: usize = 1024 * 1024;

pub fn label(id: &str) -> Option<&'static str> {
    match id {
        "onedrive" => Some("OneDrive"),
        "gdrive" => Some("Google Drive"),
        "dropbox" => Some("Dropbox"),
        _ => None,
    }
}

pub fn oauth(id: &str, client: &Value) -> Option<Provider> {
    let client_id = client["clientId"].as_str().filter(|c| !c.is_empty())?.to_string();
    let (auth, token, scope, host, extra): (_, _, _, _, &[(&str, &str)]) = match id {
        "onedrive" => (
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
            "https://login.microsoftonline.com/common/oauth2/v2.0/token",
            Some("Files.ReadWrite.AppFolder offline_access"),
            "localhost",
            &[],
        ),
        "gdrive" => (
            "https://accounts.google.com/o/oauth2/v2/auth",
            "https://oauth2.googleapis.com/token",
            Some("https://www.googleapis.com/auth/drive.appdata"),
            "127.0.0.1",
            &[("access_type", "offline"), ("prompt", "consent")],
        ),
        "dropbox" => (
            "https://www.dropbox.com/oauth2/authorize",
            "https://api.dropboxapi.com/oauth2/token",
            None,
            "127.0.0.1",
            &[("token_access_type", "offline")],
        ),
        _ => return None,
    };
    Some(Provider {
        auth_url: auth.into(),
        token_url: token.into(),
        client_id,
        // Google issues a non-confidential secret for "Desktop app" clients.
        client_secret: client["clientSecret"].as_str().filter(|_| id == "gdrive").map(String::from),
        scope,
        redirect_host: host,
        extra,
    })
}

pub fn agent() -> Agent {
    Agent::config_builder()
        .http_status_as_error(false)
        .timeout_global(Some(std::time::Duration::from_secs(600)))
        .build()
        .into()
}

fn read(mut res: Response<Body>) -> Result<Vec<u8>, String> {
    res.body_mut()
        .with_config()
        .limit(400 * MB as u64)
        .read_to_vec()
        .map_err(|e| e.to_string())
}

fn check(res: Result<Response<Body>, ureq::Error>, what: &str) -> Result<Response<Body>, String> {
    let mut res = res.map_err(|e| format!("{what} failed: {e}"))?;
    if res.status().is_success() {
        return Ok(res);
    }
    let text = res.body_mut().read_to_string().unwrap_or_default();
    let short: String = text.chars().take(300).collect();
    Err(format!("{what} failed ({}): {short}", res.status().as_u16()))
}

fn missing(res: &Result<Response<Body>, ureq::Error>, status: u16) -> bool {
    res.as_ref().is_ok_and(|r| r.status().as_u16() == status)
}

fn json_of(res: Response<Body>) -> Result<Value, String> {
    serde_json::from_slice(&read(res)?).map_err(|e| e.to_string())
}

fn encode(name: &str) -> String {
    url::form_urlencoded::byte_serialize(name.as_bytes()).collect()
}

pub struct Client {
    id: String,
    token: String,
    agent: Agent,
    drive_ids: Option<HashMap<String, String>>,
}

impl Client {
    pub fn new(id: &str, token: String) -> Self {
        Client { id: id.into(), token, agent: agent(), drive_ids: None }
    }

    fn bearer(&self) -> String {
        format!("Bearer {}", self.token)
    }

    fn one_drive(name: &str) -> String {
        format!("https://graph.microsoft.com/v1.0/me/drive/special/approot:/{}:", encode(name))
    }

    // Drive addresses files by id, so keep a name -> id map of appDataFolder.
    fn drive_id(&mut self, name: &str) -> Result<Option<String>, String> {
        if self.drive_ids.is_none() {
            let mut ids = HashMap::new();
            let mut page = String::new();
            loop {
                let mut request = self.agent.get("https://www.googleapis.com/drive/v3/files")
                    .query("spaces", "appDataFolder")
                    .query("fields", "nextPageToken, files(id, name)")
                    .query("pageSize", "1000")
                    .header("Authorization", self.bearer());
                if !page.is_empty() {
                    request = request.query("pageToken", &page);
                }
                let list = json_of(check(request.call(), "Google Drive list")?)?;
                for file in list["files"].as_array().into_iter().flatten() {
                    if let (Some(n), Some(i)) = (file["name"].as_str(), file["id"].as_str()) {
                        ids.insert(n.to_string(), i.to_string());
                    }
                }
                match list["nextPageToken"].as_str() {
                    Some(next) => page = next.into(),
                    None => break,
                }
            }
            self.drive_ids = Some(ids);
        }
        Ok(self.drive_ids.as_ref().and_then(|m| m.get(name).cloned()))
    }

    fn drive_put(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
        let id = self.drive_id(name)?;
        let boundary = format!("cbsync{}", crate::store::now());
        let meta = if id.is_some() { json!({}) } else { json!({ "name": name, "parents": ["appDataFolder"] }) };
        let mut body = format!(
            "--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n\
             --{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n"
        ).into_bytes();
        body.extend_from_slice(data);
        body.extend_from_slice(format!("\r\n--{boundary}--").as_bytes());
        let base = "https://www.googleapis.com/upload/drive/v3/files";
        let request = match &id {
            Some(id) => self.agent.patch(format!("{base}/{id}?uploadType=multipart")),
            None => self.agent.post(format!("{base}?uploadType=multipart&fields=id")),
        };
        let res = request
            .header("Authorization", self.bearer())
            .header("Content-Type", format!("multipart/related; boundary={boundary}"))
            .send(&body[..]);
        let res = check(res, &format!("Google Drive upload {name}"))?;
        if id.is_none() {
            if let (Some(new), Some(ids)) = (json_of(res)?["id"].as_str(), self.drive_ids.as_mut()) {
                ids.insert(name.into(), new.into());
            }
        }
        Ok(())
    }

    fn one_drive_put(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
        let url = Self::one_drive(name);
        if data.len() <= 4 * MB {
            let res = self.agent.put(format!("{url}/content"))
                .header("Authorization", self.bearer())
                .header("Content-Type", "application/octet-stream")
                .send(data);
            return check(res, &format!("OneDrive upload {name}")).map(drop);
        }
        // Large files need an upload session, in chunks that are multiples of 320 KiB.
        let res = self.agent.post(format!("{url}/createUploadSession"))
            .header("Authorization", self.bearer())
            .header("Content-Type", "application/json")
            .send(json!({ "item": { "@microsoft.graph.conflictBehavior": "replace" } }).to_string());
        let session = json_of(check(res, &format!("OneDrive upload session {name}"))?)?;
        let upload = session["uploadUrl"].as_str().ok_or("OneDrive: thiếu uploadUrl")?;
        let size = 320 * 1024 * 20;
        for (index, chunk) in data.chunks(size).enumerate() {
            let start = index * size;
            let range = format!("bytes {start}-{}/{}", start + chunk.len() - 1, data.len());
            let res = self.agent.put(upload).header("Content-Range", range).send(chunk);
            check(res, &format!("OneDrive upload chunk {name}"))?;
        }
        Ok(())
    }
}

impl Cloud for Client {
    // Google Drive lists all names at the start of a round.
    fn lacks(&mut self, name: &str) -> Result<bool, String> {
        Ok(self.id == "gdrive" && self.drive_id(name)?.is_none())
    }

    fn get(&mut self, name: &str) -> Result<Option<Vec<u8>>, String> {
        let (res, gone) = match self.id.as_str() {
            "onedrive" => {
                let url = format!("{}/content", Self::one_drive(name));
                (self.agent.get(url).header("Authorization", self.bearer()).call(), 404)
            }
            "gdrive" => {
                let Some(id) = self.drive_id(name)? else { return Ok(None) };
                let url = format!("https://www.googleapis.com/drive/v3/files/{id}?alt=media");
                (self.agent.get(url).header("Authorization", self.bearer()).call(), 404)
            }
            _ => {
                let res = self.agent.post("https://content.dropboxapi.com/2/files/download")
                    .header("Authorization", self.bearer())
                    .header("Dropbox-API-Arg", json!({ "path": format!("/{name}") }).to_string())
                    .send_empty();
                (res, 409) // path/not_found
            }
        };
        if missing(&res, gone) {
            return Ok(None);
        }
        read(check(res, &format!("Download {name}"))?).map(Some)
    }

    // Blob names are ids, so Dropbox-API-Arg stays ASCII.
    fn put(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
        match self.id.as_str() {
            "onedrive" => self.one_drive_put(name, data),
            "gdrive" => self.drive_put(name, data),
            _ => {
                let arg = json!({ "path": format!("/{name}"), "mode": "overwrite", "mute": true });
                let res = self.agent.post("https://content.dropboxapi.com/2/files/upload")
                    .header("Authorization", self.bearer())
                    .header("Content-Type", "application/octet-stream")
                    .header("Dropbox-API-Arg", arg.to_string())
                    .send(data);
                check(res, &format!("Dropbox upload {name}")).map(drop)
            }
        }
    }

    fn delete(&mut self, name: &str) -> Result<(), String> {
        let (res, gone) = match self.id.as_str() {
            "onedrive" => {
                let url = Self::one_drive(name);
                (self.agent.delete(url).header("Authorization", self.bearer()).call(), 404)
            }
            "gdrive" => {
                let Some(id) = self.drive_id(name)? else { return Ok(()) };
                if let Some(ids) = self.drive_ids.as_mut() {
                    ids.remove(name);
                }
                let url = format!("https://www.googleapis.com/drive/v3/files/{id}");
                (self.agent.delete(url).header("Authorization", self.bearer()).call(), 404)
            }
            _ => {
                let res = self.agent.post("https://api.dropboxapi.com/2/files/delete_v2")
                    .header("Authorization", self.bearer())
                    .header("Content-Type", "application/json")
                    .send(json!({ "path": format!("/{name}") }).to_string());
                (res, 409)
            }
        };
        if missing(&res, gone) {
            return Ok(());
        }
        check(res, &format!("Delete {name}")).map(drop)
    }
}
