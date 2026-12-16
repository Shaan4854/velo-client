// Group 6 (tests 79-86): no stale cache - every coin read comes from SQLite.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  C, test, eq, ne, truthy, falsy, account, wallet, buy, beat, post, get, adminH, bearer,
  rowOf, itemsOf, seed, insertItem, counts, adminSet, adminGrant, adminDelete, catalogFacts, today,
} from "./lib.mjs";

const G = 6;
const ripe = () => Date.now() - C.minGap - 500;

test(79, G, "a wallet read reflects an admin grant immediately", "FM41", async () => {
  const a = await account("G6a");
  await seed(a.uuid, { balance: 600, day: today() });
  eq((await wallet(a.token)).j.balance, 600, "warm read");
  await adminSet({ uuid: a.uuid }, 15296);
  eq((await wallet(a.token)).j.balance, 15296, "the grant is visible on the next read");
});

test(80, G, "a bulk grant is visible for every player", "FM41", async () => {
  const a = await account("G6b");
  const c = await account("G6c");
  for (const x of [a, c]) await seed(x.uuid, { balance: 600, day: today() });
  await wallet(a.token);
  await wallet(c.token);
  await adminGrant(7000, [{ uuid: a.uuid, balance: 15296 }]);
  eq((await wallet(a.token)).j.balance, 15296, "A sees the override");
  eq((await wallet(c.token)).j.balance, 7000, "C sees the default");
});

test(81, G, "a refused buy leaves no trace anywhere", "FM42", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G6d");
  await seed(a.uuid, { balance: 600, day: today() });
  await insertItem(a.uuid, cheap.id);
  const r = await buy(a.token, cheap.id);
  eq(r.s, 200, "status");
  eq(r.j.alreadyOwned, true, "already owned");
  eq((await wallet(a.token)).j.balance, 600, "API balance");
  eq((await rowOf(a.uuid)).row.balance, 600, "stored balance");
});

test(82, G, "a heartbeat credit is visible on the next read", "FM43", async () => {
  const a = await account("G6e");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: ripe() });
  await beat(a.token);
  eq((await wallet(a.token)).j.balance, 601, "601 on the next read");
});

test(83, G, "a buy debit is visible on the next read", "FM43", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G6f");
  await seed(a.uuid, { balance: 600, day: today() });
  await buy(a.token, cheap.id);
  const w = await wallet(a.token);
  eq(w.j.balance, 600 - cheap.price, "debit visible");
  truthy((w.j.owned ?? []).includes(cheap.id), "item visible");
});

test(84, G, "five reads after a grant all show the granted balance", "FM41 FM43", async () => {
  const a = await account("G6g");
  await seed(a.uuid, { balance: 600, day: today() });
  await wallet(a.token);
  await adminSet({ uuid: a.uuid }, 15296);
  for (let i = 0; i < 5; i++) eq((await wallet(a.token)).j.balance, 15296, `read ${i + 1}`);
});

test(85, G, "a direct row change is what the wallet read returns", "FM41 FM43", async () => {
  const a = await account("G6h");
  await seed(a.uuid, { balance: 600, day: today() });
  eq((await wallet(a.token)).j.balance, 600, "warm read");
  await seed(a.uuid, { balance: 9999, day: today() });
  eq((await wallet(a.token)).j.balance, 9999, "the API reads SQLite, not a cache");
});

test(86, G, "deleting the wallet gives the next claimant a fresh one", "FM44", async () => {
  // Equivalent of the doc's in-memory eviction case: the admin delete is the only deletion path that exists (there is
  // no client-facing DELETE /v1/account, see test 93), and it removes the wallet row and its items.
  const { cheap } = await catalogFacts();
  const a = await account("G6i");
  await seed(a.uuid, { balance: 603, day: today() });
  await insertItem(a.uuid, cheap.id);
  const d = await adminDelete({ uuid: a.uuid });
  eq(d.s, 200, "delete status");
  eq((await rowOf(a.uuid)).row, null, "no wallet row left");
  eq((await itemsOf(a.uuid)).length, 0, "no item rows left");
  const reclaim = await post("/v1/session/offline-claim", { uuid: a.uuid, username: a.name, secret: "x".repeat(32), kind: "game" });
  eq(reclaim.s, 200, "re-claim status");
  const w = await wallet(reclaim.j.sessionToken);
  eq(w.j.balance, 600, "fresh 600, not 603");
  eq((w.j.owned ?? []).length, 0, "nothing inherited");
});
