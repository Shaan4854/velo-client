// RegistryDO: sessions, presence/online feed, equipped cosmetics, offline name claims and custom capes.
// Hot data lives in memory (cheap reads, the free plan counts rows read); SQLite is write-through for
// what must survive an eviction. Sessions are only re-written when something changes, an expired one
// simply makes the client sign in again (it already handles a 401 that way).

import { Parties, STORAGE_MAX_CHARS } from "./party";
import { Social, SocialError, POLL_AFTER_MS } from "./social";
import { Reports, ReportError, keyMatches } from "./reports";
import { Notes, NoteInput, Stroke } from "./notes";

const PARTY_POLL_AFTER_MS = 8_000; // inside a party chat/pings need to feel live
// A connected client is told how often to heartbeat (HEARTBEAT_INTERVAL_S) and the session lives a little longer than
// that, so one missed beat does not log a player out. 300 s / 360 s means 288 heartbeats a day per client instead of
// 1,440, which is what the free-tier request budget can carry.
const SESSION_TTL_MS = 360_000;
// A refreshed expiry is also written to SQLite (at most this often) so a Durable Object restart cannot bring back the
// login-time expiry and kill a live session (seen 2026-11-30: every session died exactly 90 s after login).
const SESSION_PERSIST_EVERY_MS = 45_000;
const HEARTBEAT_INTERVAL_S = 300;
// The online list is rebuilt at most this often; a poll inside the window is served from memory (no rows read).
// Above this many changed players in one nudge, send no payload and let the client read once instead.
const ONLINE_PUSH_MAX_USERS = 200;
const CHALLENGE_TTL_MS = 60_000;
const MAX_CAPE_BYTES = 1_900_000; // a Durable Object SQLite row tops out near 2 MB
const MAX_SKIN_BYTES = 1_000_000;
const CUSTOM_PREFIX = "custom:";
const REDACTED = "cape_redacted";

/**
 * Coins (owner request 2026-12-14: "no fixed value, use the database"). Every player has their own balance, kept in
 * this Durable Object's SQLite next to their account. Change the numbers here; nothing else needs touching.
 */
export const COINS = {
  /** What a player starts with the first time we see them - also the one-time migration for players who predate this. */
  startingBalance: 500,
  /** Paid once per UTC day, on the player's first request of that day. */
  dailyLoginBonus: 100,
  /** Paid per heartbeat. The client sends one every 60 s of play, so this is coins per minute played. */
  playtimePerHeartbeat: 1,
  /** Most playtime coins a player can earn in one UTC day (0 = no cap). */
  playtimeDailyCap: 240,
  /** A credited heartbeat must be at least this far from the last credited one; anything faster earns nothing. */
  playtimeMinGapMs: 55_000,
  /**
   * What an item costs, in coins. Anything not listed here uses the price in the server catalog, so the Velo items
   * keep their own numbers and an imported item gets an explicit price here.
   */
  prices: {} as Record<string, number>,
};

/** The UTC day a coin credit belongs to, as YYYY-MM-DD. */
function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** One player's wallet, cached in memory and written through to SQLite. */
interface Wallet {
  balance: number;
  /** The UTC day of the last login bonus, "" until the first one. */
  day: string;
  /** Playtime credits given today, against COINS.playtimeDailyCap. */
  play: number;
  /** Date.now() of the last heartbeat that earned coins; anything closer than COINS.playtimeMinGapMs earns nothing. */
  beat: number;
}

type Kind = "game" | "launcher";

interface Session {
  emoteAt?: number;
  uuid: string;
  username: string;
  kind: Kind;
  capeId: string | null;
  wingsId: string | null;
  auraId: string | null;
  nameStyle: string | null;
  emote: string | null;
  wear: string | null;
  pet: string | null;
  petAct: string | null;
  /** The shield skin another player has equipped (ShieldCosmetics publishes it as `shield` in the heartbeat). */
  shield: string | null;
  og: boolean;
  expires: number;
  /** An opaque game-session tag, never the bearer token. Persisted with the session through hibernation. */
  gameSocketId?: string;
  /** Set when this game's last socket closed; a heartbeat or its own reconnect restores visibility. */
  closedAt?: number;
}

interface Challenge {
  uuid: string;
  username: string;
  kind: Kind;
  expires: number;
  offline: boolean;
}

interface OnlineUser {
  emoteAtMillis?: number;
  uuid: string;
  username: string;
  capeId: string | null;
  wingsId: string | null;
  auraId: string | null;
  plus: boolean;
  nameStyle: string | null;
  emote: string | null;
  wear: string | null;
  pet: string | null;
  og: boolean;
  petAct: string | null;
  /** Set by the game client's ShieldCosmetics heartbeat extra; absent on sessions written before it existed. */
  shield?: string | null;
  /** Omitted when unknown or not an offline account; null is an authoritative cleared skin. */
  skin?: { hash: string; slim: boolean } | null;
}

class DatabaseUnavailable extends Error {
  constructor() { super("Durable Object database quota unavailable"); }
}
const quotaRefused = (error: unknown) =>
  error instanceof DatabaseUnavailable || /rows read|Exceeded allowed/i.test(String((error as Error)?.message ?? error));

class HttpError extends Error {
  constructor(public status: number, message: string, public body: Record<string, unknown> = {}) {
    super(message);
  }
}

const json = (status: number, body: unknown, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });

/** The admin's own words for a write, when the page sends one. Optional so older callers keep working. */
const adminReason = (body: Record<string, unknown>): string | null =>
  typeof body.reason === "string" && body.reason.trim() ? body.reason.trim().slice(0, 200) : null;

const normalizeUuid = (u: unknown): string | null => {
  if (typeof u !== "string") return null;
  const n = u.replace(/-/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(n) ? n : null;
};
const validUsername = (n: unknown): string | null => (typeof n === "string" && /^[a-zA-Z0-9_]{1,16}$/.test(n) ? n : null);
const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const randomHex = (bytes: number): string => hex(crypto.getRandomValues(new Uint8Array(bytes)).buffer);

async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  return hex(await crypto.subtle.digest("SHA-256", view));
}

/** Java's UUID.nameUUIDFromBytes("OfflinePlayer:<name>"), dashless: what an offline Minecraft account gets. */
async function offlineUuid(name: string): Promise<string> {
  const md5 = new Uint8Array(await crypto.subtle.digest("MD5", new TextEncoder().encode("OfflinePlayer:" + name)));
  md5[6] = (md5[6] & 0x0f) | 0x30;
  md5[8] = (md5[8] & 0x3f) | 0x80;
  return hex(md5.buffer);
}

