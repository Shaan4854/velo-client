// Group 4 (tests 55-66): daily login bonus and the UTC day boundary.
// Where the doc advances a fake clock, this seeds the stored day instead - the day column is the only input the bonus
// rule reads, and the Worker has no clock seam. Tests 59 and 60 are the two literal clock edges; they are asserted
// through their reachable equivalent (day == today -> no bonus, day != today -> one bonus).
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import {
  C, test, eq, ne, truthy, falsy, account, wallet, beat, get, adminH,
  rowOf, seed, today, daysAgo,
} from "./lib.mjs";

const G = 4;
const ripe = () => Date.now() - C.minGap - 500;

test(55, G, "a fresh account reads exactly 600", "FM29", async () => {
  const a = await account("G4a");
  const w = await wallet(a.token);
  eq(w.s, 200, "status");
  eq(w.j.balance, 600, "500 starting + 100 first login");
  const row = (await rowOf(a.uuid)).row;
  eq(row.day, today(), "day recorded");
  eq(row.play, 0, "play is zero");
});

test(56, G, "a second read the same day stays 600", "FM28 FM29", async () => {
  const a = await account("G4b");
  await wallet(a.token);
  const w = await wallet(a.token);
  eq(w.j.balance, 600, "no second bonus");
});

test(57, G, "ten simultaneous first reads grant one bonus", "FM28", async () => {
  const a = await account("G4c");
  const rs = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(() => wallet(a.token)));
  rs.forEach((r, i) => eq(r.s, 200, `read ${i + 1} status`));
  const seen = [...new Set(rs.map((r) => r.j.balance))];
  eq(seen.join(","), "600", "every read sees 600, never 700-1500");
  eq((await rowOf(a.uuid)).row.balance, 600, "stored balance");
});

test(58, G, "ten simultaneous reads on a new day grant one bonus", "FM28", async () => {
  const a = await account("G4d");
  await seed(a.uuid, { balance: 600, day: daysAgo(1) });
  const rs = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(() => wallet(a.token)));
  const seen = [...new Set(rs.map((r) => r.j.balance))];
  eq(seen.join(","), "700", "every read sees 700");
  eq((await rowOf(a.uuid)).row.balance, 700, "stored balance");
});

test(59, G, "no bonus while the stored day is today (23:59:59 edge)", "FM30", async () => {
  const a = await account("G4e");
  await seed(a.uuid, { balance: 600, day: today() });
  const w = await wallet(a.token);
  eq(w.j.balance, 600, "still 600");
});

test(60, G, "one bonus once the stored day is not today (00:00:00 edge)", "FM30", async () => {
  const a = await account("G4f");
  await seed(a.uuid, { balance: 600, day: daysAgo(1) });
  const w = await wallet(a.token);
  eq(w.j.balance, 700, "one bonus");
});

test(61, G, "skipping five days still grants one bonus", "FM28 FM30", async () => {
  const a = await account("G4g");
  await seed(a.uuid, { balance: 600, day: daysAgo(5) });
  const w = await wallet(a.token);
  eq(w.j.balance, 700, "one +100, not five");
});

test(62, G, "a same-day read does not reset the play counter", "FM31", async () => {
  const a = await account("G4h");
  await seed(a.uuid, { balance: 840, day: today(), play: C.cap, beat: ripe() });
  const w = await wallet(a.token);
  eq(w.j.balance, 840, "no bonus same day");
  eq((await rowOf(a.uuid)).row.play, C.cap, "play not cleared by the read");
  await beat(a.token);
  eq((await rowOf(a.uuid)).row.balance, 840, "the cap still holds after the read");
});

test(63, G, "a new-day read resets play and pays the bonus", "FM31", async () => {
  const a = await account("G4i");
  await seed(a.uuid, { balance: 840, day: daysAgo(1), play: C.cap, beat: ripe() });
  const w = await wallet(a.token);
  eq(w.j.balance, 940, "840 + 100");
  eq((await rowOf(a.uuid)).row.play, 0, "play reset");
  await beat(a.token);
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 941, "a minute after the reset credits");
  eq(row.play, 1, "play 1");
});

test(64, G, "a spent-out wallet gets the bonus next day", "FM29", async () => {
  const a = await account("G4j");
  await seed(a.uuid, { balance: 0, day: daysAgo(1) });
  const w = await wallet(a.token);
  eq(w.j.balance, 100, "0 + 100");
});

test(65, G, "the admin list never pays a bonus", "FM33", async () => {
  const a = await account("G4k");
  await seed(a.uuid, { balance: 600, day: daysAgo(1) });
  const list = await get("/v1/admin/wallets?match=" + a.name, adminH());
  eq(list.s, 200, "admin list status");
  const row = (await rowOf(a.uuid)).row;
  eq(row.balance, 600, "balance untouched by the admin read");
  eq(row.day, daysAgo(1), "day untouched");
});

test(66, G, "an invalid token cannot collect a bonus", "FM33", async () => {
  const a = await account("G4l");
  await seed(a.uuid, { balance: 600, day: daysAgo(1) });
  const r = await wallet("garbage-token");
  eq(r.s, 401, "status");
  eq((await rowOf(a.uuid)).row.balance, 600, "stored balance untouched");
});
