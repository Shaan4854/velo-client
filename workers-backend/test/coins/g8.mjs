// Group 8 (tests 95-100): HTTP caching and the client-side half of the store.
import { test, notimpl, eq, truthy, account, wallet, buy, seed, catalogFacts, today } from "./lib.mjs";

const G = 8;

test(95, G, "the wallet read is not cacheable", "FM48", async () => {
  const a = await account("G8a");
  const w = await wallet(a.token);
  eq(w.s, 200, "status");
  truthy(/no-store/.test(w.h.get("cache-control") ?? ""), `cache-control is ${w.h.get("cache-control")}`);
});

test(96, G, "the buy answer is not cacheable", "FM48", async () => {
  const { cheap } = await catalogFacts();
  const a = await account("G8b");
  await seed(a.uuid, { balance: 600, day: today() });
  const r = await buy(a.token, cheap.id);
  eq(r.s, 200, "status");
  truthy(/no-store/.test(r.h.get("cache-control") ?? ""), `cache-control is ${r.h.get("cache-control")}`);
});

notimpl(97, G, "the client store updates from the buy response", "FM49",
  "client-side: the store screen is Java (velo-client client sources) and this repo has no UI test harness. The backend half (a buy answer carrying the post-debit balance and owned list) is test 35.");
notimpl(98, G, "the client refreshes on store open after a background grant", "FM48 FM49",
  "client-side, same harness gap as test 97. The backend half (no-store plus the grant being visible on the next read) is tests 79 and 95.");
notimpl(99, G, "the client ignores a double click while a buy is in flight", "FM50",
  "client-side. The server side of the same case - two buys arriving together charge once - is tests 23 and 24.");
notimpl(100, G, "the client reconciles a 409 already-owned answer", "FM17 FM50",
  "client-side, and it also encodes 409 where the server deliberately answers 200 with alreadyOwned:true (tests 6 and 31), which is what removes the error toast in the first place.");
