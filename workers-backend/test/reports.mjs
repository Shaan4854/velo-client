// Bug-report tests against `wrangler dev` (BASE env, default http://localhost:8799) or the live Worker.
// Needs REPORTS_KEY in the environment for the owner-read checks. That value is a harness constant for local workerd
// only - the local test config sets "local-test-key" - and must never be read from or compared with anything deployed.
import "./guard.mjs"; // refuses to run against a deployed Worker - see the file
import { createHash, randomBytes } from "node:crypto";
const BASE = process.env.BASE ?? "http://localhost:8799";
const KEY = process.env.REPORTS_KEY ?? "local-test-key";
// A report without a session is accepted on purpose: a player whose session is refused is the one most likely to have
// something to report, and a report route that needs the broken thing is useless. The cost is that anonymous submits
// share one per-ip bucket, so running this suite twice back to back 429s the second run - that is the limiter, not a
// regression. Give it a fresh worker (test/local.sh does) rather than loosening the limit.
let fails = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (!c) fails++; };
const offUuid = (n) => { const m = createHash("md5").update("OfflinePlayer:" + n).digest(); m[6] = (m[6] & 0x0f) | 0x30; m[8] = (m[8] & 0x3f) | 0x80; return m.toString("hex"); };
const call = async (method, path, { token, key, body } = {}) => {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = "Bearer " + token;
  if (key) headers["x-reports-key"] = key;
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { s: r.status, j };
};
const login = async (name) => {
  const r = await call("POST", "/v1/session/offline-claim", { body: { uuid: offUuid(name), username: name, secret: randomBytes(24).toString("hex"), kind: "game" } });
  return { name, uuid: offUuid(name), token: r.j.sessionToken };
};
const report = (over = {}) => ({
  kind: "bug", source: "game", title: "Test report", message: "Something is broken in the menu.",
  username: "BodyName", system: { "Velo Client": "1.6.6", Minecraft: "1.21.1" }, mods: ["velo-client 1.6.6"], modules: ["fullbright"],
  ...over,
});

const me = await login("Rep" + Math.floor(Math.random() * 1e6).toString().slice(0, 6));

// ---- write path (what the game and launcher do)
let r = await call("POST", "/v1/reports", { token: me.token, body: report({ title: "Signed-in report", message: "sent with a session" }) });
ok(r.s === 200 && typeof r.j.id === "string" && r.j.id.length > 4, "signed-in player can send a report, gets an id");
const signedInId = r.j.id;

r = await call("POST", "/v1/reports", { body: report({ title: "Anonymous report", username: "NoSessionPlayer" }) });
ok(r.s === 200 && typeof r.j.id === "string", "report without a session is accepted (upstream parity)");
const anonId = r.j.id;

r = await call("POST", "/v1/reports", { token: me.token, body: { log: "x".repeat(2_500_000), ...report() } });
ok(r.s === 200 && r.j.id, "oversized report is accepted (log trimmed from the front)");
const bigId = r.j.id;

r = await call("POST", "/v1/reports", { token: me.token, body: "not an object" });
ok(r.s === 400, "a non-object body is rejected");

// ---- owner reads
r = await call("GET", "/v1/reports");
ok(r.s === 401 || r.s === 404, "reading without a key is refused");
r = await call("GET", "/v1/reports", { key: "wrong-key" });
ok(r.s === 401, "a wrong key is refused");
r = await call("GET", "/v1/reports?after=0", {});
ok(r.s === 401 || r.s === 403, "no key at all is refused (" + r.s + ")");

r = await call("GET", "/v1/reports", { key: KEY });
ok(r.s === 200 && Array.isArray(r.j.reports), "owner key lists reports");
const list = r.j.reports ?? [];
const mineRow = list.find((x) => x.id === signedInId);
ok(!!mineRow && mineRow.username === me.name && mineRow.kind === "bug" && mineRow.title === "Signed-in report", "summary shows the signed-in player's name, kind and title");
const anonRow = list.find((x) => x.id === anonId);
ok(!!anonRow && anonRow.username === "NoSessionPlayer", "summary shows the body name when there was no session");
ok(mineRow && mineRow.preview.includes("sent with a session"), "summary carries a message preview");

const before = Date.now();
r = await call("POST", "/v1/reports", { token: me.token, body: report({ title: "Fresh report" }) });
ok(r.s === 200, "another report sent for the after= check");
r = await call("GET", "/v1/reports?after=" + before, { key: KEY });
ok(r.s === 200 && r.j.reports.length === 1 && r.j.reports[0].title === "Fresh report", "after= returns only newer reports");

r = await call("GET", "/v1/reports?id=" + signedInId, { key: KEY });
ok(r.s === 200 && r.j.report && r.j.report.message === "sent with a session" && r.j.report.system["Velo Client"] === "1.6.6", "full report read returns the stored data");
r = await call("GET", "/v1/reports?id=" + bigId, { key: KEY });
ok(r.s === 200 && String(r.j.report.log).startsWith("…(older log trimmed"), "the oversized log was trimmed from the front");
r = await call("GET", "/v1/reports?id=doesnotexist", { key: KEY });
ok(r.s === 404, "unknown id is a 404");

// key as a query param too, so the owner can open it in a browser
{
  const res = await fetch(BASE + "/v1/reports?key=" + encodeURIComponent(KEY));
  ok(res.status === 200, "key works as a query param (browser view)");
}

// ---- delete
r = await call("DELETE", "/v1/reports?id=" + anonId, { key: KEY });
ok(r.s === 200 && r.j.ok === true, "owner can delete a report");
r = await call("GET", "/v1/reports?id=" + anonId, { key: KEY });
ok(r.s === 404, "deleted report is gone");
r = await call("DELETE", "/v1/reports?id=" + signedInId);
ok(r.s === 401 || r.s === 404, "delete without the key is refused");

// ---- rate limit (last: it uses up the anonymous allowance for this IP)
{
  let last = null;
  for (let i = 0; i < 4; i++) last = await call("POST", "/v1/reports", { body: report({ title: "anon " + i }) });
  // 1 anonymous report above + 3 here fit the 4-per-10-min window; the 4th here must bounce
  ok(last.s === 429, "anonymous reports are rate limited (4 per 10 min per IP)");
}

await call("POST", "/v1/session/end", { body: { sessionToken: me.token } });
console.log(fails ? fails + " FAILED" : "ALL PASSED");
process.exit(fails ? 1 : 0);
