// Rows-read measurement for the polling path. Seeds wallets, puts one player online, then polls /v1/online.
const BASE = process.env.BASE ?? "http://localhost:8799";
const ADMIN = process.env.ADMIN_TOKEN ?? "";
const POLLS = Number(process.env.POLLS ?? "50");
const WALLETS = Number(process.env.WALLETS ?? "300");

const hook = async (body) => (await fetch(BASE + "/v1/__test/hook", { method: "POST", headers: { "content-type": "application/json", "x-admin-token": ADMIN }, body: JSON.stringify(body) })).json();
const get = (p, h = {}) => fetch(BASE + p, { headers: h });
const post = (p, body, h = {}) => fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) });

const uuid = (n) => n.toString(16).padStart(32, "0");

(async () => {
  // A player base, so a table scan costs something: 300 wallet rows.
  for (let i = 0; i < WALLETS; i++) await hook({ op: "seed", uuid: uuid(0x500000 + i), balance: 100 });
  // One player actually online.
  const me = uuid(0x600001);
  const s = await hook({ op: "session", uuid: me });
  await get("/v1/store/wallet", { authorization: `Bearer ${s.sessionToken}` });
  await post("/v1/heartbeat", { sessionToken: s.sessionToken, wingsId: "phoenix" });

  await hook({ op: "counters", reset: true });
  const t0 = Date.now();
  for (let i = 0; i < POLLS; i++) await get("/v1/online?since=-1");
  const ms = Date.now() - t0;
  const c = await hook({ op: "counters" });

  const perPollRows = c.plusLookupRows / POLLS;
  const perPollQueries = c.plusLookupQueries / POLLS;
  // A client polls /v1/online every 2 s: 30 polls a minute.
  const perMinute = perPollRows * 30;
  console.log(JSON.stringify({
    wallets: WALLETS,
    polls: POLLS,
    ms,
    plusLookupRows: c.plusLookupRows,
    plusLookupQueries: c.plusLookupQueries,
    rowsPerPoll: Number(perPollRows.toFixed(2)),
    queriesPerPoll: Number(perPollQueries.toFixed(2)),
    rowsPerClientMinute: Math.round(perMinute),
    freeTierDaysAt10Clients: perMinute > 0 ? Number((5_000_000 / (perMinute * 10)).toFixed(2)) : null,
  }, null, 2));
})();
