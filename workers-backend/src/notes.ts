// World Notes: a note sits at a spot in a Minecraft world (server key + backend world + position) and holds a title,
// text with @mentions, a checklist everyone it's shared with can tick, a small whiteboard (strokes) and optionally one
// picture. Port of the Java server's NotesService.java (server/src/main/java/net/veloclient/server/NotesService.java)
// to this Durable Object's SQLite.
//
// Who sees a note: its owner, the people it's picked for, and - when it's shared with "friends" - every friend of the
// owner. Two strangers on the same multiplayer server never see each other's notes.
//
// Differences from the Java server, all because the object can be evicted at any moment:
//  - notes are rows (notes + note_people + note_images) instead of one notes.json file plus a folder of PNGs;
//  - the note body is stored as JSON in one column, exactly the fields the client reads, so a note round-trips
//    unchanged; the columns beside it (owner, server, world, share, updated) are what a query filters on;
//  - the "did we already mention this person on this note" map is in memory only, so an eviction can let one repeat
//    mention through after MENTION_REPEAT_MS; that is the same 10-minute window, just not persisted.
//
// Board, live drawing, pictures and picture reads sit behind NOTES_PLUS_ONLY (Worker var, default on): with it on they
// need Velo+ (wallets.plusUntil in the future); with it off they are open to everyone.

import { Parties } from "./party";
import { Social, SocialError } from "./social";

export const MAX_TITLE = 60;
export const MAX_TEXT = 2000;
export const MAX_CHECKS = 60;
export const MAX_CHECK_TEXT = 140;
export const MAX_STROKES = 400;
export const MAX_POINTS = 8000;
export const MAX_MENTIONS = 8;
export const MAX_PEOPLE = 24;
export const MAX_NOTES_PER_OWNER = 300;
export const MAX_NOTES_PER_WORLD = 150;
export const MAX_IMAGE_BYTES = 256 * 1024;
export const MAX_IMAGE_SIDE = 512;
export const BOARD_W = 256;
export const BOARD_H = 160;
export const STYLES = ["paper", "sticky", "glass", "sign", "neon"];
export const KINDS = ["note", "image", "board"];
/** How many notes one list call may answer with (the client shows a handful; this bounds the SQL). */
const MAX_LIST = 500;

type Win = [number, number];
const CREATE_LIMIT: Win[] = [[15, 600_000], [60, 86_400_000]];
const SAVE_LIMIT: Win[] = [[30, 60_000], [400, 3_600_000]];
const CHECK_LIMIT: Win[] = [[60, 60_000]];
const BOARD_LIMIT: Win[] = [[40, 10_000], [1500, 3_600_000]];
const IMAGE_LIMIT: Win[] = [[5, 600_000], [30, 86_400_000]];
const LIVE_LIMIT: Win[] = [[120, 10_000]];
const MENTION_LIMIT: Win[] = [[30, 3_600_000]];
const MENTION_REPEAT_MS = 10 * 60_000;
const MENTION_RE = /@([A-Za-z0-9_]{2,16})/g;
const ID_CHARS = "abcdefghijkmnopqrstuvwxyz23456789";

export interface Check {
  id: string;
  text: string;
  done: boolean;
  doneBy: string | null;
  doneAt: number;
}

export interface Stroke {
  c: number;
  w: number;
  p: number[];
}

export interface Note {
  id: string;
  owner: string;
  ownerName: string;
  created: number;
  updated: number;
  editorName: string | null;
  version: number;
  server: string;
  world: string;
  dim: string | null;
  x: number;
  y: number;
  z: number;
  title: string | null;
  text: string | null;
  color: number;
  icon: string | null;
  style: string;
  size: number;
  face: boolean;
  yaw: number;
  checks: Check[];
  board: Stroke[];
  image: number;
  share: string;
  people: string[];
  names: Record<string, string>;
  edit: string;
  editors: string[];
  kind: string;
  mentions: string[];
  unread: string[];
}

