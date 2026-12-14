//! `social/StoreApi`: the Velo Coins economy (wallet, store, rewards, Velo+, referrals, owner tools). Calls block.

use super::demo;
use crate::core::Core;
use crate::http::{Body, Client, Redirect, Request};
use crate::json::{self, compact, object};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use velo_core::data::{velo_paths, wings};
use velo_core::modrinth::encode;

/// A failed request, with the server's own message (shown to the player as is).
#[derive(Clone, Debug)]
pub struct StoreError {
    pub status: i32,
    pub message: String,
}

impl StoreError {
    fn new(status: i32, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }

    fn unreachable() -> Self {
        Self::new(0, "Couldn't reach the Velo server")
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for StoreError {}

pub type Answer = Result<Value, StoreError>;
type Listener = Arc<dyn Fn() + Send + Sync>;

/// One card on the store screen, built from the server's own answer. The price is the server's final price and the
/// countdown runs from the server's clock reading, so nothing here recomputes a discount or trusts the OS clock.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct StoreCard {
    pub id: String,
    pub price: i32,
    pub original_price: Option<i32>,
    pub percent_off: Option<i32>,
    pub discount_type: Option<String>,
    pub ends_at: Option<i64>,
    pub owned: bool,
}

#[derive(Default)]
struct Cache {
    balance: Option<i32>,
    owned: HashSet<String>,
    wallet_loaded: bool,
    owner: bool,
    welcome_gift: bool,
    welcome_gift_until: i64,
    prices: HashMap<String, i32>,
    full_prices: HashMap<String, i32>,
    rarities: HashMap<String, String>,
    last_catalog: Option<Value>,
    plus_member: bool,
    cards: HashMap<String, StoreCard>,
    /// The client's clock when the cards were built, and the server's clock at that same moment. The countdown is
    /// `endsAt - (server_time + elapsed)`, so a wrong local clock only shifts the start, never the length.
    cards_built_at: i64,
    server_time: i64,
    catalog_version: Option<i64>,
    catalog_stale: bool,
}

#[derive(Default)]
struct Wishlist {
    loaded: bool,
    items: Vec<String>,
    /// The table size Java's concurrent set would have: it decides the order the file is written in.
    table: usize,
}

pub struct StoreApi {
    core: Arc<Core>,
    client: Client,
    cache: Mutex<Cache>,
    wishlist: Mutex<Wishlist>,
    wallet_listeners: Mutex<Vec<Listener>>,
    plus_listeners: Mutex<Vec<Listener>>,
    plus_refreshing: AtomicBool,
    /// A purchase is in flight. The store view disables its button, but a double click can reach the API before the
    /// view repaints, so the guard lives here too and the second click is refused instead of being sent.
    buying: AtomicBool,
}

fn run_all(listeners: &Mutex<Vec<Listener>>) {
    let all: Vec<Listener> = listeners.lock().unwrap_or_else(|e| e.into_inner()).clone();
    for listener in all {
        listener();
    }
}

impl StoreApi {
    pub fn new(core: Arc<Core>) -> Arc<StoreApi> {
        let store = StoreApi {
            core,
            client: Client::secs(10, Redirect::Never),
            cache: Mutex::default(),
            wishlist: Mutex::default(),
            wallet_listeners: Mutex::default(),
            plus_listeners: Mutex::default(),
            plus_refreshing: AtomicBool::new(false),
            buying: AtomicBool::new(false),
        };
        let member = store.plus_flag().exists();
        store.cache().plus_member = member;
        Arc::new(store)
    }

    fn cache(&self) -> MutexGuard<'_, Cache> {
        self.cache.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn demo_mode(&self) -> bool {
        self.core.props.launcher_tour && !self.core.props.flow_real_store
    }

    /// True once the wallet (what you own) came from the server this run.
    pub fn wallet_loaded(&self) -> bool {
        self.cache().wallet_loaded
    }

    /// -1 until known.
    pub fn balance(&self) -> i32 {
        self.cache().balance.unwrap_or(-1)
    }

    /// Runs `listener` (on whatever thread fetched it) whenever the balance or owned items change.
    pub fn on_wallet_changed(&self, listener: impl Fn() + Send + Sync + 'static) {
        self.wallet_listeners.lock().unwrap_or_else(|e| e.into_inner()).push(Arc::new(listener));
    }

    fn fire_wallet(&self) {
        run_all(&self.wallet_listeners);
    }

    /// Another account is signed in: forget everything the last one owned.
    pub fn reset_for_account(&self) {
        {
            let mut c = self.cache();
            c.balance = None;
            c.owned.clear();
            c.wallet_loaded = false;
            c.owner = false;
            c.welcome_gift = false;
            c.welcome_gift_until = 0;
        }
        {
            let mut w = self.wishlist.lock().unwrap_or_else(|e| e.into_inner());
            w.items.clear();
            w.loaded = false;
        }
        self.fire_wallet();
        let member = self.plus_flag().exists();
        let changed = std::mem::replace(&mut self.cache().plus_member, member) != member;
        if changed {
            run_all(&self.plus_listeners);
        }
    }

    pub fn owns(&self, item_id: &str) -> bool {
        self.cache().owned.contains(item_id)
    }

    pub fn owned(&self) -> HashSet<String> {
        self.cache().owned.clone()
    }

    pub fn is_owner(&self) -> bool {
        self.cache().owner
    }

    pub fn connected(&self) -> bool {
        self.demo_mode() || self.core.session_token().is_some() && self.core.base_url().is_some()
    }

    pub fn catalog(&self) -> Answer {
        let mut catalog = self.get("/v1/store/catalog")?;
        if self.demo_mode() && self.core.props.tour_sale {
            // Tour only: a running 50% sale.
            let now = crate::auth::session::now_millis();
            catalog["sale"] = json!({"id": "tour_sale", "name": "Black Friday", "percent": 50, "active": true, "coins": true, "plus": true,
                "from": now - 3_600_000, "until": now + 4 * 86_400_000});
            if let Some(packs) = catalog.get_mut("coinPacks").and_then(Value::as_array_mut) {
                for pack in packs {
                    let full = pack.get("price").and_then(json::as_double).unwrap_or(0.0);
                    pack["fullPrice"] = json!(full);
                    pack["price"] = json!((full * 50.0 + 0.5).floor() / 100.0);
                }
            }
            catalog["plus"] = json!({"price": 5.0, "fullPrice": 9.99, "yearlyPrice": 50.0, "fullYearlyPrice": 99.99,
                "monthlyCoins": 2000, "periodDays": 30, "trialDays": 7});
        }
        let mut cache = self.cache();
        if let Some(items) = catalog.get("items").and_then(Value::as_array) {
            let (mut prices, mut full, mut tiers) = (HashMap::new(), HashMap::new(), HashMap::new());
            for item in items {
                if item.get("id").is_none() || item.get("price").is_none() {
                    continue;
                }
                let (Some(id), Some(price)) = (json::str_of(item, "id"), item.get("price").and_then(json::as_int)) else { continue };
                prices.insert(id.clone(), price);
                if let Some(p) = item.get("fullPrice").and_then(json::as_int) {
                    full.insert(id.clone(), p);
                }
                if let Some(r) = json::str_of(item, "rarity") {
                    tiers.insert(id, r);
                }
            }
            cache.prices = prices;
            cache.full_prices = full;
            cache.rarities = tiers;
        }
        cache.last_catalog = Some(catalog.clone());
        drop(cache);
        self.build_cards(&catalog);
        Ok(catalog)
    }

