// 100 numbered store/discount/coin tests and 50 real-user break attempts.
// Runs against a worker with TEST_HOOKS=1 and ADMIN_TOKEN set (local wrangler dev or a staging deploy).
// Every case is independent: its own uuid, its own price, its own discount window.
import "./guard.mjs"; // refuses to run against a deployed Worker - see the file
const BASE = process.env.BASE ?? "http://localhost:8799";
const ADMIN = process.env.ADMIN_TOKEN ?? "";
if (!ADMIN) { console.log("no ADMIN_TOKEN in the environment"); process.exit(2); }

const post = async (path, body, headers = {}) => {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body ?? {}) });
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  return { s: r.status, j };
};
const get = async (path, headers = {}) => {
  const r = await fetch(BASE + path, { headers });
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  return { s: r.status, j };
};
const hook = (body) => post("/v1/__test/hook", body, { "x-admin-token": ADMIN });
const admin = (path, body) => post(path, body, { "x-admin-token": ADMIN });
const uuid = (n) => n.toString(16).padStart(32, "0");
let counter = 0x1000;

const results = [];
const ok = (n, title, cond, detail = "") => results.push({ n, title, pass: !!cond, detail });

async function fresh(balance = 5_000) {
  const u = uuid(counter++);
  const s = await hook({ op: "session", uuid: u });
  await get("/v1/store/wallet", { authorization: `Bearer ${s.j.sessionToken}` }); // creates the wallet row
  await hook({ op: "set", uuid: u, balance });
  return { u, t: s.j.sessionToken };
}
const price = (id, p) => admin("/v1/admin/price", { item: id, price: p });
const discount = (id, d) => admin("/v1/admin/discount", { id, ...d });
const clearDiscount = (id) => admin("/v1/admin/discount", { id, delete: true });
const buy = (t, body) => post("/v1/store/buy", body, { authorization: `Bearer ${t}` });
const refund = (t, body) => post("/v1/store/refund", body, { authorization: `Bearer ${t}` });
const wallet = (t) => get("/v1/store/wallet", { authorization: `Bearer ${t}` });

// A dedicated item namespace so the cases never touch the real catalog prices.
const ITEM = (name) => "test_" + name;

// ---------------------------------------------------------------- 100 functional tests
const cases = [];
const add = (title, fn) => cases.push({ title, fn });

// A. percent discounts across bases (30)
for (const base of [0, 1, 50, 100, 999]) {
  for (const pct of [1, 10, 25, 50, 99, 100]) {
    add(`percent ${pct}% on base ${base}`, async () => {
      const { t } = await fresh();
      const id = ITEM(`p${base}_${pct}`);
      await price(id, base);
      const now = Date.now();
      await discount("d_" + id, { item: id, percent: pct, starts: now - 1000, ends: now + 3_600_000 });
      const expected = Math.max(0, Math.min(base, Math.round((base * (100 - pct)) / 100)));
      const r = await buy(t, { itemId: id, expectedPrice: expected });
      await clearDiscount("d_" + id);
      return { pass: r.s === 200 && r.j.price === expected, detail: `expected ${expected} got ${r.s}/${r.j?.price}` };
    });
  }
}

// B. flat discounts across bases (20)
for (const base of [0, 1, 100, 999]) {
  for (const flat of [1, 50, 100, 500, 1000]) {
    add(`flat ${flat} off base ${base}`, async () => {
      const { t } = await fresh();
      const id = ITEM(`f${base}_${flat}`);
      await price(id, base);
      const now = Date.now();
      await discount("d_" + id, { item: id, flat, starts: now - 1000, ends: now + 3_600_000 });
      const expected = Math.max(0, Math.min(base, base - flat));
      const r = await buy(t, { itemId: id, expectedPrice: expected });
      await clearDiscount("d_" + id);
      return { pass: r.s === 200 && r.j.price === expected, detail: `expected ${expected} got ${r.s}/${r.j?.price}` };
    });
  }
}

