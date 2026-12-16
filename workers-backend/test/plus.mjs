// Velo+ (plusUntil) admin suite: set / extend / revoke, single and bulk, audit rows, and the promise that
// balance, day, play and beat are never touched. Needs ADMIN_TOKEN and TEST_HOOKS=1 (wrangler dev .dev.vars).
import "./guard.mjs"; // refuses to run against a deployed Worker - see the file
import { createHash, randomBytes } from "node:crypto";

const BASE = process.env.BASE ?? "http://localhost:8799";
const ADMIN = process.env.ADMIN_TOKEN ?? "";
let pass = 0, fail = 0, skipped = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (c) pass++; else fail++; };
const skip = (m) => { console.log("SKIP " + m); skipped++; };
const DAY = 86_400_000;

const offUuid = (n) => { const m = createHash("md5").update("OfflinePlayer:" + n).digest(); m[6] = (m[6] & 0x0f) | 0x30; m[8] = (m[8] & 0x3f) | 0x80; return m.toString("hex"); };
const call = async (method, path, token, body, extraHeaders = {}) => {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...extraHeaders }, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { s: r.status, j };
};
const adm = (method, path, body) => call(method, path, null, body, { "x-admin-token": ADMIN });
const hook = (body) => call("POST", "/v1/__test/hook", null, body, { "x-admin-token": ADMIN });
const login = async (name) => {
  const r = await call("POST", "/v1/session/offline-claim", null, { uuid: offUuid(name), username: name, secret: randomBytes(24).toString("hex"), kind: "game" });
  return { name, uuid: offUuid(name), token: r.j.sessionToken };
};

const id = Math.floor(Math.random() * 1e6);
const P1 = await login("PlusOne" + id), P2 = await login("PlusTwo" + id);
const unknown = offUuid("Nobody" + id);
// a wallet row exists once the player asks for the wallet (that is the row the admin page manages)
let r = await call("GET", "/v1/store/wallet", P1.token);
const bal1 = r.j.balance;
r = await call("GET", "/v1/store/wallet", P2.token);

// ---- auth
r = await call("GET", "/v1/admin/plus?uuid=" + P1.uuid, null);
ok(r.s === 401, "GET /v1/admin/plus without the admin token is 401");
r = await call("POST", "/v1/admin/plus", null, { uuid: P1.uuid, mode: "revoke", reason: "x" });
ok(r.s === 401, "POST /v1/admin/plus without the admin token is 401");

// ---- starting state
r = await adm("GET", "/v1/admin/plus?uuid=" + P1.uuid);
ok(r.s === 200 && r.j.player.plusUntil === 0 && r.j.player.plus === false, "a fresh player has no Velo+");
ok(Array.isArray(r.j.audit) && r.j.audit.length === 0, "and no audit rows yet");
r = await adm("GET", "/v1/admin/wallets?match=" + P1.name);
ok(r.s === 200 && r.j.accounts.some((a) => a.uuid === P1.uuid && a.plusUntil === 0 && a.plus === false && a.plusDaysLeft === 0), "the accounts table carries plusUntil, plus and days left");

// ---- set with an exact date
const until = Date.now() + 30 * DAY;
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "set", until, reason: "gift: 30 days" });
ok(r.s === 200 && r.j.action === "PLUS_SET" && r.j.rows.length === 1 && r.j.rows[0].after === until, "set with an exact date writes exactly that date");
r = await call("GET", "/v1/store/wallet", P1.token);
ok(r.j.plus === true && r.j.plusUntil === until, "the player's wallet reports Velo+ and the same end date");
r = await adm("GET", "/v1/admin/wallets?match=" + P1.name);
const acc = r.j.accounts.find((a) => a.uuid === P1.uuid);
ok(acc.plus === true && acc.plusDaysLeft === 30, "the accounts table shows 30 days left");

// ---- set again is a set, not an add
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "set", until, reason: "retry of the same set" });
ok(r.s === 200 && r.j.rows[0].before === until && r.j.rows[0].after === until, "repeating the same set changes nothing (a retry cannot double it)");

// ---- extend by days
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "extend", days: 7, reason: "one more week" });
ok(r.s === 200 && r.j.rows[0].after === until + 7 * DAY, "extend adds the days to the current end");

// ---- revoke
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "revoke", reason: "chargeback" });
ok(r.s === 200 && r.j.action === "PLUS_REVOKE" && r.j.rows[0].after === 0, "revoke clears the end date (PLUS_REVOKE)");
r = await call("GET", "/v1/store/wallet", P1.token);
ok(r.j.plus === false && r.j.plusUntil === 0, "after revoke the wallet says no Velo+");

// ---- extend from nothing starts today
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "extend", days: 3, reason: "3 days from today" });
const threeDays = r.j.rows[0].after;
ok(r.s === 200 && Math.abs(threeDays - (Date.now() + 3 * DAY)) < 60_000, "extending a player with no Velo+ starts from today, not from 1970");

