// Shared harness for the coin suite. One registry, HTTP helpers, and the dev-only /v1/__test/hook seam.
import "../guard.mjs"; // refuses to run against a deployed Worker - see the file
import { createHash, randomBytes } from "node:crypto";

export const BASE = process.env.BASE ?? "http://localhost:8787";
export const BASE2 = process.env.BASE2 ?? "";
export const ADMIN = (process.env.ADMIN_TOKEN ?? "").trim();

// Mirrors COINS in workers-backend/src/registry.ts. If those numbers change, this file changes with them.
export const C = { starting: 500, daily: 100, perBeat: 1, cap: 240, minGap: 55_000 };

const tests = [];
export const test = (n, group, title, fm, fn) => tests.push({ n, group, title, fm, fn });
export const notimpl = (n, group, title, fm, reason) => tests.push({ n, group, title, fm, notimpl: reason });
// Implemented in another suite (the Rust store-UI harness); the backend suite names where it lives instead of duplicating it.
export const moved = (n, group, title, fm, where) => tests.push({ n, group, title, fm, moved: where });
export const all = () => tests.slice().sort((a, b) => a.n - b.n);

export class Fail extends Error {}
export const eq = (got, want, what) => {
  if (got !== want) throw new Fail(`${what}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
};
export const ne = (got, bad, what) => {
  if (got === bad) throw new Fail(`${what}: expected anything but ${JSON.stringify(bad)}`);
};
export const near = (got, set, what) => {
  if (!set.includes(got)) throw new Fail(`${what}: expected one of ${JSON.stringify(set)}, got ${JSON.stringify(got)}`);
};
export const truthy = (c, what) => {
  if (!c) throw new Fail(`${what}: expected true`);
};
export const falsy = (c, what) => {
  if (c) throw new Fail(`${what}: expected false`);
};

async function req(method, path, body, headers = {}, base = BASE) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["content-type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const r = await fetch(base + path, init);
  let j = null;
  const text = await r.text();
  try { j = JSON.parse(text); } catch { j = null; }
  return { s: r.status, j, text, h: r.headers };
}
export const post = (p, b, h, base) => req("POST", p, b, h, base);
export const get = (p, h, base) => req("GET", p, undefined, h, base);
export const del = (p, h, base) => req("DELETE", p, undefined, h, base);

export const bearer = (t) => ({ authorization: "Bearer " + t });
export const adminH = () => ({ "x-admin-token": ADMIN });

// Java's UUID.nameUUIDFromBytes("OfflinePlayer:<name>"), dashless: what the game sends for an offline account.
export const uuidOf = (name) => {
  const m = createHash("md5").update("OfflinePlayer:" + name).digest();
  m[6] = (m[6] & 0x0f) | 0x30;
  m[8] = (m[8] & 0x3f) | 0x80;
  return m.toString("hex");
};

export const newName = (prefix) => prefix + Math.floor(Math.random() * 1e7).toString(36);

export async function claim(name, kind = "game", secret) {
  const sec = secret ?? randomBytes(24).toString("hex");
  const r = await post("/v1/session/offline-claim", { uuid: uuidOf(name), username: name, secret: sec, kind });
  return { name, uuid: uuidOf(name), token: r.j?.sessionToken, s: r.s, j: r.j, secret: sec };
}

// A claimed account with a wallet row already read once, so the starting balance is settled before the test begins.
export async function account(prefix, kind = "game") {
  const name = newName(prefix);
  const a = await claim(name, kind);
  if (a.s !== 200 || !a.token) throw new Fail(`claim ${name} failed: ${a.s} ${JSON.stringify(a.j)}`);
  return a;
}

export const wallet = async (token) => {
  const r = await get("/v1/store/wallet", bearer(token));
  return { s: r.s, j: r.j, h: r.h };
};
export const buy = async (token, itemId, extra = {}) => post("/v1/store/buy", { itemId, ...extra }, bearer(token));
export const beat = async (token, extra = {}) => post("/v1/heartbeat", { sessionToken: token, ...extra });

// ---- the dev-only seam
export async function hook(op, extra = {}) {
  const r = await post("/v1/__test/hook", { op, ...extra }, adminH());
  if (r.s !== 200) throw new Fail(`hook ${op} failed: ${r.s} ${JSON.stringify(r.j)}`);
  return r.j;
}
export const rowOf = (uuid) => hook("row", { uuid });
export const balanceOf = async (uuid) => (await rowOf(uuid)).row?.balance ?? null;
export const itemsOf = async (uuid) => (await rowOf(uuid)).items ?? [];
export const seed = (uuid, fields) => hook("seed", { uuid, ...fields });
export const setBal = (uuid, balance) => hook("set", { uuid, balance });
export const insertItem = (uuid, item) => hook("item", { uuid, item });
export const expire = (token) => hook("expire", { token });
export const mkname = (uuid, name, table) => hook("name", { uuid, name, table });
export const counts = () => hook("counts");
export const catalog = (prices) => hook("catalog", { prices });
export const catalogClear = () => hook("catalog-clear");
export const catalogFail = () => hook("catalog-fail");
export const idemClear = (uuid) => hook("idem-clear", { uuid });

// ---- admin routes
export const adminSet = (who, balance) => post("/v1/admin/wallet", { ...who, balance }, adminH());
export const adminDelete = (who) => post("/v1/admin/wallet", { ...who, delete: true }, adminH());
export const adminGrant = (all, overrides = []) => post("/v1/admin/grant", { all, overrides }, adminH());
export const adminList = async (match) => {
  const r = await get("/v1/admin/wallets" + (match ? "?match=" + encodeURIComponent(match) : ""), adminH());
  return r;
};

// ---- catalog facts (real prices, so the tests exercise the real store)
let cat = null;
export async function catalogFacts() {
  if (cat) return cat;
  const r = await get("/v1/cosmetics/catalog");
  const priced = (r.j?.items ?? []).filter((i) => typeof i.price === "number" && Number.isSafeInteger(i.price) && i.price > 0);
  const sorted = priced.slice().sort((a, b) => a.price - b.price);
  cat = { priced: sorted, cheap: sorted[0], dear: sorted[sorted.length - 1], all: r.j?.items ?? [] };
  return cat;
}
export const today = () => new Date().toISOString().slice(0, 10);
export const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
