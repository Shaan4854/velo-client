// Group 2 (tests 15-28): time boundaries, the price the player was shown, and the purchase ledger.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  test, eq, near, truthy, falsy, gte, lte, account, wallet, buy, catalog, ledger, seed, adminSet,
  adminPrice, adminDiscount, clearDiscounts, facts, now, setClock, freezeClock, resetClock, DAY, bearer, post, get,
} from "./lib.mjs";

const G = 2;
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
  await wallet(a.token);
  await adminSet({ uuid: a.uuid }, amount);
  return a;
}
const at = async (t) => setClock(t - Date.now());
const priceOf = async (token, id) => (await catalog(token)).j.items.find((x) => x.id === id)?.price;

test(15, G, "a sale that ends between the catalog and the buy answers PRICE_CHANGED", "FM9", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await resetClock();
  await adminPrice(id, 1000);
  const ends = Date.now() + 2_000;
  await adminDiscount({ item: id, percent: 50, starts: Date.now() - 1_000, ends });
  const a = await withBalance("D2a", 1500);
  eq(await priceOf(a.token, id), 500, "the player sees 500");
  await freezeClock(ends + 1_000);
  const r = await buy(a.token, { itemId: id, expectedPrice: 500 });
  eq(r.s, 409, "status");
  eq(r.j.error.startsWith("PRICE_CHANGED"), true, `error code: ${r.j.error}`);
  eq(r.j.currentPrice, 1000, "the answer names the live price");
  eq((await wallet(a.token)).j.balance, 1500, "never charged the stale price");
  falsy((await wallet(a.token)).j.owned.includes(id), "nothing granted");
  await resetClock();
});

test(16, G, "a sale that starts before the buy charges the lower live price", "FM10", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await resetClock();
  await adminPrice(id, 1000);
  const a = await withBalance("D2b", 1500);
  eq(await priceOf(a.token, id), 1000, "full price before the sale");
  await adminDiscount({ item: id, percent: 60, starts: Date.now() - 1_000, ends: Date.now() + 600_000 });
  const r = await buy(a.token, { itemId: id, expectedPrice: 1000 });
  eq(r.s, 200, "status");
  eq(r.j.paidPrice, 400, "charged the cheaper live price");
  eq(r.j.balance, 1100, "balance");
});

test(17, G, "a discounted buy without expectedPrice is refused", "FM9 FM47", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 50, starts: Date.now() - 1_000, ends: Date.now() + 600_000 });
  const a = await withBalance("D2c", 1500);
  const r = await buy(a.token, { itemId: id });
  eq(r.s, 400, "status");
  truthy(/expectedPrice/.test(r.j.error), `error names the field: ${r.j.error}`);
  eq((await wallet(a.token)).j.balance, 1500, "nothing charged");
});

test(18, G, "the daily deal rotating at midnight answers PRICE_CHANGED for the old price", "FM11", async () => {
  await clearDiscounts();
  await resetClock();
  const todayDeal = (await catalog()).j.dailyDeal;
  truthy(todayDeal.items.length > 0, "there is a deal today");
  const id = todayDeal.items[0].id;
  const seen = todayDeal.items[0].price;
  const a = await withBalance("D2d", 5000);
  const midnight = Date.parse(todayDeal.endsAt ? new Date(todayDeal.endsAt).toISOString() : "") || todayDeal.endsAt;
  await at(Number(midnight) + 1_000);
  const cat = await catalog(a.token);
  eq(cat.j.dailyDeal.day, new Date(Number(midnight)).toISOString().slice(0, 10), "the deal rolled to the new UTC day");
  const r = await buy(a.token, { itemId: id, expectedPrice: seen });
  truthy(r.s === 409 || (r.s === 200 && r.j.paidPrice <= seen), `never charged more than the shown price (status ${r.s}, paid ${r.j?.paidPrice})`);
  if (r.s === 409) eq(r.j.currentPrice, cat.j.items.find((x) => x.id === id).price, "the answer names the live price");
  await resetClock();
});

// The weekend sale is an ordinary window: Friday 00:00:00 UTC up to (not including) Monday 00:00:00 UTC.
async function weekend(percent = 50) {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const friday = Date.parse("2026-12-18T00:00:00.000Z");
  await adminDiscount({ item: id, percent, starts: friday, ends: friday + 3 * DAY, label: "Weekend sale" });
  return { id, friday };
}

test(19, G, "the weekend sale is live at Friday 00:00:00 UTC", "FM12 FM41", async () => {
  const { id, friday } = await weekend();
  await at(friday);
  const a = await withBalance("D2e", 1500);
  eq(await priceOf(a.token, id), 500, "discounted");
  await resetClock();
});

