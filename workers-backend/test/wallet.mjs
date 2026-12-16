// Wallet tests against `wrangler dev` (BASE env, default http://localhost:8787). Offline claims only.
// Covers the three things the owner asked to be proven: the one-time catalog seed, buying with coins, and a
// re-claimed offline name never inheriting another install's wallet.
import "./guard.mjs"; // refuses to run against a deployed Worker - see the file
import { createHash, randomBytes } from "node:crypto";
const BASE = process.env.BASE ?? "http://localhost:8787";
let fails = 0;
const ok = (c, m, extra = "") => { console.log((c ? "PASS " : "FAIL ") + m + (extra ? "  [" + extra + "]" : "")); if (!c) fails++; };
const post = async (p, b, h = {}) => {
  const r = await fetch(BASE + p, { method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(b) });
  let j = null; try { j = await r.json(); } catch {}
  return { s: r.status, j };
};
const wallet = async (token) => {
  const r = await fetch(BASE + "/v1/store/wallet", { headers: { authorization: "Bearer " + token } });
  return { s: r.status, j: await r.json().catch(() => null) };
};
const offUuid = (n) => { const m = createHash("md5").update("OfflinePlayer:" + n).digest(); m[6] = (m[6] & 0x0f) | 0x30; m[8] = (m[8] & 0x3f) | 0x80; return m.toString("hex"); };
const claim = async (name, secret) => {
  const r = await post("/v1/session/offline-claim", { uuid: offUuid(name), username: name, secret, kind: "game" });
  return { status: r.s, token: r.j?.sessionToken, body: r.j };
};
const name = (p) => p + Math.floor(Math.random() * 1e6).toString().slice(0, 6);

// ---- the catalog: the prices the buy route uses come from here (or from COINS.prices)
const catalog = await (await fetch(BASE + "/v1/cosmetics/catalog")).json();
const items = (catalog.items ?? []).filter((i) => typeof i.price === "number");
const cheapest = items.slice().sort((a, b) => a.price - b.price)[0];
const dearest = items.slice().sort((a, b) => b.price - a.price)[0];
ok(!!cheapest && !!dearest, "catalog has priced items", `cheapest ${cheapest?.id} @${cheapest?.price}, dearest ${dearest?.id} @${dearest?.price}`);

// ---- 1. seed: the first wallet call runs the one-time grant, so accounts that already existed keep the catalog
const aName = name("SeedA");
const aSecret = randomBytes(24).toString("hex");
const a = await claim(aName, aSecret);
ok(a.status === 200 && !!a.token, "seed: account A claims a session");
let w = await wallet(a.token);
ok(w.s === 200 && w.j.balance === 600, "seed: A reads 600 (500 starting + 100 daily login)", `status ${w.s} balance ${w.j?.balance}`);
const seeded = (w.j.owned ?? []).length;
// The seed records that the catalog was seen; it no longer grants items (a fresh database used to hand the first
// account every catalog item). A new account therefore owns nothing.
ok(seeded === 0, "seed: a new account owns nothing", `owned ${seeded}`);

// a second read must not grant anything again
w = await wallet(a.token);
ok((w.j.owned ?? []).length === seeded, "seed: a second read does not grant twice", `owned ${(w.j.owned ?? []).length}`);

// ---- 2. a new account after the seed starts clean (no grant, buyable only)
const bName = name("BuyB");
const bSecret = randomBytes(24).toString("hex");
const b = await claim(bName, bSecret);
w = await wallet(b.token);
ok(w.s === 200 && w.j.balance === 600, "buy: new account B reads 600", `balance ${w.j?.balance}`);
ok((w.j.owned ?? []).length === 0, "buy: new account B owns nothing (the seed already ran)", `owned ${(w.j.owned ?? []).length}`);

// too expensive: refuse, do not charge
let r = await post("/v1/store/buy", { itemId: dearest.id }, { authorization: "Bearer " + b.token });
ok(r.s === 402 && /Not enough coins/.test(r.j?.error ?? ""), "buy: refuses an item above the balance with a clear error", `status ${r.s} error ${r.j?.error}`);
w = await wallet(b.token);
ok(w.j.balance === 600 && !(w.j.owned ?? []).includes(dearest.id), "buy: the refused buy charged nothing", `balance ${w.j?.balance}`);

// affordable: charge, grant, answer with the new balance
const price = cheapest.price;
r = await post("/v1/store/buy", { itemId: cheapest.id }, { authorization: "Bearer " + b.token });
ok(r.s === 200 && r.j?.alreadyOwned === false && r.j.balance === 600 - price, "buy: charges the price and returns the new balance", `status ${r.s} balance ${r.j?.balance} price ${price}`);
ok((r.j.owned ?? []).includes(cheapest.id), "buy: the item is in the owned list");
const afterBuy = r.j.balance;

// double tap: same item again, no second charge
r = await post("/v1/store/buy", { itemId: cheapest.id }, { authorization: "Bearer " + b.token });
ok(r.s === 200 && r.j?.alreadyOwned === true && r.j.balance === afterBuy, "buy: a second tap is idempotent and free", `status ${r.s} balance ${r.j?.balance}`);
w = await wallet(b.token);
ok(w.j.balance === afterBuy && (w.j.owned ?? []).filter((i) => i === cheapest.id).length === 1, "buy: one charge, one owned entry", `balance ${w.j?.balance}`);

