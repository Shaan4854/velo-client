// Velo fork backend: stateless router in front of one Durable Object (RegistryDO).
// Free-plan note: every client request = 1 Worker request + 1 DO request, so keep it lean.
export { RegistryDO } from "./registry";

export interface Env {
  REGISTRY: DurableObjectNamespace;
  /** Public read-only content (store catalog, art, news) is fetched from here. Empty disables the proxy. */
  UPSTREAM_BASE?: string;
  /** Worker secret: owner key for reading bug reports (GET/DELETE /v1/reports). Unset = reports are write-only. */
  REPORTS_KEY?: string;
  /** "0"/"false" opens whiteboards, live drawing and note pictures to everyone. Unset (or anything else) = Velo+ only. */
  NOTES_PLUS_ONLY?: string;
}

// Routes the Durable Object handles. Everything else is not ours: public GETs are proxied (cached),
// anything else answers 404 so the client treats the feature as unavailable.
const OWN = /^\/v1\/(health|ws$|session\/|heartbeat$|online$|stats\/live$|cosmetics\/of$|cape\/|skin\/|social\/|party\/|notes\/|reports$|store\/wallet$|store\/catalog$|plus\/status$|store\/buy$|store\/refund$|admin\/wallets?$|admin\/wallets\/|admin\/grant$|admin\/purchases$|admin\/audit$|admin\/discounts$|admin\/bundles$|admin\/reset-claim$|admin\/plus$|admin\/discount$|admin\/price$|admin\/pricing-batch$|admin\/bundle$|admin\/item$|__test\/hook$)/;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type, authorization",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};

/**
 * Maintenance switch (owner request 2026-12-13). While on, every route except the health check and the update check
 * answers 503 with an "update required" body, so no launcher can poll the backend and burn the Durable Objects daily
 * request allowance. The Durable Object class and bindings stay exactly as they are - nothing is deleted, no
 * migration runs. Lift it by setting this false and deploying again.
 */
const MAINTENANCE = false;
const MAINTENANCE_BODY = JSON.stringify({
  error: "Velo is updating. Update the launcher to the newest version and it will come back on its own.",
  updateRequired: true,
});

/**
 * Forced-update floor (owner request 2026-12-13, launcher 1.6.7.3): launchers below this are told to update before
 * they play. Served only to launchers new enough to carry the fork's updater (1.6.7.2 and up follow
 * Shaan4854/velo-client); anything older gets `minimum: null`, because its updater still follows velo345 and would
 * be sent to an upstream launcher instead of ours.
 */
const UPDATE_MINIMUM = "1.6.7.3";
const UPDATE_MINIMUM_FROM = "1.6.7.2";