    fn build_cards(&self, catalog: &Value) {
        let mut cards: HashMap<String, StoreCard> = HashMap::new();
        for list in ["items", "bundles"] {
            for value in catalog.get(list).and_then(Value::as_array).into_iter().flatten() {
                if let Some(card) = card_of(value) {
                    cards.insert(card.id.clone(), card);
                }
            }
        }
        // Epoch millis, so this has to be read as a long: an int reader would drop it and the countdown would then
        // measure from the client's own clock, which is the exact bug this field exists to avoid.
        let server_time = json::long_of(catalog, "serverTime").unwrap_or_else(crate::auth::session::now_millis);
        let mut cache = self.cache();
        cache.server_time = server_time;
        cache.cards_built_at = crate::auth::session::now_millis();
        cache.catalog_version = catalog.get("catalogVersion").and_then(json::as_int).map(i64::from);
        cache.catalog_stale = false;
        cache.cards = cards;
    }

    /// Every card on the screen, with the wallet's owned list folded in.
    pub fn cards(&self) -> Vec<StoreCard> {
        let cache = self.cache();
        let mut all: Vec<StoreCard> = cache.cards.values().cloned().collect();
        for card in &mut all {
            card.owned = if cache.wallet_loaded { cache.owned.contains(&card.id) } else { card.owned || cache.owned.contains(&card.id) };
        }
        all.sort_by(|a, b| a.id.cmp(&b.id));
        all
    }

    /// One card, or None before the catalog loaded. Once the wallet is loaded it is the truth about ownership, so a
    /// refund that came back in a wallet answer un-owns the card; before that the catalog's own flag is used.
    pub fn card(&self, item_id: &str) -> Option<StoreCard> {
        let cache = self.cache();
        let mut card = cache.cards.get(item_id)?.clone();
        card.owned = if cache.wallet_loaded { cache.owned.contains(item_id) } else { card.owned || cache.owned.contains(item_id) };
        Some(card)
    }

    /// Whether the card's button is live: known, not owned, and nothing else in flight.
    pub fn can_buy(&self, item_id: &str) -> bool {
        let live = {
            let cache = self.cache();
            match cache.cards.get(item_id) {
                Some(card) => {
                    // the same rule as card(): once the wallet is loaded it decides ownership, so a refund that just
                    // came back re-enables the button even though the catalog still says owned
                    let owned = if cache.wallet_loaded { cache.owned.contains(item_id) } else { card.owned || cache.owned.contains(item_id) };
                    !owned
                }
                None => false,
            }
        };
        live && !self.buying.load(Ordering::SeqCst)
    }

    /// The client's clock when the cards on screen were built.
    pub fn cards_built_at(&self) -> i64 {
        self.cache().cards_built_at
    }

    /// Milliseconds left on `item_id`'s deal, measured from the server's own clock reading.
    pub fn countdown_ms(&self, item_id: &str, now_client_ms: i64) -> Option<i64> {
        let cache = self.cache();
        let ends = cache.cards.get(item_id)?.ends_at?;
        let elapsed = (now_client_ms - cache.cards_built_at).max(0);
        Some(ends - (cache.server_time + elapsed))
    }

    /// True when a countdown on screen has run out, so the catalog has to be fetched again before anything is bought.
    pub fn refresh_due(&self, now_client_ms: i64) -> bool {
        let cache = self.cache();
        let elapsed = (now_client_ms - cache.cards_built_at).max(0);
        let now = cache.server_time + elapsed;
        cache.cards.values().any(|card| card.ends_at.is_some_and(|ends| ends <= now))
    }

    /// True when the server's catalog version moved past the one on screen, so a badge or a price is stale.
    pub fn catalog_stale(&self) -> bool {
        self.cache().catalog_stale
    }

    /// The regular price while an item is discounted (daily deal).
    pub fn full_price(&self, item_id: &str) -> Option<i32> {
        self.cache().full_prices.get(item_id).copied()
    }

    /// The rarity the server set ("rare", "epic", ...).
    pub fn rarity(&self, item_id: &str) -> Option<String> {
        self.cache().rarities.get(item_id).cloned()
    }

    /// The last catalog fetched this run.
    pub fn cached_catalog(&self) -> Option<Value> {
        self.cache().last_catalog.clone()
    }

    /// The server's price (after `catalog` ran), else `fallback`.
    pub fn price(&self, item_id: &str, fallback: i32) -> i32 {
        self.cache().prices.get(item_id).copied().unwrap_or(fallback)
    }

    pub fn wallet(&self) -> Answer {
        let wallet = self.get("/v1/store/wallet")?;
        self.apply_wallet(wallet)
    }

    /// Buys `item_id` - or, while the account still has its 1.0 welcome gift, takes a single item as that.
    pub fn buy(&self, item_id: &str) -> Answer {
        if self.buying.swap(true, Ordering::SeqCst) {
            return Err(StoreError::new(0, "A purchase is already in progress"));
        }
        let answer = self.buy_now(item_id);
        self.buying.store(false, Ordering::SeqCst);
        answer
    }

    /// One purchase, with no guard: the caller is `buy`, which owns the in-flight flag. The price the screen showed
    /// goes with the request as `expectedPrice`; the server answers 409 PRICE_CHANGED rather than charging more.
    fn buy_now(&self, item_id: &str) -> Answer {
        if self.card(item_id).is_some_and(|card| card.owned) {
            return Err(StoreError::new(0, "You already own this item"));
        }
        if self.welcome_gift() && !item_id.starts_with("bundle:") {
            let wallet = self.post("/v1/store/welcome-gift", object([("itemId", item_id.into())]))?;
            return self.apply_wallet(wallet);
        }
        let shown = self.card(item_id).map(|card| card.price);
        let mut body = object([("itemId", item_id.into())]);
        if let Some(price) = shown {
            body["expectedPrice"] = json!(price);
        }
        let (status, parsed) = self.send_raw(self.request("POST", "/v1/store/buy")?.json(&body))?;
        if status / 100 == 2 {
            return self.apply_wallet(parsed.ok_or_else(StoreError::unreachable)?);
        }
        let mut message = parsed.as_ref().and_then(|p| json::str_of(p, "error")).unwrap_or_else(|| format!("Request failed (HTTP {status})"));
        if status == 401 {
            message = "Sign in to use Velo Coins".into();
        }
        if status == 409 {
            if let Some(current) = parsed.as_ref().and_then(|p| p.get("currentPrice")).and_then(json::as_int) {
                // The sale ended or the price moved under the player: the card shows the live price, and nothing is
                // bought again without another click.
                if let Some(card) = self.cache().cards.get_mut(item_id) {
                    card.price = current;
                    card.original_price = None;
                    card.percent_off = None;
                    card.discount_type = None;
                    card.ends_at = None;
                }
                message = format!("Price updated to {current} coins");
            }
        }
        Err(StoreError::new(status, message))
    }

    /// Asks for `item_id`'s coins back; the balance and owned list come from the answer, like a purchase.
    pub fn refund(&self, item_id: &str) -> Answer {
        let wallet = self.post("/v1/store/refund", object([("itemId", item_id.into())]))?;
        self.apply_wallet(wallet)
    }