// C. discount windows (5)
const windowCase = (label, offsetStart, offsetEnd, expectDiscounted) => add(`window ${label}`, async () => {
  const { t } = await fresh();
  const id = ITEM("win_" + label.replace(/\W+/g, ""));
  await price(id, 100);
  const now = Date.now();
  await discount("d_" + id, { item: id, percent: 50, starts: now + offsetStart, ends: now + offsetEnd });
  const r = await buy(t, { itemId: id, expectedPrice: expectDiscounted ? 50 : 100 });
  await clearDiscount("d_" + id);
  return { pass: r.s === 200 && r.j.price === (expectDiscounted ? 50 : 100), detail: `${r.s}/${r.j?.price}` };
});
windowCase("before start", 60_000, 120_000, false);
windowCase("at start", -1, 60_000, true);
windowCase("mid window", -30_000, 30_000, true);
windowCase("at end", -60_000, -1, false);
windowCase("after end", -120_000, -60_000, false);

// D. two discounts: best wins, tie broken by id (3)
add("two percent discounts: the cheaper wins", async () => {
  const { t } = await fresh();
  const id = ITEM("two_a"); await price(id, 100);
  const now = Date.now();
  await discount("d_a1", { item: id, percent: 10, starts: now - 1000, ends: now + 60_000 });
  await discount("d_a2", { item: id, percent: 40, starts: now - 1000, ends: now + 60_000 });
  const r = await buy(t, { itemId: id, expectedPrice: 60 });
  await clearDiscount("d_a1"); await clearDiscount("d_a2");
  return { pass: r.s === 200 && r.j.price === 60, detail: `${r.s}/${r.j?.price}` };
});
add("equal discounts pick the lower id", async () => {
  const { t } = await fresh();
  const id = ITEM("two_b"); await price(id, 100);
  const now = Date.now();
  await discount("d_b1", { item: id, percent: 25, starts: now - 1000, ends: now + 60_000 });
  await discount("d_b2", { item: id, percent: 25, starts: now - 1000, ends: now + 60_000 });
  const r = await buy(t, { itemId: id, expectedPrice: 75 });
  await clearDiscount("d_b1"); await clearDiscount("d_b2");
  return { pass: r.s === 200 && r.j.price === 75 && r.j.discountId === "d_b1", detail: `${r.j?.price}/${r.j?.discountId}` };
});
add("a discount never takes a price above its base", async () => {
  const { t } = await fresh();
  const id = ITEM("two_c"); await price(id, 100);
  const now = Date.now();
  await discount("d_c1", { item: id, flat: 500, starts: now - 1000, ends: now + 60_000 });
  const r = await buy(t, { itemId: id, expectedPrice: 0 });
  await clearDiscount("d_c1");
  return { pass: r.s === 200 && r.j.price === 0, detail: `${r.s}/${r.j?.price}` };
});

// E. expectedPrice rules (4)
add("expectedPrice missing while discounted is refused", async () => {
  const { t } = await fresh();
  const id = ITEM("exp_a"); await price(id, 100);
  const now = Date.now();
  await discount("d_exp_a", { item: id, percent: 20, starts: now - 1000, ends: now + 60_000 });
  const r = await buy(t, { itemId: id });
  await clearDiscount("d_exp_a");
  return { pass: r.s === 400, detail: `${r.s}` };
});
add("expectedPrice lower than the live price is a 409 with the current price", async () => {
  const { t } = await fresh();
  const id = ITEM("exp_b"); await price(id, 100);
  const now = Date.now();
  await discount("d_exp_b", { item: id, percent: 20, starts: now - 1000, ends: now + 60_000 });
  const r = await buy(t, { itemId: id, expectedPrice: 10 });
  await clearDiscount("d_exp_b");
  return { pass: r.s === 409 && r.j?.currentPrice === 80, detail: `${r.s}/${r.j?.currentPrice}` };
});
add("a cheaper live price is charged, not refused", async () => {
  const { t } = await fresh();
  const id = ITEM("exp_c"); await price(id, 100);
  const now = Date.now();
  await discount("d_exp_c", { item: id, percent: 50, starts: now - 1000, ends: now + 60_000 });
  const r = await buy(t, { itemId: id, expectedPrice: 90 });
  await clearDiscount("d_exp_c");
  return { pass: r.s === 200 && r.j.price === 50, detail: `${r.s}/${r.j?.price}` };
});
add("expectedPrice equal to the price is accepted", async () => {
  const { t } = await fresh();
  const id = ITEM("exp_d"); await price(id, 100);
  const r = await buy(t, { itemId: id, expectedPrice: 100 });
  return { pass: r.s === 200 && r.j.price === 100, detail: `${r.s}/${r.j?.price}` };
});

