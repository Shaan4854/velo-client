//! `data/StoreItem`, `StoreCatalog`, `StoreOwnership`, `CurrencyStore` and `StorePurchase`: the Store's cloaks and
//! buying with Velo Coins.

use crate::data::cape_library::{self, CapePhysicsPresetData};
use crate::data::wings;
use crate::env::Env;
use crate::gson::Tree;
use crate::services;
use anyhow::{anyhow, Result};
use indexmap::IndexMap;
use std::sync::{Mutex, RwLock};

/// The art is bundled (`gif_resource_path`, a path inside the launcher's resources) or, for capes added on the
/// server, a downloaded file (`gif_sha`).
#[derive(Clone, Debug, PartialEq)]
pub struct StoreItem {
    pub id: String,
    pub name: String,
    pub description: String,
    pub price_coins: i32,
    pub gif_resource_path: Option<String>,
    pub gif_sha: Option<String>,
    pub in_store: bool,
}

/// Not for sale any more (the Velo Originals replaced them) - still yours if you own one.
fn cape(id: &str, name: &str, description: &str, price_coins: i32) -> StoreItem {
    StoreItem {
        id: id.into(),
        name: name.into(),
        description: description.into(),
        price_coins,
        gif_resource_path: Some(format!("/net/veloclient/launcher/store/cape/{id}.gif")),
        gif_sha: None,
        in_store: false,
    }
}

fn bundled() -> [StoreItem; 4] {
    [
        cape("cape_black_pattern", "Digitized", "Shifting black geometric weave.", 900),
        cape("cape_red_code", "Codebreaker", "Scrolling red code cascades down the fabric.", 1000),
        cape("cape_red_lightning", "Storm Strike", "Crackling red lightning arcs across the cloth.", 1200),
        cape("cape_symbols", "Rune Weave", "Animated arcane symbols drift and glow.", 950),
    ]
}

/// Every cape the launcher knows (bundled, for sale, or owned).
pub fn all(env: &Env) -> Vec<StoreItem> {
    let server = wings::server_items(env, "cape");
    let known = wings::server_loaded(env);
    let mut merged: IndexMap<String, StoreItem> = IndexMap::new();
    for mut item in bundled() {
        // once the server's catalog is in, a bundled cape it doesn't list isn't for sale
        if known {
            item.gif_sha = None;
            item.in_store = false;
        }
        merged.insert(item.id.clone(), item);
    }
    for o in server {
        let Some(id) = o.text("id") else {
            continue;
        };
        let bundled = bundled().into_iter().find(|i| i.id == id);
        let sha = o.get("files").and_then(|f| f.text("gif"));
        let price = o.int("price").filter(|p| *p > 0).unwrap_or_else(|| bundled.as_ref().map_or(0, |b| b.price_coins));
        let item = StoreItem {
            id: id.clone(),
            name: o.str_or("name", &id),
            description: o.str_or("description", ""),
            price_coins: price,
            gif_resource_path: bundled.as_ref().and_then(|b| b.gif_resource_path.clone()),
            gif_sha: if bundled.is_some() { None } else { sha },
            in_store: o.flag("inStore"),
        };
        merged.insert(id, item);
    }
    merged.into_values().collect()
}

/// What the Store sells right now.
pub fn for_sale(env: &Env) -> Vec<StoreItem> {
    all(env).into_iter().filter(|i| i.in_store).collect()
}

pub fn by_id(env: &Env, id: &str) -> Option<StoreItem> {
    all(env).into_iter().find(|i| i.id == id)
}

/// The sha256 of a cape's small "card" art on the server, or None when it has none.
pub fn card_sha(env: &Env, id: &str) -> Option<String> {
    wings::server_item_file(env, "cape", id, "card")
}

/// The art a card shows: the card file when the server has one, else the full GIF.
pub fn open_card(env: &Env, item: &StoreItem) -> Result<Vec<u8>> {
    let card = if item.gif_resource_path.is_none() { card_sha(env, &item.id) } else { None };
    match card {
        Some(card) => Ok(wings::open_file(env, Some(&card))),
        None => open_gif(env, item),
    }
}

/// The cape's GIF: bundled, or the server's file (downloaded first if needed - blocking).
pub fn open_gif(env: &Env, item: &StoreItem) -> Result<Vec<u8>> {
    match &item.gif_resource_path {
        None => Ok(wings::open_file(env, item.gif_sha.as_deref())),
        Some(path) => std::fs::read(wings::resource(env, path))
            .map_err(|_| anyhow!("Missing bundled store resource {path}")),
    }
}