    pub fn welcome_gift(&self) -> bool {
        self.cache().welcome_gift
    }

    pub fn welcome_gift_until(&self) -> i64 {
        self.cache().welcome_gift_until
    }

    /// A coin pack checkout; `code`: a partner code, or None.
    pub fn checkout(&self, pack_id: &str, code: Option<&str>) -> Answer {
        let mut body = object([("packId", pack_id.into())]);
        if let Some(code) = code {
            body["code"] = code.into();
        }
        self.post("/v1/store/checkout", body)
    }

    /// `code, partner, percent`; 404 for an unknown code.
    pub fn partner_code(&self, code: &str) -> Answer {
        self.get(&format!("/v1/store/code?c={}", encode(code)))
    }

    pub fn order(&self, order_id: &str) -> Answer {
        let order = self.get(&format!("/v1/store/order?id={}", encode(order_id)))?;
        let balance = order.get("balance").and_then(json::as_int).ok_or_else(StoreError::unreachable)?;
        self.cache().balance = Some(balance);
        self.fire_wallet();
        Ok(order)
    }

    // ---- Advent calendar ----

    fn advent_query(&self) -> String {
        match self.core.props.advent_day.as_deref().filter(|d| !d.trim().is_empty()) {
            Some(day) => format!("?day={}", encode(day.trim())),
            None => String::new(),
        }
    }

    /// `running, preview, today, openedToday, days[{day, state, reward?}]`.
    pub fn advent(&self) -> Answer {
        if self.demo_mode() {
            return Ok(self.advent_demo(false));
        }
        self.get(&format!("/v1/advent{}", self.advent_query()))
    }

    /// Opens today's door.
    pub fn open_advent(self: &Arc<Self>) -> Answer {
        if self.demo_mode() {
            return Ok(self.advent_demo(true)); // a tour never claims a real reward
        }
        let result = self.post(&format!("/v1/advent/open{}", self.advent_query()), json!({}))?;
        let result = self.track_balance(result);
        if result.get("reward").and_then(|r| json::str_of(r, "type")).as_deref() == Some("plus") {
            self.refresh_plus_in_background();
        }
        Ok(result)
    }

    /// Owners: closes the test calendar's doors again.
    pub fn reset_advent(&self) -> Answer {
        self.post(&format!("/v1/advent/reset{}", self.advent_query()), json!({}))
    }

    fn advent_demo(&self, open: bool) -> Value {
        let today: i32 = self.core.props.advent_day.as_deref().and_then(|d| d.parse().ok()).unwrap_or(21);
        let rewards = [
            r#"{"type":"coins","amount":150,"name":"150 Coins"}"#,
            r#"{"type":"item","id":"wear_santa_hat","itemType":"wear","name":"Santa Hat","amount":1}"#,
            r#"{"type":"plus","amount":3,"name":"3 days of Velo+"}"#,
        ];
        let mut days = Vec::new();
        for day in 1..=24 {
            let mut d = object([("day", day.into())]);
            let opened = day < today && day % 5 != 3 || day == today && open;
            d["state"] = if opened {
                "opened"
            } else if day == today {
                "today"
            } else if day < today {
                "missed"
            } else {
                "locked"
            }
            .into();
            if opened {
                let text = if day == today {
                    r#"{"day":21,"type":"item","id":"cape_silent_night","itemType":"cape","name":"Silent Night","amount":1,"worth":1900}"#
                } else {
                    rewards[day as usize % rewards.len()]
                };
                d["reward"] = serde_json::from_str(text).unwrap_or(Value::Null);
            }
            days.push(d);
        }
        let mut out = object([
            ("running", true.into()),
            ("preview", true.into()),
            ("today", today.into()),
            ("openedToday", open.into()),
        ]);
        let reward = open.then(|| days.get((today - 1) as usize).and_then(|d| d.get("reward")).cloned().unwrap_or(Value::Null));
        out["days"] = Value::Array(days);
        if let Some(reward) = reward {
            out["reward"] = reward;
        }
        out
    }

    pub fn rewards(&self) -> Answer {
        Ok(self.track_balance(self.get("/v1/rewards")?))
    }

    pub fn claim_login(&self) -> Answer {
        Ok(self.track_balance(self.post("/v1/rewards/login", json!({}))?))
    }

    pub fn claim_quest(&self, quest_id: &str) -> Answer {
        Ok(self.track_balance(self.post("/v1/rewards/quest", object([("questId", quest_id.into())]))?))
    }

    pub fn start_ad(&self) -> Result<String, StoreError> {
        let answer = self.post("/v1/rewards/ad", json!({}))?;
        json::str_of(&answer, "url").ok_or_else(StoreError::unreachable)
    }

    pub fn admin_lookup(&self, target: &str) -> Answer {
        self.post("/v1/admin/store/lookup", object([("target", target.into())]))
    }

    pub fn admin_coins(&self, target: &str, amount: i32, note: &str) -> Answer {
        self.post("/v1/admin/store/coins", object([("target", target.into()), ("amount", amount.into()), ("note", note.into())]))
    }

    /// Owner: gives a player every cosmetic that isn't hidden.
    pub fn admin_grant_all(&self, target: &str) -> Answer {
        self.post("/v1/admin/store/grant-all", object([("target", target.into())]))
    }

    pub fn admin_item(&self, target: &str, item_id: &str, grant: bool) -> Answer {
        self.admin_item_or_null(target, Some(item_id), grant)
    }

    /// `adminItem(target, null, grant)`: Gson writes the missing id as `null` (the Owner tools do that with an empty box).
    pub fn admin_item_or_null(&self, target: &str, item_id: Option<&str>, grant: bool) -> Answer {
        self.post("/v1/admin/store/item", object([("target", target.into()), ("itemId", item_id.map_or(Value::Null, Value::from)), ("grant", grant.into())]))
    }

    /// `plus, until, price, currency, monthlyCoins, periodDays, checkoutEnabled`.
    pub fn plus_status(&self) -> Answer {
        let status = self.get("/v1/plus/status")?;
        self.set_plus_member(json::bool_of(&status, "plus"));
        Ok(status)
    }

    fn plus_flag(&self) -> PathBuf {
        let name = match velo_paths::account() {
            Some(account) => format!("plus-member-{account}"),
            None => "plus-member".to_string(),
        };
        self.core.env.root.join("cache").join(name)
    }

    fn set_plus_member(&self, member: bool) {
        if std::mem::replace(&mut self.cache().plus_member, member) == member {
            return;
        }
        let flag = self.plus_flag();
        // only a cache
        let _ = if member {
            flag.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|_| std::fs::write(&flag, "1"))
        } else {
            std::fs::remove_file(&flag)
        };
        run_all(&self.plus_listeners);
    }

    /// Called (on any thread) when the Velo+ answer changes.
    pub fn on_plus_change(&self, listener: impl Fn() + Send + Sync + 'static) {
        self.plus_listeners.lock().unwrap_or_else(|e| e.into_inner()).push(Arc::new(listener));
    }

    /// Asks the server again in the background (after connecting or switching accounts).
    pub fn refresh_plus_in_background(self: &Arc<Self>) {
        let this = Arc::clone(self);
        self.plus_refreshing.store(true, Ordering::SeqCst);
        let _ = std::thread::Builder::new().name("velo-plus-status".into()).spawn(move || {
            // offline: keep the last answer
            let _ = this.plus_status();
            this.plus_refreshing.store(false, Ordering::SeqCst);
        });
    }