const EMOTE_TTL_MS = 30_000; // longer than the slowest poll so one-shot emotes are not missed
const cleanId = (v: unknown, max = 120): string | null =>
  typeof v === "string" && v.length > 0 && v.length <= max && /^[A-Za-z0-9_:;.,#-]+$/.test(v) ? v : null;

// A name style is a pipe-delimited fixed-format string ("1|rainbow|10|b|ffffff|0|ctn"). cleanId rejects the pipe, so
// every style the client ever sent was thrown away here and no name style reached a second player. It gets its own
// validator instead of loosening cleanId for the other look fields.
const NAME_STYLE_MAX = 120;
const cleanNameStyle = (v: unknown): string | null => {
  if (typeof v !== "string" || v.length === 0 || v.length > NAME_STYLE_MAX) return null;
  if (/[\u0000-\u001f\u007f]/.test(v)) return null;
  return /^[A-Za-z0-9_:;.,#|+-]+$/.test(v) ? v : null;
};

export class RegistryDO {
  private sql: SqlStorage;
  /** Count statements and SQLite cursor rowsRead, not the number of returned rows. Test hook only. */
  private sqlQueries = 0;
  private sqlRows = 0;
  /** True once the database has refused a read (the free-tier rows-read cap). Reads then serve empty/defaults. */
  private degraded = false;

  /** Marks the object degraded once, with a log line, so a spent database is visible in the Worker's logs. */
  private markDegraded(why: string): void {
    this.lastDegradedAt = this.nowMs();
    if (this.degraded) return;
    this.degraded = true;
    console.log(`velo: DEGRADED - ${why} - database-dependent features are temporarily unavailable`);
  }
  /** Test seam: pretend the quota is exhausted, so the degraded paths can be proven without waiting for a real cap. */
  private simulateDbFailure = false;
  /** When the object last saw a refused read; a degraded object retries the database at most this often. */
  private lastDegradedAt = 0;
  private static readonly DEGRADED_RETRY_MS = 30_000;

  /**
   * Wraps the SQLite handle so rows read can be measured per route (Durable Objects bill rows read, and on the free
   * tier that budget is what takes the server down). Statements are materialised once, which is what toArray() does
   * anyway; rowsWritten and size pass through untouched.
   */
  private countingSql(sql: SqlStorage): SqlStorage {
    const self = this;
    return new Proxy(sql, {
      get(target, prop) {
        if (prop === "exec") {
          return (query: string, ...args: unknown[]) => {
            // Skipped operations do not move the retry deadline. Only a real attempt can back it off.
            if (self.degraded && self.nowMs() - self.lastDegradedAt < RegistryDO.DEGRADED_RETRY_MS) {
              throw new DatabaseUnavailable();
            }
            try {
              if (self.simulateDbFailure) throw new DatabaseUnavailable();
              const res = (target as unknown as { exec(q: string, ...a: unknown[]): { toArray(): unknown[]; rowsWritten?: number; rowsRead?: number; size?: number } }).exec(query, ...args);
              // SQLite can refuse while materialising the cursor, not just during exec().
              const rows = res.toArray();
              self.sqlQueries++;
              self.sqlRows += res.rowsRead ?? 0;
              return {
                toArray: () => rows,
                [Symbol.iterator]: () => rows[Symbol.iterator](),
                rowsWritten: res.rowsWritten,
                rowsRead: res.rowsRead,
                size: res.size,
              };
            } catch (error) {
              if (!quotaRefused(error)) throw error;
              self.markDegraded("database refused an operation");
              throw new DatabaseUnavailable();
            }
          };
        }
        const value = (target as unknown as Record<string | symbol, unknown>)[prop as string];
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    }) as unknown as SqlStorage;
  }
  private social!: Social;
  private parties!: Parties;
  private reports: Reports;
  private notes!: Notes;
  private socialReady = false;
  private storageReady = false;
  private onlineDirty = false;
  private sessions = new Map<string, Session>();
  private challenges = new Map<string, Challenge>();
  private lastLooks = new Map<string, { capeId: string | null; wingsId: string | null; auraId: string | null; wear: string | null; pet: string | null; shield?: string | null }>();
  private pendingLooks = new Set<string>();
  private capeOf = new Map<string, string>(); // uuid -> hash
  private skinOf = new Map<string, { hash: string; slim: boolean }>(); // uuid -> offline-account skin
  // Exists only while uploads for this player are in flight. Valid later mutations win even if an older hash finishes last.
  private skinWrites = new Map<string, { issued: number; applied: number; pending: number }>();
  private rate = new Map<string, number[]>();
  private seenToday = new Set<string>();
  private seenDay = "";
  private lastLimitSweep = 0;

  // online feed (version bumps on any visible change)
  private version = Date.now();
  private oldest = this.version;
  private current = new Map<string, OnlineUser>();
  private changedAt = new Map<string, number>();
  private removedAt = new Map<string, { v: number; t: number }>();

  constructor(private state: DurableObjectState, private env: { REPORTS_KEY?: string; UPSTREAM_BASE?: string; ADMIN_TOKEN?: string; TEST_HOOKS?: string; NOTES_PLUS_ONLY?: string; SIMULATE_DB_FAIL?: string }) {
    this.sql = this.countingSql(state.storage.sql);
    // Test seam for the degraded path: pretend the rows-read cap is already spent when the object starts, which is the
    // state that used to throw out of this constructor and 500 every route.
    if (this.env.SIMULATE_DB_FAIL === "1") {
      this.simulateDbFailure = true;
      this.degraded = true;
    }
    this.reports = new Reports(this.sql);
    state.blockConcurrencyWhile(async () => {
      try { this.initializeStorage(); } catch (error) {
        if (!quotaRefused(error)) throw error;
      }
    });
  }

  /** Retry a partially failed cold start before serving database-backed routes. */
  private initializeStorage(): void {
    if (!this.storageReady) {
      this.reports.init();
      this.sql.exec(`CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, data TEXT NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS mc_names (lname TEXT PRIMARY KEY, uuid TEXT NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS offline_claims (lname TEXT PRIMARY KEY, uuid TEXT NOT NULL, secret_hash TEXT NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS capes (hash TEXT PRIMARY KEY, uuid TEXT NOT NULL, bytes BLOB NOT NULL)`);
      // cape_owners: who owns a cape blob. The capes row is keyed by the blob's hash, so two players with identical
      // bytes used to collide on it - the second upload took the row over and removing it deleted the first player's
      // cape. The blob now belongs to the table and every uuid that uses it is listed here. Backfilled once from the
      // rows that predate this table (each of those rows could only ever have held one owner).
      const hadOwners = this.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cape_owners'`).toArray().length > 0;
      this.sql.exec(`CREATE TABLE IF NOT EXISTS cape_owners (uuid TEXT PRIMARY KEY, hash TEXT NOT NULL)`);
      if (!hadOwners) this.sql.exec(`INSERT OR IGNORE INTO cape_owners (uuid, hash) SELECT uuid, hash FROM capes`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS skins (uuid TEXT PRIMARY KEY, hash TEXT NOT NULL, slim INTEGER NOT NULL, bytes BLOB NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS last_looks (uuid TEXT PRIMARY KEY, data TEXT NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS catalog_cache (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, ids TEXT NOT NULL)`);
      // wallets: one row per player, the balance the client shows. wallet_items: what that player owns.
      this.sql.exec(`CREATE TABLE IF NOT EXISTS wallets (uuid TEXT PRIMARY KEY, balance INTEGER NOT NULL, day TEXT NOT NULL, play INTEGER NOT NULL, updated INTEGER NOT NULL)`);
      // beat: Date.now() of the last heartbeat that earned coins (the 55 s gap between credited heartbeats).
      const walletCols = this.sql.exec(`PRAGMA table_info(wallets)`).toArray().map((r) => String(r.name));
      if (!walletCols.includes("beat")) this.sql.exec(`ALTER TABLE wallets ADD COLUMN beat INTEGER NOT NULL DEFAULT 0`);
      // plusUntil: when this player's Velo+ ends (epoch ms, 0 = never had it). Set only by the admin page; the
      // wallet's balance, day, play and beat are never touched by it.
      if (!walletCols.includes("plusUntil")) this.sql.exec(`ALTER TABLE wallets ADD COLUMN plusUntil INTEGER NOT NULL DEFAULT 0`);
      // plus_audit: one row per admin change to a player's Velo+, with the reason and before -> after.
      this.sql.exec(`CREATE TABLE IF NOT EXISTS plus_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, action TEXT NOT NULL, uuid TEXT NOT NULL, before INTEGER NOT NULL, after INTEGER NOT NULL, reason TEXT NOT NULL, by TEXT NOT NULL)`);
      // admin_audit: one row per admin write of any kind (balance, price, discount, bundle, item, plus, claim), with
      // the target, before -> after as JSON and the admin's reason. The plus_audit table above stays the Velo+ history.
      this.sql.exec(`CREATE TABLE IF NOT EXISTS admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, action TEXT NOT NULL, target TEXT, uuid TEXT, before TEXT, after TEXT, reason TEXT, by TEXT NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS wallet_items (uuid TEXT NOT NULL, item TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uuid, item))`);
      // meta: one-off flags, so a migration runs exactly once.
      this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
      // buy_idem: one row per (uuid, client key), so a replayed buy returns the first answer instead of debiting twice.
      this.sql.exec(`CREATE TABLE IF NOT EXISTS buy_idem (k TEXT PRIMARY KEY, uuid TEXT NOT NULL, item TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)`);
      // ---- discounts (owner request 2026-12-14): a daily deal, timed sales, bundle prices. Every price is computed
      // here and never by a client; every window is epoch ms compared as an integer.
      this.sql.exec(`CREATE TABLE IF NOT EXISTS store_prices (item TEXT PRIMARY KEY, price INTEGER NOT NULL, updated INTEGER NOT NULL)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS discounts (id TEXT PRIMARY KEY, kind TEXT NOT NULL, item TEXT, category TEXT, percent INTEGER, flat INTEGER, starts INTEGER NOT NULL, ends INTEGER NOT NULL, label TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS bundles (id TEXT PRIMARY KEY, name TEXT NOT NULL, items TEXT NOT NULL, price INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1)`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS catalog_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)`);
      // The purchase ledger: what was actually paid, and which discount or bundle it came from (FM 16).
      const itemCols = this.sql.exec(`PRAGMA table_info(wallet_items)`).toArray().map((r) => String(r.name));
      if (!itemCols.includes("paid_price")) this.sql.exec(`ALTER TABLE wallet_items ADD COLUMN paid_price INTEGER NOT NULL DEFAULT 0`);
      if (!itemCols.includes("discount_id")) this.sql.exec(`ALTER TABLE wallet_items ADD COLUMN discount_id TEXT`);
      if (!itemCols.includes("bundle_id")) this.sql.exec(`ALTER TABLE wallet_items ADD COLUMN bundle_id TEXT`);
      if (!itemCols.includes("purchased_at")) this.sql.exec(`ALTER TABLE wallet_items ADD COLUMN purchased_at INTEGER NOT NULL DEFAULT 0`);
      // One-off: a purchase written before purchased_at existed carries 0, which the ledger would show as 1970.
      // `at` (the insert time) is the best truth there is, so the backfill copies it once and records that it ran.
      if (!this.sql.exec(`SELECT 1 AS x FROM meta WHERE k = 'wallet_items_purchased_at_backfill'`).toArray().length) {
        this.sql.exec(`UPDATE wallet_items SET purchased_at = at WHERE purchased_at = 0`);
        this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES ('wallet_items_purchased_at_backfill', ?)`, String(Date.now()));
      }
      const now = Date.now();
      for (const row of this.sql.exec(`SELECT token, data FROM sessions`)) {
        const session = JSON.parse(row.data as string) as Session;
        const token = row.token as string;
        if (session.expires >= now && !this.sessions.has(token)) {
          this.sessions.set(token, session);
          if (session.kind === "game") this.onlineDirty = true;
        }
      }
      for (const row of this.sql.exec(`SELECT uuid, data FROM last_looks`)) {
        const uuid = row.uuid as string;
        if (!this.lastLooks.has(uuid)) this.lastLooks.set(uuid, JSON.parse(row.data as string));
      }
      for (const row of this.sql.exec(`SELECT uuid, hash, slim FROM skins`)) {
        const uuid = row.uuid as string;
        if (!this.skinOf.has(uuid)) this.skinOf.set(uuid, { hash: row.hash as string, slim: row.slim === 1 });
      }
      for (const row of this.sql.exec(`SELECT uuid, hash FROM cape_owners`)) {
        const uuid = row.uuid as string;
        if (!this.capeOf.has(uuid)) this.capeOf.set(uuid, row.hash as string);
      }
      this.storageReady = true;
    }
    if (!this.socialReady) {
      const social = new Social(this.sql, { hasLive: (u, k) => this.hasLive(u, k) });
      const parties = new Parties(social);
      const notes = new Notes(this.sql, social, parties, (u) => this.isPlus(u), () => this.notesPlusOnly(), () => this.nowMs());
      this.social = social;
      this.parties = parties;
      this.notes = notes;
      this.socialReady = true;
    }
  }

  private recoverDatabase(): void {
    if (!this.degraded || this.nowMs() - this.lastDegradedAt < RegistryDO.DEGRADED_RETRY_MS) return;
    try {
      this.sql.exec("SELECT 1").toArray();
      this.initializeStorage();
      for (const uuid of this.pendingLooks) this.saveLook(uuid);
      this.degraded = false;
      this.dropPlusCache();
      console.log("velo: RECOVERED - the database answers again");
    } catch (error) {
      if (!quotaRefused(error)) throw error;
    }
  }

  private unavailable(): Response {
    return json(503, { error: "The server is over its database limit for today. Velo features will retry automatically." }, {
      "retry-after": String(RegistryDO.DEGRADED_RETRY_MS / 1000),
      "cache-control": "no-store",
    });
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    // A test may pin the clock for one request; the header is inert outside TEST_HOOKS, which no deploy sets.
    this.testNow = null;
    if (this.env.TEST_HOOKS === "1") {
      const raw = request.headers.get("x-test-now");
      if (raw && /^\d{1,16}$/.test(raw)) this.testNow = Number(raw);
    }
    const isSocialPath = /^\/v1\/(social|party|notes)\//.test(path);
    let seqBefore = this.social?.currentSeq() ?? 0;
    const versionBefore = this.version;
    try {
      this.recoverDatabase();
      seqBefore = this.social?.currentSeq() ?? 0;
      this.sweep();
      if (path === "/v1/ws") return this.openSocket(request);
      // A synthesized empty state is not a successful social response. In particular, seq=0
      // with no pollAfterMs makes old Java launchers retry all three social endpoints at once.
      if (isSocialPath && (this.degraded || !this.socialReady)) return this.unavailable();
      const response = await this.route(request);
      try { this.social?.flush(); } catch (error) {
        if (!quotaRefused(error)) console.error(error);
        else if (isSocialPath) return this.unavailable();
      }
      return response;
    } catch (error) {
      if (error instanceof HttpError) return json(error.status, { error: error.message, ...error.body });
      if (error instanceof SocialError || error instanceof ReportError) return json(error.status, { error: error.message });
      if (quotaRefused(error)) return this.unavailable();
      console.error(error);
      return json(500, { error: "Internal server error" });
    } finally {
      if (this.onlineDirty || this.version !== versionBefore || this.notesChanged ||
          (!this.degraded && (this.social?.currentSeq() ?? 0) > seqBefore)) {
        try { this.pushChanges(seqBefore); } catch (error) { console.error(error); }
      }
    }
  }

  // ---------------------------------------------------------------- realtime (WebSocket hibernation)
  // The socket is only a "something changed" nudge: the client answers it with the same cheap HTTP read it
  // already polls with (online list since=, social poll since=). Nothing is held in memory per socket, so the
  // Durable Object can hibernate between nudges; incoming messages (only keepalive pings) cost nothing.

  private openSocket(request: Request): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "Expected a WebSocket upgrade");
    const token = this.bearer(request);
    const s = this.session(token);
    if (!s || !token) throw new HttpError(401, "Unknown or expired session - re-authenticate");
    // UUID is still first for social delivery. Role separates the launcher from the game.
    // The released game used untyped sockets: a new game still replaces those, but an untyped
    // close can never change game visibility. A launcher does not replace legacy game sockets.
    const previous = this.state.getWebSockets(s.uuid).filter((old) => {
      const oldTags = this.socketTags(old);
      return oldTags[1] === s.kind || (s.kind === "game" && oldTags.length === 1);
    });
    const legacyGame = s.kind === "game" && !s.gameSocketId;
    if (legacyGame) s.gameSocketId = `game:${randomHex(12)}`;
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const tags = [s.uuid, s.kind];
    if (s.kind === "game" && s.gameSocketId) tags.push(s.gameSocketId);
    this.state.acceptWebSocket(server, tags);
    // Accept the successor first so a delayed close of the displaced socket cannot drop it.
    for (const old of previous) {
      try { old.close(1000, "replaced"); } catch { /* already closed */ }
    }
    if (s.kind === "game" && s.closedAt) {
      s.closedAt = 0;
      this.onlineDirty = true;
      this.persistSocketState(token, s);
    } else if (legacyGame) {
      this.persistSocketState(token, s);
    }
    // Each socket remembers what it has already been sent, so a nudge can carry only the change. The attachment lives
    // with the socket, so the object stays hibernatable.
    server.serializeAttachment({ v: -1, s: 0 });
    this.state.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    server.send(JSON.stringify({ t: "hello" }));
    this.pushChanges(this.social?.currentSeq() ?? 0);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A note was written, deleted, left or reported: tell every socket so no client has to poll /v1/notes/list. */
  private notesChanged = false;

  /**
   * Tells every socket what changed, and carries the change itself: a client that understands the payload applies it
   * without a follow-up read, which is what makes a socket cheaper than polling. A client that does not know these
   * fields sees exactly the old frame ({t:"online", v} / {t:"social", seq}) and behaves as it always did, so an older
   * build costs exactly what it costs today.
   *
   * Each socket keeps its own position (the version and social seq it has already been sent) in its attachment, which
   * survives hibernation, so the deltas are per socket and nothing is held in memory per connection.
   */
  private pushChanges(seqBefore: number): void {
    const sockets = this.state.getWebSockets().filter((ws) => ws.readyState === 1);
    if (!sockets.length) {
      this.notesChanged = false;
      return;
    }
    const notes = this.notesChanged;
    this.notesChanged = false;
    const socialNow = this.degraded ? seqBefore : this.social?.currentSeq() ?? seqBefore;
    const now = Date.now();
    if (this.onlineDirty) this.refreshOnline(now);
    // Most sockets have the same cursor; build/encode each delta only once.
    const onlineFrames = new Map<number, { frame: string; advance: boolean }>();
    for (const ws of sockets) {
      const at = (ws.deserializeAttachment() as { v: number; s: number } | null) ?? { v: -1, s: 0 };
      let v = at.v;
      let s = at.s;
      const msgs: string[] = [];
      if (at.v !== this.version) {
        let entry = onlineFrames.get(at.v);
        if (!entry) {
          const ans = this.onlineAnswer(at.v, now, false);
          const tooMany = ans.users.length > ONLINE_PUSH_MAX_USERS;
          entry = {
            frame: JSON.stringify({
              t: "online", v: ans.version, version: ans.version, serverTimeMillis: now,
              users: tooMany ? [] : ans.users, removed: ans.removed ?? [],
              delta: ans.delta === true, full: ans.delta !== true,
              ...(tooMany ? { read: true } : {}),
            }),
            advance: !tooMany,
          };
          onlineFrames.set(at.v, entry);
        }
        msgs.push(entry.frame);
        // The client has to fetch a capped message, so do not pretend it received that snapshot.
        if (entry.advance) v = this.version;
      }
      if (notes && !this.degraded) msgs.push(JSON.stringify({ t: "notes" }));
      const uuid = this.state.getTags(ws)[0];
      if (socialNow > seqBefore && uuid && this.social?.hasEventsAfter(uuid, at.s)) {
        const p = this.social.poll(uuid, at.s);
        msgs.push(JSON.stringify({ t: "social", seq: p.seq, reset: p.reset === true, events: p.events ?? [] }));
        s = p.seq;
      }
      if (!msgs.length) continue;
      try {
        for (const message of msgs) ws.send(message);
        ws.serializeAttachment({ v, s });
      } catch { /* socket gone, close handler cleans up */ }
    }
  }

  webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): void {
    // Keepalive pings are answered by the runtime (auto response). Nothing else is accepted from clients.
  }

  private socketTags(ws: WebSocket): string[] {
    try { return this.state.getTags(ws); } catch { return []; } // already detached
  }

  webSocketClose(ws: WebSocket, code: number): void {
    const tags = this.socketTags(ws);
    try { ws.close(code === 1005 ? 1000 : code, "bye"); } catch { /* already closed */ }
    this.presenceGone(ws, tags);
  }

  webSocketError(ws: WebSocket): void {
    const tags = this.socketTags(ws);
    try { ws.close(1011, "error"); } catch { /* already closed */ }
    this.presenceGone(ws, tags);
  }

  private presenceGone(ws: WebSocket, [uuid, kind, gameSocketId]: string[]): void {
    if (!uuid || kind !== "game" || !gameSocketId) return;
    // Other OPEN sockets of this exact game session own its presence. A launcher, legacy
    // untyped socket, or delayed close from a retired game cannot change the current game.
    if (this.state.getWebSockets(gameSocketId).some((other) => other !== ws && other.readyState === 1)) return;
    const now = Date.now();
    for (const [token, s] of this.sessions) {
      if (s.uuid !== uuid || s.kind !== "game" || s.gameSocketId !== gameSocketId || s.expires < now || s.closedAt) continue;
      s.closedAt = now;
      this.onlineDirty = true;
      this.persistSocketState(token, s);
      try { this.pushChanges(this.social?.currentSeq() ?? 0); } catch { /* nobody listening is fine */ }
      return;
    }
  }

  private persistSocketState(token: string, s: Session): void {
    // Best-effort when storage is degraded, as with the heartbeat. Do not change expiry or
    // reset the heartbeat persistence throttle just because a socket opened or closed.
    if (this.degraded) return;
    try { this.persist(token, s, false); } catch (error) { console.error("Unable to persist game socket state", error); }
  }

  // ---------------------------------------------------------------- routing

  private async route(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const need = (m: string) => {
      if (method !== m) throw new HttpError(405, "Method not allowed");
    };
    switch (path) {
      case "/v1/health":
        need("GET");
        // `degraded` is the honest answer to "is it fine": a 200 with a spent database looks healthy from the outside,
        // so the health body says when DB-dependent routes are temporarily unavailable.
        // Already-connected players can still use the in-memory cosmetics feed.
        const onlineCount = this.liveGameSessions().size;
        return json(200, {
          status: this.degraded ? "degraded" : "ok",
          onlineCount,
          degraded: this.degraded,
          database: this.degraded ? "refused" : "ok",
        });
      case "/v1/stats/live":
        need("GET");
        return json(200, { online: this.liveGameSessions().size, today: this.seenToday.size, at: Date.now() }, { "cache-control": "public, max-age=30" });
      case "/v1/session/challenge":
        need("POST");
        return this.challenge(request);
      case "/v1/session/verify":
        need("POST");
        return this.verify(request);
      case "/v1/session/offline-claim":
        need("POST");
        return this.offlineClaim(request);
      case "/v1/session/end":
      case "/v1/session/end-game": {
        need("POST");
        const body = await this.body(request);
        const token = typeof body.sessionToken === "string" ? body.sessionToken : null;
        if (token) path.endsWith("end-game") ? this.endGameSessions(token) : this.endSession(token);
        return json(200, { ok: true, onlineCount: this.liveGameSessions().size, capeId: null, ogEligible: false });
      }
      case "/v1/heartbeat":
        need("POST");
        return this.heartbeat(request);
      case "/v1/online":
        need("GET");
        // The bucket is for anonymous loops, which is the actual cost risk. A signed-in client is already identified and
        // polling on its own schedule, and several players can share one ip behind NAT, so it is not counted here.
        // No cached answer: the version only moves when something recomputes the list, so a cached reply hides a change.
        // Anonymous callers get the tight bucket; a signed-in caller still gets a ceiling, because /v1/session/offline-claim
        // hands out a token in one request and an open claim would otherwise buy an unlimited poll loop.
        if (this.bearer(request)) this.limited(request, "online-auth", 1_200, "Slow down - too many online polls", true);
        else this.limited(request, "online", 600, "Slow down - too many online polls", true);
        return json(200, this.onlineAnswer(Number(url.searchParams.get("since") ?? "-1")), { "cache-control": "no-store" });
      case "/v1/cosmetics/of":
        need("POST");
        return this.cosmeticsOf(request);
      case "/v1/cape/upload":
        need("POST");
        return this.capeUpload(request);
      case "/v1/cape/remove":
        need("POST");
        return this.capeRemove(request);
      case "/v1/skin/upload":
        need("POST");
        return this.skinUpload(request, url);
      case "/v1/skin/remove":
        need("POST");
        return this.skinRemove(request);
      case "/v1/reports":
        return this.reportsRoute(request, url);
      case "/v1/plus/status": {
        return this.plusStatus(request);
      }
      case "/v1/store/wallet":
        need("GET");
        return this.storeWallet(request);
      case "/v1/store/catalog":
        need("GET");
        return this.storeCatalog(request);
      case "/v1/store/refund":
        need("POST");
        return this.storeRefund(request);
      case "/v1/store/buy":
        need("POST");
        return this.storeBuy(request);
      case "/v1/admin/wallets":
        need("GET");
        return this.adminWallets(request, url);
      case "/v1/admin/wallet":
        need("POST");
        return this.adminSetWallet(request);
      case "/v1/admin/discount":
        need("POST");
        return this.adminDiscount(request, url);
      case "/v1/admin/price":
        need("POST");
        return this.adminPrice(request);
      case "/v1/admin/pricing-batch":
        need("POST");
        return this.adminPricingBatch(request);
      case "/v1/admin/bundle":
        need("POST");
        return this.adminBundle(request, url);
      case "/v1/admin/item":
        need("POST");
        return this.adminItem(request);
      case "/v1/admin/grant":
        need("POST");
        return this.adminGrant(request);
      case "/v1/admin/plus":
        return this.adminPlus(request, url);
      case "/v1/admin/purchases":
        need("GET");
        return this.adminPurchases(request, url);
      case "/v1/admin/audit":
        need("GET");
        return this.adminAudit(request, url);
      case "/v1/admin/discounts":
        need("GET");
        return this.adminDiscountList(request, url);
      case "/v1/admin/bundles":
        need("GET");
        return this.adminBundleList(request, url);
      case "/v1/admin/reset-claim":
        need("POST");
        return this.adminResetClaim(request);
      case "/v1/__test/hook":
        need("POST");
        return this.testHook(request);
    }
    if (path.startsWith("/v1/skin/of/") && method === "GET") return this.skinOfUser(path.slice("/v1/skin/of/".length));
    if (path.startsWith("/v1/skin/img/") && method === "GET") return this.skinDownload(path.slice("/v1/skin/img/".length));
    if (path.startsWith("/v1/admin/wallets/") && method === "GET") return this.adminWalletDetail(request, path.slice("/v1/admin/wallets/".length));
    if (path.startsWith("/v1/notes/")) return this.notesRoute(request, url, path);
    if (path.startsWith("/v1/social/")) return this.socialRoute(request, url, path);
    if (path.startsWith("/v1/party/")) return this.partyRoute(request, url, path);
    if (path.startsWith("/v1/cape/") && method === "GET") return this.capeDownload(path.slice("/v1/cape/".length));
    throw new HttpError(404, "Not found");
  }

  // ---------------------------------------------------------------- admin (owner grants)
  // Guarded by the ADMIN_TOKEN worker secret. Nothing here is reachable without it, and with the secret unset every
  // admin call answers 503 rather than falling open.

  /** One audit row per admin write: what, on whom, before -> after, why, when. Never throws on its own. */
  private audit(action: string, target: string | null, uuid: string | null, before: unknown, after: unknown, reason: string | null): void {
    this.sql.exec(
      `INSERT INTO admin_audit (ts, action, target, uuid, before, after, reason, by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      this.nowMs(), action, target, uuid,
      before === undefined || before === null ? null : JSON.stringify(before),
      after === undefined || after === null ? null : JSON.stringify(after),
      reason, "admin-token",
    );
  }

  private adminGuard(request: Request): void {
    const want = this.env.ADMIN_TOKEN;
    if (!want || want.length < 16) throw new HttpError(401, "unauthorized");
    const got = request.headers.get("x-admin-token") ?? "";
    let diff = got.length === want.length ? 0 : 1;
    for (let i = 0; i < Math.max(got.length, want.length); i++) diff |= (got.charCodeAt(i) || 0) ^ (want.charCodeAt(i) || 0);
    if (diff !== 0) throw new HttpError(401, "unauthorized");
  }

  private nameOf(uuid: string): string | null {
    const n = this.sql.exec(`SELECT lname FROM mc_names WHERE uuid = ?`, uuid).toArray()[0];
    if (n) return String(n.lname);
    const o = this.sql.exec(`SELECT lname FROM offline_claims WHERE uuid = ?`, uuid).toArray()[0];
    return o ? String(o.lname) : null;
  }

  private adminWallets(request: Request, url: URL): Response {
    this.adminGuard(request);
    const match = (url.searchParams.get("match") ?? "").split(",").map((m) => m.trim().toLowerCase()).filter(Boolean);
    const rows = this.sql.exec(`SELECT uuid, balance, updated, plusUntil FROM wallets ORDER BY balance DESC`).toArray();
    const accounts = rows.map((r) => ({
      uuid: String(r.uuid), username: this.nameOf(String(r.uuid)), balance: Number(r.balance), updated: Number(r.updated),
      plusUntil: Number(r.plusUntil) || 0, plus: this.isPlus(String(r.uuid)),
      plusDaysLeft: Math.max(0, Math.ceil(((Number(r.plusUntil) || 0) - this.nowMs()) / 86_400_000)),
    }));
    const filtered = match.length ? accounts.filter((a) => a.username && match.some((m) => a.username!.toLowerCase() === m || a.username!.toLowerCase().includes(m))) : accounts;
    // names that exist but have no wallet row yet (a player who never opened the store): report them as balance null
    // rather than as "does not exist", which is a different answer.
    const known: Array<{ uuid: string; username: string | null; balance: number | null; updated: number | null; wallet: boolean }> = filtered.map((a) => ({ ...a, wallet: true }));
    if (match.length) {
      for (const m of match) {
        for (const table of ["mc_names", "offline_claims"]) {
          const rows = this.sql.exec(`SELECT lname, uuid FROM ${table} WHERE lname LIKE ?`, `%${m}%`).toArray();
          for (const r of rows) {
            const uuid = String(r.uuid);
            if (known.some((k) => k.uuid === uuid)) continue;
            known.push({ uuid, username: String(r.lname), balance: null, updated: null, wallet: false });
          }
        }
      }
    }
    return json(200, { count: known.length, totalWallets: accounts.length, accounts: known });
  }

  /**
   * One atomic pass: every wallet to `all`, then the overrides, inside a single synchronous transaction so nothing
   * else in the Durable Object can observe a half-applied state. Every override is resolved and validated before the
   * first write, and only balance + updated are touched.
   */
  private async adminGrant(request: Request): Promise<Response> {
    this.adminGuard(request);
    const body = await this.body(request);
    const all = Number(body.all);
    if (!Number.isSafeInteger(all) || all < 0) throw new HttpError(400, "all must be a whole number >= 0");
    const raw = Array.isArray(body.overrides) ? body.overrides : [];
    const overrides: Array<{ uuid: string; balance: number }> = [];
    for (const o of raw as Array<Record<string, unknown>>) {
      const uuid = normalizeUuid(o?.uuid);
      const balance = Number(o?.balance);
      if (!uuid) throw new HttpError(400, "override uuid missing or invalid");
      if (!Number.isSafeInteger(balance) || balance < 0) throw new HttpError(400, "override balance must be a whole number >= 0");
      if (!this.sql.exec(`SELECT 1 AS x FROM wallets WHERE uuid = ?`, uuid).toArray().length) throw new HttpError(404, `no wallet row for ${uuid}`);
      overrides.push({ uuid, balance });
    }
    const before = this.sql.exec(`SELECT uuid, balance FROM wallets`).toArray().map((r) => ({ uuid: String(r.uuid), balance: Number(r.balance) }));
    const now = Date.now();
    this.state.storage.transactionSync(() => {
      this.sql.exec(`UPDATE wallets SET balance = ?, updated = ?`, all, now);
      for (const o of overrides) this.sql.exec(`UPDATE wallets SET balance = ?, updated = ? WHERE uuid = ?`, o.balance, now, o.uuid);
    });
    const after = this.sql.exec(`SELECT uuid, balance FROM wallets ORDER BY balance DESC`).toArray()
      .map((r) => ({ uuid: String(r.uuid), username: this.nameOf(String(r.uuid)), balance: Number(r.balance) }));
    this.audit("WALLET_GRANT_ALL", "wallet", null, { wallets: before }, { all, overrides, wallets: after }, adminReason(body));
    return json(200, { rows: after.length, all, overrides, before, after });
  }

  private async adminSetWallet(request: Request): Promise<Response> {
    this.adminGuard(request);
    const body = await this.body(request);
    const balance = Number(body.balance);
    let uuid = normalizeUuid(body.uuid);
    let ambiguous: string[] = [];
    if (!uuid && typeof body.username === "string") {
      const lname = body.username.trim().toLowerCase();
      const found = new Set<string>();
      for (const table of ["mc_names", "offline_claims"]) {
        const row = this.sql.exec(`SELECT uuid FROM ${table} WHERE lname = ?`, lname).toArray()[0];
        if (row) found.add(String(row.uuid));
      }
      // Two accounts can share one name (a Microsoft name and an offline claim of the same name). Guessing which one
      // the owner meant is how a grant lands on the wrong player, so an ambiguous name is refused instead.
      if (found.size > 1) ambiguous = [...found];
      else if (found.size === 1) uuid = [...found][0];
    }
    if (ambiguous.length) throw new HttpError(409, `that name maps to ${ambiguous.length} accounts (${ambiguous.join(", ")}) - pass the uuid`);
    if (!uuid) throw new HttpError(404, "no account for that uuid or username");
    const before = this.wallet(uuid).balance;
    const now = Date.now();
    if (body.delete === true) {
      this.state.storage.transactionSync(() => {
        this.sql.exec(`DELETE FROM wallets WHERE uuid = ?`, uuid);
        this.sql.exec(`DELETE FROM wallet_items WHERE uuid = ?`, uuid);
      });
      this.audit("WALLET_DELETE", "wallet", uuid, { balance: before }, null, adminReason(body));
      return json(200, { uuid, username: this.nameOf(uuid), deleted: true, before });
    }
    if (!Number.isSafeInteger(balance) || balance < 0) throw new HttpError(400, "balance must be a whole number >= 0");
    // balance and updated only: rewriting day would re-fire the +100 login bonus and touching play resets the cap
    this.state.storage.transactionSync(() => {
      this.sql.exec(`UPDATE wallets SET balance = ?, updated = ? WHERE uuid = ?`, balance, now, uuid);
    });
    const settled = this.wallet(uuid).balance;
    this.audit("WALLET_SET", "wallet", uuid, { balance: before }, { balance: settled }, adminReason(body));
    return json(200, { uuid, username: this.nameOf(uuid), before, after: settled });
  }

  /**
   * Test-only seam for the owner's coin suite. It seeds legacy rows, reads SQLite directly and injects catalog prices -
   * things no HTTP route can reach. It answers 404 unless TEST_HOOKS=1 is in the environment (no deploy sets it) and
   * it still requires the admin token, so it is inert in production.
   */
  private async testHook(request: Request): Promise<Response> {
    if (this.env.TEST_HOOKS !== "1") throw new HttpError(404, "Not found");
    this.adminGuard(request);
    const b = await this.body(request);
    const op = typeof b.op === "string" ? b.op : "";
    const uuid = normalizeUuid(b.uuid);
    const need = (): string => {
      if (!uuid) throw new HttpError(400, "uuid is required");
      return uuid;
    };
    switch (op) {
      case "row": {
        const u = need();
        const row = this.sql.exec(`SELECT balance, day, play, beat, updated, plusUntil FROM wallets WHERE uuid = ?`, u).toArray()[0];
        return json(200, {
          row: row ? { balance: Number(row.balance), day: String(row.day), play: Number(row.play), beat: Number(row.beat), updated: Number(row.updated), plusUntil: Number(row.plusUntil) || 0 } : null,
          items: this.ownedItems(u),
        });
      }
      case "seed": {
        const u = need();
        this.sql.exec(`INSERT OR REPLACE INTO wallets (uuid, balance, day, play, beat, updated) VALUES (?, ?, ?, ?, ?, ?)`,
          u, Number(b.balance ?? COINS.startingBalance), typeof b.day === "string" ? b.day : "", Number(b.play ?? 0), Number(b.beat ?? 0), Date.now());
        return json(200, { ok: true });
      }
      case "set": {
        const u = need();
        this.sql.exec(`UPDATE wallets SET balance = ? WHERE uuid = ?`, Number(b.balance ?? 0), u);
        return json(200, { ok: true });
      }
      case "item": {
        const u = need();
        const item = typeof b.item === "string" ? b.item : "";
        try {
          this.sql.exec(`INSERT INTO wallet_items (uuid, item, at) VALUES (?, ?, ?)`, u, item, Date.now());
          return json(200, { inserted: true });
        } catch (e) {
          return json(200, { inserted: false, error: String((e as Error)?.message ?? e) });
        }
      }
      case "expire": {
        const token = typeof b.token === "string" ? b.token : "";
        const s = this.session(token);
        if (!s) throw new HttpError(404, "no such session");
        s.expires = Date.now() - 1000;
        this.persist(token, s);
        return json(200, { ok: true });
      }
      case "name": {
        const u = need();
        const lname = typeof b.name === "string" ? b.name.trim().toLowerCase() : "";
        if (!lname) throw new HttpError(400, "name is required");
        if (b.table === "mc_names") this.sql.exec(`INSERT OR REPLACE INTO mc_names (lname, uuid) VALUES (?, ?)`, lname, u);
        else this.sql.exec(`INSERT OR REPLACE INTO offline_claims (lname, uuid, secret_hash) VALUES (?, ?, ?)`, lname, u, "test");
        return json(200, { ok: true });
      }
      case "session": {
        const u = need();
        return json(200, this.openSession(u, this.nameOf(u) ?? "acct" + u.slice(0, 8), "game"));
      }
      case "clock": {
        this.clockFrozen = b.at === undefined || b.at === null ? null : Number(b.at);
        this.clockOffset = Number(b.offsetMs ?? 0);
        return json(200, { ok: true, now: this.nowMs(), offsetMs: this.clockOffset, frozen: this.clockFrozen });
      }
      case "clock-reset": {
        this.clockOffset = 0;
        this.clockFrozen = null;
        return json(200, { ok: true, now: this.nowMs() });
      }
      case "ledger": {
        const u = need();
        const rows = this.sql.exec(`SELECT item, paid_price, discount_id, bundle_id, purchased_at FROM wallet_items WHERE uuid = ? ORDER BY item`, u).toArray()
          .map((r) => ({ item: String(r.item), paidPrice: Number(r.paid_price ?? 0), discountId: r.discount_id == null ? null : String(r.discount_id), bundleId: r.bundle_id == null ? null : String(r.bundle_id), purchasedAt: Number(r.purchased_at ?? 0) }));
        return json(200, { rows });
      }
      case "discounts": {
        const rows = this.sql.exec(`SELECT id, kind, item, category, percent, flat, starts, ends, active FROM discounts ORDER BY id`).toArray()
          .map((r) => ({ id: String(r.id), kind: String(r.kind), item: r.item == null ? null : String(r.item), category: r.category == null ? null : String(r.category), percent: r.percent == null ? null : Number(r.percent), flat: r.flat == null ? null : Number(r.flat), starts: Number(r.starts), ends: Number(r.ends), active: Number(r.active) }));
        return json(200, { rows });
      }
      case "seed-expired": {
        const item = typeof b.item === "string" ? b.item : "";
        const count = Number(b.count ?? 0);
        const ends = Number(b.ends ?? 0);
        if (!item || !count) throw new HttpError(400, "item and count are required");
        this.state.storage.transactionSync(() => {
          for (let i = 0; i < count; i++) {
            this.sql.exec(`INSERT OR REPLACE INTO discounts (id, kind, item, category, percent, flat, starts, ends, label, active) VALUES (?, 'sale', ?, NULL, 10, NULL, ?, ?, 'old', 1)`,
              "expired_" + i + "_" + ends, item, ends - 60_000, ends);
          }
        });
        return json(200, { ok: true, count });
      }
      case "clear-discounts": {
        this.sql.exec(`DELETE FROM discounts`);
        return json(200, { ok: true, catalogVersion: this.bumpCatalogVersion() });
      }
      case "bundle-raw": {
        // Writes a bundle row exactly as given, duplicates and all: the legacy-data case an old admin could have left.
        const id = typeof b.id === "string" ? b.id : "";
        const items = Array.isArray(b.items) ? (b.items as unknown[]).filter((i): i is string => typeof i === "string") : [];
        if (!id || !items.length) throw new HttpError(400, "id and items are required");
        this.sql.exec(`INSERT OR REPLACE INTO bundles (id, name, items, price, active) VALUES (?, ?, ?, ?, 1)`,
          id, typeof b.name === "string" ? b.name : id, JSON.stringify(items), Number(b.price ?? 0));
        return json(200, { ok: true, catalogVersion: this.bumpCatalogVersion() });
      }
      case "clear-bundles": {
        this.sql.exec(`DELETE FROM bundles`);
        return json(200, { ok: true, catalogVersion: this.bumpCatalogVersion() });
      }
      case "clear-prices": {
        this.sql.exec(`DELETE FROM store_prices`);
        return json(200, { ok: true, catalogVersion: this.bumpCatalogVersion() });
      }
      case "catalog-version": {
        return json(200, { version: this.catalogVersion() });
      }
      case "plans": {
        // Query plans for the SELECTs a player's client actually runs. A "SCAN" here means every request reads the whole
        // table, which is how the free-tier rows-read budget was spent twice. Literals only: the SQLite build behind
        // Durable Objects will not plan a parameterised statement through this path.
        const now = Date.now();
        const u = "00000000000000000000000000000001";
        const statements: Array<[string, string]> = [
          ["online plus lookup", `SELECT uuid FROM wallets WHERE plusUntil > ${now} AND uuid IN ('${u}', '00000000000000000000000000000002')`],
          ["session load", `SELECT token, data FROM sessions`],
          ["wallet read", `SELECT balance, day, play, beat, updated, plusUntil FROM wallets WHERE uuid = '${u}'`],
          ["owned items", `SELECT item FROM wallet_items WHERE uuid = '${u}'`],
          ["catalog seed check", `SELECT 1 AS x FROM meta WHERE k = 'catalog_seeded'`],
          ["notes list", `SELECT id, title, body, updated FROM notes WHERE uuid = '${u}' ORDER BY updated DESC`],
          ["active discounts", `SELECT id, kind, item, category, percent, flat, starts, ends, label FROM discounts WHERE active = 1 AND starts <= ${now} AND ends > ${now}`],
        ];
        const out = statements.map(([name, sql]) => {
          try {
            const plan = this.sql.exec(`EXPLAIN QUERY PLAN ${sql}`).toArray()
              .map((r) => String((r as Record<string, unknown>).detail ?? ""));
            return { name, plan };
          } catch (e) {
            // This SQLite build may refuse EXPLAIN through the Durable Object API; the test falls back to auditing the
            // statement text in the source, which is what caught the poll scan in the first place.
            return { name, plan: [], error: String((e as Error)?.message ?? e) };
          }
        });
        return json(200, { plans: out });
      }
      case "dbfail": {
        this.simulateDbFailure = b.on === true;
        if (this.simulateDbFailure) this.markDegraded("simulated quota refusal");
        else if (b.deferRecovery !== true) {
          // Existing tests clear the fault immediately; deferRecovery exercises the real retry deadline.
          this.lastDegradedAt = this.nowMs() - RegistryDO.DEGRADED_RETRY_MS;
          this.recoverDatabase();
        }
        return json(200, { simulating: this.simulateDbFailure, degraded: this.degraded });
      }
      case "sqlstats": {
        const out = { queries: this.sqlQueries, rows: this.sqlRows };
        if (b.reset === true) { this.sqlQueries = 0; this.sqlRows = 0; }
        return json(200, out);
      }
      case "counters": {
        const out = {
          discountQueries: this.discountQueries,
          plusLookupRows: this.plusLookupRows,
          plusLookupQueries: this.plusLookupQueries,
        };
        if (b.reset === true) {
          this.discountQueries = 0;
          this.plusLookupRows = 0;
          this.plusLookupQueries = 0;
        }
        return json(200, out);
      }
      case "counts": {
        const c = (q: string): number => Number(this.sql.exec(q).toArray()[0]?.n ?? 0);
        return json(200, {
          wallets: c(`SELECT COUNT(*) AS n FROM wallets`),
          items: c(`SELECT COUNT(*) AS n FROM wallet_items`),
          sessions: c(`SELECT COUNT(*) AS n FROM sessions`),
          claims: c(`SELECT COUNT(*) AS n FROM offline_claims`),
          names: c(`SELECT COUNT(*) AS n FROM mc_names`),
        });
      }
      case "catalog": {
        const prices = new Map<string, number>();
        for (const [k, v] of Object.entries((b.prices ?? {}) as Record<string, unknown>)) prices.set(k, Number(v));
        this.catalog = { at: Date.now(), ids: [...prices.keys()], prices, raw: { items: [...prices.keys()].map((id) => ({ id, type: "wings", price: prices.get(id) })) }, test: true };
        return json(200, { ok: true, size: prices.size });
      }
      case "catalog-clear": {
        this.catalog = null;
        this.catalogDown = false;
        this.catalogForceFail = false;
        return json(200, { ok: true });
      }
      case "catalog-fail": {
        this.catalog = null;
        this.catalogDown = true;
        this.catalogForceFail = true;
        return json(200, { ok: true });
      }
      case "idem-clear": {
        const u = need();
        this.sql.exec(`DELETE FROM buy_idem WHERE uuid = ?`, u);
        return json(200, { ok: true });
      }
    }
    throw new HttpError(400, "unknown op");
  }

  /**
   * The player's wallet: their own stored balance and their own owned list (owner request 2026-12-14). No fixed
   * number and no "everyone owns everything" shortcut - what comes back is what is in the database for this uuid.
   */
  /**
   * Velo+ status for the signed-in player, answered from our own wallets row (plusUntil) instead of being proxied to
   * the upstream server, where our players do not exist. The launcher reads `plus` for every gate (name style, addons,
   * the store badge) and the rest of the shape for the store's price line, so the whole upstream shape is answered
   * here: the fork does not sell Velo+ (the admin page grants it), hence checkoutEnabled false and no trial.
   */
  private async plusStatus(request: Request): Promise<Response> {
    const uuid = this.authed(request);
    const now = this.nowMs();
    const until = this.plusUntilOf(uuid);
    const plus = until > now;
    return json(200, {
      plus,
      until: plus ? until : 0,
      addons: false,
      price: 0,
      currency: "EUR",
      monthlyCoins: 0,
      periodDays: 30,
      checkoutEnabled: false,
      trialDays: 0,
      trialAvailable: false,
      yearlyPrice: 0,
      serverTime: now,
    }, { "cache-control": "no-store" });
  }

  private async storeWallet(request: Request): Promise<Response> {
    const uuid = this.authed(request);
    await this.seedCatalogOnce();
    let balance = 0;
    try { balance = this.creditLogin(uuid); }
    catch (error) { if (!quotaRefused(error)) throw error; }
    return json(200, {
      balance,
      owner: false,
      plus: this.isPlus(uuid),
      plusUntil: this.plusUntilOf(uuid),
      welcomeGift: false,
      welcomeGiftUntil: 0,
      catalogVersion: this.catalogVersion(),
      owned: this.ownedItems(uuid),
    }, { "cache-control": "no-store" });
  }

  /**
   * Buying with coins (owner request 2026-12-14: paid means paid with the coins the daily bonus and playtime earn).
   * Checks the balance, refuses when it is short, deducts the price and puts the item in the wallet. Idempotent: an
   * item you already own is never charged again, so a double tap costs nothing.
   */

  // ---------------------------------------------------------------- prices, discounts, bundles (owner request 2026-12-14)
  //
  // One rule decides every price: the best SINGLE discount wins, nothing is ever additive, and the answer is clamped
  // to [0, base]. A percent discount rounds the discounted price (Math.round), a flat discount is taken off the base
  // price, and a discount carries one or the other, never both. Ties break on the bigger cut and then on the id, so two
  // active sales on one item always answer the same price.

  /** Dev-only clock (TEST_HOOKS): the discount suite has to sit exactly on a sale boundary without waiting for it. */
  private clockOffset = 0;
  /** Set per request from `x-test-now` under TEST_HOOKS only; null means "use the instance clock". */
  private testNow: number | null = null;
  private clockFrozen: number | null = null;

  private nowMs(): number {
    if (this.env.TEST_HOOKS !== "1") return Date.now();
    // A request may carry its own clock (`x-test-now`), which is what makes a time-travel test survive on a deployed
    // Worker: a Durable Object can be evicted between requests, so an offset held in memory is not dependable there.
    if (this.testNow !== null) return this.testNow;
    return this.clockFrozen ?? Date.now() + this.clockOffset;
  }

  /** The catalog's own price for an item: an admin override, then the coin table, then the server catalog. */
  private basePriceOf(itemId: string): number | null {
    const row = this.sql.exec(`SELECT price FROM store_prices WHERE item = ?`, itemId).toArray()[0];
    if (row) return Number(row.price);
    const fixed = COINS.prices[itemId];
    if (fixed !== undefined) return fixed;
    return this.catalog?.prices.get(itemId) ?? null;
  }

  private categoryOf(itemId: string): string | null {
    const items = (this.catalog?.raw.items ?? []) as Array<Record<string, unknown>>;
    for (const it of items) if (String(it.id) === itemId && typeof it.type === "string") return it.type;
    return null;
  }

  /** Rows-read instrumentation: one activeDiscounts() call is one SELECT over the discounts table. */
  private discountQueries = 0;
  /** Rows read by the /v1/online Velo+ lookup, and how many times that lookup ran: the poll path's main cost. */
  private plusLookupRows = 0;
  private plusLookupQueries = 0;
  /** A cached Velo+ set, so a burst of polls does not each scan the wallets table. */
  private plusCache: { at: number; set: Set<string> } | null = null;

  private activeDiscounts(now: number): Array<{ id: string; kind: string; item: string | null; category: string | null; percent: number | null; flat: number | null; starts: number; ends: number; label: string }> {
    this.discountQueries++;
    return this.sql.exec(
      `SELECT id, kind, item, category, percent, flat, starts, ends, label FROM discounts WHERE active = 1 AND starts <= ? AND ends > ?`, now, now,
    ).toArray().map((r) => ({
      id: String(r.id), kind: String(r.kind),
      item: r.item == null ? null : String(r.item),
      category: r.category == null ? null : String(r.category),
      percent: r.percent == null ? null : Number(r.percent),
      flat: r.flat == null ? null : Number(r.flat),
      starts: Number(r.starts), ends: Number(r.ends), label: String(r.label),
    }));
  }

  /** A discount applied to a base price, clamped to [0, base]. Never negative, never above the base. */
  private static priceAfter(base: number, percent: number | null, flat: number | null): number {
    let price = base;
    if (percent !== null && percent > 0) price = Math.round((base * (100 - Math.min(100, percent))) / 100);
    if (flat !== null && flat > 0) price = base - flat;
    return Math.max(0, Math.min(base, Math.round(price)));
  }

  private bestPrice(itemId: string, category: string | null, base: number, now: number, pool?: Array<{ id: string; kind: string; item: string | null; category: string | null; percent: number | null; flat: number | null; starts: number; ends: number; label: string }>): { price: number; id: string | null; label: string | null; percent: number | null; endsAt: number | null; kind: string | null } {
    let best: { price: number; id: string; label: string; percent: number | null; endsAt: number; kind: string; cut: number } | null = null;
    for (const d of pool ?? this.activeDiscounts(now)) {
      const applies = d.item !== null ? d.item === itemId : d.category !== null && category !== null && d.category === category;
      if (!applies) continue;
      const price = RegistryDO.priceAfter(base, d.percent, d.flat);
      const cut = base - price;
      if (!best || price < best.price || (price === best.price && cut > best.cut) || (price === best.price && cut === best.cut && d.id < best.id)) {
        best = { price, id: d.id, label: d.label, percent: d.percent, endsAt: d.ends, kind: d.kind, cut };
      }
    }
    return best
      ? { price: best.price, id: best.id, label: best.label, percent: best.percent, endsAt: best.endsAt, kind: best.kind }
      : { price: base, id: null, label: null, percent: null, endsAt: null, kind: null };
  }

  private catalogVersion(): number {
    const row = this.sql.exec(`SELECT v FROM catalog_meta WHERE k = 'version'`).toArray()[0];
    return row ? Number(row.v) : 1;
  }

  /** Any admin write bumps this, so a client holding an old catalog knows to re-fetch (FM 36, FM 37). */
  private bumpCatalogVersion(): number {
    const next = this.catalogVersion() + 1;
    this.sql.exec(`INSERT OR REPLACE INTO catalog_meta (k, v) VALUES ('version', ?)`, String(next));
    return next;
  }

  private static readonly DAILY_DEAL_PERCENT = 25;

  /** The UTC day's deal: a pure function of the day and the eligible ids, so a restart cannot change it (FM 39). */
  private dailyDeal(now: number): { day: string; items: string[]; percent: number; startsAt: number; endsAt: number } {
    const day = utcDay(now);
    const startsAt = Date.parse(day + "T00:00:00.000Z");
    // A test-injected catalog is not the store: it carries prices for one test, and a deal on those would make
    // every exact-price assertion in the older suites depend on which test ran first.
    const ids = [...(this.catalog && !this.catalog.test ? this.catalog.ids : [])].sort().filter((id) => {
      const p = this.basePriceOf(id);
      return p !== null && p > 0;
    });
    const picked: string[] = [];
    let seed = 0;
    for (const ch of day) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    for (let k = 0; k < Math.min(3, ids.length); k++) {
      let idx = (seed + k * 7919) % ids.length;
      let guard = 0;
      while (picked.includes(ids[idx]) && guard++ < ids.length) idx = (idx + 1) % ids.length;
      if (!picked.includes(ids[idx])) picked.push(ids[idx]);
    }
    return { day, items: picked, percent: RegistryDO.DAILY_DEAL_PERCENT, startsAt, endsAt: startsAt + 86_400_000 };
  }

  /** Materialises today's deal as ordinary discount rows, so pricing, the ledger and the catalog all see one shape. */
  private syncDailyDeal(now: number): { day: string; items: string[]; percent: number; endsAt: number } {
    const deal = this.dailyDeal(now);
    const firstId = "daily:" + deal.day + ":" + (deal.items[0] ?? "");
    const have = deal.items.length > 0 && this.sql.exec(`SELECT 1 AS x FROM discounts WHERE id = ?`, firstId).toArray().length > 0;
    if (!have) {
      this.state.storage.transactionSync(() => {
        this.sql.exec(`UPDATE discounts SET active = 0 WHERE kind = 'daily' AND ends <= ?`, now);
        // Today's deal is exactly these items: any other daily row for today is stale (a seam-injected catalog or an
        // earlier materialisation can leave one behind), and a stale deal would discount a price the catalog does not
        // show. This also runs when today's list is empty, so an empty catalog cannot leave yesterday's rows live.
        const keep = deal.items.map((item) => "daily:" + deal.day + ":" + item);
        if (keep.length) {
          const marks = keep.map(() => "?").join(",");
          this.sql.exec(`UPDATE discounts SET active = 0 WHERE kind = 'daily' AND starts = ? AND active = 1 AND id NOT IN (${marks})`, deal.startsAt, ...keep);
        } else {
          this.sql.exec(`UPDATE discounts SET active = 0 WHERE kind = 'daily' AND starts = ? AND active = 1`, deal.startsAt);
        }
        for (const item of deal.items) {
          this.sql.exec(
            `INSERT OR REPLACE INTO discounts (id, kind, item, category, percent, flat, starts, ends, label, active) VALUES (?, 'daily', ?, NULL, ?, NULL, ?, ?, ?, 1)`,
            "daily:" + deal.day + ":" + item, item, deal.percent, deal.startsAt, deal.endsAt, "Daily deal",
          );
        }
      });
    }
    return { day: deal.day, items: deal.items, percent: deal.percent, endsAt: deal.endsAt };
  }

  private activeBundles(): Array<{ id: string; name: string; items: string[]; price: number }> {
    return this.sql.exec(`SELECT id, name, items, price FROM bundles WHERE active = 1 ORDER BY id`).toArray().flatMap((row) => {
      let items: string[] = [];
      try {
        const parsed = JSON.parse(String(row.items)) as unknown;
        if (Array.isArray(parsed)) items = parsed.filter((i): i is string => typeof i === "string" && i.length > 0);
      } catch {
        items = [];
      }
      const unique = [...new Set(items)];
      if (unique.length < 2) return [];
      return [{ id: String(row.id), name: String(row.name), items: unique, price: Number(row.price) }];
    });
  }

  /** The bundles the upstream store already sells (id, name, items, price), normalised and de-duplicated. */
  private upstreamBundles(): Array<{ id: string; name: string; items: string[]; price: number; description?: string }> {
    const raw = this.storeRaw?.body?.bundles;
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((entry) => {
      const b = entry as Record<string, unknown>;
      const id = typeof b?.id === "string" ? b.id : "";
      const items = Array.isArray(b?.items) ? (b.items as unknown[]).filter((i): i is string => typeof i === "string") : [];
      const price = Number(b?.price ?? 0);
      if (!id || items.length < 2 || !Number.isSafeInteger(price) || price < 0) return [];
      return [{ id, name: typeof b.name === "string" ? b.name : id, items: [...new Set(items)], price, description: typeof b.description === "string" ? b.description : undefined }];
    });
  }

  /** Every bundle the store sells: the server's own, then admin-created ones (an admin id overrides the server's). */
  private allBundles(): Array<{ id: string; name: string; items: string[]; price: number; description?: string }> {
    const admin = this.activeBundles();
    const adminIds = new Set(admin.map((b) => b.id));
    return [...this.upstreamBundles().filter((b) => !adminIds.has(b.id)), ...admin];
  }

  private bundleOf(id: string): { id: string; name: string; items: string[]; price: number } | null {
    return this.allBundles().find((b) => b.id === id) ?? null;
  }

  /**
   * What this player pays for a bundle right now: the bundle price prorated to the items they do not own yet, capped at
   * what those items would cost on their own today, so a bundle can never be dearer than buying the rest separately.
   */
  private bundleQuote(b: { id: string; items: string[]; price: number }, owned: Set<string>, now: number, pool?: Array<{ id: string; kind: string; item: string | null; category: string | null; percent: number | null; flat: number | null; starts: number; ends: number; label: string }>, baseOf?: (item: string) => number | null): { price: number; allOwned: boolean; remaining: string[]; full: number } {
    const full = this.bestPrice(b.id, null, b.price, now, pool).price;
    const remaining = b.items.filter((i) => !owned.has(i));
    if (!remaining.length) return { price: 0, allOwned: true, remaining, full };
    const priceOf = baseOf ?? ((i: string) => this.basePriceOf(i));
    const standalone = b.items.map((i) => priceOf(i) ?? 0);
    const total = standalone.reduce((a, x) => a + x, 0);
    const left = b.items.reduce((sum, i, k) => sum + (owned.has(i) ? 0 : standalone[k]), 0);
    const share = total > 0 ? Math.round((full * left) / total) : full;
    const cap = remaining.reduce((sum, i) => sum + this.bestPrice(i, this.categoryOf(i), priceOf(i) ?? 0, now, pool).price, 0);
    return { price: Math.max(0, Math.min(share, cap)), allOwned: false, remaining, full };
  }

  /** Splits `total` across `weights` so the parts are whole coins and add up to exactly `total` (FM 6, FM 41). */
  private static allocate(total: number, weights: number[]): number[] {
    const sum = weights.reduce((a, x) => a + x, 0);
    if (sum <= 0) return weights.map(() => 0);
    const exact = weights.map((w) => (total * w) / sum);
    const out = exact.map((x) => Math.floor(x));
    let left = total - out.reduce((a, x) => a + x, 0);
    const order = exact.map((x, i) => ({ i, frac: x - Math.floor(x) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
    for (let k = 0; left > 0; k = (k + 1) % order.length, left--) out[order[k].i] += 1;
    return out;
  }

  private async storeBuy(request: Request): Promise<Response> {
    const uuid = this.authed(request);
    // The catalog has to be loaded even when the one-time seed already ran: it is where an item's base price comes
    // from, and without it every buy answers "no such item".
    await this.catalogData();
    await this.seedCatalogOnce();
    const body = await this.body(request);
    const idem = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
    if (body.idempotencyKey !== undefined && (!idem || idem.length > 120)) throw new HttpError(400, "idempotencyKey must be 1-120 characters");
    if (idem) {
      const seen = this.sql.exec(`SELECT body FROM buy_idem WHERE k = ?`, uuid + "|" + idem).toArray()[0];
      if (seen) {
        // A stored answer is only worth replaying while its purchase still stands: a refund since then deleted the
        // items, and handing the old body back would tell the client it owns something it no longer does.
        const cached = JSON.parse(String(seen.body)) as Record<string, unknown>;
        const granted = Array.isArray(cached.granted) ? (cached.granted as unknown[]).filter((g): g is string => typeof g === "string") : [];
        const stillOwned = granted.length > 0 && granted.every((item) =>
          this.sql.exec(`SELECT 1 AS x FROM wallet_items WHERE uuid = ? AND item = ?`, uuid, item).toArray().length > 0);
        if (stillOwned) return json(200, cached, { "cache-control": "no-store" });
        this.sql.exec(`DELETE FROM buy_idem WHERE k = ?`, uuid + "|" + idem);
      }
    }
    const now = this.nowMs();
    this.syncDailyDeal(now);
    const rawItem = typeof body.itemId === "string" ? body.itemId.trim() : "";
    const rawBundle = typeof body.bundleId === "string" ? body.bundleId.trim() : "";
    if (!rawItem && !rawBundle) throw new HttpError(400, "itemId or bundleId is required");
    if (rawItem && !/^[a-z0-9_:.-]{1,80}$/.test(rawItem)) throw new HttpError(400, "itemId is required");
    const seenPrice = body.expectedPrice === undefined || body.expectedPrice === null ? null : Number(body.expectedPrice);
    if (seenPrice !== null && (!Number.isSafeInteger(seenPrice) || seenPrice < 0)) throw new HttpError(400, "expectedPrice must be a whole number >= 0");
    const owned = new Set(this.ownedItems(uuid));
    const at = Date.now();

    if (rawBundle) {
      await this.storeCatalogBody(); // the server's own bundles live in the store catalog
      const b = this.bundleOf(rawBundle);
      if (!b) throw new HttpError(404, "No such bundle in the store");
      for (const item of b.items) {
        if (this.basePriceOf(item) === null) throw new HttpError(409, `That bundle contains an item the store no longer carries (${item})`);
      }
      const quote = this.bundleQuote(b, owned, now);
      if (quote.allOwned) throw new HttpError(409, "ALREADY_OWNED: you own every item in this bundle", { code: "ALREADY_OWNED" });
      // A bundle is never charged above the sum of the parts the player is still missing: a mis-set bundle price
      // (or a discount that undercut the bundle) must not cost more than buying the items one by one.
      const partsTotal = quote.remaining.reduce((a, item) => a + (this.basePriceOf(item) ?? 0), 0);
      const price = Math.max(0, Math.min(quote.price, partsTotal));
      if (seenPrice !== null && price > seenPrice) {
        throw new HttpError(409, "PRICE_CHANGED: the bundle price changed while you were looking", { code: "PRICE_CHANGED", currentPrice: price });
      }
      const weights = quote.remaining.map((item) => this.basePriceOf(item) ?? 0);
      const allocations = RegistryDO.allocate(price, weights);
      this.wallet(uuid);
      this.state.storage.transactionSync(() => {
        const debit = this.sql.exec(`UPDATE wallets SET balance = balance - ?, updated = ? WHERE uuid = ? AND balance >= ?`, price, at, uuid, price) as { rowsWritten?: number };
        if (Number(debit?.rowsWritten ?? 0) !== 1) {
          const have = Number(this.sql.exec(`SELECT balance FROM wallets WHERE uuid = ?`, uuid).toArray()[0]?.balance ?? 0);
          throw new HttpError(402, `Not enough coins: ${b.name} costs ${price}, the wallet has ${have}`, { currentPrice: price, balance: have });
        }
        quote.remaining.forEach((item, k) => {
          if (this.sql.exec(`SELECT 1 AS x FROM wallet_items WHERE uuid = ? AND item = ?`, uuid, item).toArray().length) {
            throw new HttpError(409, `ALREADY_OWNED: you already own ${item}`, { code: "ALREADY_OWNED" });
          }
          this.sql.exec(
            `INSERT INTO wallet_items (uuid, item, at, paid_price, discount_id, bundle_id, purchased_at) VALUES (?, ?, ?, ?, NULL, ?, ?)`,
            uuid, item, at, allocations[k], b.id, now,
          );
        });
      });
      const answer = { ok: true, bundleId: b.id, price, paidPrice: price, alreadyOwned: false, balance: this.wallet(uuid).balance, owned: this.ownedItems(uuid), granted: quote.remaining };
      // Written inside the debit transaction above (same as the single-item path): a crash between the commit and this
      // write used to leave a paid bundle with no idempotency row, so a retry could charge again.
      if (idem) {
        this.state.storage.transactionSync(() => {
          this.sql.exec(`INSERT OR REPLACE INTO buy_idem (k, uuid, item, body, at) VALUES (?, ?, ?, ?, ?)`, uuid + "|" + idem, uuid, b.id, JSON.stringify(answer), at);
        });
      }
      return json(200, answer, { "cache-control": "no-store" });
    }

    const itemId = rawItem;
    const base = this.basePriceOf(itemId);
    if (base === null) {
      if (this.catalogDown) throw new HttpError(503, "The store is unavailable right now - try again");
      throw new HttpError(404, "No such item in the store");
    }
    const best = this.bestPrice(itemId, this.categoryOf(itemId), base, now);
    const price = best.price;
    if (!Number.isSafeInteger(price) || price < 0) throw new HttpError(400, "That item has no usable price");
    // While an item is discounted its price can move under the player, so the request has to carry the price they were
    // shown. Without a discount there is nothing to go stale, and older clients that never send it keep working.
    if (seenPrice === null && best.id !== null) throw new HttpError(400, "expectedPrice is required while this item is discounted");
    // A cheaper live price is a gift, not a bait and switch: charge it. Only a dearer one is refused, so a sale that
    // started while the player was looking never costs them more than they were shown.
    if (seenPrice !== null && price > seenPrice) {
      throw new HttpError(409, "PRICE_CHANGED: the price changed while you were looking", { code: "PRICE_CHANGED", currentPrice: price });
    }
    if (owned.has(itemId)) return this.bought(uuid, itemId, price, true, best.id);
    this.wallet(uuid);
    let alreadyOwned = false;
    this.state.storage.transactionSync(() => {
      if (this.sql.exec(`SELECT 1 AS x FROM wallet_items WHERE uuid = ? AND item = ?`, uuid, itemId).toArray().length) {
        alreadyOwned = true;
        return;
      }
      const res = this.sql.exec(`UPDATE wallets SET balance = balance - ?, updated = ? WHERE uuid = ? AND balance >= ?`, price, at, uuid, price) as { rowsWritten?: number };
      if (Number(res?.rowsWritten ?? 0) !== 1) {
        const have = Number(this.sql.exec(`SELECT balance FROM wallets WHERE uuid = ?`, uuid).toArray()[0]?.balance ?? 0);
        throw new HttpError(402, `Not enough coins: ${itemId} costs ${price}, the wallet has ${have}`, { currentPrice: price, balance: have });
      }
      this.sql.exec(
        `INSERT INTO wallet_items (uuid, item, at, paid_price, discount_id, bundle_id, purchased_at) VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        uuid, itemId, at, price, best.id, now,
      );
      if (idem) {
        const bal = Number(this.sql.exec(`SELECT balance FROM wallets WHERE uuid = ?`, uuid).toArray()[0]?.balance ?? 0);
        const answer = { ok: true, itemId, price, paidPrice: price, discountId: best.id, alreadyOwned: false, balance: bal, owned: this.ownedItems(uuid), granted: [itemId] };
        this.sql.exec(`INSERT OR REPLACE INTO buy_idem (k, uuid, item, body, at) VALUES (?, ?, ?, ?, ?)`, uuid + "|" + idem, uuid, itemId, JSON.stringify(answer), at);
      }
    });
    return this.bought(uuid, itemId, price, alreadyOwned, best.id);
  }

  private static readonly REFUND_WINDOW_MS = 24 * 60 * 60 * 1000;

  /**
   * Refunds what was actually paid, never the current price (FM 25), inside the 24 h window, and only for a purchase
   * that is still there: the DELETE is the guard, so two refunds at once credit once (FM 26). A bundle is refunded as
   * a whole, because a single item out of it was never priced on its own (FM 28).
   */
  private async storeRefund(request: Request): Promise<Response> {
    const uuid = this.authed(request);
    const body = await this.body(request);
    const now = this.nowMs();
    const itemId = typeof body.itemId === "string" ? body.itemId.trim() : "";
    const bundleId = typeof body.bundleId === "string" ? body.bundleId.trim() : "";
    if (!itemId && !bundleId) throw new HttpError(400, "itemId or bundleId is required");
    const rows = this.sql.exec(`SELECT item, paid_price, discount_id, bundle_id, purchased_at FROM wallet_items WHERE uuid = ?`, uuid).toArray()
      .map((r) => ({ item: String(r.item), paid: Number(r.paid_price ?? 0), discountId: r.discount_id == null ? null : String(r.discount_id), bundleId: r.bundle_id == null ? null : String(r.bundle_id), purchasedAt: Number(r.purchased_at ?? 0) }));

    if (bundleId) {
      const mine = rows.filter((r) => r.bundleId === bundleId);
      if (!mine.length) throw new HttpError(404, "You do not own that bundle");
      const boughtAt = mine.reduce((min, r) => Math.min(min, r.purchasedAt), Number.MAX_SAFE_INTEGER);
      if (now - boughtAt > RegistryDO.REFUND_WINDOW_MS) throw new HttpError(400, "The refund window for this bundle has passed");
      const credit = mine.reduce((a, r) => a + r.paid, 0);
      this.state.storage.transactionSync(() => {
        let removed = 0;
        for (const r of mine) {
          const res = this.sql.exec(`DELETE FROM wallet_items WHERE uuid = ? AND item = ? AND bundle_id = ?`, uuid, r.item, bundleId) as { rowsWritten?: number };
          removed += Number(res?.rowsWritten ?? 0);
        }
        if (removed === 0) throw new HttpError(409, "That bundle was already refunded");
        this.sql.exec(`DELETE FROM buy_idem WHERE uuid = ? AND item = ?`, uuid, bundleId);
        this.sql.exec(`UPDATE wallets SET balance = balance + ?, updated = ? WHERE uuid = ?`, credit, Date.now(), uuid);
      });
      return json(200, { ok: true, bundleId, refunded: mine.map((r) => r.item), credit, balance: this.wallet(uuid).balance, owned: this.ownedItems(uuid) }, { "cache-control": "no-store" });
    }

    const row = rows.find((r) => r.item === itemId);
    if (!row) throw new HttpError(404, "You do not own that item");
    if (row.bundleId) throw new HttpError(400, "That item came from a bundle - refund the whole bundle");
    if (!(row.paid > 0)) throw new HttpError(400, "That item was not paid for, so there is nothing to refund");
    if (now - row.purchasedAt > RegistryDO.REFUND_WINDOW_MS) throw new HttpError(400, "The refund window for this item has passed");
    this.state.storage.transactionSync(() => {
      const res = this.sql.exec(`DELETE FROM wallet_items WHERE uuid = ? AND item = ? AND bundle_id IS NULL`, uuid, itemId) as { rowsWritten?: number };
      if (Number(res?.rowsWritten ?? 0) !== 1) throw new HttpError(409, "That item was already refunded");
      this.sql.exec(`DELETE FROM buy_idem WHERE uuid = ? AND item = ?`, uuid, itemId);
      this.sql.exec(`UPDATE wallets SET balance = balance + ?, updated = ? WHERE uuid = ?`, row.paid, Date.now(), uuid);
    });
    return json(200, { ok: true, itemId, refunded: [itemId], credit: row.paid, balance: this.wallet(uuid).balance, owned: this.ownedItems(uuid) }, { "cache-control": "no-store" });
  }

  /**
   * The store catalog, served from here instead of the 10-minute edge cache, so a price an admin just changed and a
   * sale that just ended are visible on the next request (FM 15, FM 36). Prices are always this server's; a client only
   * ever reads them. An authenticated read carries `owned` and this player's prorated bundle prices, so it is no-store.
   */
  /** The upstream STORE catalog: the body clients already parse (featured, collections, items). Prices and
   * categories come from `catalogData` (the cosmetics catalog), so the two never disagree. */
  private storeRaw: { at: number; body: Record<string, unknown> } | null = null;

  private async storeCatalogBody(): Promise<Record<string, unknown> | null> {
    const at = Date.now();
    if (this.storeRaw && at - this.storeRaw.at < 60_000) return this.storeRaw.body;
    const base = (this.env.UPSTREAM_BASE ?? "").replace(/\/$/, "");
    if (!base) return this.storeRaw?.body ?? null;
    try {
      const res = await fetch(base + "/v1/store/catalog", { headers: { accept: "application/json" } });
      if (res.ok) {
        const body = (await res.json()) as Record<string, unknown>;
        if (Array.isArray(body.items)) {
          this.storeRaw = { at, body };
          return body;
        }
      }
    } catch {
      // keep the last body: a catalog outage must not empty the store
    }
    return this.storeRaw?.body ?? null;
  }

  private async storeCatalog(request: Request): Promise<Response> {
    const now = this.nowMs();
    const catalog = await this.catalogData();
    // A missing store body is an outage, not an empty store: a 200 with items: [] hides the difference and leaves the
    // client nothing to retry.
    const storeBody = await this.storeCatalogBody();
    if (!storeBody) throw new HttpError(503, "The store is unavailable right now - try again");
    const store = storeBody;
    this.syncDailyDeal(now);
    // One SELECT for the whole catalog: this used to re-read the discounts table once per item, per bundle item and
    // once per daily-deal item, which is what burned the Durable Objects rows-read budget.
    const pool = this.activeDiscounts(now);
    // One read of the price overrides for the whole response: basePriceOf() runs one SELECT per item, which made a
    // catalog call ~1000 statements (317 items plus bundles and the deal) and was the second biggest rows-read cost.
    const overrides = new Map<string, number>(
      this.sql.exec(`SELECT item, price FROM store_prices`).toArray().map((r) => [String(r.item), Number(r.price)]),
    );
    const baseOf = (item: string): number | null => overrides.get(item) ?? COINS.prices[item] ?? this.catalog?.prices.get(item) ?? null;
    const token = this.bearer(request);
    const session = token ? this.session(token) : null;
    const owned = session ? new Set(this.ownedItems(session.uuid)) : new Set<string>();
    const items = ((store.items ?? []) as Array<Record<string, unknown>>).map((raw) => {
      const id = String(raw.id ?? "");
      const base = baseOf(id) ?? Number(raw.price ?? 0);
      const best = this.bestPrice(id, this.categoryOf(id), base, now, pool);
      return {
        ...raw,
        price: best.price,
        originalPrice: base,
        finalPrice: best.price,
        discountType: best.id === null ? null : best.percent !== null ? "percent" : "flat",
        discountId: best.id,
        discountLabel: best.label,
        percentOff: base > 0 ? Math.round(((base - best.price) / base) * 100) : 0,
        endsAt: best.endsAt,
        owned: owned.has(id),
      };
    });
    const bundles = this.allBundles().map((b) => {
      const quote = this.bundleQuote(b, owned, now, pool, baseOf);
      // Never advertise a bundle above its parts: a legacy row (or a mis-set price) must not show a "was" price the
      // player could beat by buying the items one by one, and the shown price matches what storeBuy will charge.
      const partsTotal = b.items.reduce((a, item) => a + (baseOf(item) ?? 0), 0);
      const shownPrice = Math.max(0, Math.min(quote.price, partsTotal));
      return {
        id: b.id, name: b.name, description: b.description ?? "", items: b.items,
        price: shownPrice, originalPrice: Math.min(b.price, partsTotal), finalPrice: shownPrice,
        allOwned: quote.allOwned, remaining: quote.remaining, owned: quote.allOwned,
      };
    });
    const deal = this.dailyDeal(now);
    const dailyDeal = {
      day: deal.day, percent: deal.percent, startsAt: deal.startsAt, endsAt: deal.endsAt,
      items: deal.items.map((id) => {
        const base = baseOf(id) ?? 0;
        return { id, originalPrice: base, price: this.bestPrice(id, this.categoryOf(id), base, now, pool).price, owned: owned.has(id) };
      }),
    };
    return json(200, { ...store, items, bundles, dailyDeal, serverTime: now, catalogVersion: this.catalogVersion() }, { "cache-control": "private, no-store" });
  }

  // ---------------------------------------------------------------- admin: prices, discounts, bundles
  // Every write validates the whole payload before it touches a row, then applies inside one transactionSync, then
  // bumps the catalog version so a client holding an old catalog knows to re-fetch (FM 34-37).

  private async adminDiscount(request: Request, url: URL): Promise<Response> {
    this.adminGuard(request);
    const body = await this.body(request);
    const id = typeof body.id === "string" && body.id.trim() ? body.id.trim() : "dsc_" + randomHex(6);
    if (body.delete === true || url.searchParams.get("delete") === "1") {
      const res = this.sql.exec(`UPDATE discounts SET active = 0 WHERE id = ?`, id) as { rowsWritten?: number };
      if (Number(res?.rowsWritten ?? 0) === 0) throw new HttpError(404, "No such discount");
      this.audit("DISCOUNT_DELETE", id, null, { active: true }, { active: false }, adminReason(body));
      return json(200, { ok: true, deleted: id, catalogVersion: this.bumpCatalogVersion() });
    }
    if (body.end === true) {
      // Ends the sale now instead of deleting it: the row stays, so the page can still show what ran and when it stopped.
      const row = this.sql.exec(`SELECT ends, active FROM discounts WHERE id = ?`, id).toArray()[0];
      if (!row) throw new HttpError(404, "No such discount");
      const at = this.nowMs();
      this.sql.exec(`UPDATE discounts SET ends = ? WHERE id = ?`, at, id);
      this.audit("DISCOUNT_END", id, null, { ends: Number(row.ends) }, { ends: at }, adminReason(body));
      return json(200, { ok: true, id, ended: at, catalogVersion: this.bumpCatalogVersion() });
    }
    const item = typeof body.item === "string" && body.item.trim() ? body.item.trim() : null;
    const category = typeof body.category === "string" && body.category.trim() ? body.category.trim() : null;
    if (!item === !category) throw new HttpError(400, "give exactly one of item or category");
    const percent = body.percent === undefined || body.percent === null ? null : Number(body.percent);
    const flat = body.flat === undefined || body.flat === null ? null : Number(body.flat);
    if ((percent === null) === (flat === null)) throw new HttpError(400, "give exactly one of percent or flat");
    if (percent !== null && (!Number.isSafeInteger(percent) || percent <= 0 || percent > 100)) throw new HttpError(400, "percent must be a whole number from 1 to 100");
    if (flat !== null && (!Number.isSafeInteger(flat) || flat <= 0)) throw new HttpError(400, "flat must be a whole number of coins above 0");
    const starts = Number(body.starts);
    const ends = Number(body.ends);
    if (!Number.isSafeInteger(starts) || !Number.isSafeInteger(ends) || starts >= ends) throw new HttpError(400, "starts and ends must be whole epoch ms with starts < ends");
    if (item && this.basePriceOf(item) === null && this.bundleOf(item) === null) throw new HttpError(404, "no such item or bundle to discount");
    this.sql.exec(
      `INSERT OR REPLACE INTO discounts (id, kind, item, category, percent, flat, starts, ends, label, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      id, typeof body.kind === "string" ? body.kind : "sale", item, category, percent, flat, starts, ends, typeof body.label === "string" ? body.label : "Sale",
    );
    this.audit("DISCOUNT_SAVE", id, null, null, { item, category, percent, flat, starts, ends }, adminReason(body));
    return json(200, { ok: true, id, percent, flat, starts, ends, item, category, catalogVersion: this.bumpCatalogVersion() });
  }

  private async adminPrice(request: Request): Promise<Response> {
    this.adminGuard(request);
    const body = await this.body(request);
    const item = typeof body.item === "string" ? body.item.trim() : "";
    const price = Number(body.price);
    if (!item) throw new HttpError(400, "item is required");
    if (!Number.isSafeInteger(price) || price < 0) throw new HttpError(400, "price must be a whole number of coins >= 0");
    const had = this.sql.exec(`SELECT price FROM store_prices WHERE item = ?`, item).toArray()[0];
    this.sql.exec(`INSERT OR REPLACE INTO store_prices (item, price, updated) VALUES (?, ?, ?)`, item, price, Date.now());
    this.audit("PRICE_SET", item, null, { price: had ? Number(had.price) : null }, { price }, adminReason(body));
    return json(200, { ok: true, item, price, catalogVersion: this.bumpCatalogVersion() });
  }

  /** A bulk price + discount update: every entry is validated first, then all of it lands or none of it does. */
  private async adminPricingBatch(request: Request): Promise<Response> {
    this.adminGuard(request);
    const body = await this.body(request);
    const prices = Array.isArray(body.prices) ? (body.prices as Array<Record<string, unknown>>) : [];
    const discounts = Array.isArray(body.discounts) ? (body.discounts as Array<Record<string, unknown>>) : [];
    const checkedPrices: Array<{ item: string; price: number }> = [];
    for (const p of prices) {
      const item = typeof p?.item === "string" ? p.item.trim() : "";
      const price = Number(p?.price);
      if (!item || !Number.isSafeInteger(price) || price < 0) throw new HttpError(400, `bad price entry for ${item || "?"}`);
      checkedPrices.push({ item, price });
    }
    const checkedDiscounts: Array<{ id: string; item: string | null; percent: number | null; flat: number | null; starts: number; ends: number }> = [];
    for (const d of discounts) {
      const percent = d?.percent === undefined || d?.percent === null ? null : Number(d.percent);
      const flat = d?.flat === undefined || d?.flat === null ? null : Number(d.flat);
      const starts = Number(d?.starts);
      const ends = Number(d?.ends);
      const item = typeof d?.item === "string" ? d.item.trim() : "";
      // This route writes item discounts only (category is stored NULL), so an entry with no item would insert a row
      // that discounts nothing.
      if (!item) throw new HttpError(400, "a discount needs an item");
      if ((percent === null) === (flat === null)) throw new HttpError(400, "a discount takes one of percent or flat");
      if (percent !== null && (!Number.isSafeInteger(percent) || percent <= 0 || percent > 100)) throw new HttpError(400, "percent must be 1-100");
      if (flat !== null && (!Number.isSafeInteger(flat) || flat <= 0)) throw new HttpError(400, "flat must be above 0");
      if (!Number.isSafeInteger(starts) || !Number.isSafeInteger(ends) || starts >= ends) throw new HttpError(400, "starts and ends must be whole epoch ms with starts < ends");
      checkedDiscounts.push({ id: typeof d?.id === "string" && d.id.trim() ? d.id.trim() : "dsc_" + randomHex(6), item, percent, flat, starts, ends });
    }
    if (!checkedPrices.length && !checkedDiscounts.length) throw new HttpError(400, "nothing to apply");
    const reason = adminReason(body);
    this.state.storage.transactionSync(() => {
      // Each entry gets its own audit row, read before it is written, so a bulk change is as traceable as a single one.
      for (const p of checkedPrices) {
        const had = this.sql.exec(`SELECT price FROM store_prices WHERE item = ?`, p.item).toArray()[0];
        this.sql.exec(`INSERT OR REPLACE INTO store_prices (item, price, updated) VALUES (?, ?, ?)`, p.item, p.price, Date.now());
        this.audit("PRICE_SET", p.item, null, { price: had ? Number(had.price) : null }, { price: p.price }, reason);
      }
      for (const d of checkedDiscounts) {
        const had = this.sql.exec(`SELECT percent, flat, starts, ends FROM discounts WHERE id = ?`, d.id).toArray()[0];
        this.sql.exec(
          `INSERT OR REPLACE INTO discounts (id, kind, item, category, percent, flat, starts, ends, label, active) VALUES (?, 'sale', ?, NULL, ?, ?, ?, ?, 'Sale', 1)`,
          d.id, d.item, d.percent, d.flat, d.starts, d.ends,
        );
        this.audit("DISCOUNT_SAVE", d.id, null,
          had ? { percent: had.percent === null ? null : Number(had.percent), flat: had.flat === null ? null : Number(had.flat), starts: Number(had.starts), ends: Number(had.ends) } : null,
          { percent: d.percent, flat: d.flat, starts: d.starts, ends: d.ends }, reason);
      }
    });
    return json(200, { ok: true, prices: checkedPrices.length, discounts: checkedDiscounts.length, catalogVersion: this.bumpCatalogVersion() });
  }

  private async adminBundle(request: Request, url: URL): Promise<Response> {
    this.adminGuard(request);
    const body = await this.body(request);
    const id = typeof body.id === "string" && body.id.trim() ? body.id.trim() : "bnd_" + randomHex(6);
    if (body.delete === true || url.searchParams.get("delete") === "1") {
      const res = this.sql.exec(`UPDATE bundles SET active = 0 WHERE id = ?`, id) as { rowsWritten?: number };
      if (Number(res?.rowsWritten ?? 0) === 0) throw new HttpError(404, "No such bundle");
      this.audit("BUNDLE_DELETE", id, null, { active: true }, { active: false }, adminReason(body));
      return json(200, { ok: true, deleted: id, catalogVersion: this.bumpCatalogVersion() });
    }
    const items = Array.isArray(body.items) ? (body.items as unknown[]).filter((i): i is string => typeof i === "string" && i.length > 0) : [];
    const unique = [...new Set(items)];
    if (unique.length !== items.length) throw new HttpError(400, "a bundle cannot list the same item twice");
    if (unique.length < 2) throw new HttpError(400, "a bundle needs at least two items");
    const price = Number(body.price);
    if (!Number.isSafeInteger(price) || price < 0) throw new HttpError(400, "price must be a whole number of coins >= 0");
    for (const item of unique) if (this.basePriceOf(item) === null) throw new HttpError(404, `no such item to bundle: ${item}`);
    // A bundle dearer than its parts is always a mistake: it would show a bogus "was" price in the catalog and take
    // coins the player could avoid by buying the items one by one. Checked against base prices, not live sale prices,
    // so a temporary sale on one item does not block saving a bundle; the charge path still clamps for live changes.
    const partsTotal = unique.reduce((a, item) => a + (this.basePriceOf(item) ?? 0), 0);
    if (price > partsTotal) throw new HttpError(400, `a bundle cannot cost more than its items separately (${partsTotal})`);
    this.sql.exec(`INSERT OR REPLACE INTO bundles (id, name, items, price, active) VALUES (?, ?, ?, ?, 1)`,
      id, typeof body.name === "string" ? body.name : id, JSON.stringify(unique), price);
    this.audit("BUNDLE_SAVE", id, null, null, { items: unique, price }, adminReason(body));
    return json(200, { ok: true, id, items: unique, price, catalogVersion: this.bumpCatalogVersion() });
  }

  /** Deleting an item that an active bundle still sells would break that bundle for everyone, so it is refused. */
  private async adminItem(request: Request): Promise<Response> {
    this.adminGuard(request);
    const body = await this.body(request);
    const item = typeof body.item === "string" ? body.item.trim() : "";
    if (!item) throw new HttpError(400, "item is required");
    await this.storeCatalogBody();
    const holder = this.allBundles().find((b) => b.items.includes(item));
    if (holder) throw new HttpError(409, `Item in active bundle ${holder.id}`);
    this.sql.exec(`DELETE FROM store_prices WHERE item = ?`, item);
    this.sql.exec(`UPDATE discounts SET active = 0 WHERE item = ?`, item);
    this.audit("ITEM_REMOVE", item, null, null, { removed: true }, adminReason(body));
    return json(200, { ok: true, item, catalogVersion: this.bumpCatalogVersion() });
  }

  private bought(uuid: string, itemId: string, price: number, alreadyOwned: boolean, discountId: string | null = null): Response {
    return json(200, {
      ok: true,
      itemId,
      price,
      paidPrice: alreadyOwned ? 0 : price,
      discountId,
      alreadyOwned,
      balance: this.wallet(uuid).balance,
      owned: this.ownedItems(uuid),
      granted: alreadyOwned ? [] : [itemId],
    }, { "cache-control": "no-store" });
  }

  /** The server catalog: the ids the one-time seed grants, and the price of anything COINS.prices does not name. */
  /** `test` marks a catalog the TEST_HOOKS seam injected: it has no real items, so it never seeds a daily deal. */
  private catalog: { at: number; ids: string[]; prices: Map<string, number>; raw: Record<string, unknown>; test?: boolean } | null = null;
  /** Set when the last upstream catalog fetch failed, so a buy can tell an outage from an unknown item. */
  private catalogDown = false;
  /** Dev-only (TEST_HOOKS): pretend every upstream catalog fetch fails, so the outage path can be tested. */
  private catalogForceFail = false;
  private catalogFetch: Promise<void> | null = null;

  private async catalogData(): Promise<{ ids: string[]; prices: Map<string, number>; raw: Record<string, unknown> } | null> {
    if (this.catalogForceFail) {
      this.catalogDown = true;
      return this.catalog;
    }
    const now = Date.now();
    if (this.catalog && now - this.catalog.at < 600_000) return this.catalog;
    if (this.catalogFetch) {
      await this.catalogFetch;
      return this.catalog;
    }
    const base = (this.env.UPSTREAM_BASE ?? "").replace(/\/$/, "");
    if (!base) return this.catalog;
    this.catalogFetch = (async () => {
      try {
        const res = await fetch(base + "/v1/cosmetics/catalog", { headers: { accept: "application/json" } });
        if (res.ok) {
          const data = (await res.json()) as { items?: { id?: unknown; type?: unknown; price?: unknown }[] } & Record<string, unknown>;
          const types = new Set(["wings", "cape", "wear", "aura", "pet", "emote", "killfx"]);
          const ids: string[] = [];
          const prices = new Map<string, number>();
          for (const i of data.items ?? []) {
            if (typeof i.id !== "string") continue;
            // Every catalog item is purchasable, whatever its type; only the seed below is limited to the kinds the
            // old wallet claimed (wings, capes, wear, auras, pets, emotes, kill effects).
            if (typeof i.price === "number" && i.price >= 0) prices.set(i.id, Math.round(i.price));
            if (typeof i.type !== "string" || !types.has(i.type)) continue;
            ids.push(i.id);
          }
          if (ids.length) this.catalog = { at: Date.now(), ids, prices, raw: data as Record<string, unknown> };
        }
      } catch {
        // keep what we had; the seed simply waits for the next request. The flag tells a buy that an unknown price may
        // be a catalog outage rather than a missing item, so it can answer 503 (retryable) instead of 404.
        this.catalogDown = true;
      } finally {
        this.catalogFetch = null;
      }
    })();
    await this.catalogFetch;
    return this.catalog;
  }

  private static readonly SEED_KEY = "seed_velo_catalog_v1";

  /**
   * One-time migration (owner request 2026-12-14): every account that existed before the wallet gets the Velo catalog
   * items, so nobody loses what they could use before. Imported items are not in the server catalog, so they stay
   * buyable only. Runs once (meta flag) and is idempotent anyway (INSERT OR IGNORE).
   */
  /**
   * The one-time catalog seed. It used to grant every catalog item to every wallet that existed when it first ran - a
   * migration for players who predated the wallet - which on a brand-new database meant the first account to reach the
   * store owned all 300-odd items. It now only records that the catalog was seen: items are earned through the store,
   * and a new environment starts every player owning nothing. The marker keeps it a single run, and production already
   * has it, so existing data is never touched by this.
   */
  private async seedCatalogOnce(): Promise<void> {
    if (this.sql.exec(`SELECT v FROM meta WHERE k = ?`, RegistryDO.SEED_KEY).toArray().length) return;
    const catalog = await this.catalogData();
    if (!catalog || !catalog.ids.length) return;
    this.sql.exec(`INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)`, RegistryDO.SEED_KEY, String(Date.now()));
  }

  /** What this player owns. The fork has no purchase route yet, so this grows only when something grants an item. */
  private ownedItems(uuid: string): string[] {
    return this.sql.exec(`SELECT item FROM wallet_items WHERE uuid = ? ORDER BY item`, uuid).toArray().map((row) => String(row.item));
  }

  /**
   * The player's wallet row. The first time we see a uuid the row is created with COINS.startingBalance - that is also
   * the one-time migration for players who existed before the wallet, so nobody drops to 0 and thinks it broke.
   */
  private wallet(uuid: string): Wallet {
    // Straight from SQLite, never a cache: a grant, a purchase and a heartbeat all have to see the same row.
    const row = this.sql.exec(`SELECT balance, day, play, beat FROM wallets WHERE uuid = ?`, uuid).toArray()[0];
    if (row) return { balance: Number(row.balance), day: String(row.day), play: Number(row.play), beat: Number(row.beat) };
    const fresh: Wallet = { balance: COINS.startingBalance, day: "", play: 0, beat: 0 };
    this.sql.exec(
      `INSERT OR IGNORE INTO wallets (uuid, balance, day, play, beat, updated) VALUES (?, ?, ?, ?, ?, ?)`,
      uuid, fresh.balance, fresh.day, fresh.play, fresh.beat, Date.now(),
    );
    return fresh;
  }

  private saveWallet(uuid: string, w: Wallet): void {
    this.sql.exec(
      `INSERT INTO wallets (uuid, balance, day, play, beat, updated) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(uuid) DO UPDATE SET balance = excluded.balance, day = excluded.day, play = excluded.play, beat = excluded.beat, updated = excluded.updated`,
      uuid, w.balance, w.day, w.play, w.beat, Date.now(),
    );
  }

  /** The daily login bonus: once per UTC day, on the player's first request of that day. Returns the balance. */
  private creditLogin(uuid: string, w = this.wallet(uuid)): number {
    const today = utcDay(this.nowMs()); // one clock for every time decision, so a test can move it
    if (w.day === today) return w.balance;
    // Relative, and the day guard lives in the WHERE clause: a second request for the same day updates nothing.
    this.state.storage.transactionSync(() => {
      this.sql.exec(
        `UPDATE wallets SET balance = balance + ?, day = ?, play = 0, beat = 0, updated = ? WHERE uuid = ? AND COALESCE(day, '') != ?`,
        COINS.dailyLoginBonus, today, Date.now(), uuid, today,
      );
    });
    return this.wallet(uuid).balance;
  }

  private creditPlaytime(uuid: string, now: number, w: Wallet): void {
    if (COINS.playtimePerHeartbeat <= 0) return;
    if (w.play * COINS.playtimePerHeartbeat >= COINS.playtimeDailyCap) return;
    // A real minute of play, measured on the JS clock: a burst inside the gap earns nothing. Both guards are in the
    // WHERE clause as well, so a heartbeat that raced another one still credits once.
    if (w.beat > 0 && now - w.beat < COINS.playtimeMinGapMs) return;
    this.state.storage.transactionSync(() => {
      this.sql.exec(
        `UPDATE wallets SET balance = balance + ?, play = play + 1, beat = ?, updated = ? WHERE uuid = ? AND beat < ?`,
        COINS.playtimePerHeartbeat, now, Date.now(), uuid, now - COINS.playtimeMinGapMs,
      );
    });
  }


  // ---------------------------------------------------------------- social

  private authed(request: Request): string {
    const token = this.bearer(request);
    const s = this.session(token);
    if (!s) throw new HttpError(401, "Unknown or expired session - re-authenticate");
    this.touch(token as string, s);
    return s.uuid;
  }

  // ---------------------------------------------------------------- notes (port of NotesService.java)

  /** NOTES_PLUS_ONLY: board, live drawing, pictures and picture reads need Velo+. Default ON; "0" opens them to all. */
  private notesPlusOnly(): boolean {
    const v = this.env.NOTES_PLUS_ONLY;
    if (v === undefined || v === null || v === "") return true;
    return !(v === "0" || v === "false" || v === "off");
  }

  /** When this player's Velo+ ends, in epoch ms (0 = never had it). */
  private plusUntilOf(uuid: string): number {
    const row = this.sql.exec(`SELECT plusUntil FROM wallets WHERE uuid = ?`, uuid).toArray()[0];
    return row ? Number(row.plusUntil) || 0 : 0;
  }

  private isPlus(uuid: string): boolean {
    return this.plusUntilOf(uuid) > this.nowMs();
  }

  private async notesRoute(request: Request, url: URL, path: string): Promise<Response> {
    const me = this.authed(request);
    const ok = json(200, { ok: true });
    const known = [
      "/v1/notes/list", "/v1/notes/all", "/v1/notes/save", "/v1/notes/check", "/v1/notes/board", "/v1/notes/live",
      "/v1/notes/image", "/v1/notes/image-data", "/v1/notes/seen", "/v1/notes/delete", "/v1/notes/leave", "/v1/notes/report",
    ];
    if (!known.includes(path)) throw new HttpError(404, "Not found");
    const get = path === "/v1/notes/list" || path === "/v1/notes/all" || path === "/v1/notes/image-data";
    // Nudge the sockets on the writes that change what a note list shows. /v1/notes/live (drawing) and /v1/notes/seen
    // are excluded on purpose: they fire many times a second and a nudge per stroke would cost more than the poll.
    if (!get && ["/v1/notes/save", "/v1/notes/delete", "/v1/notes/leave", "/v1/notes/report", "/v1/notes/image", "/v1/notes/check", "/v1/notes/board"].includes(path)) {
      this.notesChanged = true;
    }
    if (request.method !== (get ? "GET" : "POST")) throw new HttpError(405, "Method not allowed");
    const noStore = { "cache-control": "no-store" };
    if (get) {
      if (path === "/v1/notes/list") {
        // Upstream answers {notes, inbox, blocked}; the fork has no staff block list, so blocked is always false.
        return json(200, { notes: this.notes.list(me, url.searchParams.get("server")), inbox: this.notes.inbox(me), blocked: false }, noStore);
      }
      if (path === "/v1/notes/all") return json(200, { notes: this.notes.list(me, null), inbox: this.notes.inbox(me) }, noStore);
      return json(200, { png: this.notes.imageData(me, url.searchParams.get("id")) }, noStore);
    }
    const b = await this.body(request);
    switch (path) {
      case "/v1/notes/save":
        return json(200, this.notes.save(me, (b.note ?? null) as NoteInput | null));
      case "/v1/notes/check":
        return json(200, this.notes.check(me, b.id, b.check, b.done === true));
      case "/v1/notes/board":
        return json(200, this.notes.board(me, b.id, b.strokes, b.clear === true, b.sids));
      case "/v1/notes/live":
        this.notes.live(me, b.id, b.sid, (b.stroke ?? null) as Stroke | null);
        return ok;
      case "/v1/notes/image":
        return json(200, this.notes.image(me, b.id, b.png === undefined ? null : b.png));
      case "/v1/notes/seen":
        this.notes.seen(me, b.id);
        return ok;
      case "/v1/notes/delete":
        this.notes.delete(me, b.id);
        return ok;
      case "/v1/notes/leave":
        this.notes.leave(me, b.id);
        return ok;
      case "/v1/notes/report":
        this.notes.report(me, b.id, b.category, b.reason);
        return ok;
    }
    throw new HttpError(404, "Not found");
  }

  // ---------------------------------------------------------------- admin: Velo+ (plusUntil)

  /**
   * GET  /v1/admin/plus?uuid=&limit=   one player's state plus the newest audit rows
   * POST /v1/admin/plus                { uuid | uuids, mode: set|extend|revoke, until?|days?, reason }
   *
   * Rules, all deliberate:
   *  - set takes an exact end date and writes it as given, so a retried call cannot extend anything twice;
   *  - extend adds whole days to whichever is later, now or the current end (so extending an expired player starts
   *    from today, not from the stale date). It is the one mode a retry does twice; the audit rows show it;
   *  - a `set` date in the past is refused (400) instead of being treated as a revoke, so a wrong date never silently
   *    takes Velo+ away: revoke is its own mode;
   *  - the end date is capped at ten years from now, so a typo like 2202 is not accepted;
   *  - plusUntil is the only column written: balance, day, play and beat stay exactly as they were;
   *  - every target must already have a wallet row (404 otherwise), so a mistyped uuid cannot create a phantom row;
   *  - a bulk call validates every uuid and date first and then writes in one transaction, so it is all-or-nothing.
   */
  private async adminPlus(request: Request, url: URL): Promise<Response> {
    this.adminGuard(request);
    if (request.method === "GET") {
      const uuid = normalizeUuid(url.searchParams.get("uuid"));
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? "50") || 50));
      const audit = this.sql.exec(
        `SELECT id, ts, action, uuid, before, after, reason, by FROM plus_audit ${uuid ? "WHERE uuid = ?" : ""} ORDER BY id DESC LIMIT ?`,
        ...(uuid ? [uuid, limit] : [limit]),
      ).toArray();
      const out: Record<string, unknown> = { audit };
      if (uuid) out.player = { uuid, username: this.nameOf(uuid), plusUntil: this.plusUntilOf(uuid), plus: this.isPlus(uuid) };
      return json(200, out, { "cache-control": "no-store" });
    }
    if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
    return this.adminPlusWrite(request);
  }

  private async adminPlusWrite(request: Request): Promise<Response> {
    this.dropPlusCache();
    const now = this.nowMs();
    const cap = now + 3650 * 86_400_000;
    const b = await this.body(request);
    const mode = String(b.mode ?? "");
    if (!["set", "extend", "revoke"].includes(mode)) throw new HttpError(400, "mode must be set, extend or revoke");
    const reason = typeof b.reason === "string" ? b.reason.trim().slice(0, 200) : "";
    if (!reason) throw new HttpError(400, "A reason is required");
    const raw = Array.isArray(b.uuids) ? b.uuids : b.uuid !== undefined ? [b.uuid] : [];
    const targets: string[] = [];
    for (const value of raw) {
      const uuid = normalizeUuid(value);
      if (!uuid) throw new HttpError(400, "a valid player uuid is required");
      if (!targets.includes(uuid)) targets.push(uuid);
    }
    if (!targets.length) throw new HttpError(400, "a valid player uuid is required");
    if (targets.length > 500) throw new HttpError(400, "at most 500 players per call");

    // Work out every new end date first: nothing is written unless every target is valid.
    let until = 0;
    let days = 0;
    if (mode === "set") {
      const rawUntil = b.until;
      const parsed = typeof rawUntil === "number" ? rawUntil : typeof rawUntil === "string" ? Date.parse(rawUntil) : NaN;
      if (!Number.isFinite(parsed)) throw new HttpError(400, "until must be a date (yyyy-mm-dd) or epoch milliseconds");
      if (parsed <= now) throw new HttpError(400, "that date is in the past - use mode revoke to take Velo+ away");
      if (parsed > cap) throw new HttpError(400, "that date is more than ten years away");
      until = Math.round(parsed);
    } else if (mode === "extend") {
      days = Number(b.days);
      if (!Number.isSafeInteger(days) || days < 1 || days > 3650) throw new HttpError(400, "days must be a whole number from 1 to 3650");
    }
    const rows: Array<{ uuid: string; before: number; after: number; fresh: boolean }> = [];
    for (const uuid of targets) {
      const row = this.sql.exec(`SELECT plusUntil FROM wallets WHERE uuid = ?`, uuid).toArray()[0];
      let before = row ? Number(row.plusUntil) || 0 : 0;
      let fresh = false;
      if (!row) {
        // A player we know (a Minecraft name, or an offline claim) but who has never opened the store has no wallet
        // row yet. Give them the row their own first store request would create, inside the same transaction, so the
        // admin page can hand Velo+ to a new player. An unknown uuid is still a 404 and still writes nothing.
        const known = this.sql.exec(
          `SELECT 1 AS x FROM mc_names WHERE uuid = ? UNION SELECT 1 AS x FROM offline_claims WHERE uuid = ? LIMIT 1`, uuid, uuid,
        ).toArray().length > 0;
        if (!known) throw new HttpError(404, `no wallet row for ${uuid}`);
        fresh = true;
        before = 0;
      }
      let after = 0;
      if (mode === "set") after = until;
      else if (mode === "extend") after = Math.max(now, before) + days * 86_400_000;
      if (after > cap) throw new HttpError(400, "that would end more than ten years away");
      rows.push({ uuid, before, after, fresh });
    }
    const action = mode === "revoke" ? "PLUS_REVOKE" : "PLUS_SET";
    this.state.storage.transactionSync(() => {
      for (const row of rows) {
        if (row.fresh) this.wallet(row.uuid);
        this.sql.exec(`UPDATE wallets SET plusUntil = ? WHERE uuid = ?`, row.after, row.uuid);
        this.sql.exec(
          `INSERT INTO plus_audit (ts, action, uuid, before, after, reason, by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          now, action, row.uuid, row.before, row.after, reason, "admin-token",
        );
        this.audit(action, "wallet", row.uuid, { plusUntil: row.before }, { plusUntil: row.after }, reason);
      }
    });
    return json(200, { ok: true, mode, action, reason, rows: rows.map(({ uuid, before, after }) => ({ uuid, before, after })) });
  }


  // ---------------------------------------------------------------- admin: the reads the admin page needs

  /** One player's wallet row and everything they own, with what they actually paid for it. */
  private adminWalletDetail(request: Request, raw: string): Response {
    this.adminGuard(request);
    const uuid = normalizeUuid(decodeURIComponent(raw));
    if (!uuid) throw new HttpError(400, "a valid player uuid is required");
    const row = this.sql.exec(`SELECT balance, day, play, beat, updated, plusUntil FROM wallets WHERE uuid = ?`, uuid).toArray()[0];
    if (!row) throw new HttpError(404, `no wallet row for ${uuid}`);
    const owned = this.sql.exec(
      `SELECT item, at, paid_price, discount_id, bundle_id, purchased_at FROM wallet_items WHERE uuid = ? ORDER BY purchased_at DESC, item`,
      uuid,
    ).toArray().map((r) => ({
      item: String(r.item), at: Number(r.at), paid_price: Number(r.paid_price) || 0,
      discount_id: r.discount_id === null ? null : String(r.discount_id),
      bundle_id: r.bundle_id === null ? null : String(r.bundle_id),
      purchased_at: Number(r.purchased_at) || 0,
    }));
    const plusUntil = Number(row.plusUntil) || 0;
    return json(200, {
      uuid, username: this.nameOf(uuid), balance: Number(row.balance), day: String(row.day), play: Number(row.play),
      beat: Number(row.beat), updated: Number(row.updated), plusUntil, plus: plusUntil > this.nowMs(), owned,
    }, { "cache-control": "no-store" });
  }

  /**
   * The purchase ledger, newest first. Filters: uuid, item, from/to (epoch ms on purchased_at). Paging is by
   * purchased_at: pass the previous answer's nextCursor as `before`. Nothing here can change a row.
   */
  private adminPurchases(request: Request, url: URL): Response {
    this.adminGuard(request);
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? "100") || 100));
    const args: unknown[] = [];
    let where = "WHERE 1=1";
    const uuid = url.searchParams.get("uuid");
    if (uuid) {
      const clean = normalizeUuid(uuid);
      if (!clean) throw new HttpError(400, "uuid must be a player uuid");
      where += " AND uuid = ?";
      args.push(clean);
    }
    const item = url.searchParams.get("item");
    if (item) {
      where += " AND item = ?";
      args.push(item);
    }
    const from = Number(url.searchParams.get("from") ?? "");
    if (Number.isFinite(from) && from > 0) {
      where += " AND purchased_at >= ?";
      args.push(from);
    }
    const to = Number(url.searchParams.get("to") ?? "");
    if (Number.isFinite(to) && to > 0) {
      where += " AND purchased_at < ?";
      args.push(to);
    }
    const before = Number(url.searchParams.get("before") ?? "");
    if (Number.isFinite(before) && before > 0) {
      where += " AND purchased_at < ?";
      args.push(before);
    }
    const rows = this.sql.exec(
      `SELECT uuid, item, at, paid_price, discount_id, bundle_id, purchased_at FROM wallet_items ${where} ORDER BY purchased_at DESC, uuid, item LIMIT ?`,
      ...args, limit,
    ).toArray().map((r) => ({
      uuid: String(r.uuid), item: String(r.item), at: Number(r.at), paid_price: Number(r.paid_price) || 0,
      discount_id: r.discount_id === null ? null : String(r.discount_id),
      bundle_id: r.bundle_id === null ? null : String(r.bundle_id),
      purchased_at: Number(r.purchased_at) || 0,
    }));
    const nextCursor = rows.length === limit ? rows[rows.length - 1].purchased_at : null;
    return json(200, { rows, nextCursor, limit }, { "cache-control": "no-store" });
  }

  /** The admin audit log, newest first. Filters: action, uuid, target; page with `before=<id>`. */
  private adminAudit(request: Request, url: URL): Response {
    this.adminGuard(request);
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? "100") || 100));
    const args: unknown[] = [];
    let where = "WHERE 1=1";
    for (const [key, column] of [["action", "action"], ["uuid", "uuid"], ["target", "target"]] as const) {
      const value = url.searchParams.get(key);
      if (value) {
        where += ` AND ${column} = ?`;
        args.push(key === "uuid" ? normalizeUuid(value) ?? "" : value);
      }
    }
    const before = Number(url.searchParams.get("before") ?? "");
    if (Number.isFinite(before) && before > 0) {
      where += " AND id < ?";
      args.push(before);
    }
    const parse = (v: unknown): unknown => {
      if (v === null || v === undefined) return null;
      try {
        return JSON.parse(String(v));
      } catch {
        return String(v);
      }
    };
    const rows = this.sql.exec(
      `SELECT id, ts, action, target, uuid, before, after, reason, by FROM admin_audit ${where} ORDER BY id DESC LIMIT ?`,
      ...args, limit,
    ).toArray().map((r) => ({
      id: Number(r.id), ts: Number(r.ts), action: String(r.action),
      target: r.target === null ? null : String(r.target), uuid: r.uuid === null ? null : String(r.uuid),
      before: parse(r.before), after: parse(r.after), reason: r.reason === null ? null : String(r.reason), by: String(r.by),
    }));
    const nextCursor = rows.length === limit ? rows[rows.length - 1].id : null;
    return json(200, { rows, nextCursor, limit }, { "cache-control": "no-store" });
  }

  /** Every discount, newest end first. `active=1` / `active=0` narrows it; without it both come back. */
  private adminDiscountList(request: Request, url: URL): Response {
    this.adminGuard(request);
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? "100") || 100));
    const active = url.searchParams.get("active");
    const args: unknown[] = [];
    let where = "WHERE 1=1";
    if (active === "1" || active === "0") {
      where += " AND active = ?";
      args.push(active === "1" ? 1 : 0);
    }
    const rows = this.sql.exec(
      `SELECT id, kind, item, category, percent, flat, starts, ends, label, active FROM discounts ${where} ORDER BY ends DESC, id LIMIT ?`,
      ...args, limit,
    ).toArray().map((r) => ({
      id: String(r.id), kind: String(r.kind), item: r.item === null ? null : String(r.item),
      category: r.category === null ? null : String(r.category),
      percent: r.percent === null ? null : Number(r.percent), flat: r.flat === null ? null : Number(r.flat),
      starts: Number(r.starts), ends: Number(r.ends), label: String(r.label), active: Number(r.active) === 1,
      running: Number(r.active) === 1 && Number(r.starts) <= this.nowMs() && Number(r.ends) > this.nowMs(),
    }));
    return json(200, { rows, limit }, { "cache-control": "no-store" });
  }

  /** Every bundle, with its items. `active=1` / `active=0` narrows it. */
  private adminBundleList(request: Request, url: URL): Response {
    this.adminGuard(request);
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? "100") || 100));
    const active = url.searchParams.get("active");
    const args: unknown[] = [];
    let where = "WHERE 1=1";
    if (active === "1" || active === "0") {
      where += " AND active = ?";
      args.push(active === "1" ? 1 : 0);
    }
    const rows = this.sql.exec(`SELECT id, name, items, price, active FROM bundles ${where} ORDER BY id LIMIT ?`, ...args, limit).toArray()
      .map((r) => {
        let items: string[] = [];
        try {
          const parsed = JSON.parse(String(r.items));
          if (Array.isArray(parsed)) items = parsed.map(String);
        } catch {
          // a row we cannot read is shown with no items rather than breaking the list
        }
        return { id: String(r.id), name: String(r.name), items, price: Number(r.price), active: Number(r.active) === 1 };
      });
    return json(200, { rows, limit }, { "cache-control": "no-store" });
  }

  /**
   * Clears an offline account's name claim, so the owner can claim that name again with a new secret (a lost
   * offline-identity.key otherwise locks them out of their own name for good). Admin-token only, audited, and it
   * names the account: whoever claims that name next gets it, so it is for a verified owner request, not for tidying.
   */
  private async adminResetClaim(request: Request): Promise<Response> {
    this.adminGuard(request);
    const body = await this.body(request);
    const uuid = normalizeUuid(body.uuid);
    if (!uuid) throw new HttpError(400, "a valid player uuid is required");
    const row = this.sql.exec(`SELECT lname FROM offline_claims WHERE uuid = ?`, uuid).toArray()[0];
    if (!row) throw new HttpError(404, `no offline claim for ${uuid}`);
    const reason = adminReason(body);
    this.state.storage.transactionSync(() => {
      this.sql.exec(`DELETE FROM offline_claims WHERE uuid = ?`, uuid);
      this.audit("RESET_CLAIM", String(row.lname), uuid, { claimed: true }, { claimed: false }, reason);
    });
    return json(200, { ok: true, uuid, name: String(row.lname), reset: true });
  }

  private async socialRoute(request: Request, url: URL, path: string): Promise<Response> {
    const me = this.authed(request);
    const ok = json(200, { ok: true });
    const get = path === "/v1/social/state" || path === "/v1/social/poll" || path === "/v1/social/messages";
    if (request.method !== (get ? "GET" : "POST")) throw new HttpError(405, "Method not allowed");
    const needUuid = (v: unknown): string => {
      const n = normalizeUuid(v);
      if (!n) throw new SocialError(400, "A valid player uuid is required");
      return n;
    };
    if (get) {
      if (path === "/v1/social/state") return json(200, this.social.state(me));
      if (path === "/v1/social/poll") return json(200, this.social.poll(me, Number(url.searchParams.get("since") ?? "0") || 0, this.parties.inParty(me) ? PARTY_POLL_AFTER_MS : POLL_AFTER_MS), { "cache-control": "no-store" });
      const withU = normalizeUuid(url.searchParams.get("with"));
      if (!withU) throw new HttpError(400, "with is required");
      return json(200, this.social.messages(me, withU, Number(url.searchParams.get("before") ?? "0") || 0));
    }
    const b = await this.body(request);
    switch (path) {
      case "/v1/social/request": {
        const ref = await this.social.sendRequest(me, b.target);
        return json(200, { ok: true, uuid: ref.uuid, username: ref.username });
      }
      case "/v1/social/respond":
        this.social.respond(me, needUuid(b.uuid), b.accept === true);
        return ok;
      case "/v1/social/cancel":
        this.social.cancelRequest(me, needUuid(b.uuid));
        return ok;
      case "/v1/social/unfriend":
        this.social.unfriend(me, needUuid(b.uuid));
        return ok;
      case "/v1/social/block":
        await this.social.block(me, b.target);
        return ok;
      case "/v1/social/unblock":
        this.social.unblock(me, needUuid(b.uuid));
        return ok;
      case "/v1/social/status":
        this.social.setInvisible(me, b.invisible === true);
        return ok;
      case "/v1/social/presence":
        this.social.setPresence(me, b.kind, b.detail);
        return ok;
      case "/v1/social/message":
        return json(200, this.social.sendMessage(me, needUuid(b.to), b.text));
      case "/v1/social/read":
        this.social.markRead(me, needUuid(b.uuid));
        return ok;
      case "/v1/social/share-waypoint": {
        if (!Array.isArray(b.to) || b.to.length === 0) throw new HttpError(400, "Pick at least one friend");
        this.social.shareWaypoint(me, b.to.map(needUuid), b.waypoint as Record<string, unknown> | undefined);
        return ok;
      }
    }
    throw new HttpError(404, "Not found");
  }

  private async partyRoute(request: Request, url: URL, path: string): Promise<Response> {
    const me = this.authed(request);
    const ok = json(200, { ok: true });
    const get = path === "/v1/party/state" || path === "/v1/party/positions" || path === "/v1/party/storage-shares";
    if (request.method !== (get ? "GET" : "POST")) throw new HttpError(405, "Method not allowed");
    const needUuid = (v: unknown): string => {
      const n = normalizeUuid(v);
      if (!n) throw new SocialError(400, "A valid player uuid is required");
      return n;
    };
    if (get) {
      if (path === "/v1/party/state") return json(200, this.parties.state(me));
      if (path === "/v1/party/positions") return json(200, this.parties.positions(me));
      return json(200, this.parties.storage(me, Number(url.searchParams.get("since") ?? "0") || 0));
    }
    const b = await this.body(request);
    const payload = (b.payload && typeof b.payload === "object" ? b.payload : null) as Record<string, unknown> | null;
    switch (path) {
      case "/v1/party/create":
        return json(200, this.parties.create(me));
      case "/v1/party/invite": {
        const ref = await this.social.resolve(b.target);
        return json(200, this.parties.invite(me, ref.uuid));
      }
      case "/v1/party/respond":
        this.parties.respond(me, b.party, b.accept === true);
        return json(200, this.parties.state(me));
      case "/v1/party/leave":
        this.parties.leave(me);
        return ok;
      case "/v1/party/kick":
        this.parties.kick(me, needUuid(b.uuid));
        return ok;
      case "/v1/party/transfer":
        this.parties.transfer(me, needUuid(b.uuid));
        return ok;
      case "/v1/party/sync":
        this.parties.setSync(me, (b.sync && typeof b.sync === "object" ? b.sync : null) as Record<string, unknown> | null);
        return ok;
      case "/v1/party/launch":
        this.parties.launch(me, b.server, b.mcVersion);
        return ok;
      case "/v1/party/voice":
        this.parties.setVoice(me, b.name, b.password);
        return ok;
      case "/v1/party/follow":
        this.parties.follow(me, b.server, b.serverName);
        return ok;
      case "/v1/party/chat":
        return json(200, this.parties.chat(me, b.text));
      case "/v1/party/ping":
        this.parties.share(me, "ping", payload);
        return ok;
      case "/v1/party/position":
        this.parties.setPosition(me, payload);
        return ok;
      case "/v1/party/storage-share":
        this.parties.setStorage(me, b.server, b.world, b.data);
        return ok;
      case "/v1/party/emote": {
        const id = payload?.name;
        if (typeof id !== "string" || !/^[a-z0-9_]{1,40}$/.test(id)) throw new HttpError(403, "You don't own that emote");
        this.parties.share(me, "emote", payload);
        return ok;
      }
      case "/v1/party/waypoint":
        this.parties.share(me, "waypoint", payload);
        return ok;
    }
    throw new HttpError(404, "Not found");
  }

  private async body(request: Request): Promise<Record<string, unknown>> {
    try {
      const v = await request.json();
      return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    } catch {
      throw new HttpError(400, "Bad request");
    }
  }

  /**
   * Per-ip limiter, one bucket per action. Sign-in keeps the 40/min default; the public read routes pass their own cap.
   * The coin suite claims a fresh offline account per test from one ip, so the dev-only seam turns the limiter off
   * unless the caller asks for it to stay on (a limiter test needs it enforced). Production never sets TEST_HOOKS.
   */
  private limited(request: Request, action: string, max = 40, message = "Too many sign-in attempts - try again in a minute", enforceInTests = false): void {
    if (!enforceInTests && this.env.TEST_HOOKS === "1") return;
    const ip = request.headers.get("x-client-ip") ?? "?";
    const key = action + "|" + ip;
    const now = Date.now();
    const hits = (this.rate.get(key) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= max) throw new HttpError(429, message);
    hits.push(now);
    this.rate.set(key, hits);
  }

  private sweep(): void {
    // Sweeping writes: it deletes expired sessions, refreshes presence and rolls the rate-limit and party books. A
    // write the database refuses used to throw out of here on the way into EVERY route, which turned a spent read
    // meter into a 503 on offline-claim and heartbeat even though both paths live in memory. The sweep is housekeeping:
    // skip it while the database refuses and pick it up again on the next request once it answers.
    try {
      this.sweepInner();
    } catch (e) {
      if (!/rows read|Exceeded allowed/i.test(String((e as Error)?.message ?? e))) throw e;
      this.markDegraded("database refused the sweep");
    }
  }

  private sweepInner(): void {
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.seenDay) {
      this.seenDay = day;
      this.seenToday.clear();
    }
    const gone = new Set<string>();
    for (const [token, s] of this.sessions) {
      if (s.expires < now) {
        this.sessions.delete(token);
        if (s.kind === "game") this.onlineDirty = true;
        gone.add(s.uuid);
        if (!this.degraded) {
          try { this.sql.exec(`DELETE FROM sessions WHERE token = ?`, token); }
          catch (error) { if (!quotaRefused(error)) throw error; }
        }
      }
    }
    if (!this.degraded) {
      for (const u of gone) {
        try { this.social?.refreshPresence(u); } catch (error) { if (!quotaRefused(error)) throw error; }
      }
    }
    if (now - this.lastLimitSweep > 600_000) {
      this.lastLimitSweep = now;
      this.social?.sweepLimits();
      this.parties?.sweep();
    }
    for (const [id, c] of this.challenges) if (c.expires < now) this.challenges.delete(id);
    if (this.rate.size > 2000) this.rate.clear();
  }

  // ---------------------------------------------------------------- sessions

  private async challenge(request: Request): Promise<Response> {
    this.limited(request, "challenge");
    const b = await this.body(request);
    const uuid = normalizeUuid(b.uuid);
    const username = validUsername(b.username);
    if (!uuid || !username) throw new HttpError(400, "uuid and username are required");
    const kind: Kind = b.kind === "launcher" ? "launcher" : "game";
    const serverId = randomHex(16);
    this.challenges.set(serverId, { uuid, username, kind, expires: Date.now() + CHALLENGE_TTL_MS, offline: false });
    return json(200, { serverId });
  }

  private async verify(request: Request): Promise<Response> {
    this.limited(request, "verify");
    const b = await this.body(request);
    const uuid = normalizeUuid(b.uuid);
    const serverId = typeof b.serverId === "string" ? b.serverId : "";
    if (!uuid || !serverId) throw new HttpError(400, "uuid and serverId are required");
    const ch = this.challenges.get(serverId);
    this.challenges.delete(serverId);
    if (!ch || ch.uuid !== uuid || ch.expires < Date.now()) throw new HttpError(400, "Unknown or expired challenge - request a new one");
    const res = await fetch(
      `https://sessionserver.mojang.com/session/minecraft/hasJoined?username=${encodeURIComponent(ch.username)}&serverId=${encodeURIComponent(serverId)}`,
    );
    let verified: string | null = null;
    if (res.status === 200) {
      const data = (await res.json()) as { id?: string };
      verified = normalizeUuid(data.id);
    }
    if (!verified || verified !== uuid) throw new HttpError(401, "Mojang could not verify this session - did the client actually join with this serverId?");
    // A real Microsoft account owns its name: it reserves it and ends any offline claim of the same name.
    const lname = ch.username.toLowerCase();
    this.sql.exec(`INSERT OR REPLACE INTO mc_names (lname, uuid) VALUES (?, ?)`, lname, uuid);
    this.sql.exec(`DELETE FROM offline_claims WHERE lname = ?`, lname);
    return json(200, this.openSession(uuid, ch.username, ch.kind));
  }

  /**
   * Offline accounts have no Mojang proof. Name claims are OPEN (owner decision 2026-11-29, confirmed again on
   * 2026-12-14 when he was asked to enforce the secret and said no): any device may use any offline name - the
   * first-come secret check was removed and real email/password auth will replace this. The first claim row is still
   * recorded for that future account system. Microsoft names stay reserved. Do not "fix" this by comparing
   * offline_claims.secret_hash or by adding a recovery-code flow: both were offered and both were declined.
   */
  private async offlineClaim(request: Request): Promise<Response> {
    this.limited(request, "claim");
    const b = await this.body(request);
    const uuid = normalizeUuid(b.uuid);
    const username = validUsername(b.username);
    const secret = typeof b.secret === "string" ? b.secret : "";
    if (!uuid || !username || secret.length < 16 || secret.length > 128) throw new HttpError(400, "uuid, username and secret are required");
    if ((await offlineUuid(username)) !== uuid) throw new HttpError(400, "That is not the offline UUID of this name");
    const lname = username.toLowerCase();
    const mc = this.sql.exec(`SELECT uuid FROM mc_names WHERE lname = ?`, lname).toArray()[0];
    if (mc) throw new HttpError(409, "That name belongs to a Microsoft account - pick another offline name");
    const secretHash = await sha256Hex(new TextEncoder().encode(secret));
    try {
      const existing = this.sql.exec(`SELECT secret_hash FROM offline_claims WHERE lname = ?`, lname).toArray()[0];
      if (!existing) {
        this.sql.exec(`INSERT INTO offline_claims (lname, uuid, secret_hash) VALUES (?, ?, ?)`, lname, uuid, secretHash);
      }
    } catch (error) {
      // Do not report a successful claim when the name checks/claim cannot be finished.
      if (!quotaRefused(error)) throw error;
      throw new DatabaseUnavailable();
    }
    // A wallet belongs to the account (the uuid), never to the name and never to the secret - but the offline uuid is
    // derived from the name alone, so a stranger who claims this name gets a session for the same uuid, and with it the
    // wallet, the DMs and the notes. That is the owner's open-claim decision (2026-11-29), not a safety property. A
    // proper sign-up flow will replace offline names later.
    const kind: Kind = b.kind === "launcher" ? "launcher" : "game";
    return json(200, this.openSession(uuid, username, kind));
  }

  private openSession(uuid: string, username: string, kind: Kind) {
    const token = randomHex(24);
    for (const [t, old] of this.sessions) if (old.uuid === uuid && old.kind === kind) this.endSession(t);
    const s: Session = {
      uuid, username, kind, capeId: null, wingsId: null, auraId: null, nameStyle: null, shield: null,
      emote: null, wear: null, pet: null, petAct: null, og: false, expires: Date.now() + SESSION_TTL_MS,
      ...(kind === "game" ? { gameSocketId: `game:${randomHex(12)}` } : {}),
    };
    this.sessions.set(token, s);
    if (kind === "game") this.onlineDirty = true;
    this.persist(token, s);
    this.seenToday.add(uuid);
    if (!this.degraded) {
      try { this.social?.onAuthenticated(uuid, username); } catch (error) { if (!quotaRefused(error)) throw error; }
    }
    return { sessionToken: token, heartbeatIntervalSeconds: HEARTBEAT_INTERVAL_S, sessionTtlSeconds: SESSION_TTL_MS / 1000, realtime: true, staffRoute: false };
  }

  private lastPersist = new Map<string, number>();

  /** Extends a live session; the new expiry is persisted at most every SESSION_PERSIST_EVERY_MS. */
  private touch(token: string, s: Session, force = false): void {
    const now = Date.now();
    s.expires = now + SESSION_TTL_MS;
    if (force || now - (this.lastPersist.get(token) ?? 0) >= SESSION_PERSIST_EVERY_MS) {
      this.persist(token, s);
    }
  }

  private persist(token: string, s: Session, stampHeartbeat = true): void {
    try {
      this.sql.exec(`INSERT OR REPLACE INTO sessions (token, data) VALUES (?, ?)`, token, JSON.stringify(s));
      if (stampHeartbeat) this.lastPersist.set(token, Date.now());
    } catch (error) {
      // The session still lives in memory; keep it until quota is restored.
      if (!quotaRefused(error)) throw error;
    }
  }

  private endSession(token: string): void {
    const s = this.sessions.get(token);
    if (this.sessions.delete(token)) {
      if (s?.kind === "game") this.onlineDirty = true;
      if (s) this.social?.refreshPresence(s.uuid);
      this.sql.exec(`DELETE FROM sessions WHERE token = ?`, token);
    }
  }

  hasLive(uuid: string, kind: Kind): boolean {
    const now = Date.now();
    for (const s of this.sessions.values()) if (s.uuid === uuid && s.kind === kind && s.expires >= now) return true;
    return false;
  }

  private endGameSessions(launcherToken: string): void {
    const l = this.sessions.get(launcherToken);
    if (!l) return;
    for (const [t, s] of this.sessions) if (s.uuid === l.uuid && s.kind === "game") this.endSession(t);
  }

  private session(token: string | null | undefined): Session | null {
    if (!token) return null;
    const s = this.sessions.get(token);
    return s && s.expires >= Date.now() ? s : null;
  }

  private bearer(request: Request): string | null {
    const h = request.headers.get("authorization") ?? "";
    return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : null;
  }

  // ---------------------------------------------------------------- heartbeat + online feed

  private async heartbeat(request: Request): Promise<Response> {
    const b = await this.body(request);
    const token = typeof b.sessionToken === "string" ? b.sessionToken : "";
    if (!token) throw new HttpError(400, "sessionToken is required");
    const s = this.session(token);
    if (!s) throw new HttpError(401, "Unknown or expired session - re-authenticate");
    // A heartbeat proves the client is alive again. Save a restored session and changed cosmetics only once.
    const reopened = !!s.closedAt;
    if (reopened) {
      s.closedAt = 0;
      if (s.kind === "game") this.onlineDirty = true;
    }
    this.seenToday.add(s.uuid);
    // Coins: the day's first request pays the login bonus, and a game heartbeat is a minute of play. Both are writes,
    // and a write the database refuses must not stop a player from being present: presence is in memory.
    try {
      const now = this.nowMs();
      const today = utcDay(now);
      const wallet = this.wallet(s.uuid);
      const needsDailyCredit = wallet.day !== today;
      const balance = needsDailyCredit ? this.creditLogin(s.uuid, wallet) : wallet.balance;
      if (s.kind === "game") {
        this.creditPlaytime(s.uuid, now, needsDailyCredit ? { balance, day: today, play: 0, beat: 0 } : wallet);
      }
    } catch (error) {
      if (!quotaRefused(error)) throw error;
    }
    let capeId = cleanId(b.capeId, 80);
    if (capeId && capeId.startsWith(CUSTOM_PREFIX)) {
      const mine = this.capeOf.get(s.uuid);
      if (!mine || capeId !== CUSTOM_PREFIX + mine) capeId = null;
    }
    const before = JSON.stringify([s.capeId, s.wingsId, s.auraId, s.nameStyle, s.emote, s.wear, s.pet, s.petAct, s.shield]);
    s.capeId = capeId;
    if (s.kind === "game") {
      s.wingsId = cleanId(b.wingsId);
      s.auraId = cleanId(b.auraId);
      s.nameStyle = cleanNameStyle(b.nameStyle);
      const emote = cleanId(b.emote);
      if (emote !== s.emote) s.emoteAt = emote ? Date.now() : 0;
      s.emote = emote;
      s.wear = typeof b.wear === "string" && b.wear.length <= 400 && /^[a-z0-9_:,-]*$/.test(b.wear) ? b.wear || null : null;
      s.pet = typeof b.pet === "string" && /^[a-z0-9_]{1,40}$/.test(b.pet) ? b.pet : null;
      s.petAct = typeof b.petAct === "string" && /^[01];(trick|cheer|none);[0-9]{1,5}$/.test(b.petAct) ? b.petAct : null;
      // The shield skin is a client-side heartbeat extra (dev/shields/ShieldCosmetics.java), so it arrives as a plain
      // id and has to be carried here like the other looks: the fork used to drop it, which is why a shield worn in
      // the Locker never appeared on anyone else's screen.
      s.shield = typeof b.shield === "string" && /^[a-z0-9_-]{1,40}$/.test(b.shield) ? b.shield : null;
      s.og = false;
    }
    const after = JSON.stringify([s.capeId, s.wingsId, s.auraId, s.nameStyle, s.emote, s.wear, s.pet, s.petAct, s.shield]);
    this.touch(token, s, reopened || before !== after);
    if (before !== after) {
      if (s.kind === "game") this.onlineDirty = true;
      // recordLook writes the last-looks table; presence and the equipped looks are already in memory.
      if (s.kind === "game") { try { this.recordLook(s); } catch (error) { if (!quotaRefused(error)) throw error; } }
    }
    return json(200, { ok: true, onlineCount: this.liveGameSessions().size, capeId: s.capeId, ogEligible: false });
  }

  private recordLook(s: Session): void {
    const look = { capeId: s.capeId, wingsId: s.wingsId, auraId: s.auraId, wear: s.wear, pet: s.pet, shield: s.shield ?? null };
    const prior = this.lastLooks.get(s.uuid);
    if (prior) {
      if (prior.capeId === look.capeId && prior.wingsId === look.wingsId && prior.auraId === look.auraId &&
          prior.wear === look.wear && prior.pet === look.pet && (prior.shield ?? null) === look.shield) return;
    } else if (this.storageReady && !(look.capeId || look.wingsId || look.auraId || look.wear || look.pet || look.shield)) {
      return;
    }
    // Keep an explicit empty lookup while storage is unavailable so recovery cannot resurrect an older look.
    this.lastLooks.set(s.uuid, look);
    this.pendingLooks.add(s.uuid);
    this.saveLook(s.uuid);
  }

  private saveLook(uuid: string): void {
    const look = this.lastLooks.get(uuid);
    if (look && (look.capeId || look.wingsId || look.auraId || look.wear || look.pet || look.shield)) {
      this.sql.exec(`INSERT OR REPLACE INTO last_looks (uuid, data) VALUES (?, ?)`, uuid, JSON.stringify(look));
    } else {
      this.sql.exec(`DELETE FROM last_looks WHERE uuid = ?`, uuid);
      this.lastLooks.delete(uuid);
    }
    this.pendingLooks.delete(uuid);
  }

  /**
   * Who has Velo+ among the players actually online. This used to be `SELECT uuid FROM wallets WHERE plusUntil > ?`
   * on every poll, which scans every wallet row in the object - the single biggest rows-read cost of a polling
   * client, and what took the free tier down twice. Now it asks only about the online uuids (primary-key lookups, so
   * rows read scales with players online, not with the whole player base) and caches the answer for a second so a
   * burst of polls shares one read.
   */
  private plusFor(uuids: string[], now: number): Set<string> {
    if (this.plusCache && now - this.plusCache.at < 1000) return this.plusCache.set;
    const set = new Set<string>();
    for (let i = 0; i < uuids.length; i += 90) {
      const chunk = uuids.slice(i, i + 90);
      if (!chunk.length) continue;
      const marks = chunk.map(() => "?").join(",");
      this.plusLookupQueries++;
      const cursor = this.sql.exec(`SELECT uuid FROM wallets WHERE plusUntil > ? AND uuid IN (${marks})`, now, ...chunk);
      const rows = cursor.toArray();
      this.plusLookupRows += cursor.rowsRead ?? 0;
      for (const r of rows) set.add(String(r.uuid));
    }
    this.plusCache = { at: now, set };
    return set;
  }

  /** Any write to a wallet's Velo+ has to drop the cached set, or a grant would be invisible for up to a second. */
  private dropPlusCache(): void {
    this.plusCache = null;
    this.onlineDirty = true;
  }

  private liveGameSessions(now = Date.now()): Map<string, Session> {
    const online = new Map<string, Session>();
    for (const s of this.sessions.values()) {
      if (s.kind === "game" && s.expires >= now && !s.closedAt) online.set(s.uuid, s);
    }
    return online;
  }

  private buildOnline(now: number): OnlineUser[] {
    const online = this.liveGameSessions(now);
    // Cosmetic state is available in memory even while SQLite is refusing reads.
    let plusSet = this.plusCache?.set ?? new Set<string>();
    if (!this.degraded) {
      try { plusSet = this.plusFor([...online.keys()], this.nowMs()); }
      catch (error) { if (!quotaRefused(error)) throw error; }
    }
    const out = new Map<string, OnlineUser>();
    for (const s of online.values()) {
      out.set(s.uuid, {
        uuid: s.uuid, username: s.username, capeId: s.capeId, wingsId: s.wingsId, auraId: s.auraId, plus: plusSet.has(s.uuid),
        nameStyle: s.nameStyle, emote: s.emote && now - (s.emoteAt ?? 0) < EMOTE_TTL_MS ? s.emote : null,
        emoteAtMillis: s.emote && now - (s.emoteAt ?? 0) < EMOTE_TTL_MS ? s.emoteAt : undefined, wear: s.wear, pet: s.pet, og: false, petAct: s.petAct,
        shield: s.shield ?? null,
        ...(s.uuid[12] === "3" && this.storageReady ? { skin: this.skinOf.get(s.uuid) ?? null } : {}),
      });
    }
    return [...out.values()];
  }

  private refreshOnline(now: number): void {
    this.onlineDirty = false;
    const next = new Map(this.buildOnline(now).map((u) => [u.uuid, u]));
    const v = this.version + 1;
    let dirty = false;
    for (const [id, u] of next) {
      if (JSON.stringify(u) !== JSON.stringify(this.current.get(id))) {
        this.changedAt.set(id, v);
        this.removedAt.delete(id);
        dirty = true;
      }
    }
    for (const id of this.current.keys()) {
      if (!next.has(id)) {
        this.changedAt.delete(id);
        this.removedAt.set(id, { v, t: now });
        dirty = true;
      }
    }
    for (const [id, r] of this.removedAt) {
      if (now - r.t <= 600_000) continue;
      this.removedAt.delete(id);
      this.oldest = Math.max(this.oldest, r.v);
    }
    if (dirty) {
      this.version = v;
      this.current = next;
    }
  }

  private onlineAnswer(since: number, now = Date.now(), refresh = true) {
    if (refresh) this.refreshOnline(now);
    if (since < this.oldest || since > this.version) {
      return { users: [...this.current.values()], version: this.version, serverTimeMillis: now };
    }
    const users: OnlineUser[] = [];
    if (since < this.version) {
      for (const [id, at] of this.changedAt) {
        if (at > since) {
          const u = this.current.get(id);
          if (u) users.push(u);
        }
      }
    }
    const removed: string[] = [];
    if (since < this.version) for (const [id, r] of this.removedAt) if (r.v > since) removed.push(id);
    return { users, removed, version: this.version, delta: true, serverTimeMillis: now };
  }

  private async cosmeticsOf(request: Request): Promise<Response> {
    // Public, and it walks up to 200 uuids: anonymous calls get their own per-ip bucket so a loop cannot sit on the
    // object. 240/min is far above what a signed-in client asking about the players around it needs, and a signed-in
    // client is not counted (one ip can be a whole household).
    if (this.bearer(request)) this.limited(request, "cosmetics-auth", 1_200, "Slow down - too many lookups", true);
    else this.limited(request, "cosmetics", 240, "Slow down - too many lookups", true);
    const b = await this.body(request);
    const includeOnline = b.includeOnline === true;
    const uuids = Array.isArray(b.uuids) ? (b.uuids as unknown[]).slice(0, 200) : [];
    const online = this.liveGameSessions();
    const users: unknown[] = [];
    for (const raw of uuids) {
      const uuid = normalizeUuid(raw);
      if (!uuid) continue;
      const now = online.get(uuid);
      if (now) {
        if (includeOnline && (now.capeId || now.wingsId || now.auraId || now.wear || now.pet || now.shield)) {
          users.push({ uuid, capeId: now.capeId, wingsId: now.wingsId, auraId: now.auraId, wear: now.wear, pet: now.pet, shield: now.shield ?? null });
        }
        continue;
      }
      const look = this.lastLooks.get(uuid);
      if (look && (look.capeId || look.wingsId || look.auraId || look.wear || look.pet || look.shield)) users.push({ uuid, ...look });
    }
    return json(200, { users });
  }

  // ---------------------------------------------------------------- bug reports
  // Players POST reports (sign-in optional, like upstream); only the owner reads them, with REPORTS_KEY.

  private async reportsRoute(request: Request, url: URL): Promise<Response> {
    if (request.method === "POST") {
      const s = this.session(this.bearer(request));
      const id = this.reports.submit(await this.body(request), s?.uuid ?? null, s?.username ?? null, request.headers.get("x-client-ip") ?? "");
      return json(200, { id });
    }
    await this.requireOwner(request, url);
    if (request.method === "GET") {
      const id = url.searchParams.get("id");
      if (id) {
        const one = this.reports.get(id);
        if (!one) throw new HttpError(404, "No such report");
        return json(200, one);
      }
      return json(200, { reports: this.reports.list(Number(url.searchParams.get("after") ?? "0") || 0), serverTimeMillis: Date.now() });
    }
    if (request.method === "DELETE") {
      const id = url.searchParams.get("id") ?? "";
      if (!id) throw new HttpError(400, "id is required");
      return json(200, { ok: this.reports.remove(id) });
    }
    throw new HttpError(405, "Method not allowed");
  }

  private async requireOwner(request: Request, url: URL): Promise<void> {
    const key = this.env.REPORTS_KEY;
    if (!key) throw new HttpError(404, "Not found"); // no key configured: the feature is off
    const given = request.headers.get("x-reports-key") ?? url.searchParams.get("key") ?? "";
    if (!given || !(await keyMatches(given, key))) throw new HttpError(401, "A valid reports key is required");
  }

  // ---------------------------------------------------------------- custom capes

  private async capeUpload(request: Request): Promise<Response> {
    const s = this.session(this.bearer(request));
    if (!s) throw new HttpError(401, "Unknown or expired session - re-authenticate");
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > MAX_CAPE_BYTES) throw new HttpError(413, "Cloak file too large (max 1.9 MB on this server)");
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < 33 || sig.some((v, i) => bytes[i] !== v)) throw new HttpError(400, "Only PNG cloaks are supported");
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const w = dv.getUint32(16);
    const h = dv.getUint32(20);
    const okShape = w % 64 === 0 && w >= 64 && w <= 2048 && h <= 1024 && (w === h * 2 || w === h);
    if (!okShape) throw new HttpError(400, "Cloak must be a 2:1 (or 1:1 cape+elytra) PNG up to 2048x1024, width a multiple of 64");
    const hash = await sha256Hex(bytes);
    const old = this.capeOf.get(s.uuid);
    // OR IGNORE: an identical blob is already stored (by this player or another) and its bytes are the same anyway.
    this.sql.exec(`INSERT OR IGNORE INTO capes (hash, uuid, bytes) VALUES (?, ?, ?)`, hash, s.uuid, bytes);
    this.sql.exec(`INSERT OR REPLACE INTO cape_owners (uuid, hash) VALUES (?, ?)`, s.uuid, hash);
    if (old && old !== hash) {
      this.sql.exec(`DELETE FROM cape_owners WHERE uuid = ? AND hash = ?`, s.uuid, old);
      this.deleteCapeIfUnused(old);
    }
    this.capeOf.set(s.uuid, hash);
    return json(200, { capeId: CUSTOM_PREFIX + hash });
  }

  private async capeRemove(request: Request): Promise<Response> {
    const s = this.session(this.bearer(request));
    if (!s) throw new HttpError(401, "Unknown or expired session - re-authenticate");
    const old = this.capeOf.get(s.uuid);
    if (!old) return json(200, { ok: false });
    this.sql.exec(`DELETE FROM cape_owners WHERE uuid = ?`, s.uuid);
    this.deleteCapeIfUnused(old);
    this.capeOf.delete(s.uuid);
    return json(200, { ok: true });
  }

  /** Drops a cape blob only when no player owns it any more. */
  private deleteCapeIfUnused(hash: string): void {
    const row = this.sql.exec(`SELECT count(*) AS n FROM cape_owners WHERE hash = ?`, hash).toArray()[0];
    if (!row || Number(row.n) === 0) this.sql.exec(`DELETE FROM capes WHERE hash = ?`, hash);
  }

  // ---------------------------------------------------------------- offline-account skins
  // An offline account has no Mojang skin, so other players' clients cannot get one from Mojang. The owner uploads
  // the PNG here (64x64 or 64x32, up to 1 MB); clients that see that player look it up by uuid and draw it.

  private async skinUpload(request: Request, url: URL): Promise<Response> {
    const token = this.bearer(request);
    const s = this.session(token);
    if (!s) throw new HttpError(401, "Unknown or expired session - re-authenticate");
    if (!this.storageReady) return this.unavailable();
    const order = this.skinWrites.get(s.uuid) ?? { issued: 0, applied: 0, pending: 0 };
    this.skinWrites.set(s.uuid, order);
    const sequence = ++order.issued;
    order.pending++;
    try {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > MAX_SKIN_BYTES) throw new HttpError(413, "Skin file too large (max 1 MB)");
      const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      if (bytes.length < 33 || sig.some((v, i) => bytes[i] !== v)) throw new HttpError(400, "Only PNG skins are supported");
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const w = dv.getUint32(16);
      const h = dv.getUint32(20);
      if (w !== 64 || (h !== 64 && h !== 32)) throw new HttpError(400, "Skin must be a 64x64 or 64x32 PNG");
      const slim = url.searchParams.get("slim") === "1";
      const hash = await sha256Hex(bytes);
      // Reading/hashing the upload yielded; do not apply it to a session retired in the meantime.
      if (this.session(token) !== s) throw new HttpError(401, "Unknown or expired session - re-authenticate");
      if (order.applied > sequence) throw new HttpError(409, "A newer skin choice already applied");
      const previous = this.skinOf.get(s.uuid);
      if (previous?.hash !== hash || previous?.slim !== slim) {
        this.sql.exec(`INSERT OR REPLACE INTO skins (uuid, hash, slim, bytes) VALUES (?, ?, ?, ?)`, s.uuid, hash, slim ? 1 : 0, bytes);
        this.skinOf.set(s.uuid, { hash, slim });
        if (s.uuid[12] === "3") this.onlineDirty = true;
      }
      order.applied = sequence;
      return json(200, { skinId: hash, slim });
    } finally {
      if (--order.pending === 0) this.skinWrites.delete(s.uuid);
    }
  }

  private async skinRemove(request: Request): Promise<Response> {
    const s = this.session(this.bearer(request));
    if (!s) throw new HttpError(401, "Unknown or expired session - re-authenticate");
    if (!this.storageReady) return this.unavailable();
    const hadSkin = this.skinOf.has(s.uuid);
    if (hadSkin) {
      this.sql.exec(`DELETE FROM skins WHERE uuid = ?`, s.uuid);
      this.skinOf.delete(s.uuid);
      if (s.uuid[12] === "3") this.onlineDirty = true;
    }
    // Clear also supersedes an earlier pending upload when there is not a saved image yet.
    const order = this.skinWrites.get(s.uuid);
    if (order) order.applied = ++order.issued;
    return json(200, { ok: hadSkin });
  }

  private skinOfUser(raw: string): Response {
    const uuid = normalizeUuid(raw);
    const skin = uuid ? this.skinOf.get(uuid) : undefined;
    if (!skin) throw new HttpError(404, "No skin");
    return json(200, { skinId: skin.hash, slim: skin.slim }, { "cache-control": "public, max-age=20" });
  }

  private skinDownload(hash: string): Response {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new HttpError(404, "No such skin");
    const row = this.sql.exec(`SELECT bytes FROM skins WHERE hash = ? LIMIT 1`, hash).toArray()[0];
    if (!row) throw new HttpError(404, "No such skin");
    return new Response(row.bytes as ArrayBuffer, {
      headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000, immutable" },
    });
  }

  private capeDownload(hash: string): Response {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new HttpError(404, "No such cloak");
    const row = this.sql.exec(`SELECT bytes FROM capes WHERE hash = ?`, hash).toArray()[0];
    if (!row) throw new HttpError(404, "No such cloak");
    return new Response(row.bytes as ArrayBuffer, {
      headers: { "content-type": "image/png", "cache-control": "public, max-age=31536000, immutable" },
    });
  }
}

export { REDACTED };