export interface NoteInput {
  id?: string | null;
  server?: string | null;
  world?: string | null;
  dim?: string | null;
  x?: number | null;
  y?: number | null;
  z?: number | null;
  title?: string | null;
  text?: string | null;
  color?: number | null;
  icon?: string | null;
  style?: string | null;
  size?: number | null;
  face?: boolean | null;
  yaw?: number | null;
  checks?: Check[] | null;
  share?: string | null;
  people?: string[] | null;
  edit?: string | null;
  editors?: string[] | null;
  kind?: string | null;
}

export interface NoteView {
  note: Note;
  mine: boolean;
  canEdit: boolean;
  unread: boolean;
}

export interface InboxItem {
  id: string;
  title: string | null;
  ownerName: string;
  server: string;
  dim: string | null;
  x: number;
  y: number;
  z: number;
  updated: number;
}

const randomId = (len: number): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let out = "";
  for (const b of bytes) out += ID_CHARS[b % ID_CHARS.length];
  return out;
};

const clip = (text: unknown, max: number): string | null => {
  if (typeof text !== "string") return null;
  return text.length > max ? text.slice(0, max) : text;
};

/** Like the Java server's CloudBackupService.clean: no control characters, no formatting code, single spaces. */
const clean = (text: unknown, max: number): string | null => {
  if (typeof text !== "string") return null;
  const plain = text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/§./g, "").replace(/\s+/g, " ").trim();
  if (!plain) return null;
  return plain.length > max ? plain.slice(0, max) : plain;
};

/** Same but keeps line breaks (note text is multi-line). */
const cleanText = (text: unknown, max: number): string | null => {
  if (typeof text !== "string") return null;
  const plain = text
    .replace(/\r/g, "")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "")
    .replace(/§./g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!plain) return null;
  return plain.length > max ? plain.slice(0, max) : plain;
};

const coord = (value: unknown, fallback: number): number => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(-3.0e7, Math.min(3.0e7, n));
};