    /// The last known Velo+ answer, kept across starts.
    pub fn is_plus_cached(&self) -> bool {
        self.cache().plus_member
    }

    /// Starts the free Velo+ trial.
    pub fn plus_trial(&self) -> Answer {
        self.post("/v1/plus/trial", json!({}))
    }

    /// Starts the monthly or yearly subscription: `checkoutUrl`.
    pub fn plus_checkout(&self, yearly: bool) -> Answer {
        let body = if yearly { object([("period", "year".into())]) } else { json!({}) };
        self.post("/v1/plus/checkout", body)
    }

    /// A signed proof (`token`) the game checks offline. Never log it.
    pub fn plus_token(&self) -> Answer {
        self.get("/v1/plus/token")
    }

    /// `addons: [{mc, version, sha256, size}]` (members only).
    pub fn plus_addons(&self) -> Answer {
        self.get("/v1/plus/addons")
    }

    /// The Addons jar for a Minecraft version (members only).
    pub fn plus_addon_jar(&self, mc: &str) -> Result<Vec<u8>, StoreError> {
        let request = self.request("GET", &format!("/v1/plus/addons/file?mc={}", encode(mc)))?.timeout(Duration::from_secs(120));
        let response = self.client.send(request).map_err(|_| StoreError::unreachable())?;
        if response.status != 200 {
            let status = response.status;
            return Err(StoreError::new(status.into(), format!("Couldn't download the Addons (HTTP {status})")));
        }
        response.bytes().map_err(|_| StoreError::unreachable())
    }

    /// Reports a player's chat (`context` "dm" or "party").
    pub fn report_player(&self, target: &str, category: &str, reason: &str, context: &str, include_history: bool) -> Answer {
        self.post(
            "/v1/social/report",
            object([
                ("target", target.into()),
                ("category", category.into()),
                ("reason", reason.into()),
                ("context", context.into()),
                ("includeHistory", include_history.into()),
            ]),
        )
    }

    /// Admins: open (or all) player reports.
    pub fn staff_reports(&self, status: &str) -> Answer {
        self.get(&format!("/v1/staff/reports?status={status}"))
    }

    /// Admins: closes a report, optionally banning the player from services for `days` (0 = for good).
    pub fn staff_resolve(&self, id: &str, ban: bool, days: i32) -> Answer {
        let mut body = object([("id", id.into()), ("status", if ban { "actioned" } else { "dismissed" }.into())]);
        if ban {
            body["ban"] = object([("services", json!(["friends", "parties"])), ("days", days.into()), ("reason", "Reported chat".into())]);
        }
        self.post("/v1/staff/reports/resolve", body)
    }

    /// Owner: `days` of Velo+ (more than 0) or ends it (0).
    pub fn admin_plus(&self, target: &str, days: i32) -> Answer {
        self.post("/v1/admin/store/plus", object([("target", target.into()), ("days", days.into())]))
    }

    pub fn admin_plus_forever(&self, target: &str) -> Answer {
        self.post("/v1/admin/store/plus", object([("target", target.into()), ("forever", true.into())]))
    }

    // ---- Discover ----

    /// `worlds: [{id, name, description, hostName, version, guests, maxPlayers, ask}]`.
    pub fn public_worlds(&self) -> Answer {
        self.get("/v1/worlds/public")
    }

    pub fn joinable_worlds(&self) -> Answer {
        self.get("/v1/worlds/joinable")
    }

    pub fn ask_world(&self, world: &str) -> Answer {
        self.post("/v1/worlds/ask", object([("world", world.into())]))
    }

    pub fn report_world(&self, world_id: &str, category: &str) -> Result<(), StoreError> {
        self.post("/v1/worlds/report", object([("world", world_id.into()), ("category", category.into()), ("reason", "".into())])).map(|_| ())
    }

    /// `partners: [{id, name, address, description, versions, accent}]`.
    pub fn partners(&self) -> Answer {
        self.get("/v1/partners")
    }

    pub fn admin_partners(&self) -> Answer {
        self.get("/v1/admin/partners")
    }

    pub fn save_admin_partners(&self, partners: Value) -> Answer {
        self.post("/v1/admin/partners", object([("partners", partners)]))
    }

    pub fn admin_addons(&self, target: &str, granted: bool) -> Answer {
        self.post("/v1/admin/store/addons", object([("target", target.into()), ("granted", granted.into())]))
    }

    /// `online` and `today`.
    pub fn live_stats(&self) -> Answer {
        self.get("/v1/stats/live")
    }

    /// `linked, discordName, inviteUrl`.
    pub fn discord_status(&self) -> Answer {
        self.get("/v1/discord/status")
    }

    /// `code, expiresInSeconds, inviteUrl`.
    pub fn discord_code(&self) -> Answer {
        self.post("/v1/discord/code", json!({}))
    }

    pub fn admin_cosmetics(&self) -> Answer {
        self.get("/v1/admin/cosmetics")
    }

    /// Changes only the fields in `item` (plus its id); `clear_window` drops its time window.
    pub fn admin_update_cosmetic(&self, item: Value, clear_window: bool) -> Answer {
        self.post("/v1/admin/cosmetics/item", object([("item", item), ("clearWindow", clear_window.into())]))
    }

    pub fn admin_collection(&self, collection: Value) -> Answer {
        self.post("/v1/admin/cosmetics/collection", collection)
    }

    pub fn admin_bundle(&self, bundle: Value) -> Answer {
        self.post("/v1/admin/cosmetics/bundle", bundle)
    }

    pub fn admin_delete_bundle(&self, id: &str) -> Answer {
        self.post("/v1/admin/cosmetics/bundle/delete", object([("id", id.into())]))
    }

    pub fn referral(&self) -> Answer {
        self.get("/v1/referral")
    }

    /// Enters a friend's code (or name).
    pub fn redeem_referral(&self, code: &str) -> Answer {
        if self.demo_mode() {
            return Err(StoreError::new(404, "No player has that code"));
        }
        self.post("/v1/referral/redeem", object([("code", code.into())]))
    }

    fn pending_referral_file(&self) -> PathBuf {
        self.core.env.config().join("pending-referral.txt")
    }

    /// Keeps a code entered before signing in, to redeem once the server knows who you are.
    pub fn save_pending_referral(&self, code: &str) {
        let file = self.pending_referral_file();
        // best effort: the Invite page still takes the code later
        let _ = std::fs::create_dir_all(self.core.env.config()).and_then(|_| std::fs::write(file, code.trim_matches(|c: char| c <= ' ')));
    }

    /// Blocking. None when there was nothing to do or it worked, else the server's reason.
    pub fn redeem_pending_referral(&self) -> Option<String> {
        let file = self.pending_referral_file();
        if !file.exists() || !self.connected() {
            return None;
        }
        let code = std::fs::read_to_string(&file).ok()?;
        let code = code.trim_matches(|c: char| c <= ' ');
        if !code.is_empty() {
            if let Err(e) = self.redeem_referral(code) {
                if e.status != 0 && e.status != 401 && e.status / 100 != 5 {
                    let _ = std::fs::remove_file(&file);
                }
                return Some(e.message);
            }
        }
        let _ = std::fs::remove_file(&file);
        None
    }

