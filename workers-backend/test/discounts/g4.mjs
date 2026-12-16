// Group 4 (tests 45-58): refunds, and owning an item when it goes on sale.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  test, eq, truthy, falsy, lte, account, wallet, buy, refund, catalog, ledger, seed, adminSet,
  adminPrice, adminDiscount, adminBundle, clearDiscounts, clearBundles, facts, now, hook, freezeClock,
  resetClock, beat, DAY, post,
} from "./lib.mjs";

const G = 4;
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
const sale = (percent) => ({ item: undefined, percent, starts: now() - 1_000, ends: now() + 600_000 });

test(45, G, "a refund credits what was paid, never the current price", "FM25", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 60, starts: now() - 1_000, ends: now() + 600_000 });
  const a = await withBalance("D4a", 600);
  eq((await buy(a.token, { itemId: id, expectedPrice: 400 })).s, 200, "bought at 400");
  eq((await wallet(a.token)).j.balance, 200, "balance 200");
  await clearDiscounts(); // the sale is over: the catalog price is 1000 again
  const r = await refund(a.token, { itemId: id });
  eq(r.s, 200, "refund status");
  eq(r.j.credit, 400, "credited the paid price");
  eq((await wallet(a.token)).j.balance, 600, "600 back, never 1200");
  falsy((await wallet(a.token)).j.owned.includes(id), "item removed");
});

test(46, G, "buy on sale, refund, rebuy at full price leaves no coins minted", "FM25", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 60, starts: now() - 1_000, ends: now() + 600_000 });
  const a = await withBalance("D4b", 1000);
  eq((await buy(a.token, { itemId: id, expectedPrice: 400 })).s, 200, "bought at 400");
  await clearDiscounts();
  eq((await refund(a.token, { itemId: id })).s, 200, "refunded");
  eq((await wallet(a.token)).j.balance, 1000, "back to 1000");
  eq((await buy(a.token, { itemId: id })).s, 200, "rebought at 1000");
  const w = (await wallet(a.token)).j;
  eq(w.balance, 0, "final balance zero");
  truthy(w.owned.includes(id), "owns it again");
});

test(47, G, "two refunds at once credit once", "FM26", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 400);
  const a = await withBalance("D4c", 1000);
  eq((await buy(a.token, { itemId: id })).s, 200, "bought");
  eq((await wallet(a.token)).j.balance, 600, "600 left");
  const [x, y] = await Promise.all([refund(a.token, { itemId: id }), refund(a.token, { itemId: id })]);
  const ok = [x, y].filter((r) => r.s === 200).length;
  eq(ok, 1, "exactly one refund succeeded");
  eq((await wallet(a.token)).j.balance, 1000, "credited once");
});

test(48, G, "refunding something never bought credits nothing", "FM27", async () => {
  const [id] = await pick();
  const a = await withBalance("D4d", 600);
  const r = await refund(a.token, { itemId: id });
  eq(r.s, 404, "status");
  eq((await wallet(a.token)).j.balance, 600, "balance unchanged");
});

test(49, G, "a free item is not refundable", "FM27", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 0);
  const a = await withBalance("D4e", 600);
  eq((await buy(a.token, { itemId: id, expectedPrice: 0 })).s, 200, "took the free item");
  const r = await refund(a.token, { itemId: id });
  eq(r.s, 400, "status");
  eq((await wallet(a.token)).j.balance, 600, "no coins minted");
});

test(50, G, "an admin-granted item is not refundable", "FM27", async () => {
  const [id] = await pick();
  const a = await withBalance("D4f", 600);
  await hook("item", { uuid: a.uuid, item: id }); // granted, never paid for
  truthy((await wallet(a.token)).j.owned.includes(id), "the grant is there");
  const r = await refund(a.token, { itemId: id });
  eq(r.s, 400, "status");
  eq((await wallet(a.token)).j.balance, 600, "balance unchanged");
});

test(51, G, "an item bought inside a bundle cannot be refunded on its own", "FM28", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 600);
  await adminBundle({ id: "bnd_g4a", name: "Summer", items: ids, price: 900 });
  const a = await withBalance("D4g", 1000);
  eq((await buy(a.token, { bundleId: "bnd_g4a", expectedPrice: 900 })).s, 200, "bought the bundle");
  const r = await refund(a.token, { itemId: ids[0] });
  eq(r.s, 400, "status");
  truthy(/bundle/i.test(r.j.error), `error mentions the bundle: ${r.j.error}`);
  eq((await wallet(a.token)).j.balance, 100, "nothing credited");
});

