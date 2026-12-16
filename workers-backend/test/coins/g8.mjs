// Group 8 (tests 95-100): HTTP caching and the client-side half of the store.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import { test, moved, eq, truthy, account, wallet, buy, seed, catalogFacts, today } from "./lib.mjs";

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

moved(97, G, "the client store updates from the buy response", "FM49",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::extra_buy_answer_updates_the_screen (CI: Store UI state machine)");
moved(98, G, "the client refreshes on store open after a background grant", "FM48 FM49",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::extra_store_open_picks_up_a_background_grant (CI: Store UI state machine)");
moved(99, G, "the client ignores a double click while a buy is in flight", "FM50",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::test_95_sale_buy_ignores_extra_clicks (discount suite test 95) (CI: Store UI state machine)");
moved(100, G, "the client reconciles a refused purchase without going negative", "FM17 FM50",
  "launcher-rs/velo-net/src/social/store.rs :: store_ui_tests::extra_refused_purchase_reconciles_without_going_negative (CI: Store UI state machine)");
