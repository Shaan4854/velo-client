// Group 7 (tests 87-94): claim, auth, isolation and deletion.
import {
  C, test, notimpl, eq, ne, truthy, falsy, account, claim, wallet, buy, beat, post, get,
  bearer, rowOf, itemsOf, seed, mkname, uuidOf, catalogFacts, today, newName, del,
} from "./lib.mjs";

const G = 7;
const ripe = () => Date.now() - C.minGap - 500;

test(87, G, "a ?uuid= query cannot read someone else's wallet", "FM33", async () => {
  const alice = await account("G7a");
  const bob = await account("G7b");
  await seed(alice.uuid, { balance: 603, day: today() });
  await seed(bob.uuid, { balance: 600, day: today() });
  const r = await get("/v1/store/wallet?uuid=" + alice.uuid, bearer(bob.token));
  eq(r.s, 200, "status");
  eq(r.j.balance, 600, "Bob's own balance, never Alice's 603");
});

test(88, G, "a uuid in the buy body cannot spend someone else's coins", "FM16", async () => {
  const { cheap } = await catalogFacts();
  const alice = await account("G7c");
  const bob = await account("G7d");
  await seed(alice.uuid, { balance: 600, day: today() });
  await seed(bob.uuid, { balance: 0, day: today() });
  const r = await post("/v1/store/buy", { itemId: cheap.id, uuid: alice.uuid }, bearer(bob.token));
  eq(r.s, 402, "Bob cannot afford it");
  eq((await rowOf(alice.uuid)).row.balance, 600, "Alice untouched");
  eq((await itemsOf(alice.uuid)).length, 0, "Alice did not gain the item");
});

test(89, G, "an ended session is 401 on wallet, buy and heartbeat", "FM27", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G7e");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: ripe() });
  const end = await post("/v1/session/end", { sessionToken: a.token });
  eq(end.s, 200, "end status");
  eq((await wallet(a.token)).s, 401, "wallet 401");
  eq((await buy(a.token, cheap.id)).s, 401, "buy 401");
  eq((await beat(a.token)).s, 401, "heartbeat 401");
  eq((await rowOf(a.uuid)).row.balance, 600, "balance untouched");
});

test(90, G, "coins survive a client version change", "FM9", async () => {
  const a = await account("G7f");
  await seed(a.uuid, { balance: 603, day: today() });
  const r = await post("/v1/session/offline-claim",
    { uuid: a.uuid, username: a.name, secret: "y".repeat(32), kind: "game" },
    { "user-agent": "VeloClient/1.6.8-0" });
  eq(r.s, 200, "re-claim from a newer client");
  const w = await wallet(r.j.sessionToken);
  eq(w.j.balance, 603, "balance preserved");
});

test(91, G, "coins survive a reinstall with a brand-new secret", "FM47", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G7g");
  await seed(a.uuid, { balance: 600, day: today() });
  await buy(a.token, cheap.id);
  const after = (await rowOf(a.uuid)).row.balance;
  await post("/v1/session/end", { sessionToken: a.token });
  const fresh = await post("/v1/session/offline-claim", { uuid: a.uuid, username: a.name, secret: "z".repeat(40), kind: "game" });
  eq(fresh.s, 200, "re-claim status (open-claim behaviour: no secret check)");
  const w = await wallet(fresh.j.sessionToken);
  eq(w.j.balance, after, "balance preserved across the reinstall");
  truthy((w.j.owned ?? []).includes(cheap.id), "items preserved");
});

test(92, G, "an offline claim cannot take a Microsoft name's wallet", "FM45", async () => {
  const name = newName("G7h");
  const uuid = uuidOf(name);
  await mkname(uuid, name, "mc_names");
  await seed(uuid, { balance: 15296, day: today() });
  const r = await claim(name, "game");
  eq(r.s, 409, "claim refused");
  eq((await rowOf(uuid)).row.balance, 15296, "wallet untouched");
});

test(93, G, "DELETE /v1/account clears wallets, items and sessions", "FM46", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G7i");
  await seed(a.uuid, { balance: 603, day: today() });
  await post("/v1/store/buy", { itemId: cheap.id }, bearer(a.token)).catch(() => null);
  const noConfirm = await del("/v1/account", bearer(a.token));
  eq(noConfirm.s, 400, "a delete without confirm=yes is refused");
  truthy((await rowOf(a.uuid)).row, "the wallet is still there after the refused delete");
  const r = await del("/v1/account?confirm=yes", bearer(a.token));
  eq(r.s, 200, "delete status");
  eq((await rowOf(a.uuid)).row, null, "no wallet row");
  eq((await itemsOf(a.uuid)).length, 0, "no item rows");
  eq((await wallet(a.token)).s, 401, "the old token is dead");
  eq((await post("/v1/heartbeat", { sessionToken: a.token })).s, 401, "heartbeat with the old token is dead too");
});

test(94, G, "a deleted name re-claims with nothing inherited", "FM44 FM46", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G7j");
  await seed(a.uuid, { balance: 15296, day: today() });
  await post("/v1/store/buy", { itemId: cheap.id }, bearer(a.token)).catch(() => null);
  eq((await del("/v1/account?confirm=yes", bearer(a.token))).s, 200, "delete status");
  const again = await claim(a.name, "game");
  eq(again.s, 200, "re-claim status");
  const w = await wallet(again.token);
  eq(w.j.balance, 600, "fresh 600, nothing inherited");
  eq((w.j.owned ?? []).length, 0, "nothing owned");
});