    /// Buys `item_id` for another player.
    pub fn gift(&self, item_id: &str, to_username: &str, note: Option<&str>) -> Answer {
        let body = object([("itemId", item_id.into()), ("to", to_username.into()), ("note", note.unwrap_or("").into())]);
        Ok(self.track_balance(self.post("/v1/store/gift", body)?))
    }

    // ---- Wishlist ----

    pub fn wishlist(&self) -> Vec<String> {
        self.loaded_wishlist().items.clone()
    }

    pub fn wishlisted(&self, item_id: &str) -> bool {
        self.loaded_wishlist().items.iter().any(|i| i == item_id)
    }

    /// Saves locally at once, tells the server in the background; returns whether the item is on the list now.
    pub fn toggle_wishlist(self: &Arc<Self>, item_id: &str) -> bool {
        let on = {
            let mut list = self.loaded_wishlist();
            let on = match list.items.iter().position(|i| i == item_id) {
                Some(i) => {
                    list.items.remove(i);
                    false
                }
                None => {
                    add(&mut list, item_id.to_string());
                    true
                }
            };
            self.save_wishlist(&list);
            on
        };
        let (this, id) = (Arc::clone(self), item_id.to_string());
        std::thread::spawn(move || {
            // an older server: the local list is enough
            let _ = this.post("/v1/store/wishlist", object([("itemId", id.into()), ("on", on.into())]));
        });
        on
    }

    fn loaded_wishlist(&self) -> MutexGuard<'_, Wishlist> {
        let mut list = self.wishlist.lock().unwrap_or_else(|e| e.into_inner());
        if !list.loaded {
            list.loaded = true;
            // unreadable: start empty
            if let Ok(text) = std::fs::read_to_string(velo_paths::account_config(&self.core.env, "wishlist.json")) {
                if let Ok(Value::Array(items)) = serde_json::from_str(&text) {
                    for item in items.iter().filter_map(json::as_string) {
                        if !list.items.contains(&item) {
                            add(&mut list, item);
                        }
                    }
                }
            }
        }
        list
    }

    fn save_wishlist(&self, list: &Wishlist) {
        let table = list.table.max(16);
        let mut ordered = list.items.clone();
        ordered.sort_by_key(|item| {
            let hash = item.encode_utf16().fold(0i32, |h, c| h.wrapping_mul(31).wrapping_add(i32::from(c))) as u32;
            (hash ^ (hash >> 16)) as usize & (table - 1)
        });
        // not fatal
        let _ = std::fs::write(velo_paths::account_config(&self.core.env, "wishlist.json"), compact(&json!(ordered)));
    }

    /// A 6-digit code for velo-client.com (`code, expiresInSeconds`). Never log it.
    pub fn web_code(&self) -> Answer {
        self.post("/v1/web/code", json!({}))
    }

    /// Which collection the store features (None / blank = the newest).
    pub fn admin_featured(&self, collection_id: Option<&str>) -> Result<(), StoreError> {
        self.post("/v1/admin/cosmetics/featured", object([("collection", json!(collection_id))])).map(|_| ())
    }

    fn apply_wallet(&self, wallet: Value) -> Answer {
        let balance = wallet.get("balance").and_then(json::as_int).ok_or_else(StoreError::unreachable)?;
        let owned = wallet.get("owned").and_then(Value::as_array).ok_or_else(StoreError::unreachable)?;
        {
            let mut c = self.cache();
            c.balance = Some(balance);
            c.owner = json::bool_of(&wallet, "owner") && !self.core.props.tour_not_owner;
            c.welcome_gift = json::bool_of(&wallet, "welcomeGift");
            c.welcome_gift_until = json::long_of(&wallet, "welcomeGiftUntil").unwrap_or(0);
            c.owned = owned.iter().filter_map(json::as_string).collect();
            c.wallet_loaded = true;
            if let Some(version) = wallet.get("catalogVersion").and_then(json::as_int) {
                if c.catalog_version.is_some_and(|seen| seen != i64::from(version)) {
                    c.catalog_stale = true;
                }
            }
        }
        self.fire_wallet();
        Ok(wallet)
    }

    fn track_balance(&self, answer: Value) -> Value {
        if let Some(balance) = answer.get("balance").and_then(json::as_int) {
            self.cache().balance = Some(balance);
            self.fire_wallet();
        }
        answer
    }

    // ---- HTTP ----

    fn demo(&self, path: &str) -> Value {
        let text = match path {
            "/v1/store/catalog" => demo::CATALOG.to_string(),
            "/v1/referral" => demo::REFERRAL.to_string(),
            "/v1/admin/cosmetics" => return self.admin_demo(),
            "/v1/plus/status" => demo::PLUS_STATUS.to_string(),
            "/v1/store/wallet" => demo::WALLET.to_string(),
            _ => demo::REWARDS.to_string(),
        };
        let mut value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if path == "/v1/store/wallet" {
            if let Some(owned) = value.get_mut("owned").and_then(Value::as_array_mut) {
                owned.extend(self.core.props.tour_owned.iter().map(|id| Value::from(id.as_str())));
            }
        }
        value
    }

    /// Tour only owner data: the bundled wings with mixed statuses and one bundle.
    fn admin_demo(&self) -> Value {
        let collections: Vec<Value> = wings::collections(&self.core.env)
            .into_iter()
            .map(|c| {
                object([("id", c.id.into()), ("name", c.name.into()), ("tag", c.tag.into()), ("description", c.description.into())])
            })
            .collect();
        let wings = wings::all(&self.core.env);
        let statuses = ["released", "released", "testing", "released", "hidden"];
        let mut items = Vec::new();
        let mut bundle_items = Vec::new();
        for (i, w) in wings.iter().enumerate() {
            if bundle_items.len() < 3 && i % statuses.len() < 2 {
                bundle_items.push(Value::from(w.item_id()));
            }
            items.push(object([
                ("id", w.item_id().into()),
                ("name", w.name.clone().into()),
                ("price", w.price.into()),
                ("status", statuses[i % statuses.len()].into()),
                ("accent", w.accent.clone().into()),
            ]));
        }
        let bundle = object([
            ("id", "starter".into()),
            ("name", "Starter Pack".into()),
            ("description", "Three favourites for new players".into()),
            ("items", Value::Array(bundle_items)),
            ("price", 4800.into()),
            ("active", true.into()),
        ]);
        object([
            ("featured", "".into()),
            ("collections", Value::Array(collections)),
            ("items", Value::Array(items)),
            ("bundles", Value::Array(vec![bundle])),
        ])
    }

    fn get(&self, path: &str) -> Answer {
        if self.demo_mode() {
            if path.starts_with("/v1/admin/") {
                if let Some(admin) = &self.core.props.admin_token {
                    // Dev only tour against a test server: real owner data.
                    return self.send(self.request("GET", path)?.header("X-Velo-Admin-Token", admin.clone()));
                }
            }
            if path != "/v1/partners" {
                return Ok(self.demo(path));
            }
        }
        self.send(self.request("GET", path)?)
    }

    fn post(&self, path: &str, body: Value) -> Answer {
        self.send(self.request("POST", path)?.json(&body))
    }

    fn request(&self, method: &'static str, path: &str) -> Result<Request, StoreError> {
        let base = self.core.base_url().ok_or_else(|| StoreError::new(0, "The Velo server is turned off in the launcher settings"))?;
        let mut request = Request { method, url: format!("{base}{path}"), headers: Vec::new(), body: Body::None, timeout: None }
            .header("Accept", "application/json")
            .timeout_secs(20);
        if let Some(token) = self.core.session_token() {
            request = request.header("Authorization", format!("Bearer {token}"));
        }
        Ok(request)
    }

    /// The status and the parsed body, for a caller that has to read a refusal (the 409's `currentPrice`).
    fn send_raw(&self, request: Request) -> Result<(i32, Option<Value>), StoreError> {
        let response = self.client.send(request).map_err(|_| StoreError::unreachable())?;
        let status = response.status;
        let body = response.text().map_err(|_| StoreError::unreachable())?;
        Ok((i32::from(status), serde_json::from_str::<Value>(&body).ok().filter(Value::is_object)))
    }

    fn send(&self, request: Request) -> Answer {
        let (status, parsed) = self.send_raw(request)?;
        if status / 100 != 2 {
            let mut message = parsed.and_then(|p| json::str_of(&p, "error")).unwrap_or_else(|| format!("Request failed (HTTP {status})"));
            if status == 401 {
                message = "Sign in to use Velo Coins".into();
            }
            return Err(StoreError::new(status.into(), message));
        }
        parsed.ok_or_else(StoreError::unreachable)
    }
}

