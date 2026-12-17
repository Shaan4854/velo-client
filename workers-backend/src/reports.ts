// Bug reports from the game's "Report a bug" (BugReporter) and the launcher (NewsApi.sendReport).
// Players write them here - signing in is optional, same as upstream; only the owner reads them back,
// with the REPORTS_KEY worker secret. Storage is a table in the same Durable Object SQLite that holds
// friends/party, so no extra product (KV/D1) is needed and the free plan is untouched.
//
// Owner reads (Instinct polls these and tells the owner on WhatsApp):
//   GET    /v1/reports?after=<ms>     newest summaries (id, ts, username, kind, title, preview, size)
//   GET    /v1/reports?id=<id>        one full report
//   DELETE /v1/reports?id=<id>        drop a handled report
// The key goes in the `x-reports-key` header or a `key` query param (so the owner can open it in a browser).

const MAX_STORE_BYTES = 1_800_000; // a Durable Object SQLite row tops out near 2 MB
const MAX_KEPT = 300; // newest reports kept; older ones are dropped on every submit
const MAX_TITLE = 200;
const MAX_MESSAGE = 20_000;
const MAX_LIST_ENTRIES = 400;
const MAX_LIST_ENTRY = 120;
const MAX_SYSTEM_ENTRIES = 60;
const MAX_SYSTEM_VALUE = 500;

export class ReportError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export interface ReportSummary {
  id: string;
  ts: number;
  username: string | null;
  uuid: string | null;
  kind: string;
  title: string;
  preview: string;
  size: number;
}

// Top-level fields a client report may carry (BugReporter: kind/source/title/message/username/system/mods/
// modules/log/crash). Anything else is dropped so a report stays a report, not free storage.
const STRING_FIELDS = ["kind", "source", "title", "message", "username", "version", "type", "item", "log", "crash", "gameLog"];
const LIST_FIELDS = ["mods", "modules"];

const cut = (v: unknown, max: number): string | null =>
  typeof v === "string" && v.length > 0 ? (v.length > max ? v.slice(0, max) + "…" : v) : null;

const cleanList = (v: unknown): string[] => {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v.slice(0, MAX_LIST_ENTRIES)) {
    if (typeof item === "string" && item.length > 0) out.push(item.length > MAX_LIST_ENTRY ? item.slice(0, MAX_LIST_ENTRY) : item);
  }
  return out;
};

const cleanSystem = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, val] of Object.entries(v as Record<string, unknown>).slice(0, MAX_SYSTEM_ENTRIES)) {
    const key = k.slice(0, 60);
    out[key] = String(val).slice(0, MAX_SYSTEM_VALUE);
  }
  return out;
};