/// Fork: true while an offline account is signed in. It is a predicate on ownership and nothing else: every Locker
/// and Store list is built from `all(env)` (or the kind's own `all(env)`) for both account types, and this only
/// changes the answer to `owns`. There is no separate offline catalog that could drift from the Microsoft one.
pub fn offline() -> bool {
    services::get().offline()
}

/// `StoreOwnership.owns`: the Velo server's record. FORK: an offline account owns the whole catalog - there is no
/// server to buy from, and the Locker is the only way to try a cosmetic before wearing it.
pub fn owns(item_id: &str) -> bool {
    services::get().owns(item_id)
}

#[cfg(test)]
mod tests {
    use crate::env::Env;
    use crate::services::{self, Services};
    use std::sync::{Arc, Mutex};

    /// The catalog is one source for both account types; only `owns` answers differently. Pinned so a future change
    /// cannot silently empty one account type's Locker.
    static SERIAL: Mutex<()> = Mutex::new(());

    struct Stub {
        offline: bool,
        owned: Vec<String>,
    }

    impl Services for Stub {
        fn offline(&self) -> bool {
            self.offline
        }
        fn owns(&self, item_id: &str) -> bool {
            // the same rule NetServices applies: offline owns everything, otherwise the server's record decides
            self.offline || self.owned.iter().any(|o| o == item_id)
        }
        fn owned(&self) -> Vec<String> {
            self.owned.clone()
        }
        fn wallet_loaded(&self) -> bool {
            true
        }
    }