test(52, G, "a full bundle refund removes every item and credits exactly what was paid", "FM28", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 600);
  await adminBundle({ id: "bnd_g4b", name: "Summer", items: ids, price: 900 });
  const a = await withBalance("D4h", 1000);
  eq((await buy(a.token, { bundleId: "bnd_g4b", expectedPrice: 900 })).s, 200, "bought");
  eq((await wallet(a.token)).j.balance, 100, "100 left");
  const r = await refund(a.token, { bundleId: "bnd_g4b" });
  eq(r.s, 200, "refund status");
  eq(r.j.credit, 900, "credited the bundle price");
  eq((await wallet(a.token)).j.balance, 1000, "balance restored");
  const w = (await wallet(a.token)).j;
  for (const id of ids) falsy(w.owned.includes(id), `${id} removed`);
});

test(53, G, "a refund after the 24 hour window is refused", "FM29", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 400);
  const a = await withBalance("D4i", 1000);
  const bought = await buy(a.token, { itemId: id });
  eq(bought.s, 200, "bought");
  const at = (await ledger(a.uuid)).find((r) => r.item === id).purchasedAt;
  await freezeClock(at + DAY + 60_000);
  const r = await refund(a.token, { itemId: id });
  eq(r.s, 400, "status");
  truthy(/window/i.test(r.j.error), `error: ${r.j.error}`);
  truthy((await wallet(a.token)).j.owned.includes(id), "still owned");
  await resetClock();
});

test(54, G, "a refund one minute before the window closes succeeds", "FM29", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 400);
  const a = await withBalance("D4j", 1000);
  eq((await buy(a.token, { itemId: id })).s, 200, "bought");
  const at = (await ledger(a.uuid)).find((r) => r.item === id).purchasedAt;
  await freezeClock(at + DAY - 60_000);
  const r = await refund(a.token, { itemId: id });
  eq(r.s, 200, "status");
  eq(r.j.credit, 400, "credited");
  await resetClock();
});

test(55, G, "a refund racing a heartbeat keeps both credits", "FM26", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 400);
  const a = await withBalance("D4k", 600);
  eq((await buy(a.token, { itemId: id })).s, 200, "bought");
  await seed(a.uuid, { balance: 200, day: new Date().toISOString().slice(0, 10), play: 0, beat: now() - 56_000 });
  await Promise.all([refund(a.token, { itemId: id }), beat(a.token)]);
  const w = (await wallet(a.token)).j;
  eq(w.balance, 601, "the refund and the minute both landed");
  falsy(w.owned.includes(id), "item removed");
});

test(56, G, "an owned item in the daily deal reads as owned and cannot be bought again", "FM30", async () => {
  await clearDiscounts();
  const deal = (await catalog()).j.dailyDeal;
  const id = deal.items[0].id;
  const a = await withBalance("D4l", 5000);
  eq((await buy(a.token, { itemId: id, expectedPrice: deal.items[0].price })).s, 200, "bought the deal item");
  const cat = (await catalog(a.token)).j;
  const entry = cat.dailyDeal.items.find((x) => x.id === id);
  eq(entry.owned, true, "the banner says owned");
  const before = (await wallet(a.token)).j.balance;
  const again = await buy(a.token, { itemId: id, expectedPrice: entry.price });
  eq(again.s, 200, "single items answer already-owned rather than 409");
  eq(again.j.alreadyOwned, true, "flagged as owned");
  eq((await wallet(a.token)).j.balance, before, "nothing charged");
});

test(57, G, "an item going on sale does not credit existing owners", "FM31", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const a = await withBalance("D4m", 1000);
  eq((await buy(a.token, { itemId: id })).s, 200, "bought at full price");
  eq((await wallet(a.token)).j.balance, 0, "spent everything");
  await adminDiscount({ item: id, percent: 50, starts: now() - 1_000, ends: now() + 600_000 });
  const cat = await catalog(a.token);
  eq(cat.j.items.find((x) => x.id === id).price, 500, "the sale is live");
  const w = (await wallet(a.token)).j;
  eq(w.balance, 0, "no price-match credit");
});

test(58, G, "refunding a daily-deal item allows one re-buy at the current price", "FM42", async () => {
  // The chosen policy: no per-player limit exists on a daily deal, so after a refund the player may buy it again at
  // whatever it costs then. What must hold is that the round trip mints nothing: paid back, then paid again.
  await clearDiscounts();
  const deal = (await catalog()).j.dailyDeal;
  const id = deal.items[0].id;
  const price = deal.items[0].price;
  const a = await withBalance("D4n", 5000);
  eq((await buy(a.token, { itemId: id, expectedPrice: price })).s, 200, "bought the deal");
  const afterBuy = (await wallet(a.token)).j.balance;
  eq(afterBuy, 5000 - price, "charged the deal price");
  eq((await refund(a.token, { itemId: id })).s, 200, "refunded");
  eq((await wallet(a.token)).j.balance, 5000, "paid back in full");
  const live = (await catalog(a.token)).j.items.find((x) => x.id === id).price;
  const again = await buy(a.token, { itemId: id, expectedPrice: live });
  eq(again.s, 200, "re-bought at the live price");
  eq((await wallet(a.token)).j.balance, 5000 - live, "charged once, at the live price");
});

void sale; void lte; void post;