fn card_of(value: &Value) -> Option<StoreCard> {
    let id = json::str_of(value, "id")?;
    let price = value.get("finalPrice").and_then(json::as_int).or_else(|| value.get("price").and_then(json::as_int))?;
    Some(StoreCard {
        id,
        price,
        original_price: value.get("originalPrice").and_then(json::as_int),
        percent_off: value.get("percentOff").and_then(json::as_int),
        discount_type: json::str_of(value, "discountType"),
        ends_at: json::long_of(value, "endsAt"),
        owned: json::bool_of(value, "owned"),
    })
}

fn add(list: &mut Wishlist, item: String) {
    list.items.push(item);
    let mut table = list.table.max(16);
    while list.items.len() >= table - table / 4 {
        table *= 2;
    }
    list.table = table;
}

/// The store screen's state machine, driven without a window: a stub Velo server answers the real `StoreApi`, so the
/// buy click, the in-flight guard, the state update from the answer and the reconciliation read are the shipped code.
#[cfg(test)]
mod store_ui_tests {
    use super::*;
    use crate::core::{Hooks, Props};
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::{OnceLock, Mutex};
    use std::time::Duration;

    struct Reply {
        path: String,
        status: u16,
        body: String,
        delay: Duration,
    }

    struct Stub {
        port: u16,
        queue: Mutex<Vec<Reply>>,
        seen: Mutex<Vec<String>>,
        bodies: Mutex<Vec<String>>,
    }

    impl Stub {
        fn reply(&self, path: &str, status: u16, body: &str) {
            self.reply_after(path, status, body, Duration::from_millis(0));
        }

        fn reply_after(&self, path: &str, status: u16, body: &str, delay: Duration) {
            self.queue.lock().unwrap().push(Reply { path: path.to_string(), status, body: body.to_string(), delay });
        }

        fn seen(&self) -> Vec<String> {
            self.seen.lock().unwrap().clone()
        }

        /// The JSON bodies of the requests the stub has answered, in order.
        fn bodies(&self) -> Vec<String> {
            self.bodies.lock().unwrap().clone()
        }

        fn reset(&self) {
            self.queue.lock().unwrap().clear();
            self.seen.lock().unwrap().clear();
            self.bodies.lock().unwrap().clear();
        }
    }