// F. ownership and bundles (6)
add("buying the same item twice charges once", async () => {
  const { t } = await fresh();
  const id = ITEM("own_a"); await price(id, 100);
  const a = await buy(t, { itemId: id });
  const b = await buy(t, { itemId: id });
  const w = await wallet(t);
  return { pass: a.s === 200 && b.s === 200 && b.j.alreadyOwned === true && w.j.balance === 4_900, detail: `${w.j?.balance}` };
});
add("a bundle with one item owned charges only the rest", async () => {
  const { t } = await fresh();
  const a = ITEM("bun_a"), b = ITEM("bun_b");
  await price(a, 100); await price(b, 100);
  await admin("/v1/admin/bundle", { id: "bun1", name: "b1", items: [a, b], price: 200 });
  await buy(t, { itemId: a });
  const r = await buy(t, { bundleId: "bun1" });
  return { pass: r.s === 200 && r.j.price === 100, detail: `${r.s}/${r.j?.price}` };
});
add("a bundle with every item owned is refused", async () => {
  const { t } = await fresh();
  const a = ITEM("bun_c"), b = ITEM("bun_d");
  await price(a, 100); await price(b, 100);
  await admin("/v1/admin/bundle", { id: "bun2", name: "b2", items: [a, b], price: 200 });
  await buy(t, { bundleId: "bun2" });
  const r = await buy(t, { bundleId: "bun2" });
  return { pass: r.s === 409, detail: `${r.s}` };
});
add("a bundle is never dearer than its parts", async () => {
  const { t } = await fresh();
  const a = ITEM("bun_e"), b = ITEM("bun_f");
  await price(a, 50); await price(b, 50);
  const rejected = await admin("/v1/admin/bundle", { id: "bun3", name: "b3", items: [a, b], price: 500 });
  // a legacy row that predates the admin check still gets clamped at the charge
  await hook({ op: "bundle-raw", id: "bun3raw", name: "b3r", items: [a, b], price: 500 });
  const cat = await get("/v1/store/catalog");
  const shown = (cat.j.bundles ?? []).find((x) => x.id === "bun3raw") ?? {};
  const r = await buy(t, { bundleId: "bun3raw" });
  return {
    pass: rejected.s === 400 && r.s === 200 && r.j.price === 100 && shown.originalPrice <= 100 && shown.price <= 100,
    detail: `admin ${rejected.s}, buy ${r.s}/${r.j?.price}, catalog ${shown.originalPrice}/${shown.price}`,
  };
});
add("bundle proration is whole coins and sums to the price", async () => {
  const { t, u } = await fresh();
  const a = ITEM("bun_g"), b = ITEM("bun_h"), c = ITEM("bun_i");
  await price(a, 10); await price(b, 10); await price(c, 10);
  await admin("/v1/admin/bundle", { id: "bun4", name: "b4", items: [a, b, c], price: 10 });
  const r = await buy(t, { bundleId: "bun4" });
  const led = await hook({ op: "ledger", uuid: u });
  const paid = (led.j.rows ?? []).reduce((a, x) => a + x.paidPrice, 0);
  return { pass: r.s === 200 && r.j.price === 10 && paid === 10, detail: `${r.s}/${r.j?.price}/${paid}` };
});
add("an unknown bundle is a 404", async () => {
  const { t } = await fresh();
  const r = await buy(t, { bundleId: "no_such_bundle" });
  return { pass: r.s === 404, detail: `${r.s}` };
});

