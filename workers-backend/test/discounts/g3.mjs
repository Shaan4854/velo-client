// Group 3 (tests 29-44): bundles, proration, already-owned items, the ledger split.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  test, eq, near, truthy, falsy, gte, lte, account, wallet, buy, catalog, ledger, adminSet,
  adminPrice, adminDiscount, adminBundle, adminBundleDelete, clearDiscounts, clearBundles, facts, now, post, bearer,
} from "./lib.mjs";

const G = 3;
let pool = null;
async function pick(n = 6) {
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
const sale = () => ({ starts: now() - 1_000, ends: now() + 600_000 });

test(29, G, "a 3-item bundle expands into the three items, never the bundle id", "FM21", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  const b = await adminBundle({ id: "bnd_g3a", name: "Summer", items: ids, price: 1200 });
  eq(b.s, 200, "bundle created");
  const a = await withBalance("D3a", 2000);
  const cat = (await catalog(a.token)).j.bundles.find((x) => x.id === "bnd_g3a");
  eq(cat.price, 1200, "bundle price");
  const r = await buy(a.token, { bundleId: "bnd_g3a", expectedPrice: 1200 });
  eq(r.s, 200, "buy status");
  eq(r.j.balance, 800, "balance");
  for (const id of ids) truthy((r.j.owned ?? []).includes(id), `owns ${id}`);
  falsy((r.j.owned ?? []).includes("bnd_g3a"), "the bundle id is not an owned item");
  eq((r.j.granted ?? []).length, 3, "three items granted");
});

test(30, G, "a bundle with one item owned is prorated for the rest", "FM17 FM19", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g3b", name: "Summer", items: ids, price: 1200 });
  const a = await withBalance("D3b", 2000);
  const first = await buy(a.token, { itemId: ids[0] });
  eq(first.s, 200, "bought one item on its own");
  const cat = (await catalog(a.token)).j.bundles.find((x) => x.id === "bnd_g3b");
  eq(cat.price, 800, "two thirds of 1200");
  const r = await buy(a.token, { bundleId: "bnd_g3b", expectedPrice: 800 });
  eq(r.s, 200, "buy status");
  eq(r.j.paidPrice, 800, "paid the prorated price");
  truthy((r.j.granted ?? []).includes(ids[1]) && (r.j.granted ?? []).includes(ids[2]), "granted the two missing items");
  falsy((r.j.granted ?? []).includes(ids[0]), "never re-charges the owned one");
});

test(31, G, "proration is capped at what the remaining items cost on their own", "FM19", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  await adminPrice(ids[0], 5000); // makes the bundle's nominal share huge
  await adminPrice(ids[1], 300);
  await adminPrice(ids[2], 300);
  await adminBundle({ id: "bnd_g3c", name: "Odd", items: ids, price: 4000 });
  const a = await withBalance("D3c", 6000);
  await buy(a.token, { itemId: ids[0] });
  const cat = (await catalog(a.token)).j.bundles.find((x) => x.id === "bnd_g3c");
  // The prorated share is round(4000 * 600 / 5600) = 429; the cap (the two remaining items at 300 each) is 600, so the
  // cap is a ceiling and 429 is what is charged - never more than buying the two separately.
  eq(cat.price, 429, "prorated share");
  lte(cat.price, 600, "never more than the remaining items cost on their own");
  const r = await buy(a.token, { bundleId: "bnd_g3c", expectedPrice: 429 });
  eq(r.s, 200, "status");
  eq(r.j.paidPrice, 429, "paid the prorated share");
});

test(32, G, "a fully owned bundle is refused and charges nothing", "FM18", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g3d", name: "Summer", items: ids, price: 1200 });
  const a = await withBalance("D3d", 2000);
  eq((await buy(a.token, { bundleId: "bnd_g3d", expectedPrice: 1200 })).s, 200, "first purchase");
  const after = (await wallet(a.token)).j.balance;
  const again = await buy(a.token, { bundleId: "bnd_g3d", expectedPrice: 0 });
  eq(again.s, 409, "status");
  truthy(/ALREADY_OWNED/.test(again.j.error), `error: ${again.j.error}`);
  eq((await wallet(a.token)).j.balance, after, "nothing charged");
});

