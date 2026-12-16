// Group 2 (tests 21-40): buy atomicity, races and validation.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  C, test, notimpl, eq, ne, truthy, falsy, near, account, wallet, buy, post, bearer,
  rowOf, itemsOf, seed, catalog, catalogClear, catalogFail, catalogFacts, adminSet, today,
} from "./lib.mjs";

const G = 2;

test(21, G, "a grant racing a buy is never overwritten", "FM4 FM11", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G2a");
  await seed(a.uuid, { balance: 600, day: today() });
  const [b, g] = await Promise.all([buy(a.token, cheap.id), adminSet({ uuid: a.uuid }, 15296)]);
  eq(g.s, 200, "grant status");
  const bal = (await rowOf(a.uuid)).row.balance;
  near(bal, [15296, 15296 - cheap.price], "grant preserved, debit applied on top (never the pre-grant 600)");
  truthy((await itemsOf(a.uuid)).includes(cheap.id), "the purchase landed");
  ne(b.s, 500, "buy did not fail");
});

test(22, G, "a heartbeat racing a buy keeps both", "FM4 FM11 FM26", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G2b");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: Date.now() - C.minGap - 1000 });
  await Promise.all([buy(a.token, cheap.id), post("/v1/heartbeat", { sessionToken: a.token })]);
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 600 - cheap.price + C.perBeat, "the debit and the minute both applied");
  truthy((await itemsOf(a.uuid)).includes(cheap.id), "item owned");
});

test(23, G, "two simultaneous buys of the same item debit once", "FM12 FM17", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G2c");
  await seed(a.uuid, { balance: 600, day: today() });
  const [x, y] = await Promise.all([buy(a.token, cheap.id), buy(a.token, cheap.id)]);
  eq(x.s, 200, "first status");
  eq(y.s, 200, "second status");
  const owned = [x, y].filter((r) => r.j?.alreadyOwned === false).length;
  eq(owned, 1, "exactly one request did the purchase");
  eq((await rowOf(a.uuid)).row.balance, 600 - cheap.price, "charged once");
  eq((await itemsOf(a.uuid)).filter((i) => i === cheap.id).length, 1, "one item row");
});

test(24, G, "two items, balance covers one: one wins", "FM12 FM13", async () => {
  const { priced } = await catalogFacts();
  const [i0, i1] = priced;
  const a = await account("G2d");
  const pot = Math.min(i0.price, i1.price);
  await seed(a.uuid, { balance: pot, day: today() });
  const [x, y] = await Promise.all([buy(a.token, i0.id), buy(a.token, i1.id)]);
  const wins = [x, y].filter((r) => r.s === 200);
  const losses = [x, y].filter((r) => r.s === 402);
  eq(wins.length, 1, "exactly one purchase succeeded");
  eq(losses.length, 1, "the other was refused with 402");
  const owned = await itemsOf(a.uuid);
  eq(owned.length, 1, "exactly one item owned");
  const winner = wins[0].j.itemId;
  const price = winner === i0.id ? i0.price : i1.price;
  eq((await rowOf(a.uuid)).row.balance, pot - price, "balance is the pot minus the winner's price");
});

test(25, G, "two items, balance covers both: both land", "FM12", async () => {
  const { priced } = await catalogFacts();
  const [i0, i1] = priced;
  const a = await account("G2e");
  const pot = i0.price + i1.price + 25;
  await seed(a.uuid, { balance: pot, day: today() });
  const [x, y] = await Promise.all([buy(a.token, i0.id), buy(a.token, i1.id)]);
  eq(x.s, 200, "first status");
  eq(y.s, 200, "second status");
  eq((await rowOf(a.uuid)).row.balance, 25, "both prices deducted");
  const owned = await itemsOf(a.uuid);
  truthy(owned.includes(i0.id) && owned.includes(i1.id), "both owned");
});

test(26, G, "ten simultaneous buys of 100 with 350 in the wallet: exactly three", "FM12 FM13", async () => {
  const a = await account("G2f");
  await seed(a.uuid, { balance: 350, day: today() });
  const prices = {};
  const ids = [];
  for (let i = 0; i < 10; i++) { prices["tst_buy" + i] = 100; ids.push("tst_buy" + i); }
  await catalog(prices);
  try {
    const rs = await Promise.all(ids.map((id) => buy(a.token, id)));
    const okc = rs.filter((r) => r.s === 200).length;
    const no = rs.filter((r) => r.s === 402).length;
    eq(okc, 3, "three purchases");
    eq(no, 7, "seven refusals");
    const row = (await rowOf(a.uuid)).row;
    eq(row.balance, 50, "balance is 350 - 3*100");
    truthy(row.balance >= 0, "never negative");
    eq((await itemsOf(a.uuid)).length, 3, "three items owned");
  } finally {
    await catalogClear();
  }
});

test(27, G, "a client-supplied price of 0 is ignored", "FM15", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G2g");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await buy(a.token, cheap.id, { price: 0 });
  eq(r.s, 200, "status");
  eq((await rowOf(a.uuid)).row.balance, 600 - cheap.price, "the catalog price was charged");
});

test(28, G, "a client-supplied negative price is ignored", "FM15", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G2h");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await buy(a.token, cheap.id, { price: -9999 });
  eq(r.s, 200, "status");
  eq((await rowOf(a.uuid)).row.balance, 600 - cheap.price, "the catalog price was charged");
});

test(29, G, "an unknown item is refused without a debit", "FM16", async () => {
  const a = await account("G2i");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await buy(a.token, "does_not_exist");
  eq(r.s, 404, "status");
  eq((await rowOf(a.uuid)).row.balance, 600, "balance untouched");
  eq((await itemsOf(a.uuid)).length, 0, "nothing owned");
});