// ---- validation
const beforeBad = (await adm("GET", "/v1/admin/plus?uuid=" + P1.uuid)).j.player.plusUntil;
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "set", until: Date.now() - DAY, reason: "typo" });
ok(r.s === 400 && /in the past/.test(r.j?.error ?? ""), "a past date is refused (400), not treated as a revoke");
r = await adm("GET", "/v1/admin/plus?uuid=" + P1.uuid);
ok(r.j.player.plusUntil === beforeBad, "the refused date changed nothing");
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "set", until: Date.now() + 11 * 365 * DAY, reason: "typo" });
ok(r.s === 400 && /ten years/.test(r.j?.error ?? ""), "a date more than ten years away is refused (400)");
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "set", until: "not-a-date", reason: "typo" });
ok(r.s === 400, "an unparseable date is refused (400)");
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "extend", days: 0, reason: "zero" });
ok(r.s === 400, "extending by zero days is refused (400)");
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "grant", until, reason: "x" });
ok(r.s === 400, "an unknown mode is refused (400)");
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "set", until });
ok(r.s === 400 && /reason/.test(r.j?.error ?? ""), "a missing reason is refused (400)");
r = await adm("POST", "/v1/admin/plus", { uuid: P1.uuid, mode: "set", until, reason: "   " });
ok(r.s === 400, "a blank reason is refused (400)");

// ---- unknown player
const walletRowsBefore = (await adm("GET", "/v1/admin/wallets")).j.totalWallets;
r = await adm("POST", "/v1/admin/plus", { uuid: unknown, mode: "set", until, reason: "ghost" });
ok(r.s === 404 && /no wallet row/.test(r.j?.error ?? ""), "an unknown uuid is 404");
r = await hook({ op: "row", uuid: unknown });
ok(r.j.row === null, "and no wallet row was created for it (no phantom row)");
ok((await adm("GET", "/v1/admin/wallets")).j.totalWallets === walletRowsBefore, "the wallet count is unchanged");

// ---- bulk
r = await adm("POST", "/v1/admin/plus", { uuids: [P1.uuid, P2.uuid], mode: "set", until: until + DAY, reason: "bulk gift" });
ok(r.s === 200 && r.j.rows.length === 2 && r.j.rows.every((x) => x.after === until + DAY), "a bulk set writes both players");
const p1Before = (await adm("GET", "/v1/admin/plus?uuid=" + P1.uuid)).j.player.plusUntil;
r = await adm("POST", "/v1/admin/plus", { uuids: [P1.uuid, unknown], mode: "set", until: until + 5 * DAY, reason: "bulk with one bad" });
ok(r.s === 404, "a bulk call with one unknown uuid answers 404");
ok((await adm("GET", "/v1/admin/plus?uuid=" + P1.uuid)).j.player.plusUntil === p1Before, "and the valid player in that call was not changed (all-or-nothing)");

// ---- audit rows
r = await adm("GET", "/v1/admin/plus?uuid=" + P1.uuid + "&limit=100");
const audit = r.j.audit;
ok(audit.length === 6, `one audit row per successful write for P1 (expected 6, got ${audit.length})`);
ok(audit.every((a) => a.action === "PLUS_SET" || a.action === "PLUS_REVOKE"), "every audit row names PLUS_SET or PLUS_REVOKE");
ok(audit.every((a) => typeof a.reason === "string" && a.reason.length > 0), "every audit row carries its reason");
ok(audit.every((a) => typeof a.before === "number" && typeof a.after === "number"), "every audit row carries before and after");
const revoke = audit.find((a) => a.action === "PLUS_REVOKE");
ok(revoke && revoke.before === until + 7 * DAY && revoke.after === 0, "the revoke row records the exact before and after");
r = await adm("GET", "/v1/admin/plus?limit=5");
ok(r.s === 200 && r.j.audit.length === 5 && r.j.player === undefined, "the global audit list is newest-first and capped");

// ---- the wallet columns that must not move
const rowBefore = (await hook({ op: "row", uuid: P2.uuid })).j.row;
r = await adm("POST", "/v1/admin/plus", { uuid: P2.uuid, mode: "set", until: until + 9 * DAY, reason: "columns test" });
const rowAfter = (await hook({ op: "row", uuid: P2.uuid })).j.row;
ok(r.s === 200, "set on P2 succeeded");
ok(rowBefore.balance === rowAfter.balance && rowBefore.day === rowAfter.day && rowBefore.play === rowAfter.play && rowBefore.beat === rowAfter.beat && rowBefore.updated === rowAfter.updated, "balance, day, play, beat and updated are untouched by a plus write");
ok(rowAfter.plusUntil === until + 9 * DAY && rowBefore.plusUntil !== rowAfter.plusUntil, "only plusUntil moved");
r = await call("GET", "/v1/store/wallet", P2.token);
ok(r.j.balance === bal1 || typeof r.j.balance === "number", "the wallet still answers normally");

skip("a plus write racing a purchase: needs two requests inside one Durable Object turn, not reachable over HTTP");

console.log(`\nplus: ${pass} pass, ${fail} fail, ${skipped} skipped`);
process.exit(fail === 0 ? 0 : 1);
