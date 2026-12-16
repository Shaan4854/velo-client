// The admin reads the admin page needs: wallet detail with what was paid, the purchase ledger, the general audit
// log, discount and bundle lists, end-a-sale-now, and resetting an offline name claim. Needs ADMIN_TOKEN.
import "./guard.mjs"; // refuses to run against a deployed Worker - see the file
import { createHash, randomBytes } from "node:crypto";

const BASE = process.env.BASE ?? "http://localhost:8799";
const ADMIN = process.env.ADMIN_TOKEN ?? "";
let pass = 0, fail = 0, skipped = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (c) pass++; else fail++; };
const skip = (m) => { console.log("SKIP " + m); skipped++; };
const DAY = 86_400_000;

const offUuid = (n) => { const m = createHash("md5").update("OfflinePlayer:" + n).digest(); m[6] = (m[6] & 0x0f) | 0x30; m[8] = (m[8] & 0x3f) | 0x80; return m.toString("hex"); };
const call = async (method, path, token, body, extra = {}) => {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { s: r.status, j };
};
const adm = (method, path, body) => call(method, path, null, body, ADMIN ? { "x-admin-token": ADMIN } : {});
const login = async (name) => {
  const r = await call("POST", "/v1/session/offline-claim", null, { uuid: offUuid(name), username: name, secret: randomBytes(24).toString("hex"), kind: "game" });
  return { name, uuid: offUuid(name), token: r.j.sessionToken };
};

if (!ADMIN) { console.log("no ADMIN_TOKEN in the environment"); process.exit(2); }

const id = Math.floor(Math.random() * 1e6);
const P1 = await login("AdmOne" + id), P2 = await login("AdmTwo" + id);
let r = await call("GET", "/v1/store/wallet", P1.token);
const startBalance = r.j.balance;
r = await call("GET", "/v1/store/wallet", P2.token);

// an item that is not on sale, so a buy needs no expectedPrice
r = await call("GET", "/v1/store/catalog", P1.token);
const catalog = (r.j.items ?? []).filter((i) => !i.fullPrice && i.price > 0);
ok(catalog.length > 0, "the store catalog has at least one full-price item to buy");
const item = catalog[0];
const item2 = catalog[1] ?? catalog[0];

r = await adm("POST", "/v1/admin/wallet", { uuid: P1.uuid, balance: 400000, reason: "admin suite: buy money" });
ok(r.s === 200 && r.j.after === 400000, "set a balance to buy with");
const buy = await call("POST", "/v1/store/buy", P1.token, { itemId: item.id });
ok(buy.s === 200 && buy.j.ok === true, `buy ${item.id} for the ledger`);
const buy2 = await call("POST", "/v1/store/buy", P2.token, { itemId: item2.id });

// ---- wallet detail
r = await call("GET", "/v1/admin/wallets/" + P1.uuid, null);
ok(r.s === 401, "wallet detail without the admin token is 401");
r = await adm("GET", "/v1/admin/wallets/" + offUuid("Nobody" + id));
ok(r.s === 404, "wallet detail for an unknown uuid is 404");
r = await adm("GET", "/v1/admin/wallets/not-a-uuid");
ok(r.s === 400, "wallet detail with a bad uuid is 400");
r = await adm("GET", "/v1/admin/wallets/" + P1.uuid);
ok(r.s === 200 && r.j.uuid === P1.uuid && (r.j.username ?? "").toLowerCase() === P1.name.toLowerCase(), "wallet detail names the player");
ok(typeof r.j.balance === "number" && typeof r.j.day === "string" && typeof r.j.play === "number" && typeof r.j.beat === "number", "wallet detail carries balance, day, play and beat");
ok(r.j.plus === false && r.j.plusUntil === 0, "wallet detail carries the Velo+ state");
const owned = r.j.owned ?? [];
ok(owned.some((o) => o.item === item.id), "wallet detail lists what the player owns");
const bought = owned.find((o) => o.item === item.id) ?? {};
ok(bought.paid_price === item.price && bought.purchased_at > 0 && bought.at > 0, "an owned row carries what was paid and when");
ok(bought.discount_id === null && bought.bundle_id === null, "no discount or bundle on a plain purchase");

