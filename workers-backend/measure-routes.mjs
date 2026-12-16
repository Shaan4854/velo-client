// Per-route rows-read measurement in workerd. Resets the DO counters around one request and reports the delta.
import WebSocket from "ws";
import { createHash } from "node:crypto";
const offlineUuid = (name) => { const h = createHash("md5").update("OfflinePlayer:" + name).digest(); h[6] = (h[6] & 0x0f) | 0x30; h[8] = (h[8] & 0x3f) | 0x80; return h.toString("hex"); };
const BASE = process.env.BASE ?? "http://localhost:8799";
const ADMIN = process.env.ADMIN_TOKEN ?? "";

const hook = async (body) => (await fetch(BASE + "/v1/__test/hook", { method: "POST", headers: { "content-type": "application/json", "x-admin-token": ADMIN }, body: JSON.stringify(body) })).json();
const get = (p, h = {}) => fetch(BASE + p, { headers: h });
const post = (p, body, h = {}) => fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) });
const uuid = (n) => n.toString(16).padStart(32, "0");

const rows = [];
async function measure(name, fn) {
  await hook({ op: "sqlstats", reset: true });
  const t0 = Date.now();
  let status = "n/a";
  try { const r = await fn(); status = r?.status ?? "ok"; } catch (e) { status = "err " + e.message; }
  const ms = Date.now() - t0;
  const c = await hook({ op: "sqlstats" });
  rows.push({ route: name, status, queries: c.queries, rowsRead: c.rows, ms });
}

(async () => {
  // A player base so a table scan is visible: 300 wallets, 300 sessions.
  for (let i = 0; i < 300; i++) await hook({ op: "seed", uuid: uuid(0x700000 + i), balance: 100 });
  const me = uuid(0x800001);
  const s = await hook({ op: "session", uuid: me });
  const tok = s.sessionToken;
  const auth = { authorization: `Bearer ${tok}` };
  await get("/v1/store/wallet", auth);
  await post("/v1/heartbeat", { sessionToken: tok, wingsId: "phoenix" });

  await measure("GET /v1/health", () => get("/v1/health"));
  await measure("POST /v1/session/offline-claim", () => post("/v1/session/offline-claim", { uuid: offlineUuid("ProbeUser02"), username: "ProbeUser02", secret: "probe-secret-0123456789" }));
  await measure("POST /v1/heartbeat", () => post("/v1/heartbeat", { sessionToken: tok, wingsId: "phoenix", nameStyle: "1|rainbow|10|b|ffffff|0|ctn" }));
  await new Promise((r) => setTimeout(r, 1200));
  await measure("GET /v1/online (fresh, since=-1, cold)", () => get("/v1/online?since=-1"));
  await measure("GET /v1/online (warm, cached plus set)", () => get("/v1/online?since=-1"));
  await measure("GET /v1/online (delta, since=now)", () => get(`/v1/online?since=${Date.now()}`));
  await measure("POST /v1/cosmetics/of", () => post("/v1/cosmetics/of", { uuid: me }));
  await measure("GET /v1/store/wallet", () => get("/v1/store/wallet", auth));
  await measure("GET /v1/store/catalog", () => get("/v1/store/catalog"));
  await measure("GET /v1/notes/list", () => get("/v1/notes/list", auth));
  await measure("wss handshake /v1/ws", () => new Promise((resolve) => {
    const ws = new WebSocket(BASE.replace("http", "ws") + "/v1/ws", { headers: auth });
    const t = setTimeout(() => { try { ws.close(); } catch {} resolve({ status: "timeout" }); }, 5000);
    ws.on("open", () => { clearTimeout(t); ws.close(); resolve({ status: 101 }); });
    ws.on("error", (e) => { clearTimeout(t); resolve({ status: "err" }); });
  }));

  console.table(rows);
  const poll = rows.find((r) => r.route.startsWith("GET /v1/online (delta"));
  const fresh = rows.find((r) => r.route.startsWith("GET /v1/online (fresh"));
  const perMin = (r) => r.rowsRead * 30;
  console.log(JSON.stringify({
    onlineDeltaRowsPerPoll: poll?.rowsRead,
    onlineFreshRowsPerPoll: fresh?.rowsRead,
    rowsPerClientMinuteDeltaOnly: perMin(poll),
    rowsPerClientHourDeltaOnly: perMin(poll) * 60,
  }));
})();
