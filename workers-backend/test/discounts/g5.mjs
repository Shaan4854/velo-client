// Group 5 (tests 59-74): admin price and discount changes while a sale is live.
// Divergences from the doc, asserted as they are: the admin secret is the x-admin-token header against ADMIN_TOKEN
// (not a Bearer ADMIN_KEY), and the bulk route is POST /v1/admin/pricing-batch.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  test, eq, truthy, falsy, lte, gte, account, wallet, buy, catalog, ledger, adminSet, adminPrice,
  adminDiscount, adminDiscountDelete, adminBatch, adminBundle, adminItemDelete, clearDiscounts, clearBundles,
  clearPrices, facts, now, freezeClock, resetClock, post, get, catalogVersion, discounts, bearer,
} from "./lib.mjs";

const G = 5;
let pool = null;
async function pick(n = 3) {
  if (!pool) {
    const f = await facts();
    const deal = new Set((f.body?.dailyDeal?.items ?? []).map((i) => i.id));
    pool = f.priced.filter((i) => !deal.has(i.id)).map((i) => i.id);
  }
  return pool.slice(0, n);
}
async function withBalance(prefix, amount) {
  const a = await account(prefix);
  await wallet(a.token);
  await adminSet({ uuid: a.uuid }, amount);
  return a;
}
const sale = (percent, extra = {}) => ({ item: undefined, percent, starts: now() - 1_000, ends: now() + 600_000, ...extra });

test(59, G, "an admin raising the base price mid-sale answers PRICE_CHANGED to the old price", "FM32", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 800);
  await adminDiscount({ item: id, percent: 50, starts: now() - 1_000, ends: now() + 600_000 });
  const a = await withBalance("D5a", 1000);
  eq((await catalog(a.token)).j.items.find((x) => x.id === id).price, 400, "the player sees 400");
  await adminPrice(id, 1200);
  const r = await buy(a.token, { itemId: id, expectedPrice: 400 });
  eq(r.s, 409, "status");
  eq(r.j.currentPrice, 600, "the live price is 50% of 1200");
  eq((await wallet(a.token)).j.balance, 1000, "never silently charged 600");
});

test(60, G, "an admin lowering the base price mid-sale charges the new cheaper price", "FM32", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 50, starts: now() - 1_000, ends: now() + 600_000 });
  const a = await withBalance("D5b", 1000);
  await adminPrice(id, 600);
  const r = await buy(a.token, { itemId: id, expectedPrice: 500 });
  eq(r.s, 200, "status");
  eq(r.j.paidPrice, 300, "charged the cheaper live price");
  eq(r.j.balance, 700, "balance");
});

test(61, G, "an admin deleting a discount while a buy is in flight never half-applies", "FM33", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const d = await adminDiscount({ item: id, percent: 50, starts: now() - 1_000, ends: now() + 600_000 });
  const a = await withBalance("D5c", 2000);
  const [del, bought] = await Promise.all([
    adminDiscountDelete(d.j.id),
    buy(a.token, { itemId: id, expectedPrice: 500 }),
  ]);
  eq(del.s, 200, "the delete landed");
  const w = (await wallet(a.token)).j;
  if (bought.s === 200) {
    eq(bought.j.paidPrice, 500, "bought at the sale price, the delete came after");
    eq(w.balance, 1500, "charged 500 once");
  } else {
    eq(bought.s, 409, "or the delete came first and the stale price was refused");
    eq(w.balance, 2000, "and nothing was charged");
  }
  truthy(w.owned.includes(id) === (bought.s === 200), "the item follows the outcome");
});

test(62, G, "admin rejects a percent above 100", "FM34", async () => {
  const [id] = await pick();
  const r = await adminDiscount({ item: id, percent: 105, starts: now(), ends: now() + 60_000 });
  eq(r.s, 400, "status");
  const rows = await discounts();
  falsy(rows.some((d) => d.percent === 105), "nothing stored");
});

test(63, G, "admin rejects a percent below 1 and a zero percent", "FM34", async () => {
  const [id] = await pick();
  eq((await adminDiscount({ item: id, percent: -10, starts: now(), ends: now() + 60_000 })).s, 400, "negative refused");
  eq((await adminDiscount({ item: id, percent: 0, starts: now(), ends: now() + 60_000 })).s, 400, "zero refused");
});

test(64, G, "admin rejects a negative flat discount", "FM34", async () => {
  const [id] = await pick();
  const r = await adminDiscount({ item: id, flat: -50, starts: now(), ends: now() + 60_000 });
  eq(r.s, 400, "status");
});

test(65, G, "admin rejects a window that ends before it starts", "FM34", async () => {
  const [id] = await pick();
  const r = await adminDiscount({ item: id, percent: 20, starts: now() + 60_000, ends: now() });
  eq(r.s, 400, "status");
});

