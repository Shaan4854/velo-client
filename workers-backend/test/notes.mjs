// Notes suite against `wrangler dev` (BASE) with an admin token: the fork's /v1/notes/* port.
// Three offline players: A owns the notes, B is A's friend, C is a stranger on the same server key.
import "./guard.mjs"; // refuses to run against a deployed Worker - see the file
import { createHash, randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";

const BASE = process.env.BASE ?? "http://localhost:8799";
const ADMIN = process.env.ADMIN_TOKEN ?? "";
let pass = 0, fail = 0, skipped = 0;
const ok = (c, m) => { console.log((c ? "PASS " : "FAIL ") + m); if (c) pass++; else fail++; };
const skip = (m) => { console.log("SKIP " + m); skipped++; };

const offUuid = (n) => { const m = createHash("md5").update("OfflinePlayer:" + n).digest(); m[6] = (m[6] & 0x0f) | 0x30; m[8] = (m[8] & 0x3f) | 0x80; return m.toString("hex"); };
const call = async (method, path, token, body) => {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { s: r.status, j };
};
const admin = async (method, path, body) => call(method, path, null, body);
const adminAuth = async (method, path, body) => {
  const r = await fetch(BASE + path, { method, headers: { "content-type": "application/json", "x-admin-token": ADMIN }, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { s: r.status, j };
};
const login = async (name) => {
  const r = await call("POST", "/v1/session/offline-claim", null, { uuid: offUuid(name), username: name, secret: randomBytes(24).toString("hex"), kind: "game" });
  return { name, uuid: offUuid(name), token: r.j.sessionToken };
};
const crc = (buf) => { let c, t = []; for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } let x = 0xffffffff; for (const b of buf) x = t[(x ^ b) & 255] ^ (x >>> 8); return (x ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
const png = (w, h) => { const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6; const raw = Buffer.alloc((w * 4 + 1) * h); return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]); };

const id = Math.floor(Math.random() * 1e6);
const A = await login("NoteA" + id), B = await login("NoteB" + id), C = await login("NoteC" + id);
const S1 = "mp:notes" + id + ".example", S2 = "mp:other" + id + ".example";

// friends: A and B
let r = await call("POST", "/v1/social/request", A.token, { target: B.name });
r = await call("POST", "/v1/social/respond", B.token, { uuid: A.uuid, accept: true });
ok(r.s === 200, "setup: A and B are friends");

// ---- session handling
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), null);
ok(r.s === 401 && typeof r.j?.error === "string", "GET /v1/notes/list without a session answers 401 with an error (upstream behaviour)");
r = await call("POST", "/v1/notes/save", null, { note: {} });
ok(r.s === 401, "POST /v1/notes/save without a session answers 401");
r = await call("POST", "/v1/notes/list", A.token, {});
ok(r.s === 405, "POST on a GET-only notes route answers 405");
r = await call("GET", "/v1/notes/nope", A.token);
ok(r.s === 404, "an unknown /v1/notes/ path answers 404");

// ---- create
const place = { server: S1, world: "world", dim: "minecraft:overworld", x: 10, y: 64, z: -20 };
r = await call("POST", "/v1/notes/save", A.token, { note: { title: "no place" } });
ok(r.s === 400 && /place/i.test(r.j?.error ?? ""), "a note without a place is refused (400)");

r = await call("POST", "/v1/notes/save", A.token, { note: { ...place, title: "Groceries", text: "milk\nbread", checks: [{ id: "c1", text: "milk" }, { id: "c2", text: "bread" }] } });
ok(r.s === 200 && r.j?.note?.id?.length === 10, "create answers a note with a 10-character id");
const n1 = r.j?.note ?? {};
ok(r.j?.mine === true && r.j?.canEdit === true && r.j?.unread === false, "the creator gets mine/canEdit true and unread false");
ok(n1.owner === A.uuid && n1.ownerName === A.name, "the note records its owner and the owner's name");
ok(n1.title === "Groceries" && n1.text === "milk\nbread", "title and multi-line text come back unchanged");
ok(n1.style === "paper" && n1.kind === "note" && n1.version === 1, "defaults: style paper, kind note, version 1");
ok(n1.checks.length === 2 && n1.checks[0].id === "c1" && n1.checks[0].done === false, "checklist items keep their ids and start unticked");