test(30, G, "an empty or non-string itemId is refused", "FM16", async () => {
  const a = await account("G2j");
  await seed(a.uuid, { balance: 600, day: today() });
  const e = await buy(a.token, "");
  eq(e.s, 400, "empty itemId");
  const n = await post("/v1/store/buy", { itemId: 123 }, bearer(a.token));
  eq(n.s, 400, "numeric itemId");
  eq((await rowOf(a.uuid)).row.balance, 600, "balance untouched");
});

test(31, G, "re-buying an owned item costs nothing (doc wants 409)", "FM17", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G2k");
  await seed(a.uuid, { balance: 600, day: today() });
  await buy(a.token, cheap.id);
  const after = (await rowOf(a.uuid)).row.balance;
  const again = await buy(a.token, cheap.id);
  eq(again.s, 200, "status");
  eq(again.j.alreadyOwned, true, "reported as already owned");
  eq((await rowOf(a.uuid)).row.balance, after, "balance unchanged");
});

test(32, G, "a catalog outage aborts the buy with 503 before any write", "FM18", async () => {
  // The outage is injected through the dev-only seam: the real trigger is UPSTREAM_BASE failing, which cannot be
  // produced over HTTP. The route behaviour under test is the one the seam switches on.
  const { cheap } = await catalogFacts();
  const a = await account("G2r");
  await seed(a.uuid, { balance: 600, day: today() });
  await catalogFail();
  try {
    const r = await buy(a.token, cheap.id);
    eq(r.s, 503, "status is retryable, not 404");
    eq((await rowOf(a.uuid)).row.balance, 600, "balance untouched");
    eq((await itemsOf(a.uuid)).length, 0, "nothing granted");
  } finally {
    await catalogClear();
  }
});

test(33, G, "the same buy works again once the catalog is back", "FM18", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G2s");
  await seed(a.uuid, { balance: 600, day: today() });
  await catalogFail();
  const down = await buy(a.token, cheap.id);
  eq(down.s, 503, "outage status");
  eq((await itemsOf(a.uuid)).length, 0, "nothing granted during the outage");
  await catalogClear();
  const up = await buy(a.token, cheap.id);
  eq(up.s, 200, "the retry succeeds");
  eq((await rowOf(a.uuid)).row.balance, 600 - cheap.price, "charged exactly once");
  eq((await itemsOf(a.uuid)).filter((i) => i === cheap.id).length, 1, "one item row");
});

test(34, G, "a zero-price item is claimable with a zero balance", "FM19", async () => {
  const a = await account("G2l");
  await seed(a.uuid, { balance: 0, day: today() });
  await catalog({ tst_free: 0 });
  try {
    const r = await buy(a.token, "tst_free");
    eq(r.s, 200, "status");
    eq((await rowOf(a.uuid)).row.balance, 0, "balance stays 0");
    truthy((await itemsOf(a.uuid)).includes("tst_free"), "free item owned");
  } finally {
    await catalogClear();
  }
});

test(35, G, "the buy response equals the next wallet read", "FM20", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G2m");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await buy(a.token, cheap.id);
  eq(r.s, 200, "status");
  eq(r.j.balance, 600 - cheap.price, "post-debit balance in the response");
  truthy((r.j.owned ?? []).includes(cheap.id), "owned in the response");
  const w = await wallet(a.token);
  eq(w.j.balance, r.j.balance, "wallet read agrees");
  eq((w.j.owned ?? []).sort().join(","), (r.j.owned ?? []).sort().join(","), "owned list agrees");
});

test(36, G, "a buy with no Authorization header is 401", "FM16", async () => {
  const { cheap } = await catalogFacts();
  const r = await post("/v1/store/buy", { itemId: cheap.id });
  eq(r.s, 401, "status");
});

test(37, G, "an expired token cannot buy and is not charged", "FM16 FM27", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G2n");
  await seed(a.uuid, { balance: 600, day: today() });
  const { expire } = await import("./lib.mjs");
  await expire(a.token);
  const r = await buy(a.token, cheap.id);
  eq(r.s, 401, "status");
  eq((await rowOf(a.uuid)).row.balance, 600, "balance untouched");
});

test(38, G, "malformed JSON is a 400", "FM16", async () => {
  const a = await account("G2o");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await post("/v1/store/buy", "{bad json", bearer(a.token));
  eq(r.s, 400, "status");
  eq((await rowOf(a.uuid)).row.balance, 600, "balance untouched");
});

test(39, G, "after a grant to 15296 the player can spend above 600 at once", "FM11 FM41", async () => {
  const a = await account("G2p");
  await seed(a.uuid, { balance: 600, day: today() });
  await adminSet({ uuid: a.uuid }, 15296);
  await catalog({ tst_mythic: 10000 });
  try {
    const r = await buy(a.token, "tst_mythic");
    eq(r.s, 200, "status");
    eq((await rowOf(a.uuid)).row.balance, 5296, "15296 - 10000");
    truthy((await itemsOf(a.uuid)).includes("tst_mythic"), "owned");
  } finally {
    await catalogClear();
  }
});

test(40, G, "after a grant to 0 a buy fails even though the old balance was 600", "FM41", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G2q");
  await seed(a.uuid, { balance: 600, day: today() });
  await adminSet({ uuid: a.uuid }, 0);
  const r = await buy(a.token, cheap.id);
  eq(r.s, 402, "status");
  eq((await rowOf(a.uuid)).row.balance, 0, "balance stays 0");
});