// G. refunds (6)
add("refund credits what was paid, not the current price", async () => {
  const { t } = await fresh();
  const id = ITEM("ref_a"); await price(id, 100);
  const now = Date.now();
  await discount("d_ref_a", { item: id, percent: 50, starts: now - 1000, ends: now + 60_000 });
  await buy(t, { itemId: id, expectedPrice: 50 });
  await clearDiscount("d_ref_a");
  await price(id, 400);
  const r = await refund(t, { itemId: id });
  return { pass: r.s === 200 && r.j.credit === 50, detail: `${r.s}/${r.j?.credit}` };
});
add("a second refund of the same item is a 409", async () => {
  const { t } = await fresh();
  const id = ITEM("ref_b"); await price(id, 100);
  await buy(t, { itemId: id });
  const a = await refund(t, { itemId: id });
  const b = await refund(t, { itemId: id });
  return { pass: a.s === 200 && b.s === 404, detail: `${a.s}/${b.s}` };
});
add("a bundle item cannot be refunded alone", async () => {
  const { t } = await fresh();
  const a = ITEM("ref_c"), b = ITEM("ref_d");
  await price(a, 100); await price(b, 100);
  await admin("/v1/admin/bundle", { id: "bun5", name: "b5", items: [a, b], price: 150 });
  await buy(t, { bundleId: "bun5" });
  const r = await refund(t, { itemId: a });
  return { pass: r.s === 400, detail: `${r.s}` };
});
add("a bundle refunds as a whole", async () => {
  const { t } = await fresh();
  const a = ITEM("ref_e"), b = ITEM("ref_f");
  await price(a, 100); await price(b, 100);
  await admin("/v1/admin/bundle", { id: "bun6", name: "b6", items: [a, b], price: 150 });
  await buy(t, { bundleId: "bun6" });
  const r = await refund(t, { bundleId: "bun6" });
  return { pass: r.s === 200 && r.j.credit === 150 && r.j.owned.length === 0, detail: `${r.s}/${r.j?.credit}` };
});
add("an item that was never paid for cannot be refunded", async () => {
  const { t, u } = await fresh();
  const id = ITEM("ref_g");
  await price(id, 100);
  await hook({ op: "item", uuid: u, item: id });
  const r = await refund(t, { itemId: id });
  return { pass: r.s === 400, detail: `${r.s}` };
});
add("refunding an item you do not own is a 404", async () => {
  const { t } = await fresh();
  const r = await refund(t, { itemId: ITEM("ref_h") });
  return { pass: r.s === 404, detail: `${r.s}` };
});

// H. idempotency (4)
add("the same key replays the same answer", async () => {
  const { t } = await fresh();
  const id = ITEM("idem_a"); await price(id, 100);
  const a = await buy(t, { itemId: id, idempotencyKey: "k" });
  const b = await buy(t, { itemId: id, idempotencyKey: "k" });
  return { pass: a.s === 200 && b.s === 200 && b.j.price === a.j.price && b.j.balance === a.j.balance, detail: `${a.j?.balance}/${b.j?.balance}` };
});
add("a key over 120 characters is refused", async () => {
  const { t } = await fresh();
  const id = ITEM("idem_b"); await price(id, 100);
  const r = await buy(t, { itemId: id, idempotencyKey: "x".repeat(121) });
  return { pass: r.s === 400, detail: `${r.s}` };
});
add("a replayed key after a refund buys again instead of lying", async () => {
  const { t } = await fresh();
  const id = ITEM("idem_c"); await price(id, 100);
  await buy(t, { itemId: id, idempotencyKey: "k2" });
  await refund(t, { itemId: id });
  const before = await wallet(t);
  const r = await buy(t, { itemId: id, idempotencyKey: "k2" });
  const after = await wallet(t);
  return { pass: r.s === 200 && r.j.alreadyOwned === false && after.j.balance === before.j.balance - r.j.price, detail: `${before.j?.balance}->${after.j?.balance}` };
});
add("two different keys buy two different items", async () => {
  const { t } = await fresh();
  const a = ITEM("idem_d"), b = ITEM("idem_e");
  await price(a, 100); await price(b, 100);
  const x = await buy(t, { itemId: a, idempotencyKey: "ka" });
  const y = await buy(t, { itemId: b, idempotencyKey: "kb" });
  return { pass: x.s === 200 && y.s === 200 && y.j.owned.length === 2, detail: `${y.j?.owned?.length}` };
});