// ---- list
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), A.token);
ok(r.s === 200 && r.j.notes.length === 1 && r.j.blocked === false && Array.isArray(r.j.inbox), "list on its server returns the note with blocked:false and an inbox array");
ok(r.j.notes[0].note.unread === undefined || Array.isArray(r.j.notes[0].note.unread), "the note body carries unread as an array");
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S2), A.token);
ok(r.s === 200 && r.j.notes.length === 0, "another server key shows nothing");
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), C.token);
ok(r.s === 200 && r.j.notes.length === 0, "a stranger on the same server does not see the note");
r = await call("GET", "/v1/notes/all", A.token);
ok(r.s === 200 && r.j.notes.some((v) => v.note.id === n1.id), "/v1/notes/all lists it without a server filter");
r = await call("GET", "/v1/notes/all", C.token);
ok(r.s === 200 && r.j.notes.length === 0, "/v1/notes/all shows the stranger nothing either");

// ---- sharing
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, share: "friends" } });
ok(r.s === 200 && r.j.note.share === "friends", "share=friends is stored");
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), B.token);
ok(r.s === 200 && r.j.notes.length === 1 && r.j.notes[0].mine === false, "a friend sees a friends-shared note, not as the owner");
ok(r.j.notes[0].canEdit === false, "the friend cannot edit it (edit=owner)");
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), C.token);
ok(r.j.notes.length === 0, "share=friends still shows the stranger nothing");

r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, share: "people", people: [C.uuid] } });
ok(r.s === 200 && r.j.note.people.length === 0, "picking a stranger is refused: people stays empty");
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, people: [B.uuid] } });
ok(r.s === 200 && r.j.note.people.length === 1 && r.j.note.names[B.uuid] === B.name, "picking a friend stores them with their name");
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), B.token);
ok(r.j.notes.length === 1, "a picked person sees the note");

// ---- editing
r = await call("POST", "/v1/notes/save", B.token, { note: { id: n1.id, title: "hijack" } });
ok(r.s === 403 && /can change this note/.test(r.j?.error ?? ""), "a friend cannot change the text while edit=owner (403)");
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, edit: "everyone" } });
ok(r.s === 200 && r.j.note.edit === "everyone", "the owner opens editing to everyone");
r = await call("POST", "/v1/notes/save", B.token, { note: { id: n1.id, text: "changed by B" } });
ok(r.s === 200 && r.j.note.text === "changed by B" && r.j.note.editorName === B.name, "with edit=everyone a friend's change lands and the editor is recorded");
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, edit: "owner" } });

// ---- checklist
r = await call("POST", "/v1/notes/check", B.token, { id: n1.id, check: "c1", done: true });
ok(r.s === 200 && r.j.note.checks.find((c) => c.id === "c1").done === true, "anyone who sees it can tick a box");
ok(r.j.note.checks.find((c) => c.id === "c1").doneBy === B.name, "the tick records who did it");
r = await call("POST", "/v1/notes/check", B.token, { id: n1.id, check: "zzz", done: true });
ok(r.s === 404 && /checklist item is gone/.test(r.j?.error ?? ""), "ticking an unknown item is 404");
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, checks: [{ id: "c1", text: "milk 2l" }, { id: "c2", text: "bread" }] } });
ok(r.s === 200 && r.j.note.checks[0].done === true && r.j.note.checks[0].text === "milk 2l", "re-saving the checklist keeps who ticked what");
const many = Array.from({ length: 70 }, (_, i) => ({ id: "x" + i, text: "item " + i }));
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, checks: many } });
ok(r.s === 200 && r.j.note.checks.length === 60, "the checklist is capped at 60 items");

// ---- mentions, unread, inbox, seen
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, text: "hey @" + B.name + " look" } });
ok(r.s === 200 && r.j.note.mentions.includes(B.uuid), "an @name in the text mentions that person");
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), B.token);
ok(r.j.notes[0].unread === true && r.j.notes[0].note.unread.length === 0, "the mentioned friend sees unread on the view, not inside the note body");
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), B.token);
ok(r.j.inbox.length === 1 && r.j.inbox[0].id === n1.id, "the inbox carries the mentioned note");
r = await call("POST", "/v1/notes/seen", B.token, { id: n1.id });
ok(r.s === 200 && r.j.ok === true, "seen answers ok");
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), B.token);
ok(r.j.notes[0].unread === false && r.j.inbox.length === 0, "after seen the unread flag and the inbox are clear");
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, text: "hey @" + C.name + " look" } });
ok(r.s === 200 && !r.j.note.mentions.includes(C.uuid), "mentioning someone who cannot see the note mentions nobody");

// ---- sanitising
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, title: "t".repeat(90), style: "bogus", size: 5, yaw: -90, icon: "no-namespace", color: 0x112233 } });
ok(r.s === 200 && r.j.note.title.length === 60, "the title is clipped to 60 characters");
ok(r.j.note.style === "paper", "an unknown style is ignored");
ok(r.j.note.size === 2.0, "size is clamped to 2.0");
ok(r.j.note.yaw === 270, "yaw is normalised into 0..360");
ok(r.j.note.icon === null, "an icon without a namespace is dropped");
ok(r.j.note.color === 0xff112233, "the colour is stored opaque");
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, text: "x".repeat(2500) } });
ok(r.s === 200 && r.j.note.text.length === 2000, "the text is clipped to 2000 characters");