test(66, G, "admin rejects a negative or fractional base price", "FM35", async () => {
  const [id] = await pick();
  await adminPrice(id, 500);
  eq((await adminPrice(id, -1)).s, 400, "negative refused");
  eq((await adminPrice(id, 99.5)).s, 400, "fraction refused");
  const a = await withBalance("D5d", 1000);
  eq((await catalog(a.token)).j.items.find((x) => x.id === id).price, 500, "the old price is intact");
});

test(67, G, "deleting an item an active bundle sells is refused", "FM35", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g5a", name: "Summer", items: ids, price: 1200 });
  const r = await adminItemDelete(ids[0]);
  eq(r.s, 409, "status");
  truthy(/bundle/i.test(r.j.error), `error: ${r.j.error}`);
  const cat = await catalog();
  eq(cat.s, 200, "the catalog still answers");
});

test(68, G, "a price change is visible on the very next catalog read", "FM36", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const a = await withBalance("D5e", 2000);
  eq((await catalog(a.token)).j.items.find((x) => x.id === id).price, 1000, "before");
  const before = await catalogVersion();
  await adminPrice(id, 750);
  const after = await catalog(a.token);
  eq(after.j.items.find((x) => x.id === id).price, 750, "immediately 750, no cache to wait out");
  gte(after.j.catalogVersion, before + 1, "and the version moved");
});

test(69, G, "cancelling a sale restores full prices and bumps the version", "FM36 FM37", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const d = await adminDiscount({ item: id, percent: 50, starts: now() - 1_000, ends: now() + 600_000 });
  const a = await withBalance("D5f", 2000);
  const onSale = await catalog(a.token);
  eq(onSale.j.items.find((x) => x.id === id).price, 500, "on sale");
  await adminDiscountDelete(d.j.id);
  const after = await catalog(a.token);
  eq(after.j.items.find((x) => x.id === id).price, 1000, "full price");
  gte(after.j.catalogVersion, onSale.j.catalogVersion + 1, "version bumped");
});

test(70, G, "the discount routes refuse a wrong secret and change nothing", "FM38", async () => {
  const [id] = await pick();
  const before = await discounts();
  const wrong = await post("/v1/admin/discount", { item: id, percent: 90, starts: now(), ends: now() + 60_000 }, { "x-admin-token": "wrong" });
  eq(wrong.s, 401, "wrong secret refused");
  const price = await post("/v1/admin/price", { item: id, price: 1 }, { "x-admin-token": "wrong" });
  eq(price.s, 401, "price route refused too");
  const after = await discounts();
  eq(after.length, before.length, "no discount rows added");
});

test(71, G, "no admin token at all is refused", "FM38", async () => {
  const [id] = await pick();
  const r = await post("/v1/admin/discount", { item: id, percent: 90, starts: now(), ends: now() + 60_000 }, {});
  eq(r.s, 401, "status");
});

test(72, G, "the admin discount route is ours, not the upstream passthrough", "FM38", async () => {
  const [id] = await pick();
  const r = await adminDiscount({ item: id, percent: 15, starts: now() - 1_000, ends: now() + 60_000 });
  eq(r.s, 200, "status");
  truthy(r.j.id, "it answered with a stored id");
  const rows = await discounts();
  truthy(rows.some((d) => d.id === r.j.id), "and the row is in the DO's own SQLite");
});

test(73, G, "editing a live discount changes the buy price immediately", "FM33 FM36", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const d = await adminDiscount({ item: id, percent: 20, starts: now() - 1_000, ends: now() + 600_000 });
  const a = await withBalance("D5g", 2000);
  eq((await catalog(a.token)).j.items.find((x) => x.id === id).price, 800, "20% first");
  await adminDiscount({ id: d.j.id, item: id, percent: 50, starts: now() - 1_000, ends: now() + 600_000 });
  eq((await catalog(a.token)).j.items.find((x) => x.id === id).price, 500, "50% straight away");
  const r = await buy(a.token, { itemId: id, expectedPrice: 500 });
  eq(r.s, 200, "buy status");
  eq(r.j.paidPrice, 500, "charged the new price");
});

test(74, G, "a batch price update is all-or-nothing", "FM33", async () => {
  const ids = await pick(2);
  await clearDiscounts();
  await clearPrices();
  await adminPrice(ids[0], 500);
  const bad = await adminBatch({ prices: [{ item: ids[0], price: 700 }, { item: ids[1], price: -5 }] });
  eq(bad.s, 400, "status");
  const a = await withBalance("D5h", 2000);
  eq((await catalog(a.token)).j.items.find((x) => x.id === ids[0]).price, 500, "the valid entry was rolled back too");
  const good = await adminBatch({ prices: [{ item: ids[0], price: 700 }, { item: ids[1], price: 900 }] });
  eq(good.s, 200, "a valid batch applies");
  eq((await catalog(a.token)).j.items.find((x) => x.id === ids[1]).price, 900, "and lands");
  void lte; void falsy; void ledger; void freezeClock; void resetClock; void sale; void get; void bearer;
});
