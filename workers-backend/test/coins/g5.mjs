// Group 5 (tests 67-78): admin routes and the atomic bulk grant.
// Divergences from the doc, asserted as they are: the secret header is x-admin-token against ADMIN_TOKEN (not a Bearer
// ADMIN_KEY), the bulk route is POST /v1/admin/grant {all, overrides:[{uuid,balance}]} (not defaultBalance + usernames),
// and the list answers {accounts:[]} (not {wallets:[]}).
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  ADMIN, BASE2, C, test, eq, ne, truthy, falsy, account, wallet, post, get, adminH, bearer,
  rowOf, seed, counts, adminSet, adminGrant, adminList, mkname, today,
} from "./lib.mjs";

const G = 5;
const ripe = () => Date.now() - C.minGap - 500;

test(67, G, "admin routes fail closed when ADMIN_TOKEN is unset", "FM34", async () => {
  // This is the ONLY test that may use BASE2, and it is here to prove one thing: a worker started without ADMIN_TOKEN
  // refuses admin routes. BASE2 is a separate instance with its own Durable Object, so any test that seeds state through
  // the admin token has to run on BASE - pointing those at BASE2 silently tests an empty world and passes for the wrong
  // reason (caught 2026-12-16, when a same-instance BASE2 made this very check meaningless).
  if (!BASE2) throw new Error("BASE2 is not set: this test needs a worker started without ADMIN_TOKEN");
  const l = await get("/v1/admin/wallets", adminH(), BASE2);
  eq(l.s, 401, "list status with no secret configured");
  const s = await post("/v1/admin/wallet", { uuid: "0".repeat(32), balance: 9999 }, { "x-admin-token": "anything" }, BASE2);
  eq(s.s, 401, "set status with no secret configured");
  const g = await post("/v1/admin/grant", { all: 9999 }, { "x-admin-token": "" }, BASE2);
  eq(g.s, 401, "grant status with no secret configured");
});

test(68, G, "a wrong secret changes nothing", "FM34", async () => {
  const a = await account("G5b");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await post("/v1/admin/wallet", { uuid: a.uuid, balance: 7000 }, { "x-admin-token": "wrong" });
  eq(r.s, 401, "status");
  eq((await rowOf(a.uuid)).row.balance, 600, "balance unchanged");
});

test(69, G, "the admin route reaches the DO instead of the passthrough", "FM35", async () => {
  const r = await adminList();
  eq(r.s, 200, "status");
  truthy(Array.isArray(r.j?.accounts), "the list answers an accounts array");
  truthy(typeof r.j.totalWallets === "number", "totalWallets present");
});

test(70, G, "admin set overwrites and is idempotent", "FM36", async () => {
  const a = await account("G5d");
  await seed(a.uuid, { balance: 600, day: today() });
  const first = await adminSet({ uuid: a.uuid }, 7000);
  const second = await adminSet({ uuid: a.uuid }, 7000);
  eq(first.s, 200, "first status");
  eq(second.s, 200, "second status");
  eq((await rowOf(a.uuid)).row.balance, 7000, "7000, never 7600 or 14000");
});

test(71, G, "admin set leaves day, play and beat alone", "FM37", async () => {
  const a = await account("G5e");
  const stamp = Date.now() - 1234;
  await seed(a.uuid, { balance: 603, day: today(), play: 3, beat: stamp });
  const r = await adminSet({ uuid: a.uuid }, 15296);
  eq(r.s, 200, "status");
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 15296, "balance set");
  eq(row.day, today(), "day untouched");
  eq(row.play, 3, "play untouched");
  eq(row.beat, stamp, "beat untouched");
  const w = await wallet(a.token);
  eq(w.j.balance, 15296, "the next read does not add a bonus");
});

test(72, G, "one bulk grant sets all and both overrides atomically", "FM38", async () => {
  const [a, b, c, d] = [await account("G5f"), await account("G5g"), await account("G5h"), await account("G5i")];
  for (const x of [a, b, c, d]) await seed(x.uuid, { balance: 600, day: today() });
  const r = await adminGrant(7000, [{ uuid: a.uuid, balance: 15296 }, { uuid: b.uuid, balance: 15296 }]);
  eq(r.s, 200, "status");
  eq((await rowOf(a.uuid)).row.balance, 15296, "A override");
  eq((await rowOf(b.uuid)).row.balance, 15296, "B override");
  eq((await rowOf(c.uuid)).row.balance, 7000, "C default");
  eq((await rowOf(d.uuid)).row.balance, 7000, "D default");
});

