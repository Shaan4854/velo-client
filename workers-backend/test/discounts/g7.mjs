// Group 7 (tests 87-100): caching, server time, and the client half.
// The client-side tests live in the Rust store harness (launcher-rs/velo-net/src/social/store.rs, store_ui_tests) and
// are marked `moved` here with the exact test name - never as a pass in this suite.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  test, moved, eq, truthy, falsy, lte, gte, account, wallet, buy, catalog, refund, ledger, adminSet,
  adminPrice, adminDiscount, clearDiscounts, facts, now, freezeClock, resetClock, beat, seed, post, DAY,
} from "./lib.mjs";

const G = 7;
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

test(87, G, "the wallet carries the catalog version, so a client notices a price change", "FM37 FM45", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  const a = await withBalance("D7a", 2000);
  const before = (await wallet(a.token)).j.catalogVersion;
  truthy(Number.isSafeInteger(before), `wallet carries a version: ${before}`);
  await adminPrice(id, 900);
  const after = (await wallet(a.token)).j.catalogVersion;
  gte(after, before + 1, "the next wallet poll sees the new version");
  const cat = await catalog(a.token);
  eq(cat.j.catalogVersion, after, "and the catalog agrees with it");
});

moved(88, G, "the client refreshes the catalog when its countdown reaches zero", "FM45 FM49",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::test_88_countdown_expiry_triggers_a_refresh (CI: Store UI state machine)");
moved(89, G, "the client renders the server's finalPrice without recalculating it", "FM46",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::test_89_card_shows_the_server_price (CI: Store UI state machine)");
moved(90, G, "the client sends the price it showed as expectedPrice", "FM47",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::test_90_buy_sends_the_shown_price (CI: Store UI state machine)");
moved(91, G, "the client handles PRICE_CHANGED by updating the card, not re-buying", "FM48",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::test_91_price_changed_updates_the_card (CI: Store UI state machine)");
moved(92, G, "the client's countdown comes from serverTime, not the local clock", "FM49",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::test_92_countdown_uses_server_time (CI: Store UI state machine)");
moved(93, G, "a bought bundle flips all of its items to owned at once", "FM50",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::test_93_bundle_grants_mark_every_item_owned (CI: Store UI state machine)");
moved(94, G, "an owned item in the daily deal reads as owned and is not buyable", "FM30",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::test_94_owned_daily_deal_is_not_buyable (CI: Store UI state machine)");
moved(95, G, "a sale buy in flight ignores further clicks", "FM20",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::test_95_sale_buy_ignores_extra_clicks (CI: Store UI state machine)");
moved(96, G, "the client takes its balance from the refund answer", "FM25 FM50",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::test_96_refund_answer_updates_the_balance (CI: Store UI state machine)");

test(97, G, "an authenticated catalog is never cacheable", "FM15 FM17", async () => {
  const a = await withBalance("D7b", 600);
  const r = await catalog(a.token);
  eq(r.s, 200, "status");
  const cc = r.h.get("cache-control") ?? "";
  truthy(/no-store/.test(cc), `cache-control: ${cc}`);
  truthy(/private/.test(cc), "and private, so a shared cache never holds one player's prices");
});

test(98, G, "an anonymous catalog never leaks another player's owned items or prorated bundle", "FM15 FM17", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  for (const id of ids) await adminPrice(id, 500);
  const admin = await import("./lib.mjs");
  await admin.adminBundle({ id: "bnd_g7a", name: "Summer", items: ids, price: 1200 });
  const a = await withBalance("D7c", 2000);
  await buy(a.token, { itemId: ids[0] });
  const anon = await catalog();
  const bundle = (anon.j.bundles ?? []).find((b) => b.id === "bnd_g7a");
  eq(bundle.price, 1200, "an anonymous reader sees the full bundle price");
  eq(bundle.owned, false, "and nothing owned");
  for (const item of anon.j.items) falsy(item.owned, `${item.id} is not owned for an anonymous reader`);
});

test(99, G, "a sale price after a big admin grant leaves the exact remainder", "FM11 FM32", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await adminPrice(id, 1000);
  await adminDiscount({ item: id, percent: 40, starts: now() - 1_000, ends: now() + 600_000 });
  const a = await withBalance("D7d", 15296);
  const r = await buy(a.token, { itemId: id, expectedPrice: 600 });
  eq(r.s, 200, "status");
  eq(r.j.balance, 14696, "15296 - 600 in the answer");
  eq((await wallet(a.token)).j.balance, 14696, "and in the stored wallet");
});

test(100, G, "a full weekend lifecycle mints nothing", "FM9 FM16 FM25 FM41", async () => {
  const [id] = await pick();
  await clearDiscounts();
  await resetClock();
  await adminPrice(id, 500);
  const friday = Date.parse("2026-12-18T00:00:00.000Z");
  await adminDiscount({ item: id, percent: 50, starts: friday, ends: friday + 3 * DAY, label: "Weekend sale" });
  const a = await account("D7e");
  await wallet(a.token);
  await freezeClock(friday + 3_600_000);
  await adminSet({ uuid: a.uuid }, 600);
  // buy on sale
  const bought = await buy(a.token, { itemId: id, expectedPrice: 250 });
  eq(bought.s, 200, "bought at the sale price");
  eq(bought.j.balance, 350, "600 - 250");
  // three earned minutes: the day is seeded to the frozen day so only the minutes move the balance
  const fridayDay = new Date(friday).toISOString().slice(0, 10);
  let bal = 350;
  for (let i = 0; i < 3; i++) {
    await seed(a.uuid, { balance: bal, day: fridayDay, play: i, beat: Date.now() - 56_000 });
    await beat(a.token);
    bal += 1;
  }
  eq((await wallet(a.token)).j.balance, 353, "three minutes earned");
  // refund inside the 24h window, and it returns what was paid, not the current price
  const back = await refund(a.token, { itemId: id });
  eq(back.s, 200, "refund status");
  eq(back.j.credit, 250, "credited the sale price");
  eq((await wallet(a.token)).j.balance, 603, "353 + 250");
  // the sale ends; a new UTC day pays the login bonus
  await freezeClock(friday + 3 * DAY + 3_600_000);
  const monday = await wallet(a.token);
  eq(monday.j.balance, 703, "603 + 100 daily bonus");
  // the old sale price no longer buys it
  const stale = await buy(a.token, { itemId: id, expectedPrice: 250 });
  eq(stale.s, 409, "the stale price is refused");
  eq(stale.j.currentPrice, 500, "at the full price");
  // and the full price buys it
  const again = await buy(a.token, { itemId: id, expectedPrice: 500 });
  eq(again.s, 200, "rebought at the full price");
  eq((await wallet(a.token)).j.balance, 203, "703 - 500");
  truthy((await wallet(a.token)).j.owned.includes(id), "and the item is owned");
  await resetClock();
  void lte; void ledger; void post; void falsy;
});
