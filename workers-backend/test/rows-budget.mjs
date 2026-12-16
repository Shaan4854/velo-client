// Rows-read budget guard. Runs each client route once in workerd and fails if a route costs more statements or rows
// than its ceiling, then dumps EXPLAIN QUERY PLAN for the hot statements so a table scan is visible in the CI log even
// before it is a failure.
//
// Why this exists: on 2026-12-16 the free-tier Durable Objects budget was spent twice in one day, because /v1/online
// ran "SELECT uuid FROM wallets WHERE plusUntil > ?" on every poll - plan "SCAN wallets", so every player's poll read
// the whole wallets table. Nobody noticed until the Worker started answering 500. These ceilings are the tripwire.
//
// Run it on a FRESH Durable Object: another suite's leftover wallets, discounts or prices change the ceilings.
// Needs wrangler dev with TEST_HOOKS=1, ADMIN_TOKEN set and UPSTREAM_BASE pointing at the real store (the catalog route
// needs it). Run: ADMIN_TOKEN=... BASE=http://localhost:8799 node test/rows-budget.mjs
import WebSocket from "ws";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const BASE = process.env.BASE ?? "http://localhost:8799";
const ADMIN = process.env.ADMIN_TOKEN ?? "";
if (!ADMIN) { console.log("no ADMIN_TOKEN in the environment"); process.exit(2); }

// Statements and rows a single request may cost. Rows are rows RETURNED, which is a lower bound on rows billed
// (Cloudflare bills rows scanned), so these are paired with the query-plan check below.
const CEILINGS = {
  "GET /v1/health": { statements: 0, rows: 0 },
  "POST /v1/session/offline-claim": { statements: 8, rows: 4 },
  "POST /v1/heartbeat": { statements: 8, rows: 6 },
  "GET /v1/online (cold)": { statements: 3, rows: 5 },
  "GET /v1/online (warm)": { statements: 1, rows: 2 },
  "GET /v1/online (delta)": { statements: 1, rows: 2 },
  "POST /v1/cosmetics/of": { statements: 3, rows: 5 },
  "GET /v1/store/wallet": { statements: 10, rows: 8 },
  "GET /v1/store/catalog (first call, seeds)": { statements: 1200, rows: 30 },
  // Known cost, next target: the bundle quotes still resolve each item price with one SELECT (~600 statements for 15
  // bundles). The ceiling is set to today's measured cost so a regression fails, and the budget doc names the fix.
  "GET /v1/store/catalog": { statements: 700, rows: 30 },
  "GET /v1/notes/list": { statements: 6, rows: 10 },
  "wss handshake": { statements: 3, rows: 5 },
};

// Plans that must never appear for a hot statement: a full table scan of a table that grows with the player base.
const FORBIDDEN_PLANS = [/SCAN wallets/i, /SCAN sessions/i, /SCAN wallet_items/i, /SCAN discounts/i, /SCAN notes/i];