// ---- report
r = await call("POST", "/v1/notes/report", B.token, { id: n1.id, category: "spam", reason: "test report" });
ok(r.s === 200 && r.j.ok === true, "someone who sees the note can report it");
r = await call("POST", "/v1/notes/report", C.token, { id: n1.id, category: "spam", reason: "test report" });
ok(r.s === 404, "someone who cannot see it cannot report it");
r = await call("POST", "/v1/notes/report", A.token, { id: "doesnotexist", category: "spam", reason: "x" });
ok(r.s === 404, "reporting an unknown note is 404");

// ---- leave and delete
r = await call("POST", "/v1/notes/leave", A.token, { id: n1.id });
ok(r.s === 400 && /delete it instead/.test(r.j?.error ?? ""), "the owner cannot leave their own note");
r = await call("POST", "/v1/notes/leave", B.token, { id: n1.id });
ok(r.s === 200 && r.j.ok === true, "a picked person can leave");
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), B.token);
ok(r.j.notes.length === 0, "after leaving, the note is gone from their list");

// a friends-shared note cannot be left
r = await call("POST", "/v1/notes/save", A.token, { note: { ...place, title: "friends only", share: "friends" } });
const n2 = r.j.note;
r = await call("POST", "/v1/notes/leave", B.token, { id: n2.id });
ok(r.s === 400 && /shared with all of/.test(r.j?.error ?? ""), "a friends-shared note cannot be left (400)");
r = await call("POST", "/v1/notes/delete", B.token, { id: n2.id });
ok(r.s === 403 && /can delete this note/.test(r.j?.error ?? ""), "only the owner can delete (403)");
r = await call("POST", "/v1/notes/delete", A.token, { id: n2.id });
ok(r.s === 200, "the owner deletes it");
r = await call("GET", "/v1/notes/list?server=" + encodeURIComponent(S1), B.token);
ok(r.j.notes.length === 0, "a deleted note leaves everyone's list");

// ---- Velo+ gating (NOTES_PLUS_ONLY default on)
r = await call("POST", "/v1/notes/board", A.token, { id: n1.id, strokes: [{ c: 0xff000000, w: 2, p: [1, 1, 20, 20] }] });
ok(r.s === 403 && /Whiteboards are part of Velo\+/.test(r.j?.error ?? ""), "a whiteboard stroke without Velo+ is refused (403)");
r = await call("POST", "/v1/notes/image", A.token, { id: n1.id, png: png(8, 8).toString("base64") });
ok(r.s === 403 && /part of Velo\+/.test(r.j?.error ?? ""), "a picture without Velo+ is refused (403)");
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n1.id, kind: "board" } });
ok(r.s === 403 && /part of Velo\+/.test(r.j?.error ?? ""), "switching a note to the board kind without Velo+ is refused (403)");

// grant A Velo+ through the admin API
const thirty = Date.now() + 30 * 86_400_000;
r = await adminAuth("POST", "/v1/admin/plus", { uuid: A.uuid, mode: "set", until: thirty, reason: "notes suite: needs Velo+" });
ok(r.s === 200 && r.j.rows[0].after === thirty, "admin sets Velo+ for A (PLUS_SET)");
r = await call("GET", "/v1/store/wallet", A.token);
ok(r.j.plus === true && r.j.plusUntil === thirty, "the wallet tells the client A has Velo+");
r = await call("POST", "/v1/notes/board", A.token, { id: n1.id, strokes: [{ c: 0xff000000, w: 2, p: [1, 1, 20, 20] }] });
ok(r.s === 200 && r.j.note.board.length === 1 && r.j.note.board[0].p.length === 4, "with Velo+ a stroke is stored");
r = await call("POST", "/v1/notes/board", A.token, { id: n1.id, strokes: Array.from({ length: 21 }, () => ({ c: 1, w: 1, p: Array.from({ length: 800 }, () => 5) })) });
ok(r.s === 409 && /board is full/.test(r.j?.error ?? ""), "past 8000 points the board answers 409");
r = await call("POST", "/v1/notes/board", A.token, { id: n1.id, clear: true, strokes: [] });
ok(r.s === 200 && r.j.note.board.length === 0, "clear empties the board");
r = await call("POST", "/v1/notes/live", A.token, { id: n1.id, sid: "s1", stroke: { c: 1, w: 2, p: [3, 4, 5, 6] } });
ok(r.s === 200 && r.j.ok === true, "a live stroke is accepted");

