// Degraded-mode proof: DB-dependent routes fail with Retry-After, while already-connected
// players keep their in-memory cosmetics. Steady traffic must not postpone quota recovery.
//
// The failure is simulated through the test hook (op "dbfail"), so it does not depend on waiting for a real quota.
import "./guard.mjs"; // refuses to run against a deployed Worker - see the file
const BASE = process.env.BASE ?? "http://localhost:8799";
const ADMIN = process.env.ADMIN_TOKEN ?? "";
if (!ADMIN) { console.log("no ADMIN_TOKEN in the environment"); process.exit(2); }

const hook = async (body, h = {}) => (await fetch(BASE + "/v1/__test/hook", { method: "POST", headers: { "content-type": "application/json", "x-admin-token": ADMIN, ...h }, body: JSON.stringify(body) })).json();
const get = async (p, h = {}) => { const r = await fetch(BASE + p, { headers: h }); let j = null; try { j = await r.json(); } catch { /* text */ } return { status: r.status, body: j, headers: r.headers }; };
import { createHash } from "node:crypto";
const offlineUuid = (name) => { const h = createHash("md5").update("OfflinePlayer:" + name).digest(); h[6] = (h[6] & 0x0f) | 0x30; h[8] = (h[8] & 0x3f) | 0x80; return h.toString("hex"); };

const post = async (p, b, h = {}) => { const r = await fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b ?? {}) }); let j = null; try { j = await r.json(); } catch { /* text */ } return { status: r.status, body: j }; };

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { if (cond) { pass++; console.log(`PASS ${name}`); } else { fail++; console.log(`FAIL ${name} ${detail}`); } };

(async () => {
  // A working session first, while the database is healthy.
  const s = await hook({ op: "session", uuid: "0000000000000000000000000000d001" });
  const tok = s.sessionToken;
  const auth = { authorization: `Bearer ${tok}` };

  console.log("--- healthy ---");
  for (const r of ["/v1/health", "/v1/store/catalog"]) {
    const x = await get(r);
    console.log(`  ${r} -> ${x.status} ${JSON.stringify(x.body).slice(0, 80)}`);
  }

  const started = Date.now();
  const at = (offset) => ({ "x-test-now": String(started + offset) });
  await hook({ op: "dbfail", on: true }, at(0));
  console.log("--- database refusing reads (simulated quota) ---");

  const checks = [];
  const probe = async (name, fn, expectStatus = 200) => {
    const r = await fn();
    checks.push({ name, status: r.status, body: JSON.stringify(r.body ?? null).slice(0, 90) });
    ok(`${name} answers ${expectStatus} while the database refuses`, r.status === expectStatus, `got ${r.status}`);
  };

  await probe("GET /v1/health", () => get("/v1/health"));
  await probe("POST /v1/session/offline-claim", () => post("/v1/session/offline-claim", { uuid: offlineUuid("DegradedProbe"), username: "DegradedProbe", secret: "degraded-probe-secret-0123456789" }), 503);
  await probe("POST /v1/heartbeat", () => post("/v1/heartbeat", { sessionToken: tok, wingsId: "phoenix", nameStyle: "1|rainbow|10|b|ffffff|0|ctn" }));
  await probe("GET /v1/online", () => get("/v1/online?since=-1"));
  await probe("POST /v1/cosmetics/of", () => post("/v1/cosmetics/of", { uuid: "0000000000000000000000000000d001" }));
  // The wallet fails CLOSED on purpose: a player shown an empty wallet believes their coins are gone, which is a
  // worse failure than a store that says it is temporarily unavailable. The message is part of the contract.
  await probe("GET /v1/store/wallet", () => get("/v1/store/wallet", auth), 503);
  await probe("GET /v1/notes/list", () => get("/v1/notes/list", auth), 503);
  await probe("GET /v1/plus/status", () => get("/v1/plus/status", auth), 503);
  await probe("GET /v1/party/state", () => get("/v1/party/state", auth), 503);
  await probe("GET /v1/social/state", () => get("/v1/social/state", auth), 503);
  await probe("GET /v1/social/poll", () => get("/v1/social/poll?since=0", auth), 503);

  console.table(checks);

  // The refusal says what is happening and when it lifts, rather than a bare 503.
  const wallet = await get("/v1/store/wallet", auth);
  ok(
    "the refused wallet read says why and when it lifts",
    /over its database limit/i.test(String(wallet.body?.error ?? "")) && Number(wallet.headers?.get?.("retry-after") ?? 0) > 0,
    JSON.stringify(wallet.body).slice(0, 140),
  );

  // A player who was already online keeps showing up, because presence lives in memory and the list is cached.
  const online = await get("/v1/online?since=-1");
  ok("the online list still carries the connected player's newest look", (online.body.users ?? []).some((u) =>
    u.uuid === "0000000000000000000000000000d001" && u.wingsId === "phoenix"), JSON.stringify(online.body).slice(0, 160));
  // Distinct SQL-backed requests during the wait used to push the timer forward permanently.
  await hook({ op: "dbfail", on: false, deferRecovery: true }, at(2_000));
  for (const elapsed of [5_000, 10_000, 20_000, 29_999]) {
    const r = await get("/v1/store/wallet", { ...auth, ...at(elapsed) });
    ok(`quota retry is throttled at ${elapsed}ms`, r.status === 503);
  }
  const healed = await get("/v1/social/poll?since=0", { ...auth, ...at(30_001) });
  ok("real probe still runs at the original deadline after steady requests",
    healed.status === 200 && healed.body.reset === true && healed.body.seq > 0 && healed.body.pollAfterMs >= 8_000);

  // The socket must still upgrade: a client has to be able to connect while the quota is spent.
  const { default: WebSocket } = await import("ws");
  const upgraded = await new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace("http", "ws") + "/v1/ws", { headers: auth });
    const t = setTimeout(() => { try { ws.close(); } catch { /* gone */ } resolve("timeout"); }, 5000);
    ws.on("open", () => { clearTimeout(t); ws.close(); resolve(101); });
    ws.on("error", () => { clearTimeout(t); resolve("error"); });
  });
  ok("the websocket still upgrades while the database refuses", upgraded === 101, String(upgraded));

  await hook({ op: "dbfail", on: false });
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
})();
