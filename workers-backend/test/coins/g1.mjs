// Group 1 (tests 1-20): relative SQL, guards, rowsWritten, schema edge cases.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  C, test, eq, ne, truthy, falsy, near, account, claim, wallet, buy, beat, post, get,
  bearer, adminH, rowOf, itemsOf, seed, setBal, insertItem, counts, catalog, catalogClear,
  catalogFacts, adminSet, today, daysAgo, hook,
} from "./lib.mjs";

const G = 1;

test(1, G, "buy before the first wallet read seeds the row", "FM1", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G1a");
  const before = await itemsOf(a.uuid); // no wallet read yet: the row does not exist
  eq(before.length, 0, "no items before the buy");
  const r = await buy(a.token, cheap.id);
  eq(r.s, 200, "buy status");
  const row = await rowOf(a.uuid);
  truthy(row.row, "wallet row exists after a first-call buy");
  eq(row.row.balance, C.starting - cheap.price, `balance after the first-call buy (${cheap.id} @${cheap.price})`);
  truthy(row.items.includes(cheap.id), "the item is owned");
});

test(2, G, "heartbeat before the first wallet read seeds the row", "FM1", async () => {
  const a = await account("G1b");
  const r = await beat(a.token);
  eq(r.s, 200, "heartbeat status");
  const row = await rowOf(a.uuid);
  truthy(row.row, "wallet row exists after a first-call heartbeat");
  eq(row.row.balance, C.starting + C.daily + C.perBeat, "starting + daily login + one playtime minute");
  eq(row.row.play, 1, "play counter");
});

test(3, G, "failed balance guard writes nothing and answers 402 (doc says 400)", "FM2 FM13", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G1c");
  await seed(a.uuid, { balance: cheap.price - 1, day: today() });
  const r = await buy(a.token, cheap.id);
  eq(r.s, 402, "buy status");
  eq((await rowOf(a.uuid)).row.balance, cheap.price - 1, "balance untouched");
  eq((await itemsOf(a.uuid)).length, 0, "no item rows");
});

test(4, G, "exact balance succeeds", "FM2", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G1d");
  await seed(a.uuid, { balance: cheap.price, day: today() });
  const r = await buy(a.token, cheap.id);
  eq(r.s, 200, "buy status");
  eq((await rowOf(a.uuid)).row.balance, 0, "balance is exactly zero");
  truthy((await itemsOf(a.uuid)).includes(cheap.id), "item owned");
});

test(5, G, "one coin short fails and rolls the claim back", "FM2 FM13", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G1e");
  await seed(a.uuid, { balance: cheap.price - 1, day: today() });
  const r = await buy(a.token, cheap.id);
  eq(r.s, 402, "buy status");
  eq((await rowOf(a.uuid)).row.balance, cheap.price - 1, "balance untouched");
  falsy((await itemsOf(a.uuid)).includes(cheap.id), "the refused purchase did not keep its item row");
});

test(6, G, "an item already in wallet_items is not charged again (doc wants 409)", "FM3 FM14", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G1f");
  await seed(a.uuid, { balance: 600, day: today() });
  await insertItem(a.uuid, cheap.id);
  const r = await buy(a.token, cheap.id);
  eq(r.s, 200, "buy status");
  eq(r.j.alreadyOwned, true, "answered as already owned");
  eq((await rowOf(a.uuid)).row.balance, 600, "balance untouched");
  eq((await itemsOf(a.uuid)).filter((i) => i === cheap.id).length, 1, "one item row");
});

test(7, G, "a refused buy leaves updated untouched", "FM3", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G1g");
  await seed(a.uuid, { balance: 50, day: today() });
  const stamped = (await rowOf(a.uuid)).row.updated;
  await new Promise((r) => setTimeout(r, 5));
  const r = await buy(a.token, cheap.id);
  eq(r.s, 402, "buy status");
  eq((await rowOf(a.uuid)).row.updated, stamped, "wallets.updated unchanged");
});

test(8, G, "a negative catalog price is refused before SQL", "FM6", async () => {
  const a = await account("G1h");
  await seed(a.uuid, { balance: 600, day: today() });
  await catalog({ tst_neg: -500 });
  try {
    const r = await buy(a.token, "tst_neg");
    eq(r.s, 400, "buy status");
    eq((await rowOf(a.uuid)).row.balance, 600, "balance never becomes 1100");
  } finally {
    await catalogClear();
  }
});

test(9, G, "a NaN catalog price is refused before SQL", "FM6", async () => {
  const a = await account("G1i");
  await seed(a.uuid, { balance: 600, day: today() });
  await catalog({ tst_nan: "NaN" });
  try {
    const r = await buy(a.token, "tst_nan");
    eq(r.s, 400, "buy status");
    const row = (await rowOf(a.uuid)).row;
    eq(row.balance, 600, "balance stays a whole number");
    truthy(Number.isInteger(row.balance), "balance is an integer");
  } finally {
    await catalogClear();
  }
});