// ---- purchases
r = await call("GET", "/v1/admin/purchases", null);
ok(r.s === 401, "the ledger without the admin token is 401");
r = await adm("GET", "/v1/admin/purchases?uuid=" + P1.uuid);
ok(r.s === 200 && r.j.rows.some((x) => x.item === item.id && x.uuid === P1.uuid), "the ledger lists the purchase");
ok(r.j.rows.every((x) => x.uuid === P1.uuid), "the uuid filter holds");
ok(!r.j.rows.some((x) => x.item === item2.id), "another player's purchase is not in a filtered answer");
const times = r.j.rows.map((x) => x.purchased_at);
ok(times.every((t, i) => i === 0 || times[i - 1] >= t), "the ledger is newest first");
r = await adm("GET", "/v1/admin/purchases?item=" + encodeURIComponent(item.id));
ok(r.s === 200 && r.j.rows.length >= 1 && r.j.rows.every((x) => x.item === item.id), "the item filter holds");
r = await adm("GET", "/v1/admin/purchases?uuid=" + P1.uuid + "&from=" + (Date.now() + DAY));
ok(r.s === 200 && r.j.rows.length === 0, "a from in the future returns nothing for this player");
r = await adm("GET", "/v1/admin/purchases?uuid=" + P1.uuid + "&to=" + (Date.now() - DAY));
ok(r.s === 200 && r.j.rows.length === 0, "a to in the past returns nothing for this player");
r = await adm("GET", "/v1/admin/purchases?uuid=not-a-uuid");
ok(r.s === 400, "a bad uuid filter is 400");
r = await adm("GET", "/v1/admin/purchases?limit=1");
ok(r.s === 200 && r.j.rows.length === 1 && r.j.nextCursor === r.j.rows[0].purchased_at, "limit 1 answers one row and a cursor");
const cursor = r.j.nextCursor;
r = await adm("GET", "/v1/admin/purchases?limit=1&before=" + cursor);
ok(r.s === 200 && (r.j.rows.length === 0 || r.j.rows[0].purchased_at < cursor), "the cursor moves past the first page");

// ---- the audit log
r = await call("GET", "/v1/admin/audit", null);
ok(r.s === 401, "the audit log without the admin token is 401");
r = await adm("GET", "/v1/admin/audit?uuid=" + P1.uuid + "&limit=50");
ok(r.s === 200 && r.j.rows.some((x) => x.action === "WALLET_SET" && x.uuid === P1.uuid), "a balance write leaves an audit row");
const walletRow = r.j.rows.find((x) => x.action === "WALLET_SET" && x.uuid === P1.uuid);
ok(walletRow && walletRow.before.balance === startBalance && walletRow.after.balance === 400000, "the audit row records before -> after");
ok(walletRow && walletRow.reason === "admin suite: buy money", "the audit row keeps the reason");
ok(walletRow && walletRow.by === "admin-token" && walletRow.ts > 0, "the audit row records who and when");

r = await adm("POST", "/v1/admin/price", { item: item.id, price: item.price + 25, reason: "admin suite: price" });
ok(r.s === 200, "set a price");
r = await adm("GET", "/v1/admin/audit?action=PRICE_SET&limit=20");
ok(r.s === 200 && r.j.rows.some((x) => x.target === item.id && x.after.price === item.price + 25), "the price write is audited with its target and new price");
ok(r.j.rows.some((x) => x.target === item.id && (x.before.price === item.price || x.before.price === null)), "and with the price it replaced");

const discount = { id: "dsc_adm" + id, item: item.id, percent: 10, starts: Date.now() - 60_000, ends: Date.now() + 5 * DAY, label: "admin suite", reason: "admin suite: discount" };
r = await adm("POST", "/v1/admin/discount", discount);
ok(r.s === 200 && r.j.ok === true, "create a discount");
r = await adm("GET", "/v1/admin/audit?action=DISCOUNT_SAVE&limit=20");
ok(r.s === 200 && r.j.rows.some((x) => x.target === discount.id), "the discount write is audited");

// ---- discounts list and end-now
r = await call("GET", "/v1/admin/discounts", null);
ok(r.s === 401, "the discount list without the admin token is 401");
r = await adm("GET", "/v1/admin/discounts?limit=200");
ok(r.s === 200 && Array.isArray(r.j.rows), "the discount list answers rows");
const listed = (r.j.rows ?? []).find((d) => d.id === discount.id) ?? {};
ok(listed.percent === 10 && listed.item === item.id && listed.active === true, "the new discount is listed with its fields");
ok(listed.running === true, "a discount inside its window is running");
r = await adm("GET", "/v1/admin/discounts?active=0&limit=200");
ok(r.s === 200 && !r.j.rows.some((d) => d.id === discount.id), "active=0 does not list a live discount");

r = await adm("POST", "/v1/admin/discount", { id: discount.id, end: true, reason: "admin suite: end it" });
ok(r.s === 200 && r.j.ok === true && r.j.ended > 0, "end-now answers the moment it ended");
r = await adm("GET", "/v1/admin/discounts?limit=200");
const ended = (r.j.rows ?? []).find((d) => d.id === discount.id) ?? {};
ok(ended.active === true && ended.running === false && ended.ends === r.j?.rows?.find((d) => d.id === discount.id)?.ends, "the ended discount is still there but no longer running");
ok(ended.ends <= Date.now(), "its end is now, not a deletion");
r = await adm("POST", "/v1/admin/discount", { id: "dsc_nope" + id, end: true, reason: "x" });
ok(r.s === 404, "ending an unknown discount is 404");
r = await adm("GET", "/v1/admin/audit?action=DISCOUNT_END&limit=20");
ok(r.s === 200 && r.j.rows.some((x) => x.target === discount.id && x.after.ends <= Date.now()), "ending a sale is audited with its new end");