    fn test_env(name: &str) -> Env {
        let dir = std::env::temp_dir().join(format!("velo-store-items-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Env::new("1.6.7".into(), true, dir.join("res"), dir.join("nojava"))
    }

    #[test]
    fn both_account_types_read_the_same_catalog() {
        let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let env = test_env("catalog");

        services::set(Arc::new(Stub { offline: true, owned: Vec::new() }));
        let offline: Vec<String> = super::all(&env).into_iter().map(|i| i.id).collect();
        let offline_owned: Vec<bool> = offline.iter().map(|id| super::owns(id)).collect();

        services::set(Arc::new(Stub { offline: false, owned: vec!["cape_black_pattern".into()] }));
        let microsoft: Vec<String> = super::all(&env).into_iter().map(|i| i.id).collect();
        let microsoft_owned: Vec<bool> = microsoft.iter().map(|id| super::owns(id)).collect();

        // the item list is not the account's business; ownership is
        assert_eq!(offline, microsoft, "the catalog must not depend on the account type");
        assert!(!offline.is_empty(), "the bundled catalog is never empty");
        // offline unlocks everything; a Microsoft account owns exactly what the server says
        assert!(offline_owned.iter().all(|o| *o), "an offline account owns the whole catalog");
        assert_eq!(microsoft_owned.iter().filter(|o| **o).count(), 1, "a Microsoft account owns only its own items");

        // leave the process as it was for every other test
        services::set(Arc::new(Stub { offline: false, owned: Vec::new() }));
    }

    /// The catalog is one source for both account types; only `owns` answers differently. Pinned so a future change
    /// cannot silently empty one account type's Locker.
    static SERIAL: Mutex<()> = Mutex::new(());

    struct Stub {
        offline: bool,
        owned: Vec<String>,
    }

    impl Services for Stub {
        fn offline(&self) -> bool {
            self.offline
        }
        fn owns(&self, item_id: &str) -> bool {
            // the same rule NetServices applies: offline owns everything, otherwise the server's record decides
            self.offline || self.owned.iter().any(|o| o == item_id)
        }
        fn owned(&self) -> Vec<String> {
            self.owned.clone()
        }
        fn wallet_loaded(&self) -> bool {
            true
        }
    }

    fn test_env(name: &str) -> Env {
        let dir = std::env::temp_dir().join(format!("velo-store-items-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Env::new("1.6.7".into(), true, dir.join("res"), dir.join("nojava"))
    }

    #[test]
    fn both_account_types_read_the_same_catalog() {
        let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let env = test_env("catalog");

        services::set(Arc::new(Stub { offline: true, owned: Vec::new() }));
        let offline: Vec<String> = super::all(&env).into_iter().map(|i| i.id).collect();
        let offline_owned: Vec<bool> = offline.iter().map(|id| super::owns(id)).collect();

        services::set(Arc::new(Stub { offline: false, owned: vec!["cape_black_pattern".into()] }));
        let microsoft: Vec<String> = super::all(&env).into_iter().map(|i| i.id).collect();
        let microsoft_owned: Vec<bool> = microsoft.iter().map(|id| super::owns(id)).collect();

        // the item list is not the account's business; ownership is
        assert_eq!(offline, microsoft, "the catalog must not depend on the account type");
        assert!(!offline.is_empty(), "the bundled catalog is never empty");
        // offline unlocks everything; a Microsoft account owns exactly what the server says
        assert!(offline_owned.iter().all(|o| *o), "an offline account owns the whole catalog");
        assert_eq!(microsoft_owned.iter().filter(|o| **o).count(), 1, "a Microsoft account owns only its own items");

        // leave the process as it was for every other test
        services::set(Arc::new(Stub { offline: false, owned: Vec::new() }));
    }

    #[test]
    fn offline_account_owns_the_whole_catalog() {
        assert!(owned_by(true, |_| false, "cape_black_pattern"));
        assert!(owned_by(true, |_| false, "wing_phoenix"));
        assert!(owned_by(true, |_| false, "anything_at_all"));
    }

    #[test]
    fn signed_in_account_owns_only_what_the_server_says() {
        assert!(owned_by(false, |id| id == "cape_black_pattern", "cape_black_pattern"));
        assert!(!owned_by(false, |_| false, "cape_red_code"));
    }
}

/// `CurrencyStore.balance`: -1 = not loaded yet.
pub fn balance() -> i32 {
    services::get().balance()
}

/// `StorePurchase.buy`: None on success, else the message to show. Blocking.
pub fn buy(env: &Env, item: &StoreItem) -> Option<String> {
    if owns(&item.id) {
        return Some("You already own this cloak.".into());
    }
    if let Err(message) = services::get().buy(&item.id) {
        return Some(message);
    }
    restore_missing(env);
    None
}

type ArtListener = Box<dyn Fn(&str) + Send + Sync>;

/// Called with a library cloak's id after its art was swapped for the server's newer art.
static ART_REPLACED: RwLock<Option<ArtListener>> = RwLock::new(None);

pub fn on_art_replaced(listener: impl Fn(&str) + Send + Sync + 'static) {
    *ART_REPLACED.write().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(listener));
}

/// Imports every owned store cape the local library doesn't have yet, and swaps the art of ones whose art the server
/// changed since they were imported.
pub fn restore_missing(env: &Env) {
    // one at a time: two refreshes at once imported the same cloak twice
    static LOCK: Mutex<()> = Mutex::new(());
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let bundles = cape_library::list_all_bundles(env);
    let services = services::get();
    // Fork: an offline account owns everything, and the local catalog is the whole of it - there is no wallet to read.
    let owned: Vec<String> = if services.offline() {
        all(env).into_iter().map(|item| item.id).collect()
    } else {
        services.owned()
    };
    for item_id in owned {
        let Some(item) = by_id(env, &item_id) else {
            continue;
        };
        // by Store id first (names change), the old name match for bundles from before ids were stored
        let present = bundles
            .iter()
            .find(|c| cape_library::source_item_id(c).as_deref() == Some(item.id.as_str()))
            .or_else(|| bundles.iter().find(|c| c.animated && c.name == item.name));
        match present {
            Some(entry) => refresh_art(env, entry, &item),
            None => {
                // retried on the next refresh
                if let Some(gif) = open_gif(env, &item).ok().filter(|g| is_the_art(&item, g)) {
                    let _ = cape_library::import_animated_gif(
                        env,
                        &item.name,
                        &gif,
                        CapePhysicsPresetData::default(),
                        Some(&item.id),
                    );
                }
            }
        }
    }
}

/// The bytes are the item's own GIF (the server's hash; a bundled picture has none to check).
fn is_the_art(item: &StoreItem, bytes: &[u8]) -> bool {
    use sha2::{Digest, Sha256};
    match (&item.gif_resource_path, item.gif_sha.as_deref().filter(|w| !w.trim().is_empty())) {
        (None, Some(want)) => Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect::<String>().eq_ignore_ascii_case(want),
        _ => true,
    }
}

fn refresh_art(env: &Env, entry: &cape_library::CapeEntry, item: &StoreItem) {
    let Some(want) = item.gif_sha.as_deref().filter(|w| !w.trim().is_empty()) else {
        return;
    };
    if item.gif_resource_path.is_some() {
        return;
    }
    let run = || -> Result<bool> {
        if cape_library::gif_sha(entry)?.is_some_and(|have| have.eq_ignore_ascii_case(want)) {
            return Ok(false);
        }
        // a file that is not here yet (offline, download failed) comes back as a 1x1 placeholder: never swap the art for that
        // (Java did, and then redrew the page for it, again and again: a Locker that rebuilt itself every second)
        let gif = open_gif(env, item)?;
        if !is_the_art(item, &gif) {
            return Ok(false);
        }
        cape_library::replace_gif(entry, &gif)?;
        Ok(true)
    };
    if matches!(run(), Ok(true)) {
        if let Some(listener) = ART_REPLACED.read().unwrap_or_else(|e| e.into_inner()).as_ref() {
            listener(&entry.id);
        }
    }
}