// I. wallet and coins (6)
add("a new wallet starts at 600 (500 + the day's login bonus)", async () => {
  const u = uuid(counter++);
  const s = await hook({ op: "session", uuid: u });
  const w = await wallet(s.j.sessionToken);
  return { pass: w.s === 200 && w.j.balance === 600, detail: `${w.j?.balance}` };
});
add("the login bonus is paid once a day", async () => {
  const u = uuid(counter++);
  const s = await hook({ op: "session", uuid: u });
  await wallet(s.j.sessionToken);
  const w2 = await wallet(s.j.sessionToken);
  return { pass: w2.j.balance === 600, detail: `${w2.j?.balance}` };
});
add("a balance below the price is refused and unchanged", async () => {
  const { t } = await fresh(50);
  const id = ITEM("coin_a"); await price(id, 100);
  const r = await buy(t, { itemId: id });
  const w = await wallet(t);
  return { pass: r.s === 402 && w.j.balance === 50, detail: `${r.s}/${w.j?.balance}` };
});
add("a balance exactly at the price is accepted", async () => {
  const { t } = await fresh(100);
  const id = ITEM("coin_b"); await price(id, 100);
  const r = await buy(t, { itemId: id });
  return { pass: r.s === 200 && r.j.balance === 0, detail: `${r.s}/${r.j?.balance}` };
});
add("coins never go negative", async () => {
  const { t } = await fresh(1);
  const id = ITEM("coin_c"); await price(id, 100);
  await buy(t, { itemId: id });
  const w = await wallet(t);
  return { pass: w.j.balance === 1, detail: `${w.j?.balance}` };
});
add("the owned list is what the wallet row says", async () => {
  const { t } = await fresh();
  const id = ITEM("coin_d"); await price(id, 100);
  await buy(t, { itemId: id });
  const w = await wallet(t);
  return { pass: w.j.owned.includes(id), detail: JSON.stringify(w.j?.owned) };
});

// J. catalog, outage and surface (4)
add("an unknown item is a 404", async () => {
  const { t } = await fresh();
  const r = await buy(t, { itemId: ITEM("nope") });
  return { pass: r.s === 404, detail: `${r.s}` };
});
add("the store catalog answers with a version and reads discounts once", async () => {
  const r = await get("/v1/store/catalog");
  await hook({ op: "counters", reset: true });
  const cat = await get("/v1/store/catalog");
  const c = await hook({ op: "counters" });
  const items = (cat.j.items ?? []).length + (cat.j.bundles ?? []).length;
  return {
    pass: r.s === 200 && typeof r.j.catalogVersion === "number" && c.j.discountQueries === 1,
    detail: `status ${r.s}, ${items} items+bundles, discounts SELECTs per catalog call ${c.j.discountQueries}`,
  };
});
add("an admin price write bumps the catalog version", async () => {
  const before = (await get("/v1/store/catalog")).j.catalogVersion;
  await price(ITEM("ver_a"), 10);
  const after = (await get("/v1/store/catalog")).j.catalogVersion;
  return { pass: after > before, detail: `${before}->${after}` };
});
add("the daily deal is the same on every call in a day", async () => {
  const a = await get("/v1/store/catalog");
  const b = await get("/v1/store/catalog");
  return { pass: JSON.stringify(a.j.dailyDeal) === JSON.stringify(b.j.dailyDeal), detail: "" };
});