const randomHex = (bytes: number): string =>
  [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

export class Reports {
  // In-memory rate limit (per signed-in player, else per IP), same spirit as upstream: 4 per 10 min, 20 per day.
  private hits = new Map<string, number[]>();

  constructor(private sql: SqlStorage) {}

  init(): void {
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, username TEXT, uuid TEXT, kind TEXT, title TEXT, preview TEXT, size INTEGER NOT NULL, data TEXT NOT NULL)`,
    );
    this.sql.exec(`CREATE INDEX IF NOT EXISTS reports_newest ON reports (ts DESC, id DESC)`);
  }

  private limited(who: string): void {
    const now = Date.now();
    const all = (this.hits.get(who) ?? []).filter((t) => now - t < 86_400_000);
    if (all.filter((t) => now - t < 600_000).length >= 4) throw new ReportError(429, "Too many reports - try again in a few minutes");
    if (all.length >= 20) throw new ReportError(429, "Too many reports today - try again tomorrow");
    all.push(now);
    this.hits.set(who, all);
    if (this.hits.size > 2000) this.hits.clear();
  }

  /** Stores one report and returns its id. The client only reads {id}. */
  submit(raw: unknown, uuid: string | null, sessionUsername: string | null, ip: string): string {
    this.limited(uuid ?? "ip|" + (ip || "?"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ReportError(400, "Bad request");
    const b = raw as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const f of STRING_FIELDS) {
      const v = cut(b[f], f === "title" ? MAX_TITLE : f === "message" ? MAX_MESSAGE : f === "log" || f === "crash" || f === "gameLog" ? 9_000_000 : 200);
      if (v !== null) out[f] = v;
    }
    for (const f of LIST_FIELDS) out[f] = cleanList(b[f]);
    out.system = cleanSystem(b.system);
    // The signed-in name wins over whatever the body claims.
    const username = sessionUsername ?? cut(b.username, 32);
    const kind = (out.kind as string) ?? "bug";
    if (!out.title && !out.message && !out.log && !out.crash && !out.gameLog) throw new ReportError(400, "Empty report - write a few words first");

    // Oversized reports are trimmed from the FRONT of the log, like upstream: the newest lines matter most.
    let data = JSON.stringify(out);
    if (data.length > MAX_STORE_BYTES && typeof out.log === "string") {
      const over = data.length - MAX_STORE_BYTES;
      const log = out.log as string;
      out.log = "…(older log trimmed, " + (over + 64) + " bytes dropped)\n" + log.slice(Math.min(log.length, over + 64));
      data = JSON.stringify(out);
    }
    if (data.length > MAX_STORE_BYTES && typeof out.crash === "string") {
      const over = data.length - MAX_STORE_BYTES;
      const crash = out.crash as string;
      out.crash = "…(start of the crash report trimmed)\n" + crash.slice(Math.min(crash.length, over + 64));
      data = JSON.stringify(out);
    }
    if (data.length > MAX_STORE_BYTES) throw new ReportError(413, "Report too large for this server");

    const ts = Date.now();
    const id = "r" + ts.toString(36) + randomHex(3);
    const message = (out.message as string) ?? "";
    const preview = message.length > 240 ? message.slice(0, 240) + "…" : message;
    this.sql.exec(
      `INSERT INTO reports (id, ts, username, uuid, kind, title, preview, size, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, ts, username, uuid, kind, (out.title as string) ?? "", preview, data.length, data,
    );
    this.sql.exec(`DELETE FROM reports WHERE id NOT IN (SELECT id FROM reports ORDER BY ts DESC, id DESC LIMIT ?)`, MAX_KEPT);
    return id;
  }

  /** Newest first; after (ms epoch) limits to reports newer than that instant. */
  list(after: number): ReportSummary[] {
    const rows = this.sql.exec(
      `SELECT id, ts, username, uuid, kind, title, preview, size FROM reports WHERE ts > ? ORDER BY ts DESC, id DESC LIMIT 100`,
      Number.isFinite(after) ? after : 0,
    );
    return [...rows].map((r) => ({
      id: r.id as string,
      ts: r.ts as number,
      username: (r.username as string) ?? null,
      uuid: (r.uuid as string) ?? null,
      kind: r.kind as string,
      title: r.title as string,
      preview: r.preview as string,
      size: r.size as number,
    }));
  }

  get(id: string): Record<string, unknown> | null {
    const row = this.sql.exec(`SELECT id, ts, username, uuid, kind, title, data FROM reports WHERE id = ?`, id).toArray()[0];
    if (!row) return null;
    return {
      id: row.id as string,
      ts: row.ts as number,
      username: (row.username as string) ?? null,
      uuid: (row.uuid as string) ?? null,
      kind: row.kind as string,
      title: row.title as string,
      report: JSON.parse(row.data as string),
    };
  }

  remove(id: string): boolean {
    const before = this.sql.exec(`SELECT COUNT(*) AS n FROM reports`).toArray()[0].n as number;
    this.sql.exec(`DELETE FROM reports WHERE id = ?`, id);
    const after = this.sql.exec(`SELECT COUNT(*) AS n FROM reports`).toArray()[0].n as number;
    return after < before;
  }
}

/** Constant-time-ish string compare: both sides are hashed first, so only equality leaks. */
export async function keyMatches(given: string, expected: string): Promise<boolean> {
  const hash = async (s: string) => {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  };
  return (await hash(given)) === (await hash(expected));
}
