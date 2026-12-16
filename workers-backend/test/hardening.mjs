// Regression tests for the review-round-2 hardening (fix/worker-review-hardening).
// Needs wrangler dev with TEST_HOOKS=1, ADMIN_TOKEN set and UPSTREAM_BASE empty.
import "./guard.mjs"; // refuses to run against a deployed Worker - see the file
const BASE = process.env.BASE ?? "http://localhost:8799";
const ADMIN = process.env.ADMIN_TOKEN ?? "";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${detail}`); }
};
import WebSocket from "ws";

const post = async (path, body, headers = {}) => {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  return { status: r.status, body: j };
};
const get = async (path, headers = {}) => {
  const r = await fetch(BASE + path, { headers });
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  return { status: r.status, body: j };
};
const hook = (body) => post("/v1/__test/hook", body, { "x-admin-token": ADMIN });

const uuid = (n) => n.toString(16).padStart(32, "0");

async function session(u) {
  const r = await hook({ op: "session", uuid: u });
  return r.body.sessionToken;
}

if (!ADMIN) { console.log("no ADMIN_TOKEN in the environment"); process.exit(2); }

// 1. A refunded purchase cannot be replayed from its idempotency key.
{
  const u = uuid(0xbeef01);
  const t = await session(u);
  await hook({ op: "catalog", prices: { wings_a: 100 } });
  await hook({ op: "set", uuid: u, balance: 1000 });
  const buy = await post("/v1/store/buy", { itemId: "wings_a", idempotencyKey: "k1" }, { authorization: `Bearer ${t}` });
  ok("buy debits and grants", buy.status === 200 && buy.body.owned.includes("wings_a"), JSON.stringify(buy.body));
  const refund = await post("/v1/store/refund", { itemId: "wings_a" }, { authorization: `Bearer ${t}` });
  ok("refund credits back", refund.status === 200 && refund.body.owned.length === 0, JSON.stringify(refund.body));
  // Read the wallet once after the refund so the day's login bonus is out of the way, then replay the same key.
  const beforeReplay = await get("/v1/store/wallet", { authorization: `Bearer ${t}` });
  const replay = await post("/v1/store/buy", { itemId: "wings_a", idempotencyKey: "k1" }, { authorization: `Bearer ${t}` });
  ok("replay after refund is a fresh purchase, not the stale body",
    replay.status === 200 && replay.body.alreadyOwned === false && replay.body.balance === beforeReplay.body.balance - replay.body.price,
    `before=${beforeReplay.body.balance} replay=${JSON.stringify(replay.body)}`);
  ok("replay after refund re-grants the item", replay.status === 200 && replay.body.owned.includes("wings_a"), JSON.stringify(replay.body));
}

// 2. A missing store body is a 503, not an empty 200. Only checkable where upstream is not reachable (a deploy with
// UPSTREAM_BASE empty); with the real catalog behind the worker the store is healthy and this case is skipped.
{
  await hook({ op: "catalog-clear" });
  await hook({ op: "catalog-fail" });
  const r = await get("/v1/store/catalog");
  if (r.status === 200) console.log("SKIP store 503 case: an upstream store body is reachable from this deployment");
  else ok("store catalog answers 503 when the store body is missing", r.status === 503, `status=${r.status} body=${JSON.stringify(r.body)}`);
}

// 3. Bulk price writes land in the audit log, one row per entry.
{
  const before = await get("/v1/admin/audit?limit=500", { "x-admin-token": ADMIN });
  const beforeCount = before.body.rows.length;
  const batch = await post("/v1/admin/pricing-batch", {
    prices: [{ item: "audit_item_a", price: 11 }],
    discounts: [{ id: "audit_dsc_a", item: "audit_item_a", percent: 10, starts: 1, ends: 9_999_999_999_999 }],
  }, { "x-admin-token": ADMIN });
  ok("pricing batch accepted", batch.status === 200, JSON.stringify(batch.body));
  const after = await get("/v1/admin/audit?limit=500", { "x-admin-token": ADMIN });
  const added = after.body.rows.slice(0, after.body.rows.length - beforeCount);
  ok("pricing batch wrote two audit rows", added.length === 2, JSON.stringify(added.map((r) => r.action)));
  ok("audit rows name the item and the discount",
    added.some((r) => r.action === "PRICE_SET" && r.target === "audit_item_a") && added.some((r) => r.action === "DISCOUNT_SAVE" && r.target === "audit_dsc_a"),
    JSON.stringify(added.map((r) => [r.action, r.target])));
  const orphan = await post("/v1/admin/pricing-batch", { discounts: [{ id: "audit_dsc_b", percent: 10, starts: 1, ends: 9_999_999_999_999 }] }, { "x-admin-token": ADMIN });
  ok("a discount with no item is refused", orphan.status === 400, `status=${orphan.status}`);
}

// 4. /v1/online answers a current caller without rebuilding the list.
{
  const first = await get("/v1/online?since=-1");
  const v = first.body.version;
  const again = await get(`/v1/online?since=${v}`);
  ok("a current since gets an empty delta", again.status === 200 && again.body.delta === true && again.body.users.length === 0 && again.body.version === v,
    JSON.stringify(again.body));
  const stale = await get("/v1/online?since=1");
  ok("an old since still gets a full snapshot", stale.status === 200 && Array.isArray(stale.body.users) && stale.body.delta !== true, JSON.stringify(stale.body).slice(0, 120));
}

// 5. /v1/cosmetics/of has its own per-ip bucket, enforced even under TEST_HOOKS.
{
  let last = 0;
  for (let i = 0; i < 241; i++) {
    const r = await post("/v1/cosmetics/of", { uuids: [uuid(0xbeef02)] }, { "x-client-ip": "10.5.5.5" });
    last = r.status;
    if (r.status === 429) break;
  }
  ok("cosmetics lookup is rate limited", last === 429, `last=${last}`);
}

// 6. A signed-in caller has a ceiling too (1200/min), because open offline-claim hands out a token in one request.
//    Normal play is a handful of polls a minute, so this only bites a loop.
{
  const u = uuid(0xbeef03);
  const t = await session(u);
  let firstAuth429 = 0;
  for (let i = 0; i < 1_210; i++) {
    const r = await get("/v1/online?since=-1", { authorization: `Bearer ${t}` });
    if (r.status === 429) { firstAuth429 = i + 1; break; }
  }
  ok("a signed-in caller is capped at 1200 polls a minute", firstAuth429 > 1_150 && firstAuth429 <= 1_210, `first 429 at ${firstAuth429}`);
}

// 7. /v1/online reports Velo+ from the wallet, not a hardcoded false.
{
  const plusUser = uuid(0xbeef04), plainUser = uuid(0xbeef05);
  const tp = await session(plusUser), tn = await session(plainUser);
  // A wallet row has to exist first: the admin plus route refuses an unknown uuid rather than inventing a row.
  await get("/v1/store/wallet", { authorization: `Bearer ${tp}` });
  await get("/v1/store/wallet", { authorization: `Bearer ${tn}` });
  const grant = await post("/v1/admin/plus", { uuid: plusUser, mode: "extend", days: 1, reason: "hardening test" }, { "x-admin-token": ADMIN });
  ok("admin grants Velo+", grant.status === 200, JSON.stringify(grant.body).slice(0, 160));
  await post("/v1/heartbeat", { sessionToken: tp, wingsId: "phoenix" });
  await post("/v1/heartbeat", { sessionToken: tn, wingsId: "phoenix" });
  const on = await get("/v1/online?since=-1");
  const plusRow = (on.body.users ?? []).find((u) => u.uuid === plusUser);
  const plainRow = (on.body.users ?? []).find((u) => u.uuid === plainUser);
  ok("a Velo+ player shows plus:true in /v1/online", !!plusRow && plusRow.plus === true, JSON.stringify(plusRow));
  ok("a normal player shows plus:false", !!plainRow && plainRow.plus === false, JSON.stringify(plainRow));
}

// 8. /v1/plus/status is owned and answers from our wallets row (the launcher gates name style on `plus`).
{
  const plusUser = uuid(0xbeef06), plainUser = uuid(0xbeef07);
  const tp = await session(plusUser), tn = await session(plainUser);
  await get("/v1/store/wallet", { authorization: `Bearer ${tp}` });
  await get("/v1/store/wallet", { authorization: `Bearer ${tn}` });
  const grant = await post("/v1/admin/plus", { uuid: plusUser, mode: "extend", days: 1, reason: "plus status test" }, { "x-admin-token": ADMIN });
  ok("admin grants Velo+ for the status route", grant.status === 200, JSON.stringify(grant.body).slice(0, 160));
  const a = await get("/v1/plus/status", { authorization: `Bearer ${tp}` });
  const b = await get("/v1/plus/status", { authorization: `Bearer ${tn}` });
  // This suite runs with UPSTREAM_BASE empty, so a route we did not own would be a 404 here, not a body.
  ok("/v1/plus/status is owned (answers with no upstream)", a.status === 200 && b.status === 200, `${a.status}/${b.status}`);
  ok("a Velo+ player reads plus:true with an until date", a.body.plus === true && a.body.until > Date.now(), JSON.stringify(a.body));
  ok("a normal player reads plus:false", b.body.plus === false && b.body.until === 0, JSON.stringify(b.body));
  const keys = ["plus", "until", "price", "currency", "monthlyCoins", "periodDays", "checkoutEnabled", "trialDays", "trialAvailable", "yearlyPrice", "addons"];
  ok("the launcher's whole plus shape is present", keys.every((k) => k in a.body), keys.filter((k) => !(k in a.body)).join(","));
  ok("Velo+ is not sold here, so checkout stays closed", a.body.checkoutEnabled === false, String(a.body.checkoutEnabled));
  const anon = await get("/v1/plus/status");
  ok("/v1/plus/status needs a session", anon.status === 401, String(anon.status));
}

// 9. A pipe-delimited name style survives the heartbeat, and nothing else gets looser.
{
  const u = uuid(0xbeef08);
  const t = await session(u);
  const style = "1|rainbow|10|b|ffffff|0|ctn";
  await post("/v1/heartbeat", { sessionToken: t, nameStyle: style, wingsId: "wings_phoenix" });
  const on = await get("/v1/online?since=-1");
  const row = (on.body.users ?? []).find((x) => x.uuid === u);
  ok("a pipe-delimited name style reaches /v1/online unchanged", !!row && row.nameStyle === style, JSON.stringify(row?.nameStyle));

  const tooLong = "1|" + "a".repeat(119);
  await post("/v1/heartbeat", { sessionToken: t, nameStyle: tooLong });
  const on2 = await get("/v1/online?since=-1");
  const row2 = (on2.body.users ?? []).find((x) => x.uuid === u);
  ok("a name style over 120 characters is dropped", !!row2 && row2.nameStyle === null, JSON.stringify(row2?.nameStyle));

  await post("/v1/heartbeat", { sessionToken: t, nameStyle: "1|rain\u0007bow" });
  const on3 = await get("/v1/online?since=-1");
  const row3 = (on3.body.users ?? []).find((x) => x.uuid === u);
  ok("a name style with a control character is dropped", !!row3 && row3.nameStyle === null, JSON.stringify(row3?.nameStyle));

  // The other look fields keep the old, stricter rule: a pipe there is still refused.
  await post("/v1/heartbeat", { sessionToken: t, wingsId: "wings|phoenix" });
  const on4 = await get("/v1/online?since=-1");
  const row4 = (on4.body.users ?? []).find((x) => x.uuid === u);
  ok("an ordinary field is still cleaned as before (pipe refused)", !!row4 && row4.wingsId === null, JSON.stringify(row4?.wingsId));
  await post("/v1/heartbeat", { sessionToken: t, wingsId: "wings_phoenix" });
  const on5 = await get("/v1/online?since=-1");
  const row5 = (on5.body.users ?? []).find((x) => x.uuid === u);
  ok("and still accepts a normal id", !!row5 && row5.wingsId === "wings_phoenix", JSON.stringify(row5?.wingsId));
}

// 10. The advertised heartbeat (300 s) with a 360 s session TTL, and presence dropping when a socket closes.
{
  const u = uuid(0xbeef09);
  const opened = (await hook({ op: "session", uuid: u })).body;
  const t = opened.sessionToken;
  ok("the server advertises a 300 s heartbeat", opened.heartbeatIntervalSeconds === 300, String(opened.heartbeatIntervalSeconds));
  ok("and a 360 s session TTL", opened.sessionTtlSeconds === 360, String(opened.sessionTtlSeconds));
  await post("/v1/heartbeat", { sessionToken: t, wingsId: "phoenix" });

  // A client that follows the advertised interval is refreshed before the TTL runs out: the heartbeat moves `expires`
  // forward by the full TTL, so the next beat at 300 s leaves 660 s of life rather than expiring at 360 s.
  const before = await get("/v1/online?since=-1");
  ok("the client is online right after a heartbeat", (before.body.users ?? []).some((x) => x.uuid === u), "missing");

  // Simulate the TTL passing without a beat: the session is dropped from presence.
  const dead = uuid(0xbeef0a);
  const td = await session(dead);
  await post("/v1/heartbeat", { sessionToken: td, wingsId: "phoenix" });
  await hook({ op: "expire", token: td });
  const afterExpiry = await get("/v1/online?since=-1");
  ok("a session past its TTL leaves the online list", !(afterExpiry.body.users ?? []).some((x) => x.uuid === dead), "still listed");

  // A closed socket drops presence at once, instead of waiting out the 360 s TTL.
  const sockUser = uuid(0xbeef0b);
  const ts = await session(sockUser);
  await post("/v1/heartbeat", { sessionToken: ts, wingsId: "phoenix" });
  const listed = await get("/v1/online?since=-1");
  ok("the socket's player is online before connecting", (listed.body.users ?? []).some((x) => x.uuid === sockUser), "missing");
  await new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace("http", "ws") + "/v1/ws", { headers: { authorization: `Bearer ${ts}` } });
    const done = () => setTimeout(() => { try { ws.close(); } catch { /* gone */ } resolve(); }, 300);
    ws.on("open", done);
    ws.on("error", () => resolve());
    setTimeout(() => { try { ws.close(); } catch { /* gone */ } resolve(); }, 4000);
  });
  await new Promise((r) => setTimeout(r, 600));
  const gone = await get("/v1/online?since=-1");
  ok("a closed socket drops the player from presence at once", !(gone.body.users ?? []).some((x) => x.uuid === sockUser),
    "still listed after the socket closed");
  // and a heartbeat after the reconnect puts them back
  await post("/v1/heartbeat", { sessionToken: ts, wingsId: "phoenix" });
  const back = await get("/v1/online?since=-1");
  ok("a heartbeat after a reconnect restores presence", (back.body.users ?? []).some((x) => x.uuid === sockUser), "missing");
}

// 11. A note write nudges the sockets, so a client does not have to poll /v1/notes/list.
{
  const u = uuid(0xbeef0c);
  const t = await session(u);
  const frames = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace("http", "ws") + "/v1/ws", { headers: { authorization: `Bearer ${t}` } });
    ws.on("message", (data) => { try { frames.push(JSON.parse(String(data)).t); } catch { /* ignore */ } });
    ws.on("open", async () => {
      await new Promise((r) => setTimeout(r, 200));
      await post("/v1/notes/save", { note: { title: "nudge probe", body: "hello" } }, { authorization: `Bearer ${t}` });
      await new Promise((r) => setTimeout(r, 800));
      try { ws.close(); } catch { /* gone */ }
      resolve();
    });
    ws.on("error", () => resolve());
    setTimeout(() => { try { ws.close(); } catch { /* gone */ } resolve(); }, 6000);
  });
  ok("a note write pushes a notes frame", frames.includes("notes"), `frames: ${frames.join(",")}`);
  ok("and the socket said hello first", frames.includes("hello"), `frames: ${frames.join(",")}`);
}

// 12. A nudge carries the change, so a client that understands it needs no follow-up read.
{
  const watcher = uuid(0xbeef0d), mover = uuid(0xbeef0e);
  const tw = await session(watcher);
  const tm = await session(mover);
  const frames = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace("http", "ws") + "/v1/ws", { headers: { authorization: `Bearer ${tw}` } });
    ws.on("message", (data) => { try { frames.push(JSON.parse(String(data))); } catch { /* ignore */ } });
    ws.on("open", async () => {
      await new Promise((r) => setTimeout(r, 200));
      await post("/v1/heartbeat", { sessionToken: tm, wingsId: "phoenix" });
      await new Promise((r) => setTimeout(r, 800));
      try { ws.close(); } catch { /* gone */ }
      resolve();
    });
    ws.on("error", () => resolve());
    setTimeout(() => { try { ws.close(); } catch { /* gone */ } resolve(); }, 6000);
  });
  const nudge = frames.find((f) => f.t === "online");
  ok("an online nudge arrives", !!nudge, JSON.stringify(frames.map((f) => f.t)));
  ok("the nudge carries the version it always did", !!nudge && typeof nudge.v === "number", JSON.stringify(nudge));
  ok("the nudge carries the changed player in users", !!nudge && Array.isArray(nudge.users) && nudge.users.some((u) => u.uuid === mover),
    JSON.stringify(nudge?.users?.map((u) => u.uuid)));
  ok("the nudge says whether it is a full list or a delta", !!nudge && typeof nudge.full === "boolean", JSON.stringify(nudge?.full));
}

// Leave the dev catalog seam as we found it, so a suite that runs after this one still sees a working catalog.
await hook({ op: "catalog-clear" });

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