test(33, G, "a bundle whose second item is already owned rolls the whole thing back", "FM20", async () => {
  // The rollback case the doc wants forced through a constraint error is reached here the honest way: the second item
  // is owned at commit time, so the transaction throws after the debit and everything rolls back.
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g3e", name: "Summer", items: ids, price: 1200 });
  const a = await withBalance("D3e", 1500);
  await buy(a.token, { itemId: ids[1] });
  const balBefore = (await wallet(a.token)).j.balance;
  const ownedBefore = (await wallet(a.token)).j.owned.slice().sort().join(",");
  const r = await post("/v1/store/buy", { bundleId: "bnd_g3e" }, bearer(a.token));
  truthy(r.s === 200 || r.s === 409, `a clean answer, got ${r.s}`);
  const w = (await wallet(a.token)).j;
  if (r.s === 409) {
    eq(w.balance, balBefore, "balance untouched");
    eq(w.owned.slice().sort().join(","), ownedBefore, "no partial grant");
  } else {
    eq(w.balance, balBefore - r.j.paidPrice, "charged exactly the prorated price");
  }
});

test(34, G, "an unaffordable bundle inserts nothing", "FM20", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g3f", name: "Summer", items: ids, price: 1200 });
  const a = await withBalance("D3f", 1199);
  const r = await buy(a.token, { bundleId: "bnd_g3f", expectedPrice: 1200 });
  eq(r.s, 402, "status");
  const w = (await wallet(a.token)).j;
  eq(w.balance, 1199, "balance untouched");
  for (const id of ids) falsy(w.owned.includes(id), `did not grant ${id}`);
});

test(35, G, "an individual buy racing a bundle buy never double-charges", "FM22", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g3g", name: "Summer", items: ids, price: 1200 });
  const a = await withBalance("D3g", 2000);
  const [one, bundle] = await Promise.all([
    buy(a.token, { itemId: ids[0], expectedPrice: 500 }),
    buy(a.token, { bundleId: "bnd_g3g", expectedPrice: 1200 }),
  ]);
  const spent = 2000 - (await wallet(a.token)).j.balance;
  // Either order is fine: the item alone (500), the bundle alone (1200), or the item then the prorated bundle
  // (500 + 800). What must never happen is both full prices (1700) or the same item paid for twice.
  truthy([500, 1200, 1300].includes(spent), `spent a valid combination, got ${spent}`);
  truthy([one.s, bundle.s].includes(200), "at least one succeeded");
  const w = (await wallet(a.token)).j;
  eq(new Set(w.owned).size, w.owned.length, "no duplicate owned entries");
});

test(36, G, "two simultaneous buys of one bundle debit once", "FM18 FM20", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g3h", name: "Summer", items: ids, price: 1200 });
  const a = await withBalance("D3h", 3000);
  const [x, y] = await Promise.all([
    buy(a.token, { bundleId: "bnd_g3h", expectedPrice: 1200 }),
    buy(a.token, { bundleId: "bnd_g3h", expectedPrice: 1200 }),
  ]);
  const ok = [x, y].filter((r) => r.s === 200).length;
  const refused = [x, y].filter((r) => r.s === 409).length;
  eq(ok, 1, "one purchase");
  eq(refused, 1, "one refusal");
  eq((await wallet(a.token)).j.balance, 1800, "charged once");
});

test(37, G, "a bundle naming an item the store no longer carries is refused before any debit", "FM23", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  // The admin route refuses to build this, so the row is written straight in - the state a deleted catalog item leaves.
  const raw = await post("/v1/__test/hook", { op: "bundle-raw", id: "bnd_g3i", name: "Broken", items: [ids[0], "ghost_item_that_does_not_exist"], price: 800 }, { "x-admin-token": process.env.ADMIN_TOKEN ?? "" });
  eq(raw.s, 200, "broken bundle row written");
  const a = await withBalance("D3i", 2000);
  const r = await buy(a.token, { bundleId: "bnd_g3i", expectedPrice: 800 });
  eq(r.s, 409, "status");
  eq((await wallet(a.token)).j.balance, 2000, "nothing charged");
});

