// Group 6 (tests 75-86): the daily deal's schedule and determinism, scoping, and what discounts must not touch.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  test, notimpl, eq, truthy, falsy, lte, gte, account, wallet, buy, catalog, beat, seed, adminSet,
  adminPrice, adminDiscount, clearDiscounts, clearPrices, facts, now, freezeClock, resetClock, hook,
  catalogVersion, DAY,
} from "./lib.mjs";

const G = 6;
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

test(75, G, "today's deal is the same on every read, whatever the cache does", "FM39", async () => {
  await clearDiscounts();
  const first = (await catalog()).j.dailyDeal;
  truthy(first.items.length > 0, "there is a deal");
  await hook("catalog-clear"); // drop the in-memory catalog, the way an eviction would
  const second = (await catalog()).j.dailyDeal;
  eq(second.day, first.day, "same day");
  eq(second.items.map((i) => i.id).join(","), first.items.map((i) => i.id).join(","), "same items");
  eq(second.items.map((i) => i.price).join(","), first.items.map((i) => i.price).join(","), "same prices");
});

test(76, G, "the deal rotates exactly at midnight UTC", "FM40", async () => {
  await clearDiscounts();
  await resetClock();
  const todayDeal = (await catalog()).j.dailyDeal;
  const midnight = todayDeal.endsAt;
  await freezeClock(midnight);
  const next = (await catalog()).j.dailyDeal;
  eq(next.day, new Date(midnight).toISOString().slice(0, 10), "the new UTC day");
  eq(next.startsAt, midnight, "the new day starts where the old one ended");
  eq(next.endsAt, midnight + DAY, "and runs 24 hours");
  await resetClock();
});

test(77, G, "the deal never picks a zero-price item", "FM39", async () => {
  await clearDiscounts();
  const f = await facts();
  const target = f.priced.find((i) => !(f.body?.dailyDeal?.items ?? []).some((d) => d.id === i.id));
  await adminPrice(target.id, 0);
  try {
    await hook("catalog-clear");
    const deal = (await catalog()).j.dailyDeal;
    falsy(deal.items.some((i) => i.id === target.id), "a zero-price item is not a deal");
    for (const item of deal.items) truthy(item.price > 0 || item.originalPrice > 0, `${item.id} is a real item`);
  } finally {
    await clearPrices();
  }
});

test(78, G, "the deal never repeats an item in its slots", "FM39", async () => {
  await clearDiscounts();
  const deal = (await catalog()).j.dailyDeal;
  const ids = deal.items.map((i) => i.id);
  eq(new Set(ids).size, ids.length, `slots are distinct: ${ids.join(",")}`);
  lte(ids.length, 3, "at most three slots");
});

notimpl(79, G, "a per-player daily-deal limit holds under concurrency", "FM42",
  "no per-player limit exists in this store, and none was asked for: the deal is a discount on an ordinary item, and ownership already prevents buying it twice. A limit would be a new feature with its own design, so this is deliberately not built rather than quietly faked.");

test(80, G, "a discounted item carries every field a countdown needs", "FM43 FM49", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 30, starts: now() - 1_000, ends: now() + 600_000, label: "Sale" });
  const cat = (await catalog()).j;
  const row = cat.items.find((i) => i.id === id);
  eq(row.originalPrice, 1000, "originalPrice");
  eq(row.finalPrice, 700, "finalPrice");
  eq(row.price, 700, "price still carries the effective price for old clients");
  eq(row.discountType, "percent", "discountType");
  truthy(Number.isSafeInteger(row.endsAt), `endsAt is epoch ms: ${row.endsAt}`);
  truthy(Number.isSafeInteger(cat.serverTime), "serverTime");
  truthy(Number.isSafeInteger(cat.catalogVersion), "catalogVersion");
});

test(81, G, "an item with no discount carries clean nulls", "FM43", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 800);
  const row = (await catalog()).j.items.find((i) => i.id === id);
  eq(row.finalPrice, row.originalPrice, "finalPrice equals originalPrice");
  eq(row.discountType, null, "discountType null");
  eq(row.endsAt, null, "endsAt null");
  eq(row.price, 800, "price");
});

test(82, G, "an expired discount never comes back to life", "FM44", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  // an ended window, and a 12-digit timestamp from 2001 that a string comparison would happily treat as the future
  await adminDiscount({ item: id, percent: 50, starts: now() - 7_200_000, ends: now() - 3_600_000 });
  const row = (await catalog()).j.items.find((i) => i.id === id);
  eq(row.price, 1000, "an ended discount is not applied");
  await adminDiscount({ item: id, percent: 50, starts: 999999999000, ends: 999999999999 });
  const row2 = (await catalog()).j.items.find((i) => i.id === id);
  eq(row2.price, 1000, "a 12-digit window in 2001 is in the past, compared as a number");
});

test(83, G, "a sale that starts tomorrow is invisible today", "FM13 FM44", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 50, starts: now() + DAY, ends: now() + 2 * DAY });
  const a = await withBalance("D6a", 2000);
  eq((await catalog(a.token)).j.items.find((i) => i.id === id).price, 1000, "full price today");
  const r = await buy(a.token, { itemId: id, expectedPrice: 500 });
  eq(r.s, 409, "the future sale price is refused");
  eq((await wallet(a.token)).j.balance, 2000, "nothing charged");
});

test(84, G, "500 expired discounts do not slow the catalog or change a price", "FM44", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const prices = [];
  for (let i = 0; i < 100; i++) prices.push({ item: id, price: 1000 });
  for (let i = 0; i < 5; i++) {
    await hook("seed-expired", { item: id, count: 100, ends: now() - 3_600_000 });
  }
  const rows = (await (await import("./lib.mjs")).discounts()).filter((d) => d.active === 1 && d.ends > now());
  eq(rows.length, 0, "no expired row is active now");
  const started = Date.now();
  const cat = await catalog();
  const took = Date.now() - started;
  eq(cat.s, 200, "catalog status");
  eq(cat.j.items.find((i) => i.id === id).price, 1000, "the price is the base price");
  lte(took, 3_000, `the catalog still answers quickly (${took} ms)`);
});

test(85, G, "a category sale discounts its category and nothing else", "FM5", async () => {
  await clearDiscounts();
  const f = await facts();
  const wings = f.priced.filter((i) => /^wings_/.test(i.id));
  const other = f.priced.filter((i) => !/^wings_/.test(i.id));
  truthy(wings.length > 0 && other.length > 0, "both a wings item and a non-wings item exist");
  const w = wings[0].id;
  const o = other[0].id;
  await adminPrice(w, 1000);
  await adminPrice(o, 1000);
  await adminDiscount({ category: "wings", percent: 50, starts: now() - 1_000, ends: now() + 600_000 });
  const cat = (await catalog()).j;
  eq(cat.items.find((i) => i.id === w).price, 500, "the wings item is discounted");
  eq(cat.items.find((i) => i.id === o).price, 1000, "the other item is not");
});

test(86, G, "a live sale does not change what playing pays", "FM31", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 50, starts: now() - 1_000, ends: now() + 600_000 });
  const a = await withBalance("D6b", 600);
  await seed(a.uuid, { balance: 600, day: new Date().toISOString().slice(0, 10), play: 0, beat: now() - 56_000 });
  await beat(a.token);
  eq((await wallet(a.token)).j.balance, 601, "one coin for the minute, sale or no sale");
  void catalogVersion; void falsy;
});