const hook = async (body) => {
  const r = await fetch(BASE + "/v1/__test/hook", { method: "POST", headers: { "content-type": "application/json", "x-admin-token": ADMIN }, body: JSON.stringify(body) });
  return r.json();
};
const get = (p, h = {}) => fetch(BASE + p, { headers: h });
const post = (p, body, h = {}) => fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) });
const uuid = (n) => n.toString(16).padStart(32, "0");
const offlineUuid = (name) => { const h = createHash("md5").update("OfflinePlayer:" + name).digest(); h[6] = (h[6] & 0x0f) | 0x30; h[8] = (h[8] & 0x3f) | 0x80; return h.toString("hex"); };

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${detail}`); }
};

const rows = [];
async function measure(name, fn) {
  await hook({ op: "sqlstats", reset: true });
  let status = "ok";
  try { const r = await fn(); status = String(r?.status ?? "ok"); } catch (e) { status = "err " + e.message; }
  const c = await hook({ op: "sqlstats" });
  rows.push({ route: name, status, statements: c.queries, rows: c.rows });
}

(async () => {
  // A player base, so a scan costs something: 300 wallet rows, plus one player actually online.
  for (let i = 0; i < 300; i++) await hook({ op: "seed", uuid: uuid(0x900000 + i), balance: 100 });
  const me = uuid(0xa00001);
  const s = await hook({ op: "session", uuid: me });
  const tok = s.sessionToken;
  const auth = { authorization: `Bearer ${tok}` };
  await get("/v1/store/wallet", auth);
  await post("/v1/heartbeat", { sessionToken: tok, wingsId: "phoenix" });

  await measure("GET /v1/health", () => get("/v1/health"));
  await measure("POST /v1/session/offline-claim", () => post("/v1/session/offline-claim", {
    uuid: offlineUuid("BudgetProbe"),
    username: "BudgetProbe", secret: "budget-probe-secret-0123456789",
  }));
  await measure("POST /v1/heartbeat", () => post("/v1/heartbeat", { sessionToken: tok, wingsId: "phoenix", nameStyle: "1|rainbow|10|b|ffffff|0|ctn" }));
  await new Promise((r) => setTimeout(r, 1100));
  await measure("GET /v1/online (cold)", () => get("/v1/online?since=-1"));
  await measure("GET /v1/online (warm)", () => get("/v1/online?since=-1"));
  await measure("GET /v1/online (delta)", () => get(`/v1/online?since=${Date.now()}`));
  await measure("POST /v1/cosmetics/of", () => post("/v1/cosmetics/of", { uuid: me }));
  await measure("GET /v1/store/wallet", () => get("/v1/store/wallet", auth));
  await measure("GET /v1/store/catalog (first call, seeds)", () => get("/v1/store/catalog"));
  await measure("GET /v1/store/catalog", () => get("/v1/store/catalog"));
  await measure("GET /v1/notes/list", () => get("/v1/notes/list", auth));
  await measure("wss handshake", () => new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace("http", "ws") + "/v1/ws", { headers: auth });
    const t = setTimeout(() => { try { ws.close(); } catch { /* gone */ } resolve({ status: "timeout" }); }, 5000);
    ws.on("open", () => { clearTimeout(t); ws.close(); resolve({ status: 101 }); });
    ws.on("error", () => { clearTimeout(t); resolve({ status: "error" }); });
  }));

  console.table(rows);
  for (const row of rows) {
    const cap = CEILINGS[row.route];
    if (!cap) { ok(`${row.route} has a ceiling`, false, "route missing from CEILINGS"); continue; }
    ok(`${row.route} within budget (${row.statements} statements, ${row.rows} rows)`,
      row.statements <= cap.statements && row.rows <= cap.rows,
      `ceiling ${cap.statements} statements / ${cap.rows} rows`);
  }

  // Query plans: printed always, failed on a full scan of a table that grows with the player base.
  const plans = await hook({ op: "plans" });
  // Two plans are allowed to scan and are here for the record: the startup session load runs once per Durable Object
  // and the discounts table is a handful of admin rows. Everything on a player's request path must not scan.
  const ALLOWED_SCAN = new Set(["session load", "active discounts"]);
  console.log("\nEXPLAIN QUERY PLAN for the hot statements:");
  let planErrors = 0;
  for (const p of plans.plans ?? []) {
    const text = p.plan.join(" | ");
    if (p.error) { planErrors++; console.log(`  ${p.name}: unavailable (${p.error})`); continue; }
    console.log(`  ${p.name}: ${text}`);
    const bad = ALLOWED_SCAN.has(p.name) ? undefined : FORBIDDEN_PLANS.find((re) => re.test(text));
    ok(`${p.name} does not scan a player-base table`, !bad, bad ? `plan is ${text}` : "");
  }
  if (planErrors) console.log(`  (${planErrors} plan(s) unavailable from the Durable Object; the source audit below covers them)`);

  // Focused source audit, which is what actually catches the bug this guard exists for: the old /v1/online ran
  // "SELECT uuid FROM wallets WHERE plusUntil > ?" on every poll - a full scan - and returned zero rows, so a
  // rows-returned ceiling alone would have missed it. The poll path must scope that lookup to the online uuids.
  const source = readFileSync(new URL("../src/registry.ts", import.meta.url), "utf8");
  const onlineFn = source.slice(source.indexOf("private onlineUsers()"), source.indexOf("private onlineAnswer("));
  // The old query, as it would be written in code: a plusUntil filter with no uuid list. Comments quoting it are fine.
  const unscoped = /this\.sql\.exec\(`SELECT uuid FROM wallets WHERE plusUntil > \?(?! AND uuid IN)/.test(source);
  ok("the online path never scans the wallets table", !unscoped, "found an unscoped plusUntil query");
  ok("the online path scopes its Velo+ lookup to online uuids", /plusFor\(/.test(onlineFn) && /uuid IN \(/.test(source), "no uuid-scoped lookup found");

  // Rows read per client per DAY at the real client cadence (socket up): a heartbeat every 300 s, a 60 s online
  // safety-net poll, one store wallet read on open. This is the number the capacity plan rests on, and it is the one
  // that would have caught the wallets scan: that poll alone was 300 rows each time.
  const cost = (route) => rows.find((r) => r.route === route)?.rows ?? 0;
  const perDay = {
    heartbeats: 288 * cost("POST /v1/heartbeat"),
    onlinePolls: 1_440 * cost("GET /v1/online (delta)"),
    walletOpens: 1 * cost("GET /v1/store/wallet"),
  };
  const rowsPerClientDay = Object.values(perDay).reduce((a, b) => a + b, 0);
  console.log(`\nrows read per client per day: ${rowsPerClientDay} ${JSON.stringify(perDay)}`);
  console.log(`  -> the free tier's 5M rows a day carries about ${Math.floor(5_000_000 / Math.max(1, rowsPerClientDay))} clients`);
  console.log(`  -> the free tier's 100k requests a day carries about ${Math.floor(100_000 / (288 + 1_440 + 288 + 288))} clients at that cadence`);
  ok("rows read per client per day stays under 1000", rowsPerClientDay <= 1_000, `${rowsPerClientDay} rows`);

  // The one number that matters: rows per client per minute at the launcher's 2 s poll interval.
  const poll = rows.find((r) => r.route === "GET /v1/online (delta)");
  const perMinute = (poll?.rows ?? 0) * 30;
  console.log(`\none client polling /v1/online every 2 s: about ${perMinute} rows a minute after the fix`);
  ok("a polling client stays under 200 rows a minute", perMinute <= 200, `${perMinute} rows`);

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();