test(73, G, "replaying the bulk grant is idempotent", "FM36 FM38", async () => {
  const [a, c] = [await account("G5j"), await account("G5k")];
  for (const x of [a, c]) await seed(x.uuid, { balance: 600, day: today() });
  const payload = () => adminGrant(7000, [{ uuid: a.uuid, balance: 15296 }]);
  await payload();
  const r = await payload();
  eq(r.s, 200, "second run status");
  eq((await rowOf(a.uuid)).row.balance, 15296, "override unchanged");
  eq((await rowOf(c.uuid)).row.balance, 7000, "default unchanged");
});

test(74, G, "a bad override aborts the whole grant", "FM39", async () => {
  const a = await account("G5l");
  const c = await account("G5m");
  for (const x of [a, c]) await seed(x.uuid, { balance: 600, day: today() });
  // a username where a uuid is required
  const byName = await adminGrant(7000, [{ username: "NoSuchUser", balance: 15296 }]);
  eq(byName.s, 400, "username override refused");
  eq((await rowOf(a.uuid)).row.balance, 600, "A untouched after the refused grant");
  eq((await rowOf(c.uuid)).row.balance, 600, "C untouched after the refused grant");
  // a well-formed uuid that has no wallet row
  const bogus = await adminGrant(7000, [{ uuid: "1".repeat(32), balance: 15296 }]);
  eq(bogus.s, 404, "unknown uuid refused");
  eq((await rowOf(a.uuid)).row.balance, 600, "A untouched after the unknown-uuid grant");
  eq((await rowOf(c.uuid)).row.balance, 600, "C untouched after the unknown-uuid grant");
});

test(75, G, "an invalid override balance aborts the whole grant", "FM6 FM39", async () => {
  const a = await account("G5n");
  const c = await account("G5o");
  for (const x of [a, c]) await seed(x.uuid, { balance: 600, day: today() });
  const r = await adminGrant(7000, [{ uuid: a.uuid, balance: -5 }]);
  eq(r.s, 400, "status");
  eq((await rowOf(a.uuid)).row.balance, 600, "A untouched");
  eq((await rowOf(c.uuid)).row.balance, 600, "C untouched");
});

test(76, G, "a snapshot can be replayed to restore exact balances", "FM36", async () => {
  const a = await account("G5p");
  const b = await account("G5q");
  await seed(a.uuid, { balance: 603, day: today() });
  await seed(b.uuid, { balance: 840, day: today() });
  const snap = await adminList(a.name + "," + b.name);
  eq(snap.s, 200, "snapshot status");
  const saved = snap.j.accounts.map((x) => ({ uuid: x.uuid, balance: x.balance }));
  eq(saved.length, 2, "two accounts in the snapshot");
  await adminGrant(7000, []);
  eq((await rowOf(a.uuid)).row.balance, 7000, "granted");
  for (const row of saved) await adminSet({ uuid: row.uuid }, row.balance);
  eq((await rowOf(a.uuid)).row.balance, 603, "A restored");
  eq((await rowOf(b.uuid)).row.balance, 840, "B restored");
});

test(77, G, "a uuid in both name tables appears once in the admin list", "FM40", async () => {
  const a = await account("G5r");
  await seed(a.uuid, { balance: 600, day: today() });
  await mkname(a.uuid, a.name, "mc_names"); // the offline_claims row already exists from the claim
  const r = await adminList(a.name);
  eq(r.s, 200, "status");
  const rows = (r.j.accounts ?? []).filter((x) => x.uuid === a.uuid);
  eq(rows.length, 1, "one row for that uuid");
});

test(78, G, "admin set by username ignores case", "FM9", async () => {
  const a = await account("G5s");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await adminSet({ username: a.name.toUpperCase() }, 15296);
  eq(r.s, 200, "status");
  eq((await rowOf(a.uuid)).row.balance, 15296, "balance set through the name");
});