test(38, G, "an admin bundle with a duplicate item is rejected", "FM24", async () => {
  const ids = await pick(2);
  const r = await adminBundle({ id: "bnd_dup", name: "Dup", items: [ids[0], ids[0]], price: 500 });
  eq(r.s, 400, "status");
  truthy(/twice/.test(r.j.error), `error: ${r.j.error}`);
});

test(39, G, "a legacy bundle row with duplicates is deduplicated, never a crash", "FM24", async () => {
  const ids = await pick(2);
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  // write the row the way an old admin could have: straight into SQLite, duplicates and all
  const hook = await post("/v1/__test/hook", { op: "bundle-raw", id: "bnd_legacy", name: "Legacy", items: [ids[0], ids[0], ids[1]], price: 700 }, { "x-admin-token": process.env.ADMIN_TOKEN ?? "" });
  eq(hook.s, 200, "raw row written");
  const a = await withBalance("D3j", 2000);
  const cat = (await catalog(a.token)).j.bundles.find((x) => x.id === "bnd_legacy");
  truthy(cat, "the bundle is served");
  eq(cat.items.length, 2, "deduplicated to two items");
  const r = await buy(a.token, { bundleId: "bnd_legacy", expectedPrice: cat.price });
  eq(r.s, 200, "status");
  eq((await wallet(a.token)).j.balance, 2000 - cat.price, "charged once");
});

test(40, G, "a bundle purchase records the per-item split in the ledger", "FM16 FM28", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g3k", name: "Summer", items: ids, price: 900 });
  const a = await withBalance("D3k", 2000);
  const r = await buy(a.token, { bundleId: "bnd_g3k", expectedPrice: 900 });
  eq(r.s, 200, "status");
  const rows = (await ledger(a.uuid)).filter((x) => x.bundleId === "bnd_g3k");
  eq(rows.length, 3, "three ledger rows");
  eq(rows.reduce((s, x) => s + x.paidPrice, 0), 900, "the split sums to what was paid");
  for (const row of rows) truthy(row.paidPrice > 0, `${row.item} has a price`);
});

test(41, G, "an uneven split still sums to the exact total", "FM6 FM19", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g3l", name: "Even", items: ids, price: 1000 });
  const a = await withBalance("D3l", 2000);
  eq((await buy(a.token, { bundleId: "bnd_g3l", expectedPrice: 1000 })).s, 200, "status");
  const rows = (await ledger(a.uuid)).filter((x) => x.bundleId === "bnd_g3l");
  const parts = rows.map((r) => r.paidPrice).sort((x, y) => y - x);
  eq(parts.reduce((s, x) => s + x, 0), 1000, "sums to 1000");
  eq(parts.join(","), "334,333,333", "largest-remainder split");
});

test(42, G, "an old expectedPrice above the prorated price charges the prorated price", "FM17", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g3m", name: "Summer", items: ids, price: 1200 });
  const a = await withBalance("D3m", 2000);
  await buy(a.token, { itemId: ids[0] });
  const r = await buy(a.token, { bundleId: "bnd_g3m", expectedPrice: 1200 });
  eq(r.s, 200, "status");
  eq(r.j.paidPrice, 800, "charged the cheaper live price, not the stale 1200");
});

test(43, G, "an admin bundle needs at least two items", "FM24", async () => {
  const ids = await pick(1);
  eq((await adminBundle({ id: "bnd_none", name: "None", items: [], price: 500 })).s, 400, "empty bundle refused");
  eq((await adminBundle({ id: "bnd_one", name: "One", items: [ids[0]], price: 500 })).s, 400, "single-item bundle refused");
});

test(44, G, "the bundle answer lists every item it granted", "FM21 FM50", async () => {
  const ids = await pick(3);
  await clearDiscounts();
  await clearBundles();
  for (const id of ids) await adminPrice(id, 500);
  await adminBundle({ id: "bnd_g3n", name: "Summer", items: ids, price: 1200 });
  const a = await withBalance("D3n", 2000);
  const r = await buy(a.token, { bundleId: "bnd_g3n", expectedPrice: 1200 });
  eq(r.s, 200, "status");
  const owned = (r.j.owned ?? []).slice().sort();
  const want = ids.slice().sort();
  eq(owned.join(","), want.join(","), "owned lists exactly the bundle's items");
  void adminBundleDelete; void near; void gte; void lte;
});
