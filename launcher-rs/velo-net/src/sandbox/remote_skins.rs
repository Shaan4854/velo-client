//! `sandbox/RemoteSkins`: party members' skins for Velo World co-op, once per player.

use crate::http::{Client, Redirect, Request};
use crate::json;
use base64::Engine;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct RemoteSkin {
    pub png: Arc<Vec<u8>>,
    pub slim: bool,
}

pub struct RemoteSkins {
    client: Client,
    cache: Mutex<HashMap<String, RemoteSkin>>,
}

impl Default for RemoteSkins {
    fn default() -> Self {
        Self { client: Client::secs(8, Redirect::Normal), cache: Mutex::default() }
    }
}

impl RemoteSkins {
    /// Mojang's skin for `uuid`, else the fork's own backend skin for it, else None.
    ///
    /// An offline account has no Mojang profile, so `fetch` always answers None for one and the party lobby fell
    /// back to a flat head card - which is also why an offline friend's wings could not be drawn on a body. The
    /// backend already stores the skin the owner uploaded (`GET /v1/skin/of/<uuid>`, then
    /// `GET /v1/skin/img/<hash>`), so the launcher asks that next. Signed-in accounts still come from Mojang and
    /// never reach the second call. Nothing uploaded, nothing invented: the head card stays.
    pub fn fetch_with_backend(&self, base: &str, uuid: &str) -> Option<RemoteSkin> {
        self.fetch(uuid).or_else(|| self.fetch_backend(base, uuid))
    }

    fn fetch_backend(&self, base: &str, uuid: &str) -> Option<RemoteSkin> {
        let id = uuid.replace('-', "");
        if let Some(cached) = self.cache.lock().unwrap_or_else(|e| e.into_inner()).get(&id) {
            return Some(cached.clone());
        }
        let base = base.trim_end_matches('/');
        let meta = self.client.send(Request::get(format!("{base}/v1/skin/of/{id}")).timeout_secs(8)).ok()?;
        if meta.status != 200 {
            return None;
        }
        let meta: Value = serde_json::from_str(&meta.text().ok()?).ok()?;
        let hash = json::str_of(&meta, "skinId")?;
        if !hash.chars().all(|c| c.is_ascii_hexdigit()) || hash.len() != 64 {
            return None;
        }
        let slim = meta.get("slim").and_then(Value::as_bool).unwrap_or(false);
        let png = self.client.send(Request::get(format!("{base}/v1/skin/img/{hash}")).timeout_secs(15)).ok()?.bytes().ok()?;
        let out = RemoteSkin { png: Arc::new(png), slim };
        self.cache.lock().unwrap_or_else(|e| e.into_inner()).insert(id, out.clone());
        Some(out)
    }

    /// None: default skin or offline. Blocking.
    pub fn fetch(&self, uuid: &str) -> Option<RemoteSkin> {
        let id = uuid.replace('-', "");
        if let Some(cached) = self.cache.lock().unwrap_or_else(|e| e.into_inner()).get(&id) {
            return Some(cached.clone());
        }
        let url = format!("https://sessionserver.mojang.com/session/minecraft/profile/{id}");
        let response = self.client.send(Request::get(url).timeout_secs(10)).ok()?;
        if response.status != 200 {
            return None;
        }
        let profile: Value = serde_json::from_str(&response.text().ok()?).ok()?;
        for property in profile.get("properties")?.as_array()? {
            if json::str_of(property, "name")? != "textures" {
                continue;
            }
            let decoded = base64::engine::general_purpose::STANDARD.decode(json::str_of(property, "value")?).ok()?;
            let textures: Value = serde_json::from_slice(&decoded).ok()?;
            let skin = textures.get("textures")?.get("SKIN")?.clone();
            let slim = match skin.get("metadata") {
                Some(m) => json::str_of(m, "model")? == "slim",
                None => false,
            };
            let url = json::str_of(&skin, "url")?.replace("http://", "https://");
            let png = self.client.send(Request::get(url).timeout_secs(15)).ok()?.bytes().ok()?;
            let out = RemoteSkin { png: Arc::new(png), slim };
            self.cache.lock().unwrap_or_else(|e| e.into_inner()).insert(id, out.clone());
            return Some(out);
        }
        None
    }
}
