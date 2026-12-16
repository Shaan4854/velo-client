// Group 1 (tests 1-14): price stacking, rounding and bounds.
// Policy under test (owner's rule): the best SINGLE discount wins, nothing is ever additive, and the result is clamped
// to [0, base]. A percent discount rounds the discounted price; a flat discount comes off the base price.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  test, eq, near, truthy, falsy, gte, lte, account, wallet, buy, catalog, seed, adminSet,
  adminPrice, adminDiscount, clearDiscounts, facts, now, DAY,
} from "./lib.mjs";

const G = 1;

// Items outside today's daily deal, so a test's own discount is the only one in play.
let pool = null;
async function pick(n = 4) {
  if (!pool) {
    const f = await facts();
    const deal = new Set((f.body?.dailyDeal?.items ?? []).map((i) => i.id));
    pool = f.priced.filter((i) => !deal.has(i.id)).map((i) => i.id);
  }
  return pool.slice(0, n);
}

async function withBalance(prefix, amount) {
  const a = await account(prefix);
  await wallet(a.token); // settle the once-a-day login bonus first, so the amount below is exact
  await adminSet({ uuid: a.uuid }, amount);
  return a;
}

const window = () => ({ starts: now() - 60_000, ends: now() + 3_600_000 });

test(1, G, "50% and 60% together never go negative: the best single discount applies", "FM1", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 50, label: "daily", ...window() });
  await adminDiscount({ item: id, percent: 60, label: "weekend", ...window() });
  const a = await withBalance("D1a", 1500);
  const cat = await catalog(a.token);
  const row = (cat.j.items ?? []).find((i) => i.id === id);
  eq(row.price, 400, "60% wins, no stacking");
  gte(row.price, 0, "never negative");
  const r = await buy(a.token, { itemId: id, expectedPrice: 400 });
  eq(r.s, 200, "buy status");
  eq(r.j.balance, 1100, "charged 400, not -100");
  eq((await wallet(a.token)).j.balance, 1100, "stored balance");
});

test(2, G, "the buy names the discount that applied", "FM1 FM2", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 50, label: "daily", ...window() });
  const sale = await adminDiscount({ item: id, percent: 60, label: "weekend", ...window() });
  const a = await withBalance("D1b", 1500);
  const r = await buy(a.token, { itemId: id, expectedPrice: 400 });
  eq(r.s, 200, "status");
  eq(r.j.paidPrice, 400, "paid the single best price");
  eq(r.j.discountId, sale.j.id, "the 60% sale is the one that applied");
  eq(r.j.balance, 1100, "balance");
});

test(3, G, "the catalog and the buy agree on one price (never a multiplied one)", "FM2", async () => {
  // The doc's test 3 expects 560 from 20% * 30%; the owner's rule is best-single, so the answer must be 700 in both
  // places. The point of the test - catalog and debit never disagree - is what is asserted.
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 20, ...window() });
  await adminDiscount({ item: id, percent: 30, ...window() });
  const a = await withBalance("D1c", 1500);
  const cat = await catalog(a.token);
  const price = (cat.j.items ?? []).find((i) => i.id === id).price;
  eq(price, 700, "best single discount, not 560");
  const r = await buy(a.token, { itemId: id, expectedPrice: price });
  eq(r.s, 200, "buy status");
  eq(r.j.paidPrice, price, "the debit equals the catalog price");
  eq(r.j.balance, 1500 - price, "balance");
});

test(4, G, "flat and percent on one item resolve to the same price every time", "FM3", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 50, ...window() });
  await adminDiscount({ item: id, flat: 200, ...window() });
  const a = await withBalance("D1d", 1500);
  const seen = [];
  for (let i = 0; i < 3; i++) seen.push((await catalog(a.token)).j.items.find((x) => x.id === id).price);
  eq(new Set(seen).size, 1, "one price across three reads");
  eq(seen[0], 500, "the percent cut is the bigger one, so it wins");
});

test(5, G, "a bundle never drops below its own floor when sales are live", "FM4", async () => {
  const f = await facts();
  const ids = await pick(3);
  await clearDiscounts();
  const b = await (await import("./lib.mjs")).adminBundle({ id: "bnd_g1e", name: "Summer", items: ids, price: 1000 });
  eq(b.s, 200, "bundle created");
  await adminDiscount({ item: ids[0], percent: 50, ...window() });
  await adminDiscount({ item: ids[1], percent: 50, ...window() });
  await adminDiscount({ item: "bnd_g1e", percent: 50, ...window() });
  const a = await withBalance("D1e", 5000);
  const cat = await catalog(a.token);
  const bundle = (cat.j.bundles ?? []).find((x) => x.id === "bnd_g1e");
  truthy(bundle, "the bundle is in the catalog");
  eq(bundle.price, 500, "the bundle's own single discount applies, once");
  gte(bundle.price, 0, "never negative");
  const r = await buy(a.token, { bundleId: "bnd_g1e", expectedPrice: bundle.price });
  eq(r.s, 200, "buy status");
  eq(r.j.balance, 4500, "charged the bundle price once");
  void f;
});

