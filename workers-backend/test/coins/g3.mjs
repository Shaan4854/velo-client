// Group 3 (tests 41-54): heartbeat playtime credit and the daily cap.
// Time is moved by seeding the beat column instead of sleeping a minute per credit: the guard the server uses is
// `beat < now - COINS.playtimeMinGapMs`, so a seeded beat is the same input the clock would produce.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  C, test, eq, ne, truthy, falsy, account, claim, wallet, buy, beat, post, bearer,
  rowOf, itemsOf, seed, expire, counts, catalogFacts, adminSet, today, daysAgo,
} from "./lib.mjs";

const G = 3;
const ripe = () => Date.now() - C.minGap - 500;

const credit = async (uuid, a, extra = {}) => {
  const row = (await rowOf(uuid)).row;
  await seed(uuid, { balance: row.balance, day: row.day || today(), play: row.play, beat: ripe(), ...extra });
  return beat(a.token);
};

test(41, G, "three earned minutes take 600 to 603", "FM21", async () => {
  const a = await account("G3a");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: 0 });
  for (let i = 0; i < 3; i++) {
    const r = await credit(a.uuid, a);
    eq(r.s, 200, `heartbeat ${i + 1} status`);
  }
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 603, "balance");
  eq(row.play, 3, "play counter");
});

test(42, G, "a burst of ten heartbeats credits one coin", "FM21", async () => {
  const a = await account("G3b");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: ripe() });
  for (let i = 0; i < 10; i++) {
    const r = await beat(a.token);
    eq(r.s, 200, `burst heartbeat ${i + 1} status`);
  }
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 601, "one coin, not ten");
  eq(row.play, 1, "one credited minute");
});

test(43, G, "five simultaneous heartbeats credit one coin", "FM21", async () => {
  const a = await account("G3c");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: ripe() });
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => beat(a.token)));
  rs.forEach((r, i) => eq(r.s, 200, `heartbeat ${i + 1} status`));
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 601, "one coin");
  eq(row.play, 1, "one credited minute");
});

test(44, G, "a 59 s gap still credits (jitter tolerance)", "FM24", async () => {
  const a = await account("G3d");
  await seed(a.uuid, { balance: 601, day: today(), play: 1, beat: Date.now() - 59_000 });
  const r = await beat(a.token);
  eq(r.s, 200, "status");
  eq((await rowOf(a.uuid)).row.balance, 602, `credited inside the ${C.minGap} ms floor`);
});

test(45, G, "a 30 s gap earns nothing and does not move beat", "FM21 FM24", async () => {
  const a = await account("G3e");
  const stamped = Date.now() - 30_000;
  await seed(a.uuid, { balance: 601, day: today(), play: 1, beat: stamped });
  const r = await beat(a.token);
  eq(r.s, 200, "status");
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 601, "no coin");
  eq(row.play, 1, "no minute");
  eq(row.beat, stamped, "a rejected beat does not push the window forward");
  const r2 = await credit(a.uuid, a);
  eq(r2.s, 200, "status after a real minute");
  eq((await rowOf(a.uuid)).row.balance, 602, "the next earned minute credits");
});

test(46, G, "the daily cap stops at exactly 240", "FM22", async () => {
  const a = await account("G3f");
  await seed(a.uuid, { balance: 840, day: today(), play: 239, beat: ripe() });
  await beat(a.token);
  let row = (await rowOf(a.uuid)).row;
  eq(row.balance, 841, "the 240th minute credits");
  eq(row.play, 240, "play is exactly 240");
  await seed(a.uuid, { balance: row.balance, day: today(), play: row.play, beat: ripe() });
  await beat(a.token);
  row = (await rowOf(a.uuid)).row;
  eq(row.balance, 841, "the 241st does not credit");
  eq(row.play, 240, "cap held");
});

test(47, G, "the heartbeat past the cap still answers 200", "FM22", async () => {
  const a = await account("G3g");
  await seed(a.uuid, { balance: 840, day: today(), play: C.cap, beat: ripe() });
  const r = await beat(a.token);
  eq(r.s, 200, "session stays alive");
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 840, "no coin");
  eq(row.play, C.cap, "play unchanged");
});

test(48, G, "a heartbeat alone rolls the day over and resets the cap", "FM23", async () => {
  const a = await account("G3h");
  await seed(a.uuid, { balance: 840, day: daysAgo(1), play: C.cap, beat: ripe() });
  const r = await beat(a.token);
  eq(r.s, 200, "status");
  const row = (await rowOf(a.uuid)).row;
  eq(row.day, today(), "day rolled over");
  eq(row.play, 1, "cap reset, then one minute credited");
  eq(row.balance, 840 + C.daily + C.perBeat, "daily bonus plus one minute");
});

test(49, G, "launcher and game heartbeats do not double-earn", "FM25", async () => {
  const name = "G3i" + Math.floor(Math.random() * 1e6).toString(36);
  const game = await claim(name, "game");
  const launcher = await claim(name, "launcher");
  eq(game.s, 200, "game claim");
  eq(launcher.s, 200, "launcher claim");
  await seed(game.uuid, { balance: 601, day: today(), play: 1, beat: ripe() });
  const l = await beat(launcher.token);
  eq(l.s, 200, "launcher heartbeat status");
  let row = (await rowOf(game.uuid)).row;
  eq(row.balance, 601, "a launcher heartbeat earns no playtime");
  const g = await beat(game.token);
  eq(g.s, 200, "game heartbeat status");
  row = (await rowOf(game.uuid)).row;
  eq(row.balance, 602, "one coin for the minute, from the game session only");
});

test(50, G, "a heartbeat after a grant adds to it", "FM26 FM41", async () => {
  const a = await account("G3j");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: 0 });
  await adminSet({ uuid: a.uuid }, 15296);
  await seed(a.uuid, { balance: 15296, day: today(), play: 0, beat: ripe() });
  await beat(a.token);
  eq((await rowOf(a.uuid)).row.balance, 15297, "15296 + 1, never 601");
});

test(51, G, "a heartbeat racing a buy keeps both", "FM26", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G3k");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: ripe() });
  await Promise.all([buy(a.token, cheap.id), beat(a.token)]);
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 600 - cheap.price + C.perBeat, "debit and credit both applied");
  truthy((await itemsOf(a.uuid)).includes(cheap.id), "item owned");
});

test(52, G, "an expired session credits nothing", "FM27", async () => {
  const a = await account("G3l");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: ripe() });
  await expire(a.token);
  const r = await beat(a.token);
  eq(r.s, 401, "status");
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 600, "no coin");
  eq(row.play, 0, "no minute");
});

test(53, G, "an unknown session token creates no wallet row", "FM27", async () => {
  const before = (await counts()).wallets;
  const r = await post("/v1/heartbeat", { sessionToken: "deadbeef" });
  eq(r.s, 401, "status");
  eq((await counts()).wallets, before, "no wallet row was created");
});

test(54, G, "five earned minutes do not re-trigger the daily bonus", "FM23 FM31", async () => {
  const a = await account("G3m");
  await seed(a.uuid, { balance: 600, day: today(), play: 0, beat: 0 });
  for (let i = 0; i < 5; i++) await credit(a.uuid, a);
  const w = await wallet(a.token);
  eq(w.j.balance, 605, "600 + five minutes, no second +100");
  eq((await rowOf(a.uuid)).row.day, today(), "day unchanged");
});