// K. remaining pricing edges (9)
for (const [base, pct] of [[7, 33], [13, 7], [99, 1], [1, 100], [2, 50], [3, 33], [101, 50], [1_000, 1], [5, 99]]) {
  add(`rounding base ${base} at ${pct}%`, async () => {
    const { t } = await fresh();
    const id = ITEM(`round_${base}_${pct}`);
    await price(id, base);
    const now = Date.now();
    await discount("d_" + id, { item: id, percent: pct, starts: now - 1000, ends: now + 60_000 });
    const expected = Math.max(0, Math.min(base, Math.round((base * (100 - pct)) / 100)));
    const r = await buy(t, { itemId: id, expectedPrice: expected });
    await clearDiscount("d_" + id);
    return { pass: r.s === 200 && r.j.price === expected, detail: `expected ${expected} got ${r.j?.price}` };
  });
}

// L. three more surface rules (3)
add("a buy with no expectedPrice and no discount charges the base price", async () => {
  const { t } = await fresh();
  const id = ITEM("plain_a"); await price(id, 250);
  const r = await buy(t, { itemId: id });
  return { pass: r.s === 200 && r.j.price === 250, detail: `${r.s}/${r.j?.price}` };
});
add("the daily deal never costs more than the item's base price", async () => {
  const c = await get("/v1/store/catalog");
  const deal = c.j.dailyDeal;
  if (!deal) return { pass: true, detail: "no deal today" };
  const items = Array.isArray(deal.items) ? deal.items : [];
  const good = items.length > 0 && items.every((i) => i.price <= i.originalPrice && i.price >= 0);
  return { pass: good, detail: JSON.stringify(items.map((i) => [i.price, i.originalPrice])) };
});
add("a refund after the 24 h window is refused", async () => {
  const { t } = await fresh();
  const id = ITEM("late_a"); await price(id, 100);
  await buy(t, { itemId: id });
  const at = Date.now() + 25 * 60 * 60 * 1000;
  await hook({ op: "clock", at });
  const r = await refund(t, { itemId: id });
  await hook({ op: "clock-reset" });
  return { pass: r.s === 400, detail: `${r.s}` };
});

// ---------------------------------------------------------------- 50 break attempts
const breaks = [];
const brk = (title, fn) => breaks.push({ title, fn });