/** Dotted numeric version compare ("1.6.7.2" < "1.6.7.3"); non-numeric parts count as 0. Mirrors the launcher's. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/);
  const pb = b.split(/[.+-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = parseInt(pa[i] ?? "0", 10) || 0;
    const y = parseInt(pb[i] ?? "0", 10) || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// The fork has no staff system. The client asks /v1/staff/me once a minute while it has a session (SocialClient.staffLevel),
// and the blocked-prefix 404 it used to get was the fork's busiest 404 - about 1,440 a day per running client. Answer the
// question instead of refusing it: no level, no team. Same shape the client reads, so it caches "no staff" and moves on.
const STAFF_STUB = JSON.stringify({ level: null, team: null });

// Minimal /v1/rewards stub (no DO hop): StoreClient.refresh() fetches this unwrapped after the wallet.
const REWARDS_STUB = JSON.stringify({
  onlineMinutes: 0,
  loginClaimed: false,
  loginClaimable: false,
  loginCoins: 0,
  streak: 0,
  quests: [],
  adsWatched: 0,
  adsPerDay: 0,
  adCoins: 0,
  adsEnabled: false,
  resetsInSeconds: 86_400,
  weeklyBonus: 0,
  weeklyBonusToday: false,
  // No balance here on purpose: the balance is per player and lives in the wallet (RegistryDO), and the client takes
  // this field as the truth when it is present. Leaving it out keeps the wallet's number.
});

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const res = await handle(request, env);
    // 404s only, three fields only: enough to name the path a client keeps asking for, silent the rest of the time.
    if (res.status === 404) {
      const path = new URL(request.url).pathname;
      const ua = (request.headers.get("user-agent") ?? "-").replace(/[\r\n]/g, " ").slice(0, 120);
      console.log(`404 ${request.method} ${path} ${ua}`);
    }
    return res;
  },
};

async function handle(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    if (MAINTENANCE && url.pathname !== "/v1/health" && url.pathname !== "/v1/update-policy") {
      return new Response(MAINTENANCE_BODY, {
        status: 503,
        headers: { "content-type": "application/json", "retry-after": "600", ...CORS },
      });
    }
    if (!url.pathname.startsWith("/v1/")) return new Response("Not found", { status: 404, headers: CORS });
    // Our own answer, never upstream's: upstream's policy now says engine=native (its Rust launcher), and a fork
    // install that caches that would hop onto a launcher with Microsoft sign-in only - no offline accounts, no fork
    // backend - and an updater that follows velo345/velo-client. The fork stays on the Java launcher.
    if (url.pathname === "/v1/update-policy") {
      const m = /VeloClientLauncher\/([0-9][0-9.]*)/.exec(request.headers.get("user-agent") ?? "");
      const minimum = m && compareVersions(m[1], UPDATE_MINIMUM_FROM) >= 0 ? UPDATE_MINIMUM : null;
      return new Response(JSON.stringify({ minimum, message: null, engine: "java", testerEngine: "java" }), {
        status: 200,
        headers: { "content-type": "application/json", ...CORS },
      });
    }
    if (url.pathname === "/v1/rewards" && request.method === "GET") {
      return new Response(REWARDS_STUB, {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS },
      });
    }
    if (url.pathname === "/v1/staff/me" && request.method === "GET") {
      return new Response(STAFF_STUB, {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS },
      });
    }
    if (url.pathname.startsWith("/v1/admin/") && !OWN.test(url.pathname)) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401, headers: { "content-type": "application/json" } });
    // Cosmetics art is served by the static-asset layer from workers-backend/public. A hash that is not there is ours
    // to answer: falling through to the upstream proxy turned a missing asset into a 502 ("Sign in to load cosmetics"),
    // which looked like an auth failure and hid the real cause. Say plainly that this server does not have the file.
    if (url.pathname.startsWith("/v1/assets/")) {
      return new Response(JSON.stringify({ error: "No such asset on this server" }), { status: 404, headers: { "content-type": "application/json", ...CORS } });
    }
    if (!OWN.test(url.pathname)) return passthrough(request, url, env);
    const stub = env.REGISTRY.get(env.REGISTRY.idFromName("global"));
    // The client ip is stamped on BOTH paths. This used to sit below the upgrade check, so a request carrying
    // `Upgrade: websocket` reached the object with the caller's own x-client-ip and every per-ip limiter inside it
    // got a fresh bucket per request.
    const headers = new Headers(request.headers);
    headers.set("x-client-ip", request.headers.get("cf-connecting-ip") ?? "");
    // A write the database refuses (the free-tier rows-read cap) must fail closed with a clear answer, never a
    // Cloudflare 500: the client shows the message and nothing was written.
    const refused = (e: unknown): Response | null => {
      const message = String((e as Error)?.message ?? e);
      if (!/rows read|Exceeded allowed/i.test(message)) return null;
      return new Response(JSON.stringify({ error: "The server is over its database limit for today - saves, the store and notes are paused until it resets. Playing is unaffected." }), {
        status: 503,
        headers: { "content-type": "application/json", "retry-after": "600", ...CORS },
      });
    };
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      try {
        return await stub.fetch(new Request(request, { headers }));
      } catch (e) {
        const out = refused(e);
        if (out) return out;
        throw e;
      }
    }
    let res: Response;
    try {
      res = await stub.fetch(new Request(request.url, { method: request.method, headers, body: request.body }));
    } catch (e) {
      const out = refused(e);
      if (out) return out;
      throw e;
    }
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
    return out;
}

// The client adds its session token to catalog/item/file reads, and to art it has not cached yet. These are public,
// and we never forward the header upstream (the upstream request below is anonymous), so the token is simply ignored
// for them. assets/file/ matters because a signed-in client sends its session even for art we do not host: without it
// here those hashes answer 404 instead of falling through to upstream, which still has the 70 files the seed lacks.
const PUBLIC_WITH_AUTH = /^\/v1\/(cosmetics\/(catalog|item|file\/)|assets\/file\/|store\/catalog$)/;

async function passthrough(request: Request, url: URL, env: Env): Promise<Response> {
  const notHere = () => new Response(JSON.stringify({ error: "Not available on this server" }), { status: 404, headers: { "content-type": "application/json", ...CORS } });
  const base = (env.UPSTREAM_BASE ?? "").replace(/\/$/, "");
  if (!base || request.method !== "GET" || (request.headers.has("authorization") && !PUBLIC_WITH_AUTH.test(url.pathname)) || /^\/v1\/(admin|staff|staffpanel|tester)\//.test(url.pathname)) return notHere();
  // Only anonymous public reads: no auth header is forwarded, results are cached for 10 minutes.
  const cache = caches.default;
  const key = new Request(base + url.pathname + url.search);
  const hit = await cache.match(key);
  if (hit) return withCors(hit);
  let res: Response;
  try {
    res = await fetch(key, { headers: { accept: request.headers.get("accept") ?? "*/*" } });
  } catch {
    return notHere();
  }
  if (res.status !== 200) return withCors(new Response(res.body, { status: res.status === 404 ? 404 : 502, headers: { "content-type": "application/json" } }));
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "public, max-age=600");
  await cache.put(key, out.clone());
  return withCors(out);
}

function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
  return out;
}