test(6, G, "two sales on one item answer the same price every time", "FM5", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 20, ...window() });
  await adminDiscount({ item: id, percent: 35, ...window() });
  const a = await withBalance("D1f", 2000);
  const prices = [];
  for (let i = 0; i < 5; i++) prices.push((await catalog(a.token)).j.items.find((x) => x.id === id).price);
  eq(new Set(prices).size, 1, "one price across five reads");
  eq(prices[0], 650, "35% wins");
  const r = await buy(a.token, { itemId: id, expectedPrice: 650 });
  eq(r.s, 200, "buy status");
  eq(r.j.paidPrice, 650, "charged 650");
});

test(7, G, "33% off 100 is one integer everywhere, and an exact balance buys it", "FM6", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 100);
  await adminDiscount({ item: id, percent: 33, ...window() });
  const a = await withBalance("D1g", 67);
  const price = (await catalog(a.token)).j.items.find((x) => x.id === id).price;
  eq(price, 67, "rounded discounted price");
  const r = await buy(a.token, { itemId: id, expectedPrice: price });
  eq(r.s, 200, "exact balance buys");
  eq(r.j.balance, 0, "balance is exactly zero");
  eq((await wallet(a.token)).j.balance, 0, "stored balance agrees");
});

test(8, G, "15% off 99 stays an integer and matches the debit", "FM6", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 99);
  await adminDiscount({ item: id, percent: 15, ...window() });
  const a = await withBalance("D1h", 200);
  const price = (await catalog(a.token)).j.items.find((x) => x.id === id).price;
  truthy(Number.isInteger(price), `price is an integer: ${price}`);
  const r = await buy(a.token, { itemId: id, expectedPrice: price });
  eq(r.s, 200, "status");
  eq(r.j.balance, 200 - price, "the debit matches the shown price");
});

test(9, G, "a flat discount bigger than the price clamps to zero", "FM7", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 300);
  await adminDiscount({ item: id, flat: 500, ...window() });
  const a = await withBalance("D1i", 600);
  const price = (await catalog(a.token)).j.items.find((x) => x.id === id).price;
  eq(price, 0, "clamped to zero, never -200");
  const r = await buy(a.token, { itemId: id, expectedPrice: 0 });
  eq(r.s, 200, "status");
  eq(r.j.balance, 600, "balance never grows");
  truthy((r.j.owned ?? []).includes(id), "the item is owned");
});

test(10, G, "a 100% discount costs nothing and still grants the item", "FM7", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 500);
  await adminDiscount({ item: id, percent: 100, ...window() });
  const a = await withBalance("D1j", 0);
  const r = await buy(a.token, { itemId: id, expectedPrice: 0 });
  eq(r.s, 200, "status");
  eq(r.j.balance, 0, "balance unchanged");
  truthy((r.j.owned ?? []).includes(id), "owned");
});

test(11, G, "a zero-price item discounted stays zero with no NaN", "FM8", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 0);
  await adminDiscount({ item: id, percent: 50, ...window() });
  const a = await withBalance("D1k", 600);
  const cat = await catalog(a.token);
  const row = cat.j.items.find((x) => x.id === id);
  eq(row.price, 0, "price stays zero");
  eq(row.percentOff, 0, "percentOff is 0, not NaN");
  truthy(Number.isFinite(row.percentOff), "no NaN in the answer");
  const r = await buy(a.token, { itemId: id, expectedPrice: 0 });
  eq(r.s, 200, "status");
  eq(r.j.balance, 600, "balance unchanged");
});

test(12, G, "one coin short of the discounted price is refused", "FM6", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 50, ...window() });
  const a = await withBalance("D1l", 499);
  const r = await buy(a.token, { itemId: id, expectedPrice: 500 });
  eq(r.s, 402, "status");
  eq(r.j.currentPrice, 500, "the answer says what it costs");
  eq((await wallet(a.token)).j.balance, 499, "balance untouched");
  falsy((await wallet(a.token)).j.owned.includes(id), "not owned");
});

test(13, G, "an exact discounted balance buys the item", "FM6", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 50, ...window() });
  const a = await withBalance("D1m", 500);
  const r = await buy(a.token, { itemId: id, expectedPrice: 500 });
  eq(r.s, 200, "status");
  eq(r.j.balance, 0, "balance zero");
  truthy((r.j.owned ?? []).includes(id), "owned");
});

test(14, G, "a 17% discount on 777 debits a whole number", "FM6", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 777);
  await adminDiscount({ item: id, percent: 17, ...window() });
  const a = await withBalance("D1n", 1000);
  const price = (await catalog(a.token)).j.items.find((x) => x.id === id).price;
  truthy(Number.isInteger(price), `integer price: ${price}`);
  eq(price, 645, "round(777 * 83 / 100)");
  const r = await buy(a.token, { itemId: id, expectedPrice: price });
  eq(r.s, 200, "status");
  const bal = (await wallet(a.token)).j.balance;
  eq(bal, 1000 - price, "balance is an integer delta");
  truthy(Number.isInteger(bal), "stored balance is an integer");
  void near;
  void DAY;
  void seed;
});