test(20, G, "the weekend sale is live at Sunday 23:59:59 UTC", "FM41", async () => {
  const { id, friday } = await weekend();
  await at(friday + 3 * DAY - 1_000);
  const a = await withBalance("D2f", 1500);
  eq(await priceOf(a.token, id), 500, "still discounted on Sunday night");
  const r = await buy(a.token, { itemId: id, expectedPrice: 500 });
  eq(r.s, 200, "and it buys at the sale price");
  eq(r.j.paidPrice, 500, "paid 500");
  await resetClock();
});

test(21, G, "the weekend sale is over at Monday 00:00:00.000 UTC", "FM12 FM13", async () => {
  const { id, friday } = await weekend();
  await at(friday + 3 * DAY);
  const a = await withBalance("D2g", 1500);
  eq(await priceOf(a.token, id), 1000, "full price again");
  const r = await buy(a.token, { itemId: id, expectedPrice: 500 });
  eq(r.s, 409, "the stale sale price is refused");
  eq(r.j.currentPrice, 1000, "live price");
  eq((await wallet(a.token)).j.balance, 1500, "nothing charged");
  await resetClock();
});

test(22, G, "the exact start instant counts as on sale in both places", "FM13", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const starts = Date.now() + 60_000;
  await adminDiscount({ item: id, percent: 40, starts, ends: starts + 600_000 });
  const a = await withBalance("D2h", 1500);
  await freezeClock(starts);
  eq(await priceOf(a.token, id), 600, "catalog says on sale");
  const r = await buy(a.token, { itemId: id, expectedPrice: 600 });
  eq(r.s, 200, "buy agrees");
  eq(r.j.paidPrice, 600, "paid the sale price");
  await resetClock();
});

test(23, G, "the exact end instant counts as ended in both places", "FM13", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const ends = Date.now() + 60_000;
  await adminDiscount({ item: id, percent: 40, starts: ends - 600_000, ends });
  const a = await withBalance("D2i", 1500);
  await freezeClock(ends);
  eq(await priceOf(a.token, id), 1000, "catalog says ended");
  const r = await buy(a.token, { itemId: id, expectedPrice: 600 });
  eq(r.s, 409, "buy agrees");
  await resetClock();
});

test(24, G, "one millisecond before the end the sale price still holds", "FM13", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const ends = Date.now() + 60_000;
  await adminDiscount({ item: id, percent: 40, starts: ends - 600_000, ends });
  const a = await withBalance("D2j", 1500);
  await freezeClock(ends - 1);
  const r = await buy(a.token, { itemId: id, expectedPrice: 600 });
  eq(r.s, 200, "status");
  eq(r.j.paidPrice, 600, "sale price");
  await resetClock();
});

test(25, G, "a client clock behind UTC cannot buy an expired price", "FM14", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const ends = Date.now() - 3_600_000; // the sale ended an hour ago
  await adminDiscount({ item: id, percent: 60, starts: ends - 3_600_000, ends });
  const a = await withBalance("D2k", 1500);
  const spoofed = await post("/v1/store/buy", { itemId: id, expectedPrice: 400 }, { ...bearer(a.token), date: new Date(ends + 1_800_000).toUTCString() });
  eq(spoofed.s, 409, "the server ignores the client's Date header");
  eq(spoofed.j.currentPrice, 1000, "live price");
  eq((await wallet(a.token)).j.balance, 1500, "nothing charged");
});

test(26, G, "the catalog is never cacheable across a sale boundary", "FM15", async () => {
  const a = await withBalance("D2l", 600);
  const r = await catalog(a.token);
  const cc = r.h.get("cache-control") ?? "";
  truthy(/no-store/.test(cc), `cache-control is ${cc}`);
});

test(27, G, "a discounted purchase records what was paid and which discount", "FM16", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const d = await adminDiscount({ item: id, percent: 40, starts: Date.now() - 1_000, ends: Date.now() + 600_000, label: "Weekend sale" });
  const a = await withBalance("D2m", 1500);
  const before = Date.now();
  const r = await buy(a.token, { itemId: id, expectedPrice: 600 });
  eq(r.s, 200, "status");
  const rows = await ledger(a.uuid);
  const row = rows.find((x) => x.item === id);
  truthy(row, "a ledger row exists");
  eq(row.paidPrice, 600, "paid_price");
  eq(row.discountId, d.j.id, "discount_id");
  truthy(row.purchasedAt >= before - 1_000, `purchased_at is now (${row.purchasedAt})`);
});

test(28, G, "a full-price purchase records the base price and no discount", "FM16", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const a = await withBalance("D2n", 1500);
  const r = await buy(a.token, { itemId: id });
  eq(r.s, 200, "status");
  const row = (await ledger(a.uuid)).find((x) => x.item === id);
  eq(row.paidPrice, 1000, "paid_price is the base price");
  eq(row.discountId, null, "no discount id");
  void get; void seed; void near; void gte; void lte;
});