    static SERVER: OnceLock<Arc<Stub>> = OnceLock::new();
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());

    fn stub() -> Arc<Stub> {
        SERVER
            .get_or_init(|| {
                let listener = TcpListener::bind("127.0.0.1:0").expect("bind a stub port");
                let port = listener.local_addr().unwrap().port();
                let stub = Arc::new(Stub { port, queue: Mutex::new(Vec::new()), seen: Mutex::new(Vec::new()), bodies: Mutex::new(Vec::new()) });
                let shared = stub.clone();
                std::thread::spawn(move || {
                    for stream in listener.incoming() {
                        let Ok(stream) = stream else { continue };
                        let shared = shared.clone();
                        std::thread::spawn(move || serve(shared, stream));
                    }
                });
                std::env::set_var("VELO_SERVER_URL", format!("http://127.0.0.1:{port}"));
                stub
            })
            .clone()
    }

    fn serve(stub: Arc<Stub>, mut stream: TcpStream) {
        let mut raw = Vec::new();
        let mut chunk = [0u8; 2048];
        loop {
            let n = stream.read(&mut chunk).unwrap_or(0);
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&chunk[..n]);
            let text = String::from_utf8_lossy(&raw).to_string();
            if let Some(head_end) = text.find("\r\n\r\n") {
                let len = text[..head_end]
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        if k.eq_ignore_ascii_case("content-length") { v.trim().parse::<usize>().ok() } else { None }
                    })
                    .unwrap_or(0);
                if raw.len() >= head_end + 4 + len {
                    break;
                }
            }
        }
        let text = String::from_utf8_lossy(&raw).to_string();
        let line = text.lines().next().unwrap_or("").to_string();
        let mut parts = line.split(' ');
        let method = parts.next().unwrap_or("").to_string();
        let path = parts.next().unwrap_or("").to_string();
        stub.seen.lock().unwrap().push(format!("{method} {path}"));
        if let Some(head_end) = text.find("\r\n\r\n") {
            let body = text[head_end + 4..].to_string();
            if !body.is_empty() {
                stub.bodies.lock().unwrap().push(body);
            }
        }

        let picked = {
            let mut queue = stub.queue.lock().unwrap();
            queue.iter().position(|r| r.path == path).map(|i| queue.remove(i))
        };
        let (status, body, delay) = match picked {
            Some(r) => (r.status, r.body, r.delay),
            None => (404, "{\"error\":\"no scripted answer\"}".to_string(), Duration::from_millis(0)),
        };
        if !delay.is_zero() {
            std::thread::sleep(delay);
        }
        let response = format!(
            "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(response.as_bytes());
        let _ = stream.flush();
    }

    struct NoHooks;
    impl Hooks for NoHooks {
        fn run_later(&self, job: Box<dyn FnOnce() + Send>) {
            job();
        }
    }

    fn store() -> Arc<StoreApi> {
        let stub = stub();
        let root = std::env::temp_dir().join(format!("velo-store-ui-test-{}", stub.port));
        let _ = std::fs::create_dir_all(&root);
        let env = Arc::new(velo_core::env::Env::new("1.6.7-5".to_string(), false, root.clone(), root));
        let core = Core::new(env, Props::default(), Arc::new(NoHooks));
        core.set_session_token(Some("test-session".to_string()));
        StoreApi::new(core)
    }

    const WALLET_600: &str = r#"{"balance":600,"owned":[],"owner":false}"#;
    /// A fixed server clock, so a countdown in a test is arithmetic rather than a race against the test runner.
    const SERVER_TIME: i64 = 1_766_000_000_000;

    fn sale_catalog() -> String {
        format!(
            r#"{{"items":[{{"id":"hat_1","price":300,"originalPrice":600,"percentOff":50,"discountType":"daily","endsAt":{},"owned":false}}],"bundles":[],"serverTime":{},"catalogVersion":7}}"#,
            SERVER_TIME + 5_000,
            SERVER_TIME
        )
    }

    /// Test 88: when a countdown on screen reaches zero the catalog is fetched again and the expired deal is replaced.
    #[test]
    fn test_88_countdown_expiry_triggers_a_refresh() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/catalog", 200, &sale_catalog());
        store.catalog().expect("the first catalog");
        let built = store.cards_built_at();
        assert_eq!(store.countdown_ms("hat_1", built), Some(5_000), "5 seconds on the clock");
        assert!(!store.refresh_due(built + 4_900), "not due with 100ms left");
        assert!(store.refresh_due(built + 5_100), "due once the countdown ran out");
        // the screen fetches again; the deal is gone and the card carries the full price
        stub.reply("/v1/store/catalog", 200, r#"{"items":[{"id":"hat_1","price":600,"owned":false}],"bundles":[],"serverTime":1766000006000,"catalogVersion":8}"#);
        let fresh = store.catalog().expect("the refreshed catalog");
        assert_eq!(fresh.get("catalogVersion").and_then(json::as_int), Some(8));
        let card = store.card("hat_1").expect("the card is still there");
        assert_eq!(card.price, 600, "the expired deal is replaced by the full price");
        assert_eq!(card.percent_off, None, "and the badge is gone");
        assert_eq!(store.countdown_ms("hat_1", built + 6_000), None, "no countdown is left to show");
        let gets = stub.seen().into_iter().filter(|s| s == "GET /v1/store/catalog").count();
        assert_eq!(gets, 2, "exactly one refresh followed the expiry");
    }

    /// Test 89: the card shows the server's final price, untouched, and the buy sends that same number.
    #[test]
    fn test_89_card_shows_the_server_price() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/catalog", 200, r#"{"items":[{"id":"wings_1","price":84,"originalPrice":99,"finalPrice":84,"percentOff":15,"discountType":"sale","owned":false}],"bundles":[],"serverTime":1766000000000,"catalogVersion":3}"#);
        store.catalog().expect("catalog");
        let card = store.card("wings_1").expect("the card");
        assert_eq!(card.price, 84, "the card shows the server's 84, not 84.15 or 85");
        assert_eq!(card.original_price, Some(99));
        assert_eq!(card.percent_off, Some(15));
        stub.reply("/v1/store/buy", 200, r#"{"balance":516,"owned":["wings_1"]}"#);
        store.buy("wings_1").expect("the purchase");
        let sent = stub.bodies();
        let body = sent.last().expect("the buy body");
        assert!(body.contains("\"expectedPrice\":84"), "the buy sends the number the card showed: {body}");
    }

    /// Test 90: a plain, undiscounted card also sends the price it showed as expectedPrice.
    #[test]
    fn test_90_buy_sends_the_shown_price() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/catalog", 200, r#"{"items":[{"id":"cape_1","price":400,"owned":false}],"bundles":[],"serverTime":1766000000000,"catalogVersion":1}"#);
        store.catalog().expect("catalog");
        stub.reply("/v1/store/buy", 200, r#"{"balance":200,"owned":["cape_1"]}"#);
        store.buy("cape_1").expect("the purchase");
        let body = stub.bodies().pop().expect("the buy body");
        let parsed: Value = serde_json::from_str(&body).expect("the body is JSON");
        assert_eq!(json::str_of(&parsed, "itemId").as_deref(), Some("cape_1"));
        assert_eq!(parsed.get("expectedPrice").and_then(json::as_int), Some(400), "the price the card showed travels with the request");
    }

    /// Test 91: a 409 PRICE_CHANGED updates the card to the live price and shows it, and nothing is bought again.
    #[test]
    fn test_91_price_changed_updates_the_card() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/catalog", 200, &sale_catalog());
        store.catalog().expect("catalog");
        assert_eq!(store.card("hat_1").map(|c| c.price), Some(300));
        stub.reply("/v1/store/buy", 409, r#"{"error":"PRICE_CHANGED","code":"PRICE_CHANGED","currentPrice":1000,"message":"The price changed"}"#);
        let refused = store.buy("hat_1").expect_err("409 is a refusal");
        assert_eq!(refused.status, 409);
        assert_eq!(refused.message, "Price updated to 1000 coins", "the player reads the new price, not a raw code");
        let card = store.card("hat_1").expect("the card");
        assert_eq!(card.price, 1000, "the card now shows the live price");
        assert_eq!(card.percent_off, None, "and the expired badge is gone");
        let buys = stub.seen().into_iter().filter(|s| s == "POST /v1/store/buy").count();
        assert_eq!(buys, 1, "the refusal never buys again on its own");
        assert!(!store.owns("hat_1"), "and nothing was granted");
    }

    /// Test 92: the countdown is endsAt minus the server's clock, so a local clock two hours behind changes nothing.
    #[test]
    fn test_92_countdown_uses_server_time() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/catalog", 200, &format!(
            r#"{{"items":[{{"id":"hat_1","price":300,"originalPrice":600,"percentOff":50,"discountType":"daily","endsAt":{},"owned":false}}],"bundles":[],"serverTime":{},"catalogVersion":7}}"#,
            SERVER_TIME + 600_000,
            SERVER_TIME
        ));
        store.catalog().expect("catalog");
        let built = store.cards_built_at();
        assert_eq!(store.countdown_ms("hat_1", built), Some(600_000), "10:00 on the clock");
        // an OS clock that is two hours behind: the elapsed time is what counts, not the wall clock reading
        assert_eq!(store.countdown_ms("hat_1", built - 7_200_000), Some(600_000), "a clock two hours behind does not stretch the countdown to 2:10:00");
        assert_eq!(store.countdown_ms("hat_1", built + 60_000), Some(540_000), "and one real minute takes one minute off it");
        assert!(!store.refresh_due(built - 7_200_000), "a skewed clock never expires a live deal");
    }

    /// Test 93: a bundle purchase flips every constituent card to owned at once, from the buy answer alone.
    #[test]
    fn test_93_bundle_grants_mark_every_item_owned() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/catalog", 200, r#"{"items":[{"id":"cape_1","price":500,"owned":false},{"id":"wings_1","price":400,"owned":false},{"id":"aura_1","price":300,"owned":false}],"bundles":[{"id":"bundle_summer","price":900,"itemIds":["cape_1","wings_1","aura_1"],"owned":false}],"serverTime":1766000000000,"catalogVersion":4}"#);
        store.catalog().expect("catalog");
        assert!(store.cards().iter().all(|c| !c.owned), "nothing owned to start");
        stub.reply("/v1/store/buy", 200, r#"{"balance":800,"owned":["cape_1","wings_1","aura_1"],"bundleId":"bundle_summer"}"#);
        let answer = store.buy("bundle_summer").expect("the bundle");
        assert_eq!(answer.get("balance").and_then(json::as_int), Some(800), "the balance comes from the answer");
        assert_eq!(store.balance(), 800);
        for id in ["cape_1", "wings_1", "aura_1"] {
            assert!(store.card(id).map(|c| c.owned).unwrap_or(false), "{id} reads as owned immediately");
            assert!(!store.can_buy(id), "{id} cannot be bought again");
        }
        assert_eq!(stub.seen().into_iter().filter(|s| s.starts_with("POST")).count(), 1, "one request, no follow-up wallet read");
    }

    /// Test 94: an owned item in the daily deal reads as owned and its button does nothing at all.
    #[test]
    fn test_94_owned_daily_deal_is_not_buyable() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/wallet", 200, r#"{"balance":600,"owned":["hat_1"],"owner":false}"#);
        store.wallet().expect("wallet");
        stub.reply("/v1/store/catalog", 200, &sale_catalog());
        store.catalog().expect("catalog");
        let card = store.card("hat_1").expect("the daily deal card");
        assert!(card.owned, "the banner reads Owned");
        assert_eq!(card.price, 300, "and still shows the deal price");
        assert!(!store.can_buy("hat_1"), "the button is disabled");
        let before = stub.seen().len();
        assert!(store.buy("hat_1").is_err(), "a click on the disabled button buys nothing");
        assert_eq!(stub.seen().len(), before, "and makes no network call");
    }

    /// Test 95: three clicks inside one sale purchase send exactly one request.
    #[test]
    fn test_95_sale_buy_ignores_extra_clicks() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/catalog", 200, &sale_catalog());
        store.catalog().expect("catalog");
        stub.reply_after("/v1/store/buy", 200, r#"{"balance":300,"owned":["hat_1"]}"#, Duration::from_millis(400));
        let first = store.clone();
        let handle = std::thread::spawn(move || first.buy("hat_1"));
        std::thread::sleep(Duration::from_millis(80));
        for _ in 0..3 {
            let click = store.buy("hat_1");
            assert!(click.is_err(), "a click while the first is in flight is refused");
        }
        assert!(handle.join().unwrap().is_ok(), "the first click completes");
        let buys = stub.seen().into_iter().filter(|s| s == "POST /v1/store/buy").count();
        assert_eq!(buys, 1, "exactly one purchase reached the server");
        assert_eq!(store.balance(), 300);
        assert!(store.owns("hat_1"));
    }

    /// Test 96: the refund answer is what the screen shows - balance up, the card back to Buy at the current price.
    #[test]
    fn test_96_refund_answer_updates_the_balance() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/wallet", 200, r#"{"balance":200,"owned":["hat_1"],"owner":false}"#);
        store.wallet().expect("wallet");
        stub.reply("/v1/store/catalog", 200, r#"{"items":[{"id":"hat_1","price":400,"owned":true}],"bundles":[],"serverTime":1766000000000,"catalogVersion":5}"#);
        store.catalog().expect("catalog");
        assert_eq!(store.card("hat_1").map(|c| c.price), Some(400), "the card shows the current price");
        assert!(!store.can_buy("hat_1"), "owned, so not buyable");
        stub.reply("/v1/store/refund", 200, r#"{"ok":true,"credit":400,"balance":600,"owned":[]}"#);
        let answer = store.refund("hat_1").expect("the refund");
        assert_eq!(answer.get("credit").and_then(json::as_int), Some(400));
        assert_eq!(store.balance(), 600, "the balance comes from the refund answer");
        assert!(!store.owns("hat_1"), "and the item is no longer owned");
        let card = store.card("hat_1").expect("the card");
        assert_eq!(card.price, 400, "the card is back at the current catalog price");
        assert!(!card.owned);
        assert!(store.can_buy("hat_1"), "so the Buy button is live again");
        assert_eq!(stub.seen().into_iter().filter(|s| s == "POST /v1/store/refund").count(), 1, "one refund request");
    }

    /// Extra: the buy answer alone moves the screen's state - balance and owned - with no follow-up wallet read.
    #[test]
    fn extra_buy_answer_updates_the_screen() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/wallet", 200, WALLET_600);
        assert_eq!(store.wallet().expect("wallet").get("balance").and_then(json::as_int), Some(600));
        stub.reply("/v1/store/buy", 200, r#"{"ok":true,"itemId":"wear_crown","price":150,"alreadyOwned":false,"balance":450,"owned":["wear_crown"]}"#);
        let before = stub.seen().len();
        let answer = store.buy("wear_crown").expect("the purchase answers");
        assert_eq!(answer.get("balance").and_then(json::as_int), Some(450));
        assert_eq!(store.balance(), 450, "the screen's balance comes from the buy answer");
        assert!(store.owns("wear_crown"), "the item is owned without asking again");
        let after: Vec<String> = stub.seen().into_iter().skip(before).collect();
        assert_eq!(after, vec!["POST /v1/store/buy".to_string()], "the buy sent exactly one request: no follow-up wallet read");
    }

    /// Extra: opening the store asks the server, so a grant that landed while the launcher was elsewhere shows up.
    #[test]
    fn extra_store_open_picks_up_a_background_grant() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/wallet", 200, WALLET_600);
        store.wallet().expect("first open");
        assert_eq!(store.balance(), 600);
        stub.reply("/v1/store/wallet", 200, r#"{"balance":15296,"owned":[],"owner":false}"#);
        store.wallet().expect("second open");
        assert_eq!(store.balance(), 15296, "the next store open shows the granted balance");
    }

    /// Extra: a refused purchase changes nothing and the next wallet read reconciles the screen.
    #[test]
    fn extra_refused_purchase_reconciles_without_going_negative() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/wallet", 200, WALLET_600);
        store.wallet().expect("wallet");
        stub.reply("/v1/store/buy", 402, r#"{"error":"Not enough coins: shield_velo costs 3000, the wallet has 600"}"#);
        let refused = store.buy("shield_velo").expect_err("402 is a refusal");
        assert_eq!(refused.status, 402);
        assert!(refused.message.contains("Not enough coins"), "the server's own words reach the player");
        assert_eq!(store.balance(), 600, "the balance does not move, and never goes negative");
        stub.reply("/v1/store/buy", 409, r#"{"error":"You already own this item"}"#);
        let already = store.buy("wear_crown").expect_err("409 is a refusal");
        assert_eq!(already.status, 409);
        assert_eq!(store.balance(), 600, "still 600 after the 409");
        stub.reply("/v1/store/wallet", 200, r#"{"balance":500,"owned":["wear_crown"],"owner":false}"#);
        store.wallet().expect("reconcile");
        assert_eq!(store.balance(), 500, "the reconciling read is what the screen shows");
        assert!(store.owns("wear_crown"), "and the item now reads as owned");
        assert!(store.balance() >= 0);
    }

    /// Extra: the wallet's catalogVersion moving marks the screen stale, so a badge or price is refetched.
    #[test]
    fn extra_catalog_version_move_marks_the_screen_stale() {
        let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
        let stub = stub();
        stub.reset();
        let store = store();
        stub.reply("/v1/store/catalog", 200, &sale_catalog());
        store.catalog().expect("catalog");
        assert!(!store.catalog_stale(), "nothing has moved yet");
        stub.reply("/v1/store/wallet", 200, r#"{"balance":600,"owned":[],"owner":false,"catalogVersion":7}"#);
        store.wallet().expect("same version");
        assert!(!store.catalog_stale(), "the same version is not a change");
        stub.reply("/v1/store/wallet", 200, r#"{"balance":600,"owned":[],"owner":false,"catalogVersion":8}"#);
        store.wallet().expect("new version");
        assert!(store.catalog_stale(), "the sale was cancelled under the player, so the screen is stale");
        stub.reply("/v1/store/catalog", 200, r#"{"items":[{"id":"hat_1","price":600,"owned":false}],"bundles":[],"serverTime":1766000006000,"catalogVersion":8}"#);
        store.catalog().expect("refetch");
        assert!(!store.catalog_stale(), "and the refetch clears it");
    }
}
