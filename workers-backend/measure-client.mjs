// Rows-read per client, measured in workerd. Runs one client for a while, then two, and reports the DO's own counters.
// The counter counts rows RETURNED by SQL; Cloudflare bills rows SCANNED, which for the indexed lookups on the hot paths
// is the same or one more. The measurement is what it is: a real Durable Object, real requests, real time.
const BASE = process.env.BASE ?? "http://localhost:8899";
const ADMIN = process.env.ADMIN_TOKEN ?? "";
const SECONDS = Number(process.env.SECONDS ?? "45");

const hook = async (body) => (await fetch(BASE + "/v1/__test/hook", { method: "POST", headers: { "content-type": "application/json", "x-admin-token": ADMIN }, body: JSON.stringify(body) })).json();
const get = (p, h = {}) => fetch(BASE + p, { headers: h });
const post = (p, b, h = {}) => fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b ?? {}) });
const uuid = (n) => n.toString(16).padStart(32, "0");

async function client(tag, seconds) {
  const u = uuid(0xb00000 + tag);
  const s = await hook({ op: "session", uuid: u });
  const tok = s.sessionToken;
  const auth = { authorization: `Bearer ${tok}` };
  await get("/v1/store/wallet", auth);
  const end = Date.now() + seconds * 1000;
  let heartbeats = 0, polls = 0;
  await post("/v1/heartbeat", { sessionToken: tok, wingsId: "phoenix" });
  heartbeats++;
  // A client with the socket up: a heartbeat every 300 s (so one here), and a 60 s safety-net poll.
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 60_000 / 4)); // poll four times a minute for a measurable sample
    await get("/v1/online?since=-1", auth);
    polls++;
  }
  return { tok, heartbeats, polls };
}

async function measure(label, clients, seconds) {
  await hook({ op: "sqlstats", reset: true });
  const t0 = Date.now();
  await Promise.all(Array.from({ length: clients }, (_, i) => client(i + 1, seconds)));
  const c = await hook({ op: "sqlstats" });
  const elapsed = (Date.now() - t0) / 1000;
  return { label, clients, elapsed: Number(elapsed.toFixed(1)), rows: c.rows, queries: c.queries };
}

(async () => {
  for (let i = 0; i < 300; i++) await hook({ op: "seed", uuid: uuid(0xc00000 + i), balance: 100 });
  const one = await measure("one client", 1, SECONDS);
  const two = await measure("two clients", 2, SECONDS);
  console.log(JSON.stringify({ one, two, seconds: SECONDS }, null, 2));
})();