test(10, G, "a fractional catalog price is refused before SQL", "FM6", async () => {
  const a = await account("G1j");
  await seed(a.uuid, { balance: 600, day: today() });
  await catalog({ tst_float: 10.5 });
  try {
    const r = await buy(a.token, "tst_float");
    eq(r.s, 400, "buy status");
    eq((await rowOf(a.uuid)).row.balance, 600, "balance untouched");
  } finally {
    await catalogClear();
  }
});

test(11, G, "admin refuses a negative balance", "FM6", async () => {
  const a = await account("G1k");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await adminSet({ uuid: a.uuid }, -1);
  eq(r.s, 400, "admin status");
  eq((await rowOf(a.uuid)).row.balance, 600, "balance unchanged");
});

test(12, G, "admin refuses an unsafe integer", "FM7", async () => {
  const a = await account("G1l");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await adminSet({ uuid: a.uuid }, Number.MAX_SAFE_INTEGER + 10);
  eq(r.s, 400, "admin status");
  eq((await rowOf(a.uuid)).row.balance, 600, "balance unchanged");
});

test(13, G, "admin refuses a fractional balance", "FM6", async () => {
  const a = await account("G1m");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await adminSet({ uuid: a.uuid }, 7000.5);
  eq(r.s, 400, "admin status");
  eq((await rowOf(a.uuid)).row.balance, 600, "balance unchanged");
});

test(14, G, "admin accepts zero", "FM6", async () => {
  const a = await account("G1n");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await adminSet({ uuid: a.uuid }, 0);
  eq(r.s, 200, "admin status");
  eq((await rowOf(a.uuid)).row.balance, 0, "balance is zero in SQLite");
});

test(15, G, "wallet_items enforces one row per (uuid, item)", "FM8", async () => {
  const a = await account("G1o");
  const first = await insertItem(a.uuid, "cape_1");
  eq(first.inserted, true, "first insert");
  const second = await insertItem(a.uuid, "cape_1");
  eq(second.inserted, false, "second insert refused");
  truthy(/constraint|unique/i.test(second.error ?? ""), `constraint error surfaced: ${second.error}`);
});

test(16, G, "a dashed uppercase uuid hits the same wallet row", "FM9", async () => {
  const a = await account("G1p");
  await seed(a.uuid, { balance: 600, day: today() });
  const before = (await counts()).wallets;
  const dashed = a.uuid.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5").toUpperCase();
  const r = await adminSet({ uuid: dashed }, 7000);
  eq(r.s, 200, "admin status");
  eq((await rowOf(a.uuid)).row.balance, 7000, "the same row was updated");
  eq((await counts()).wallets, before, "no second wallet row was created");
});

test(17, G, "a stale day earns exactly one daily bonus and records today", "FM5", async () => {
  // The doc uses a fake clock; this asserts the same rule with a seeded stale day, which is the only reachable form
  // over HTTP (the Worker has no clock seam, and Date.now() is what writes the day).
  const a = await account("G1q");
  await seed(a.uuid, { balance: 600, day: daysAgo(2) });
  const r = await wallet(a.token);
  eq(r.s, 200, "wallet status");
  eq(r.j.balance, 700, "one +100 for the stale day");
  eq((await rowOf(a.uuid)).row.day, today(), "day recorded as today (UTC)");
});

test(18, G, "an empty day still earns the bonus (the NULL-day lockout)", "FM32", async () => {
  // day is TEXT NOT NULL so a NULL row cannot exist; '' is the reachable legacy shape, and the guard now reads
  // COALESCE(day,'') != ? so neither can lock a player out.
  const a = await account("G1r");
  await seed(a.uuid, { balance: 500, day: "" });
  const r = await wallet(a.token);
  eq(r.s, 200, "wallet status");
  eq(r.j.balance, 600, "bonus paid on an empty day");
  eq((await rowOf(a.uuid)).row.day, today(), "day recorded");
});

test(19, G, "zeroed play and beat still credit a heartbeat", "FM1 FM32", async () => {
  const a = await account("G1s");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: 0 });
  const r = await beat(a.token);
  eq(r.s, 200, "heartbeat status");
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 601, "one coin");
  eq(row.play, 1, "play counter");
  truthy(row.beat > 0, "beat stamped");
});

test(20, G, "SQLite and the API agree, so a restart cannot lose the balance", "FM10", async () => {
  // Equivalent of the doc's hibernation test: there is no wallet cache left to lose, so the check is that the row in
  // SQLite and the API answer are the same numbers (a real eviction needs the DO to be restarted, which HTTP cannot do).
  const { cheap } = await catalogFacts();
  const a = await account("G1t");
  await seed(a.uuid, { balance: 600, day: today() });
  await buy(a.token, cheap.id);
  const api = await wallet(a.token);
  const row = await rowOf(a.uuid);
  eq(api.j.balance, row.row.balance, "API balance equals the stored row");
  eq(api.j.owned.slice().sort().join(","), row.items.slice().sort().join(","), "API owned equals the stored items");
});