// a note of B's: pictures need Velo+ too
r = await call("POST", "/v1/notes/save", B.token, { note: { ...place, title: "B picture note" } });
const n3 = r.j.note;
const tiny = png(8, 8);
r = await call("POST", "/v1/notes/image", B.token, { id: n3.id, png: tiny.toString("base64") });
ok(r.s === 403, "B without Velo+ cannot add a picture");
r = await adminAuth("POST", "/v1/admin/plus", { uuid: B.uuid, mode: "set", until: thirty, reason: "notes suite: picture" });
ok(r.s === 200, "admin sets Velo+ for B");
r = await call("POST", "/v1/notes/image", B.token, { id: n3.id, png: tiny.toString("base64") });
ok(r.s === 200 && r.j.note.image === 1, "with Velo+ the picture is stored (version 1)");
r = await call("GET", "/v1/notes/image-data?id=" + n3.id, B.token);
ok(r.s === 200 && Buffer.from(r.j.png, "base64").equals(tiny), "image-data returns the same bytes");
r = await call("POST", "/v1/notes/image", B.token, { id: n3.id, png: Buffer.from("not a png at all, definitely not one").toString("base64") });
ok(r.s === 400 && /PNG/.test(r.j?.error ?? ""), "a body that is not a PNG is refused (400)");
r = await call("POST", "/v1/notes/image", B.token, { id: n3.id, png: png(600, 8).toString("base64") });
ok(r.s === 400 && /512/.test(r.j?.error ?? ""), "a picture wider than 512 is refused (400)");
const huge = Buffer.concat([png(512, 512).subarray(0, 33), Buffer.alloc(300 * 1024, 7)]);
r = await call("POST", "/v1/notes/image", B.token, { id: n3.id, png: huge.toString("base64") });
ok(r.s === 413 && /256 KB/.test(r.j?.error ?? ""), "a picture over 256 KB is refused (413)");
r = await call("POST", "/v1/notes/image", B.token, { id: n3.id, png: null });
ok(r.s === 200 && r.j.note.image === 0, "sending null removes the picture");
r = await call("GET", "/v1/notes/image-data?id=" + n3.id, B.token);
ok(r.s === 404 && /No picture/.test(r.j?.error ?? ""), "image-data on a note with no picture is 404");

// ---- push events, on a note B can still see
r = await call("POST", "/v1/notes/save", A.token, { note: { ...place, title: "push target", people: [B.uuid] } });
const n4 = r.j.note;
let pb = await call("GET", "/v1/social/poll?since=0", B.token);
let seqB = pb.j.seq;
r = await call("POST", "/v1/notes/save", A.token, { note: { id: n4.id, title: "push me" } });
pb = await call("GET", "/v1/social/poll?since=" + seqB, B.token);
ok(pb.j.events.some((e) => e.type === "notes" && e.data.id === n4.id), "a change pushes a \"notes\" event to the other viewers");
seqB = pb.j.seq;
r = await call("POST", "/v1/notes/live", A.token, { id: n4.id, sid: "s2", stroke: { c: 1, w: 2, p: [7, 8, 9, 10] } });
pb = await call("GET", "/v1/social/poll?since=" + seqB, B.token);
ok(pb.j.events.some((e) => e.type === "note_live" && e.data.sid === "s2"), "a live stroke is relayed to the other viewer");
seqB = pb.j.seq;
r = await call("POST", "/v1/notes/delete", A.token, { id: n4.id });
pb = await call("GET", "/v1/social/poll?since=" + seqB, B.token);
ok(pb.j.events.some((e) => e.type === "notes" && e.data.id === n4.id && e.data.removed === true), "deleting pushes a removed \"notes\" event");

// ---- the limits that cannot be reached through HTTP
skip("150 notes per world and 300 per owner: the create rate limit (15 per 10 min) makes them unreachable over HTTP in a test");
skip("mentions repeat window (10 min): needs a clock the notes code reads, it reads the object clock");

// ---- rate limit last, because it poisons further creates
let limited = 0, last = null;
for (let i = 0; i < 16; i++) {
  last = await call("POST", "/v1/notes/save", A.token, { note: { ...place, title: "spam " + i } });
  if (last.s === 429) { limited = i; break; }
}
ok(last && last.s === 429 && /Slow down a little/.test(last.j?.error ?? ""), "creating more than 15 notes in 10 minutes answers 429");

console.log(`\nnotes: ${pass} pass, ${fail} fail, ${skipped} skipped`);
process.exit(fail === 0 ? 0 : 1);
