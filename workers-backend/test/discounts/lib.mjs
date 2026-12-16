// Harness for the discount suite. Shares the coin suite's helpers and adds the pricing/admin/clock seams.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

export const BASE = process.env.BASE ?? "http://localhost:8790";
export const ADMIN = (process.env.ADMIN_TOKEN ?? readFileSync("/tmp/.admintok", "utf8")).trim();
export const C = { starting: 500, daily: 100, perBeat: 1, cap: 240, minGap: 55_000 };

const tests = [];
export const test = (n, group, title, fm, fn) => tests.push({ n, group, title, fm, fn });
export const notimpl = (n, group, title, fm, reason) => tests.push({ n, group, title, fm, notimpl: reason });
// Implemented in another suite (the Rust store harness); named here instead of duplicated.
export const moved = (n, group, title, fm, where) => tests.push({ n, group, title, fm, moved: where });
export const all = () => tests.slice().sort((a, b) => a.n - b.n);

export class Fail extends Error {}
export const eq = (got, want, what) => { if (got !== want) throw new Fail(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`); };
export const ne = (got, bad, what) => { if (got === bad) throw new Fail(`${what}: expected anything but ${JSON.stringify(bad)}`); };
export const near = (got, set, what) => { if (!set.includes(got)) throw new Fail(`${what}: expected one of ${JSON.stringify(set)}, got ${JSON.stringify(got)}`); };
export const truthy = (c, what) => { if (!c) throw new Fail(`${what}: expected true`); };
export const falsy = (c, what) => { if (c) throw new Fail(`${what}: expected false`); };
export const gte = (got, min, what) => { if (!(got >= min)) throw new Fail(`${what}: expected >= ${min}, got ${JSON.stringify(got)}`); };
export const lte = (got, max, what) => { if (!(got <= max)) throw new Fail(`${what}: expected <= ${max}, got ${JSON.stringify(got)}`); };

async function req(method, path, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  init.headers = { ...init.headers, ...clockHeaders() };
  const r = await fetch(BASE + path, init);
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch { j = null; }
  return { s: r.status, j, text, h: r.headers };
}
export const post = (p, b, h) => req("POST", p, b, h);
export const get = (p, h) => req("GET", p, undefined, h);
export const bearer = (t) => ({ authorization: "Bearer " + t });
export const adminH = () => ({ "x-admin-token": ADMIN });

export const uuidOf = (name) => {
  const m = createHash("md5").update("OfflinePlayer:" + name).digest();
  m[6] = (m[6] & 0x0f) | 0x30;
  m[8] = (m[8] & 0x3f) | 0x80;
  return m.toString("hex");
};
export const newName = (prefix) => prefix + "D" + Math.floor(Math.random() * 1e7).toString(36);

export async function claim(name, kind = "game", secret) {
  const sec = secret ?? randomBytes(24).toString("hex");
  const r = await post("/v1/session/offline-claim", { uuid: uuidOf(name), username: name, secret: sec, kind });
  return { name, uuid: uuidOf(name), token: r.j?.sessionToken, s: r.s, j: r.j, secret: sec };
}

export async function account(prefix) {
  const name = newName(prefix);
  const a = await claim(name);
  if (a.s !== 200 || !a.token) throw new Fail(`claim ${name} failed: ${a.s} ${JSON.stringify(a.j)}`);
  return a;
}

export const wallet = async (token) => get("/v1/store/wallet", bearer(token));
export const buy = async (token, body) => post("/v1/store/buy", body, bearer(token));
export const refund = async (token, body) => post("/v1/store/refund", body, bearer(token));
export const catalog = async (token) => get("/v1/store/catalog", token ? bearer(token) : {});
export const beat = async (token) => post("/v1/heartbeat", { sessionToken: token });

// ---- dev-only seams
export async function hook(op, extra = {}) {
  const r = await post("/v1/__test/hook", { op, ...extra }, adminH());
  if (r.s !== 200) throw new Fail(`hook ${op} failed: ${r.s} ${JSON.stringify(r.j)}`);
  return r.j;
}
export const seed = (uuid, fields) => hook("seed", { uuid, ...fields });
export const ledger = async (uuid) => (await hook("ledger", { uuid })).rows;
export const discounts = async () => (await hook("discounts")).rows;
// The clock travels with every request as `x-test-now`, not only in the hook: a deployed Durable Object can be
// evicted between two calls, which silently dropped a frozen clock and made a time-travel test fail on staging.
export let pinnedNow = null;
export let pinnedOffset = null;
const clockHeaders = () => {
  if (pinnedNow !== null) return { "x-test-now": String(pinnedNow) };
  if (pinnedOffset !== null) return { "x-test-now": String(Date.now() + pinnedOffset) };
  return {};
};
export const setClock = async (offsetMs) => { pinnedOffset = offsetMs; pinnedNow = null; return (await hook("clock", { offsetMs })).now; };
// Freeze the server clock exactly at an instant: the only way to sit on a millisecond boundary.
export const freezeClock = async (atMs) => { pinnedNow = atMs; pinnedOffset = null; return atMs; };
export const clockNow = () => hook("clock", {});
export const resetClock = async () => { pinnedNow = null; pinnedOffset = null; return hook("clock-reset", {}); };
export const clearDiscounts = () => hook("clear-discounts", {});
export const clearBundles = () => hook("clear-bundles", {});
export const clearPrices = () => hook("clear-prices", {});
export const catalogVersion = async () => (await hook("catalog-version", {})).version;
export const balanceOf = async (uuid) => (await hook("row", { uuid })).row?.balance ?? null;
export const itemsOf = async (uuid) => (await hook("row", { uuid })).items ?? [];

// ---- admin
export const adminDiscount = (body) => post("/v1/admin/discount", body, adminH());
export const adminDiscountDelete = (id) => post("/v1/admin/discount", { id, delete: true }, adminH());
export const adminPrice = (item, price) => post("/v1/admin/price", { item, price }, adminH());
export const adminBatch = (body) => post("/v1/admin/pricing-batch", body, adminH());
export const adminBundle = (body) => post("/v1/admin/bundle", body, adminH());
export const adminBundleDelete = (id) => post("/v1/admin/bundle", { id, delete: true }, adminH());
export const adminItemDelete = (item) => post("/v1/admin/item", { item }, adminH());
export const adminSet = (who, balance) => post("/v1/admin/wallet", { ...who, balance }, adminH());

// ---- catalog facts (real ids/prices from the live catalog)
let cat = null;
export async function facts() {
  if (cat) return cat;
  const r = await catalog();
  const items = (r.j?.items ?? []).filter((i) => typeof i.price === "number" && i.price > 0 && typeof i.id === "string");
  const sorted = items.slice().sort((a, b) => a.price - b.price);
  const byId = new Map(items.map((i) => [i.id, i]));
  cat = { all: r.j?.items ?? [], priced: sorted, byId, cheap: sorted[0], dear: sorted[sorted.length - 1], body: r.j };
  return cat;
}
export const now = () => Date.now();
export const today = () => new Date().toISOString().slice(0, 10);
export const DAY = 86_400_000;