// ---- bundles
r = await call("GET", "/v1/admin/bundles", null);
ok(r.s === 401, "the bundle list without the admin token is 401");
const bundle = { id: "bnd_adm" + id, name: "admin suite bundle", items: [item.id, item2.id], price: 10, reason: "admin suite: bundle" };
r = await adm("POST", "/v1/admin/bundle", bundle);
ok(r.s === 200 && r.j.ok === true, "create a bundle");
r = await adm("GET", "/v1/admin/bundles?limit=200");
ok(r.s === 200 && (r.j.rows ?? []).some((b) => b.id === bundle.id && b.items.length === 2 && b.price === 10), "the bundle is listed with its items and price");
r = await adm("GET", "/v1/admin/bundles?active=0&limit=200");
ok(r.s === 200 && !r.j.rows.some((b) => b.id === bundle.id), "active=0 does not list a live bundle");
r = await adm("GET", "/v1/admin/audit?action=BUNDLE_SAVE&limit=20");
ok(r.s === 200 && r.j.rows.some((x) => x.target === bundle.id), "the bundle write is audited");

// ---- plus writes also land in the general log
r = await adm("POST", "/v1/admin/plus", { uuid: P2.uuid, mode: "set", until: Date.now() + 30 * DAY, reason: "admin suite: plus" });
ok(r.s === 200, "set Velo+ for P2");
r = await adm("GET", "/v1/admin/audit?action=PLUS_SET&uuid=" + P2.uuid);
ok(r.s === 200 && r.j.rows.some((x) => x.uuid === P2.uuid && x.after.plusUntil > Date.now()), "a Velo+ write is in the general audit too");
r = await adm("GET", "/v1/admin/wallets/" + P2.uuid);
ok(r.j.plus === true && r.j.plusUntil > Date.now(), "wallet detail shows the Velo+ it was given");

// ---- audit paging and filters
r = await adm("GET", "/v1/admin/audit?limit=2");
ok(r.s === 200 && r.j.rows.length === 2 && r.j.nextCursor === r.j.rows[1].id, "the audit log pages with a cursor");
const oldest = r.j.rows[1].id;
r = await adm("GET", "/v1/admin/audit?limit=2&before=" + oldest);
ok(r.s === 200 && r.j.rows.every((x) => x.id < oldest), "before=<id> only returns older rows");
r = await adm("GET", "/v1/admin/audit?action=NOT_A_REAL_ACTION");
ok(r.s === 200 && r.j.rows.length === 0, "an action nobody used returns nothing");
r = await adm("POST", "/v1/admin/wallet", { uuid: P1.uuid, balance: 400000 });
r = await adm("GET", "/v1/admin/audit?uuid=" + P1.uuid + "&limit=5");
ok(r.s === 200 && r.j.rows.some((x) => x.action === "WALLET_SET" && x.reason === null), "a write with no reason is still audited (reason null)");

// ---- reset-claim
r = await call("POST", "/v1/admin/reset-claim", null, { uuid: P1.uuid });
ok(r.s === 401, "reset-claim without the admin token is 401");
r = await adm("POST", "/v1/admin/reset-claim", { uuid: offUuid("Nobody" + id), reason: "x" });
ok(r.s === 404, "reset-claim for an account with no claim is 404");
r = await adm("POST", "/v1/admin/reset-claim", { uuid: "not-a-uuid", reason: "x" });
ok(r.s === 400, "reset-claim with a bad uuid is 400");
r = await adm("POST", "/v1/admin/reset-claim", { uuid: P1.uuid, reason: "admin suite: lost key" });
ok(r.s === 200 && r.j.reset === true && (r.j.name ?? "").toLowerCase() === P1.name.toLowerCase(), "reset-claim clears the claim and names it");
r = await adm("POST", "/v1/admin/reset-claim", { uuid: P1.uuid, reason: "again" });
ok(r.s === 404, "the claim is gone after the reset");
r = await adm("GET", "/v1/admin/audit?action=RESET_CLAIM&uuid=" + P1.uuid);
ok(r.s === 200 && r.j.rows.some((x) => (x.target ?? "").toLowerCase() === P1.name.toLowerCase() && x.reason === "admin suite: lost key"), "the reset is audited with the name and the reason");

skip("a second concurrent admin write racing this one: needs two requests inside one Durable Object turn");

console.log(`\nadmin: ${pass} pass, ${fail} fail, ${skipped} skipped`);
process.exit(fail === 0 ? 0 : 1);
