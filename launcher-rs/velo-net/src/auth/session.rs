//! `auth/MinecraftSession`, `auth/DeviceCodeInfo` and `auth/AuthException`.

use serde::{Deserialize, Serialize};
use std::fmt;

/// Field order is the Java record's (it is the order in `account.json`). Never print it: `Debug` hides the tokens.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MinecraftSession {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub minecraft_access_token: Option<String>,
    pub access_token_expires_at_epoch_millis: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub microsoft_refresh_token: Option<String>,
    pub uuid: String,
    pub username: String,
    /// `"OFFLINE"` for an offline account - the same field and spelling the Java launcher writes into account.json,
    /// so both launchers read each other's accounts.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r#type: Option<String>,
}

impl fmt::Debug for MinecraftSession {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "MinecraftSession({} {})", self.uuid, self.username)
    }
}

pub fn now_millis() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

impl MinecraftSession {
    /// True for an offline account: no Microsoft account behind it, nothing to refresh, no Mojang skin.
    pub fn is_offline(&self) -> bool {
        self.r#type.as_deref().is_some_and(|t| t.eq_ignore_ascii_case("offline"))
    }

    /// An offline account for `username`: the uuid Minecraft itself derives from the name, no tokens, never expires.
    pub fn offline(username: &str) -> MinecraftSession {
        MinecraftSession {
            minecraft_access_token: Some("0".into()),
            access_token_expires_at_epoch_millis: i64::MAX / 2,
            microsoft_refresh_token: None,
            uuid: offline_uuid(username),
            username: username.to_string(),
            r#type: Some("OFFLINE".into()),
        }
    }

    pub fn access_token(&self) -> &str {
        self.minecraft_access_token.as_deref().unwrap_or("")
    }

    pub fn is_access_token_expired(&self) -> bool {
        now_millis() >= self.access_token_expires_at_epoch_millis - 30_000
    }

    /// For starting the game, which keeps the token for the whole session: anything under 6 hours is refreshed first.
    pub fn too_short_for_game(&self) -> bool {
        now_millis() >= self.access_token_expires_at_epoch_millis - 6 * 3_600_000
    }
}

/// The code and address the player needs to approve the sign-in.
#[derive(Clone)]
pub struct DeviceCodeInfo {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    pub expires_in_seconds: i32,
    pub interval_seconds: i32,
    pub message: String,
}

/// Any failure in the Microsoft -> Xbox Live -> XSTS -> Minecraft Services chain. `message` is Java's, because
/// `Connectivity` reads it.
#[derive(Debug)]
pub struct AuthError {
    pub message: String,
    pub cause: Option<crate::http::HttpError>,
    /// Seconds a 429 / 503 asked to wait (Retry-After), or -1.
    pub(crate) retry_after_seconds: i32,
    pub cancelled: bool,
    /// The browser sign-in couldn't listen on this PC: the dialog switches to the code instead.
    pub no_loopback: bool,
}

impl AuthError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), cause: None, retry_after_seconds: -1, cancelled: false, no_loopback: false }
    }

    pub(crate) fn interrupted() -> Self {
        Self { cancelled: true, ..Self::new("Sign-in interrupted.") }
    }
}

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for AuthError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.cause.as_ref().map(|c| c as &(dyn std::error::Error + 'static))
    }
}

/// Minecraft's offline uuid: `md5("OfflinePlayer:<name>")` with the version-3 and RFC 4122 variant bits set,
/// as hex without dashes - what the game and the Java launcher use for an offline account.
pub fn offline_uuid(username: &str) -> String {
    let mut hasher = md5::Md5::new();
    md5::Digest::update(&mut hasher, format!("OfflinePlayer:{username}").as_bytes());
    let mut bytes = md5::Digest::finalize(hasher);
    bytes[6] = (bytes[6] & 0x0f) | 0x30;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let mut out = String::with_capacity(32);
    for b in bytes.iter() {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offline_uuid_is_the_one_minecraft_derives() {
        // "Notch" as the game derives it (the same uuid the demo friends list in ScreenshotTour uses)
        assert_eq!(offline_uuid("Notch"), "069a79f444e94726a5befca90e38aaf5");
        assert_eq!(offline_uuid("WingPlayerA").len(), 32);
    }

    #[test]
    fn offline_session_round_trips_account_json() {
        let s = MinecraftSession::offline("OfflineProbe");
        assert!(s.is_offline());
        let json = serde_json::to_string(&s).unwrap();
        assert!(json.contains("\"type\":\"OFFLINE\""), "{json}");
        let back: MinecraftSession = serde_json::from_str(&json).unwrap();
        assert_eq!(back, s);
    }
}