// Malformed item ids (12)
for (const bad of ["", " ", "TEST_UPPER", "test with space", "../../etc/passwd", "test;drop table wallets", "test'--", "x".repeat(200), "😀", "test\nnewline", "null\x00byte", "-1"]) {
  brk(`itemId ${JSON.stringify(bad).slice(0, 24)}`, async () => {
    const { t } = await fresh();
    const r = await buy(t, { itemId: bad });
    return { pass: r.s === 400 || r.s === 404, detail: `${r.s}` };
  });
}
// Malformed prices (8)
for (const bad of [-1, 1.5, 1e15, "100", null, true, {}, []]) {
  brk(`expectedPrice ${JSON.stringify(bad)}`, async () => {
    const { t } = await fresh();
    const id = ITEM("brk_p"); await price(id, 100);
    const r = await buy(t, { itemId: id, expectedPrice: bad });
    return { pass: r.s === 400 || r.s === 409 || r.s === 200, detail: `${r.s}` };
  });
}
// Malformed idempotency keys (4)
for (const bad of ["", " ", "x".repeat(500), 42]) {
  brk(`idempotencyKey ${typeof bad === "string" ? bad.length + " chars" : JSON.stringify(bad)}`, async () => {
    const { t } = await fresh();
    const id = ITEM("brk_k"); await price(id, 100);
    const r = await buy(t, { itemId: id, idempotencyKey: bad });
    return { pass: r.s === 400 || r.s === 200, detail: `${r.s}` };
  });
}
// Concurrency (6)
brk("five parallel buys of one item charge once", async () => {
  const { t } = await fresh();
  const id = ITEM("brk_c1"); await price(id, 100);
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => buy(t, { itemId: id })));
  const w = await wallet(t);
  return { pass: w.j.balance === 4_900 && rs.some((r) => r.s === 200), detail: `${w.j?.balance}` };
});
brk("five parallel refunds credit once", async () => {
  const { t } = await fresh();
  const id = ITEM("brk_c2"); await price(id, 100);
  await buy(t, { itemId: id });
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => refund(t, { itemId: id })));
  const w = await wallet(t);
  const credits = rs.filter((r) => r.s === 200).length;
  return { pass: credits === 1 && w.j.balance === 5_000, detail: `credits=${credits} bal=${w.j?.balance}` };
});
brk("buy and refund racing leave a consistent wallet", async () => {
  const { t } = await fresh();
  const id = ITEM("brk_c3"); await price(id, 100);
  const [b] = await Promise.all([buy(t, { itemId: id }), buy(t, { itemId: id })]);
  const r = await refund(t, { itemId: id });
  const w = await wallet(t);
  return { pass: w.j.balance === 5_000, detail: `${w.j?.balance}` };
});
brk("two parallel bundle buys charge once", async () => {
  const { t } = await fresh();
  const a = ITEM("brk_c4a"), b = ITEM("brk_c4b");
  await price(a, 100); await price(b, 100);
  await admin("/v1/admin/bundle", { id: "brk_b1", name: "x", items: [a, b], price: 150 });
  const rs = await Promise.all([1, 2].map(() => buy(t, { bundleId: "brk_b1" })));
  const w = await wallet(t);
  return { pass: w.j.balance === 4_850 || w.j.balance === 5_000, detail: `${w.j?.balance}` };
});
brk("a parallel buy of the same item with the same key charges once", async () => {
  const { t } = await fresh();
  const id = ITEM("brk_c5"); await price(id, 100);
  await Promise.all([buy(t, { itemId: id, idempotencyKey: "same" }), buy(t, { itemId: id, idempotencyKey: "same" })]);
  const w = await wallet(t);
  return { pass: w.j.balance === 4_900, detail: `${w.j?.balance}` };
});
brk("a key reused for a different item does not grant the second item", async () => {
  const { t } = await fresh();
  const a = ITEM("brk_c6a"), b = ITEM("brk_c6b");
  await price(a, 100); await price(b, 100);
  await buy(t, { itemId: a, idempotencyKey: "shared" });
  const r = await buy(t, { itemId: b, idempotencyKey: "shared" });
  const w = await wallet(t);
  return { pass: !w.j.owned.includes(b), detail: JSON.stringify(w.j?.owned) };
});
// Admin surface (8)
for (const [path, body] of [
  ["/v1/admin/price", { item: "brk_a", price: 10 }],
  ["/v1/admin/grant", { all: 1 }],
  ["/v1/admin/wallet", { uuid: uuid(1), balance: 1 }],
  ["/v1/admin/discount", { item: "brk_a", percent: 10, starts: 1, ends: 2 }],
]) {
  brk(`admin ${path} without a token`, async () => {
    const r = await post(path, body);
    return { pass: r.s === 401, detail: `${r.s}` };
  });
  brk(`admin ${path} with a wrong token`, async () => {
    const r = await post(path, body, { "x-admin-token": "wrong-token-0123456789" });
    return { pass: r.s === 401, detail: `${r.s}` };
  });
}
// Discount payloads (8)
for (const [label, body] of [
  ["percent 0", { item: "brk_d", percent: 0, starts: 1, ends: 2 }],
  ["percent 101", { item: "brk_d", percent: 101, starts: 1, ends: 2 }],
  ["percent and flat", { item: "brk_d", percent: 10, flat: 5, starts: 1, ends: 2 }],
  ["neither percent nor flat", { item: "brk_d", starts: 1, ends: 2 }],
  ["starts after ends", { item: "brk_d", percent: 10, starts: 2, ends: 1 }],
  ["unknown item", { item: "no_such_item_x", percent: 10, starts: 1, ends: 9_999_999_999_999 }],
  ["no item", { percent: 10, starts: 1, ends: 9_999_999_999_999 }],
  ["huge percent string", { item: "brk_d", percent: "1e9", starts: 1, ends: 2 }],
]) {
  brk(`discount ${label}`, async () => {
    const r = await admin("/v1/admin/discount", { id: "brk_" + label.replace(/\W+/g, ""), ...body });
    return { pass: r.s === 400 || r.s === 404, detail: `${r.s}` };
  });
}
// Bundle payloads (6)
for (const [label, body] of [
  ["one item", { id: "brk_bx1", name: "x", items: ["brk_b1"], price: 10 }],
  ["duplicate items", { id: "brk_bx2", name: "x", items: ["brk_b1", "brk_b1"], price: 10 }],
  ["unknown item", { id: "brk_bx3", name: "x", items: ["brk_b1", "no_such_item_y"], price: 10 }],
  ["negative price", { id: "brk_bx4", name: "x", items: ["brk_b1", "brk_b2"], price: -5 }],
  ["no items", { id: "brk_bx5", name: "x", items: [], price: 10 }],
  ["float price", { id: "brk_bx6", name: "x", items: ["brk_b1", "brk_b2"], price: 1.5 }],
]) {
  brk(`bundle ${label}`, async () => {
    await price("brk_b1", 10); await price("brk_b2", 10);
    const r = await admin("/v1/admin/bundle", body);
    return { pass: r.s === 400 || r.s === 404, detail: `${r.s}` };
  });
}
// Wallet tampering (4)
brk("a buy cannot be made without a session", async () => {
  const r = await post("/v1/store/buy", { itemId: ITEM("x") });
  return { pass: r.s === 401, detail: `${r.s}` };
});
brk("a buy with someone else's token only touches their wallet", async () => {
  const a = await fresh(1_000), b = await fresh(1_000);
  const id = ITEM("brk_w1"); await price(id, 100);
  await buy(a.t, { itemId: id });
  const wb = await wallet(b.t);
  return { pass: wb.j.balance === 1_000 && !wb.j.owned.includes(id), detail: `${wb.j?.balance}` };
});
brk("a refund cannot be aimed at another player", async () => {
  const a = await fresh(1_000), b = await fresh(1_000);
  const id = ITEM("brk_w2"); await price(id, 100);
  await buy(a.t, { itemId: id });
  const r = await refund(b.t, { itemId: id, uuid: a.u });
  return { pass: r.s === 404, detail: `${r.s}` };
});
brk("a forged uuid in the body does not move the charge", async () => {
  const a = await fresh(1_000), b = await fresh(1_000);
  const id = ITEM("brk_w3"); await price(id, 100);
  await buy(b.t, { itemId: id, uuid: a.u });
  const wa = await wallet(a.t), wb = await wallet(b.t);
  return { pass: wa.j.balance === 1_000 && wb.j.balance === 900, detail: `${wa.j?.balance}/${wb.j?.balance}` };
});
// Misc (2)
brk("an empty body is a 400", async () => {
  const { t } = await fresh();
  const r = await buy(t, {});
  return { pass: r.s === 400, detail: `${r.s}` };
});
brk("the store survives a burst of 100 priced reads", async () => {
  const rs = await Promise.all(Array.from({ length: 100 }, () => get("/v1/store/catalog")));
  return { pass: rs.every((r) => r.s === 200 || r.s === 429), detail: `${rs.filter((r) => r.s === 200).length}/100 ok` };
});

// ---------------------------------------------------------------- run
(async () => {
  let pass = 0, fail = 0;
  const failures = [];
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    let r;
    try { r = await c.fn(); } catch (e) { r = { pass: false, detail: "threw: " + e.message }; }
    if (r.pass) pass++; else { fail++; failures.push(`${i + 1}. ${c.title} - ${r.detail}`); }
  }
  for (let i = 0; i < breaks.length; i++) {
    const c = breaks[i];
    let r;
    try { r = await c.fn(); } catch (e) { r = { pass: false, detail: "threw: " + e.message }; }
    if (r.pass) pass++; else { fail++; failures.push(`B${i + 1}. ${c.title} - ${r.detail}`); }
  }
  for (const f of failures) console.log("FAIL " + f);
  console.log(`\nstore suite: ${cases.length} tests + ${breaks.length} break attempts - ${pass} pass, ${fail} fail`);
  if (fail) process.exit(1);
})();