const toBase64 = (bytes: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

const fromBase64 = (text: string): Uint8Array => {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const asBytes = (value: unknown): Uint8Array => {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return new Uint8Array(value as number[]);
  return new Uint8Array(0);
};

export class Notes {
  /** note id + "|" + uuid -> when that person was last told about a mention on it. In memory, as upstream's map is. */
  private lastMention = new Map<string, number>();
  private reportSeq = Date.now();

  constructor(
    private sql: SqlStorage,
    private social: Social,
    private parties: Parties,
    /** Whether a player has Velo+ right now. */
    private plus: (uuid: string) => boolean,
    /** Whether board / live / pictures need Velo+ (the NOTES_PLUS_ONLY var, default on). */
    private plusOnly: () => boolean,
    private now: () => number,
  ) {
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, owner TEXT NOT NULL, server TEXT NOT NULL, world TEXT NOT NULL, share TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL)`,
    );
    this.sql.exec(`CREATE TABLE IF NOT EXISTS note_people (id TEXT NOT NULL, uuid TEXT NOT NULL, PRIMARY KEY (id, uuid))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS note_images (id TEXT PRIMARY KEY, version INTEGER NOT NULL, bytes BLOB NOT NULL)`);
    // Reports of a note. The fork has no staff queue, so they are kept here for the owner to read.
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS note_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, note_id TEXT NOT NULL, reporter TEXT NOT NULL, owner TEXT, category TEXT, reason TEXT)`,
    );
    this.sql.exec(`CREATE INDEX IF NOT EXISTS notes_server ON notes(server)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS notes_owner ON notes(owner)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS note_people_uuid ON note_people(uuid)`);
  }

  // ---------------------------------------------------------------- access

  private plusOk(uuid: string): boolean {
    return !this.plusOnly() || this.plus(uuid);
  }

  private sees(note: Note, uuid: string): boolean {
    return note.owner === uuid || note.people.includes(uuid) || (note.share === "friends" && this.social.friendsWith(note.owner, uuid));
  }

  private edits(note: Note, uuid: string): boolean {
    if (note.owner === uuid) return true;
    const open = note.edit === "everyone" || (note.edit === "picked" && note.editors.includes(uuid));
    return open && this.sees(note, uuid);
  }

  /** Everyone who sees the note right now. */
  private audience(note: Note): string[] {
    const out = new Set<string>([note.owner, ...note.people]);
    if (note.share === "friends") for (const uuid of this.social.friendsOf(note.owner)) out.add(uuid);
    return [...out];
  }

  private limit(me: string, action: string, windows: Win[]): void {
    try {
      this.social.rateLimit(me, action, windows);
    } catch {
      throw new SocialError(429, "Slow down a little - too many note changes");
    }
  }

  private get(id: unknown): Note | null {
    if (typeof id !== "string" || !id) return null;
    const row = this.sql.exec(`SELECT data FROM notes WHERE id = ?`, id).toArray()[0];
    if (!row) return null;
    try {
      return JSON.parse(String(row.data)) as Note;
    } catch {
      return null;
    }
  }

  private require(id: unknown, me: string): Note {
    const note = this.get(id);
    if (!note || !this.sees(note, me)) throw new SocialError(404, "That note doesn't exist any more");
    return note;
  }

  private persist(note: Note): void {
    this.sql.exec(
      `INSERT OR REPLACE INTO notes (id, owner, server, world, share, created, updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      note.id, note.owner, note.server, note.world, note.share, note.created, note.updated, JSON.stringify(note),
    );
    this.sql.exec(`DELETE FROM note_people WHERE id = ?`, note.id);
    for (const uuid of note.people) this.sql.exec(`INSERT OR REPLACE INTO note_people (id, uuid) VALUES (?, ?)`, note.id, uuid);
  }

  /** Every note this player can see, newest change first. `server` null means every server (the /all list). */
  private visible(me: string, server: string | null): Note[] {
    const friends = this.social.friendsOf(me);
    const args: unknown[] = [];
    let where = `WHERE (owner = ? OR id IN (SELECT id FROM note_people WHERE uuid = ?)`;
    args.push(me, me);
    if (friends.length) {
      where += ` OR (share = 'friends' AND owner IN (${friends.map(() => "?").join(",")}))`;
      args.push(...friends);
    }
    where += `)`;
    if (server !== null) {
      where += ` AND server = ?`;
      args.push(server);
    }
    const rows = this.sql.exec(`SELECT data FROM notes ${where} ORDER BY updated DESC LIMIT ${MAX_LIST}`, ...args).toArray();
    const out: Note[] = [];
    for (const row of rows) {
      try {
        const note = JSON.parse(String(row.data)) as Note;
        if (this.sees(note, me)) out.push(note);
      } catch {
        // a row we cannot read is skipped, never fatal
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- reading

  private static strip(note: Note): Note {
    return { ...note, unread: [] };
  }

  list(me: string, server: string | null): NoteView[] {
    return this.visible(me, server).map((note) => ({
      note: Notes.strip(note),
      mine: note.owner === me,
      canEdit: this.edits(note, me),
      unread: note.unread.includes(me),
    }));
  }

  inbox(me: string): InboxItem[] {
    return this.visible(me, null)
      .filter((note) => note.unread.includes(me))
      .map((note) => ({
        id: note.id, title: note.title, ownerName: note.ownerName, server: note.server, dim: note.dim,
        x: note.x, y: note.y, z: note.z, updated: note.updated,
      }));
  }

  seen(me: string, id: unknown): void {
    const note = this.require(id, me);
    const i = note.unread.indexOf(me);
    if (i >= 0) {
      note.unread.splice(i, 1);
      this.persist(note);
    }
  }

  // ---------------------------------------------------------------- writing

  save(me: string, input: NoteInput | null | undefined): NoteView {
    if (!input || typeof input !== "object") throw new SocialError(400, "Missing note");
    let note: Note;
    let created = false;
    const newNote = !input.id || !String(input.id).trim();
    if (newNote) {
      this.limit(me, "notes-create", CREATE_LIMIT);
      if (input.server == null || input.world == null || input.dim == null || input.x == null || input.y == null || input.z == null) {
        throw new SocialError(400, "A note needs a place");
      }
      const mine = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM notes WHERE owner = ?`, me).toArray()[0]?.n ?? 0);
      if (mine >= MAX_NOTES_PER_OWNER) throw new SocialError(409, `You have ${MAX_NOTES_PER_OWNER} shared notes - delete some first`);
      const here = Number(
        this.sql.exec(`SELECT COUNT(*) AS n FROM notes WHERE owner = ? AND server = ? AND world = ?`, me, String(input.server), String(input.world)).toArray()[0]?.n ?? 0,
      );
      if (here >= MAX_NOTES_PER_WORLD) throw new SocialError(409, `You have ${MAX_NOTES_PER_WORLD} shared notes in this world - delete some first`);
      const now = this.now();
      note = {
        id: randomId(10),
        owner: me,
        ownerName: this.social.nameOf(me),
        created: now,
        updated: now,
        editorName: null,
        version: 0,
        server: clip(input.server, 160) ?? "",
        world: clip(input.world, 40) ?? "",
        dim: null,
        x: 0, y: 0, z: 0,
        title: null,
        text: null,
        color: 0xfff5d76e,
        icon: null,
        style: "paper",
        size: 1.0,
        face: true,
        yaw: 0,
        checks: [],
        board: [],
        image: 0,
        share: "people",
        people: [],
        names: {},
        edit: "owner",
        editors: [],
        kind: "note",
        mentions: [],
        unread: [],
      };
      created = true;
    } else {
      note = this.require(input.id, me);
      if (!this.edits(note, me)) throw new SocialError(403, `Only ${note.ownerName} can change this note`);
    }
    this.limit(me, "notes-save", SAVE_LIMIT);
    const owner = note.owner === me;
    if (input.kind != null && (created || owner) && KINDS.includes(String(input.kind)) && String(input.kind) !== note.kind) {
      if (String(input.kind) !== "note" && !this.plusOk(me)) throw new SocialError(403, "Picture and whiteboard notes are part of Velo+");
      note.kind = String(input.kind);
    }
    if (input.dim != null && (created || owner)) {
      note.dim = clip(input.dim, 60);
      note.x = coord(input.x, note.x);
      note.y = coord(input.y, note.y);
      note.z = coord(input.z, note.z);
    }
    if (input.title != null) note.title = clean(input.title, MAX_TITLE);
    if (input.text != null) note.text = cleanText(input.text, MAX_TEXT);
    if (input.color != null) {
      const color = Number(input.color);
      if (Number.isFinite(color)) note.color = (0xff000000 | (color & 0xffffff)) >>> 0;
    }
    if (input.icon != null) {
      const icon = String(input.icon);
      note.icon = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(icon) ? clip(icon, 80) : null;
    }
    if (input.style != null && STYLES.includes(String(input.style))) note.style = String(input.style);
    if (input.size != null) {
      const size = Number(input.size);
      if (Number.isFinite(size)) note.size = Math.max(0.5, Math.min(2.0, size));
    }
    if (input.face != null) note.face = input.face === true;
    if (input.yaw != null) {
      const yaw = Number(input.yaw);
      if (Number.isFinite(yaw)) note.yaw = ((yaw % 360) + 360) % 360;
    }
    if (input.checks != null && Array.isArray(input.checks)) note.checks = Notes.mergeChecks(note.checks, input.checks);
    if (owner) {
      if (input.share != null) note.share = input.share === "friends" ? "friends" : "people";
      if (input.edit != null) note.edit = input.edit === "everyone" || input.edit === "picked" ? String(input.edit) : "owner";
      if (input.people != null && Array.isArray(input.people)) this.setPeople(note, me, input.people);
      if (input.editors != null && Array.isArray(input.editors)) {
        const editors: string[] = [];
        for (const raw of input.editors) {
          const uuid = typeof raw === "string" ? raw.replace(/-/g, "").toLowerCase() : "";
          if (!uuid || uuid === me || editors.includes(uuid) || editors.length >= MAX_PEOPLE) continue;
          if (!this.sees(note, uuid)) continue;
          editors.push(uuid);
          if (!note.names[uuid]) note.names[uuid] = this.social.nameOf(uuid);
        }
        note.editors = editors;
      }
      note.editors = note.editors.filter((uuid) => this.sees(note, uuid));
    }
    if (note.title == null && note.text == null && note.checks.length === 0 && note.kind === "note") note.title = "Note";
    this.touch(note, me);
    this.mentions(note, me);
    this.persist(note);
    this.broadcast(note, false);
    return { note: Notes.strip(note), mine: owner, canEdit: true, unread: false };
  }

  /** Shares with picked people: friends of the owner and current party mates only (no strangers). */
  private setPeople(note: Note, me: string, requested: unknown[]): void {
    const allowed = new Set<string>([...this.social.friendsOf(me), ...this.parties.matesOf(me)]);
    const people: string[] = [];
    for (const raw of requested) {
      const uuid = typeof raw === "string" ? raw.replace(/-/g, "").toLowerCase() : "";
      if (!uuid || uuid === me || people.includes(uuid)) continue;
      // Someone who already had it keeps it, even if they are no longer a friend (the owner can still remove them).
      if (!allowed.has(uuid) && !note.people.includes(uuid)) continue;
      people.push(uuid);
      if (people.length >= MAX_PEOPLE) break;
    }
    const removed = note.people.filter((uuid) => !people.includes(uuid));
    note.people = people;
    note.names = {};
    for (const uuid of people) note.names[uuid] = this.social.nameOf(uuid);
    note.unread = note.unread.filter((uuid) => this.sees(note, uuid));
    for (const uuid of removed) this.social.pushEvent(uuid, "notes", { server: note.server, id: note.id, removed: true });
  }

  /** Takes over text and order from the client, but keeps who ticked what unless the box itself changed. */
  private static mergeChecks(old: Check[], incoming: unknown[]): Check[] {
    const byId = new Map<string, Check>();
    for (const check of old) byId.set(check.id, check);
    const out: Check[] = [];
    for (const raw of incoming) {
      if (!raw || typeof raw !== "object" || out.length >= MAX_CHECKS) continue;
      const inCheck = raw as Check;
      const text = clean(inCheck.text, MAX_CHECK_TEXT);
      if (!text) continue;
      const id = typeof inCheck.id === "string" && /^[a-z0-9]{1,12}$/.test(inCheck.id) ? inCheck.id : randomId(6);
      const before = byId.get(id);
      out.push({ id, text, done: before?.done ?? false, doneBy: before?.doneBy ?? null, doneAt: before?.doneAt ?? 0 });
    }
    return out;
  }

  check(me: string, id: unknown, checkId: unknown, done: boolean): NoteView {
    const note = this.require(id, me);
    this.limit(me, "notes-check", CHECK_LIMIT);
    for (const check of note.checks) {
      if (check.id === String(checkId)) {
        if (check.done !== done) {
          check.done = done;
          check.doneBy = done ? this.social.nameOf(me) : null;
          check.doneAt = done ? this.now() : 0;
          this.touch(note, me);
          this.persist(note);
          this.broadcast(note, false);
        }
        return { note: Notes.strip(note), mine: note.owner === me, canEdit: this.edits(note, me), unread: false };
      }
    }
    throw new SocialError(404, "That checklist item is gone");
  }

  board(me: string, id: unknown, strokes: unknown, clear: boolean, sids: unknown): NoteView {
    const note = this.require(id, me);
    if (!this.edits(note, me)) throw new SocialError(403, `Only ${note.ownerName} can draw on this note`);
    if (!this.plusOk(me)) throw new SocialError(403, "Whiteboards are part of Velo+");
    this.limit(me, "notes-board", BOARD_LIMIT);
    if (clear) note.board = [];
    let points = note.board.reduce((sum, s) => sum + s.p.length / 2, 0);
    const added: Stroke[] = [];
    if (Array.isArray(strokes)) {
      for (const raw of strokes) {
        const inStroke = raw as Stroke;
        if (!inStroke || !Array.isArray(inStroke.p) || inStroke.p.length < 2 || note.board.length >= MAX_STROKES) continue;
        const n = Math.min(Math.floor(inStroke.p.length / 2), 400);
        if (points + n > MAX_POINTS) throw new SocialError(409, "The board is full - clear it first");
        const p: number[] = [];
        for (let i = 0; i < n; i++) {
          p.push(Math.max(0, Math.min(BOARD_W, Number(inStroke.p[i * 2]) || 0)));
          p.push(Math.max(0, Math.min(BOARD_H, Number(inStroke.p[i * 2 + 1]) || 0)));
        }
        const stroke: Stroke = { c: Number(inStroke.c) || 0, w: Math.max(1, Math.min(16, Number(inStroke.w) || 1)), p };
        note.board.push(stroke);
        added.push(stroke);
        points += n;
      }
    }
    this.touch(note, me);
    this.persist(note);
    const event = {
      server: note.server, id: note.id, clear, strokes: added,
      sids: Array.isArray(sids) ? sids.slice(0, 50) : [],
      by: this.social.nameOf(me), version: note.version,
    };
    for (const uuid of this.audience(note)) if (uuid !== me) this.social.pushEvent(uuid, "note_board", event);
    this.broadcast(note, false);
    return { note: Notes.strip(note), mine: note.owner === me, canEdit: true, unread: false };
  }

  /** A stroke while it is being drawn: relayed to the other viewers, never stored. */
  live(me: string, id: unknown, sid: unknown, stroke: Stroke | null | undefined): void {
    const note = this.require(id, me);
    if (!this.edits(note, me) || !this.plusOk(me)) return;
    if (typeof sid !== "string" || !sid || sid.length > 24 || !stroke || !Array.isArray(stroke.p)) return;
    this.limit(me, "notes-live", LIVE_LIMIT);
    const n = Math.min(Math.floor(stroke.p.length / 2), 400);
    const p: number[] = [];
    for (let i = 0; i < n * 2; i++) p.push(Math.max(0, Math.min(i % 2 === 0 ? BOARD_W : BOARD_H, Number(stroke.p[i]) || 0)));
    const event = { id: note.id, sid, by: this.social.nameOf(me), c: Number(stroke.c) || 0, w: Math.max(1, Math.min(16, Number(stroke.w) || 1)), p };
    for (const uuid of this.audience(note)) if (uuid !== me) this.social.pushEvent(uuid, "note_live", event);
  }

  /** Sets the note's picture from base64 `png`, or removes it when `png` is null. */
  image(me: string, id: unknown, png: unknown): NoteView {
    const note = this.require(id, me);
    if (!this.edits(note, me)) throw new SocialError(403, `Only ${note.ownerName} can change the picture`);
    if (png != null && !this.plusOk(me)) throw new SocialError(403, "Pictures on notes are part of Velo+");
    this.limit(me, "notes-image", IMAGE_LIMIT);
    if (png == null) {
      this.sql.exec(`DELETE FROM note_images WHERE id = ?`, note.id);
      note.image = 0;
    } else {
      if (typeof png !== "string") throw new SocialError(400, "That isn't a picture");
      let bytes: Uint8Array;
      try {
        bytes = fromBase64(png);
      } catch {
        throw new SocialError(400, "That isn't a picture");
      }
      Notes.checkPng(bytes);
      note.image++;
      this.sql.exec(`INSERT OR REPLACE INTO note_images (id, version, bytes) VALUES (?, ?, ?)`, note.id, note.image, bytes);
    }
    this.touch(note, me);
    this.persist(note);
    this.broadcast(note, false);
    return { note: Notes.strip(note), mine: note.owner === me, canEdit: true, unread: false };
  }

  /** PNG only, small, sane dimensions (read from the IHDR chunk). */
  private static checkPng(bytes: Uint8Array): void {
    if (bytes.length > MAX_IMAGE_BYTES) throw new SocialError(413, `Pictures can be up to ${MAX_IMAGE_BYTES / 1024} KB`);
    const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    if (bytes.length < 33) throw new SocialError(400, "That isn't a PNG picture");
    for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic[i]) throw new SocialError(400, "That isn't a PNG picture");
    const w = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    const h = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    if (w === 0 || h === 0 || w > MAX_IMAGE_SIDE || h > MAX_IMAGE_SIDE) {
      throw new SocialError(400, `Pictures can be up to ${MAX_IMAGE_SIDE}x${MAX_IMAGE_SIDE}`);
    }
  }

  /** The picture as base64 for someone who sees the note. */
  imageData(me: string, id: unknown): string {
    const note = this.require(id, me);
    if (!this.plusOk(me)) throw new SocialError(403, "Pictures on notes are part of Velo+");
    if (!note.image) throw new SocialError(404, "No picture");
    const row = this.sql.exec(`SELECT bytes FROM note_images WHERE id = ?`, note.id).toArray()[0];
    if (!row) throw new SocialError(404, "No picture");
    return toBase64(asBytes(row.bytes));
  }

  delete(me: string, id: unknown): void {
    const note = this.require(id, me);
    if (note.owner !== me) throw new SocialError(403, `Only ${note.ownerName} can delete this note - you can leave it instead`);
    this.remove(note);
  }

  /** Stops seeing a note someone shared with you. */
  leave(me: string, id: unknown): void {
    const note = this.require(id, me);
    if (note.owner === me) throw new SocialError(400, "It's your own note - delete it instead");
    if (!note.people.includes(me)) {
      throw new SocialError(400, `It's shared with all of ${note.ownerName}'s friends - ask them to change that`);
    }
    note.people = note.people.filter((uuid) => uuid !== me);
    delete note.names[me];
    note.unread = note.unread.filter((uuid) => uuid !== me);
    this.persist(note);
    this.social.pushEvent(me, "notes", { server: note.server, id: note.id, removed: true });
  }

  private remove(note: Note): void {
    const audience = this.audience(note);
    this.sql.exec(`DELETE FROM notes WHERE id = ?`, note.id);
    this.sql.exec(`DELETE FROM note_people WHERE id = ?`, note.id);
    this.sql.exec(`DELETE FROM note_images WHERE id = ?`, note.id);
    for (const uuid of audience) this.social.pushEvent(uuid, "notes", { server: note.server, id: note.id, removed: true });
  }

  /** A player reporting someone else's note. The fork keeps the report; there is no staff queue to hand it to. */
  report(me: string, id: unknown, category: unknown, reason: unknown): void {
    const note = this.require(id, me);
    if (!this.sees(note, me)) throw new SocialError(404, "That note doesn't exist any more");
    this.sql.exec(
      `INSERT INTO note_reports (ts, note_id, reporter, owner, category, reason) VALUES (?, ?, ?, ?, ?, ?)`,
      this.now(), note.id, me, note.owner, clip(category, 40), clip(reason, 400),
    );
    this.reportSeq++;
  }

  /** Reports filed against notes, newest first (owner read via the admin key). */
  reports(limit: number): unknown[] {
    return this.sql.exec(
      `SELECT id, ts, note_id, reporter, owner, category, reason FROM note_reports ORDER BY ts DESC LIMIT ?`,
      Math.max(1, Math.min(500, limit)),
    ).toArray().map((r) => ({ ...r }));
  }

  // ---------------------------------------------------------------- mentions and events

  /** Finds @names in the text and checklist that belong to people who see the note, and tells the new ones. */
  private mentions(note: Note, me: string): void {
    const byName = new Map<string, string>();
    for (const uuid of this.audience(note)) byName.set(this.social.nameOf(uuid).toLowerCase(), uuid);
    const found: string[] = [];
    const all = (note.text ?? "") + "\n" + note.checks.map((c) => c.text).join("\n");
    MENTION_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MENTION_RE.exec(all)) !== null && found.length < MAX_MENTIONS) {
      const uuid = byName.get(match[1].toLowerCase());
      if (uuid && uuid !== me && !found.includes(uuid)) found.push(uuid);
    }
    note.mentions = found;
    const now = this.now();
    for (const uuid of found) {
      const key = note.id + "|" + uuid;
      const last = this.lastMention.get(key);
      if (last !== undefined && now - last < MENTION_REPEAT_MS) continue;
      try {
        this.social.rateLimit(me, "notes-mention", MENTION_LIMIT);
      } catch {
        break;
      }
      this.lastMention.set(key, now);
      if (!note.unread.includes(uuid)) note.unread.push(uuid);
      this.social.pushEvent(uuid, "note_mention", {
        id: note.id, title: note.title ?? "a note", from: this.social.nameOf(me),
        server: note.server, dim: note.dim, x: note.x, y: note.y, z: note.z,
      });
    }
    for (const [key, at] of this.lastMention) if (now - at > MENTION_REPEAT_MS) this.lastMention.delete(key);
  }

  private broadcast(note: Note, removed: boolean): void {
    for (const uuid of this.audience(note)) this.social.pushEvent(uuid, "notes", { server: note.server, id: note.id, removed });
  }

  private touch(note: Note, me: string): void {
    note.updated = this.now();
    note.editorName = this.social.nameOf(me);
    note.version++;
  }
}