// unknown item
r = await post("/v1/store/buy", { itemId: "no_such_item" }, { authorization: "Bearer " + b.token });
ok(r.s === 404, "buy: an item the store does not carry is refused", `status ${r.s}`);

// ---- 3. the wallet belongs to the account: re-claiming a name must not touch it (no wiping, no inheriting)
const cName = name("ClaimC");
const cFirst = randomBytes(24).toString("hex");
const c = await claim(cName, cFirst);
w = await wallet(c.token);
const cStart = w.j.balance;
r = await post("/v1/store/buy", { itemId: cheapest.id }, { authorization: "Bearer " + c.token });
ok(r.s === 200 && r.j.alreadyOwned === false, "claim: C buys an item first", `status ${r.s}`);
const cAfterBuy = r.j.balance;
const cOwned = (r.j.owned ?? []).length;
const cOther = randomBytes(24).toString("hex");
const cSecond = await claim(cName, cOther);
ok(cSecond.status === 200, "claim: another install claims the same name with a different secret");
w = await wallet(cSecond.token);
ok(w.j.balance === cAfterBuy, "claim: the wallet is keyed by the account, so the balance is unchanged by a re-claim", `balance ${w.j?.balance} vs ${cAfterBuy}`);
ok((w.j.owned ?? []).length === cOwned, "claim: a re-claim does not wipe the items either", `owned ${(w.j.owned ?? []).length} vs ${cOwned}`);
w = await wallet(c.token);
ok(w.s === 401, "claim: the older session of the same account ends (one live session per account and kind)", `status ${w.s}`);

// ---- 4. playtime: a burst of heartbeats inside the gap credits one, not the whole cap
const dName = name("BeatD");
const d = await claim(dName, randomBytes(24).toString("hex"));
w = await wallet(d.token);
const dBefore = w.j.balance;
for (let i = 0; i < 6; i++) await post("/v1/heartbeat", { sessionToken: d.token });
w = await wallet(d.token);
const dGain = w.j.balance - dBefore;
ok(dGain === 1, "playtime: six heartbeats in one go credit exactly one minute", `gain ${dGain}`);
for (let i = 0; i < 20; i++) await post("/v1/heartbeat", { sessionToken: d.token });
w = await wallet(d.token);
ok(w.j.balance - dBefore === 1, "playtime: a burst cannot take the daily cap", `gain ${w.j.balance - dBefore}`);


// ---- 5. the coin writes are relative and guarded: a double tap, a grant during a heartbeat, and a refusal
const eName = name("RaceE");
const e = await claim(eName, randomBytes(24).toString("hex"));
w = await wallet(e.token);
const eBefore = w.j.balance;
// (a) two taps at the same moment: one charge, one owned entry
const taps = await Promise.all([
  post("/v1/store/buy", { itemId: cheapest.id }, { authorization: "Bearer " + e.token }),
  post("/v1/store/buy", { itemId: cheapest.id }, { authorization: "Bearer " + e.token }),
]);
w = await wallet(e.token);
const charged = eBefore - w.j.balance;
ok(charged === cheapest.price, "race: two simultaneous taps charge the price once", `charged ${charged} for ${cheapest.price}`);
ok((w.j.owned ?? []).filter((i) => i === cheapest.id).length === 1, "race: two simultaneous taps leave one owned entry", `owned ${(w.j.owned ?? []).filter((i) => i === cheapest.id).length}`);

// (b) a grant landing while a heartbeat is in flight is not overwritten by it
const fName = name("RaceF");
const f = await claim(fName, randomBytes(24).toString("hex"));
await wallet(f.token);
const ADMIN = process.env.ADMIN_TOKEN ?? "";
if (ADMIN) {
  const grantTo = 4242;
  const [hb] = await Promise.all([
    post("/v1/heartbeat", { sessionToken: f.token }),
    post("/v1/admin/wallet", { username: fName, balance: grantTo }, { "x-admin-token": ADMIN }),
  ]);
  void hb;
  w = await wallet(f.token);
  // the grant is absolute and lands either just before or just after the credit; either way the balance must be the
  // grant value plus at most the one minute the heartbeat earned - never the pre-grant number.
  ok(w.j.balance === grantTo || w.j.balance === grantTo + 1, "race: a grant during a heartbeat is not overwritten", `balance ${w.j.balance} vs grant ${grantTo}`);
} else {
  console.log("SKIP race: a grant during a heartbeat (ADMIN_TOKEN not set)");
  fails++;
}

// (c) a buy the balance cannot cover writes nothing at all
const gName = name("RaceG");
const g = await claim(gName, randomBytes(24).toString("hex"));
w = await wallet(g.token);
const gBefore = w.j.balance;
const denied = await post("/v1/store/buy", { itemId: dearest.id }, { authorization: "Bearer " + g.token });
w = await wallet(g.token);
ok(denied.s === 402, "guard: an unaffordable buy is refused with 402", `status ${denied.s}`);
ok(w.j.balance === gBefore, "guard: an unaffordable buy leaves the balance untouched", `balance ${w.j.balance} vs ${gBefore}`);
ok(!(w.j.owned ?? []).includes(dearest.id), "guard: an unaffordable buy grants nothing");

console.log(fails === 0 ? "ALL WALLET TESTS PASSED" : `${fails} WALLET TEST(S) FAILED`);
process.exit(fails === 0 ? 0 : 1);
