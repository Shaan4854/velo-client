// The three gaps outside the doc's 100: migration equivalence, buy idempotency, and one name on two accounts.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  C, test, eq, ne, truthy, falsy, account, claim, wallet, buy, post, bearer, rowOf, itemsOf,
  seed, mkname, adminSet, adminList, catalogFacts, today, newName, hook,
} from "./lib.mjs";

const G = 9; // reported as "extras"

test(101, G, "migration equivalence: no balance changes except the daily bonus it earns", "extra", async () => {
  const snap = await adminList();
  eq(snap.s, 200, "snapshot status");
  const all = (snap.j.accounts ?? []).filter((x) => x.wallet !== false);
  const sample = all.slice(0, 40);
  truthy(sample.length > 0, "at least one wallet to compare");
  let compared = 0;
  for (const acct of sample) {
    const before = (await rowOf(acct.uuid)).row;
    if (!before) continue;
    // The only legitimate change a read may make is the once-a-day login bonus, and only on a stale day.
    const owed = before.day === today() ? 0 : C.daily;
    const token = (await claimByUuid(acct.uuid)).token;
    const w = await wallet(token);
    eq(w.s, 200, `wallet status for ${acct.username ?? acct.uuid}`);
    eq(w.j.balance, before.balance + owed, `balance for ${acct.username ?? acct.uuid} (snapshot ${before.balance}, day ${before.day || "''"})`);
    const after = (await rowOf(acct.uuid)).row;
    eq(after.play, owed ? 0 : before.play, `play for ${acct.username ?? acct.uuid}`);
    if (!owed) eq(after.beat, before.beat, `beat for ${acct.username ?? acct.uuid}`);
    compared++;
  }
  truthy(compared > 0, `compared ${compared} wallets`);
});

// A session for an existing uuid, through the dev-only seam: the offline-claim route only accepts a name whose
// offline uuid matches, which is exactly what a wallet with no claim row cannot give us.
async function claimByUuid(uuid) {
  const r = await hook("session", { uuid });
  if (!r?.sessionToken) throw new Error(`no session for ${uuid}: ${JSON.stringify(r)}`);
  return { token: r.sessionToken };
}

test(102, G, "a replayed buy with the same idempotency key debits once", "extra", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("X1a");
  await seed(a.uuid, { balance: 600, day: today() });
  const key = "idem-" + Math.random().toString(36).slice(2);
  const first = await buy(a.token, cheap.id, { idempotencyKey: key });
  eq(first.s, 200, "first status");
  eq(first.j.balance, 600 - cheap.price, "first balance");
  const replay = await buy(a.token, cheap.id, { idempotencyKey: key });
  eq(replay.s, 200, "replay status");
  eq(replay.j.balance, first.j.balance, "the replay returns the first answer");
  eq(replay.j.alreadyOwned, first.j.alreadyOwned, "the replay is not re-classified");
  eq((await rowOf(a.uuid)).row.balance, 600 - cheap.price, "charged once");
  eq((await itemsOf(a.uuid)).filter((i) => i === cheap.id).length, 1, "one item row");
  // a second key on the same item is a new request, and answers as already owned without a debit
  const other = await buy(a.token, cheap.id, { idempotencyKey: key + "-b" });
  eq(other.j.alreadyOwned, true, "a different key is treated as a new request");
  eq((await rowOf(a.uuid)).row.balance, 600 - cheap.price, "still charged once");
});

test(103, G, "one name on two accounts: the admin route refuses to guess", "extra", async () => {
  const name = newName("Dup");
  const offline = await claim(name, "game");
  eq(offline.s, 200, "offline claim");
  const otherUuid = "2".repeat(32);
  await mkname(otherUuid, name, "mc_names");
  await seed(offline.uuid, { balance: 600, day: today() });
  await seed(otherUuid, { balance: 900, day: today() });
  const guess = await adminSet({ username: name }, 15296);
  eq(guess.s, 409, "an ambiguous name is refused");
  eq((await rowOf(offline.uuid)).row.balance, 600, "offline wallet untouched");
  eq((await rowOf(otherUuid)).row.balance, 900, "the other wallet untouched");
  const exact = await adminSet({ uuid: offline.uuid }, 15296);
  eq(exact.s, 200, "an explicit uuid still works");
  eq((await rowOf(offline.uuid)).row.balance, 15296, "the named wallet was the one changed");
  eq((await rowOf(otherUuid)).row.balance, 900, "the other wallet stayed put");
});
