// Runs the whole coin suite against a local `wrangler dev` (TEST_HOOKS=1, ADMIN_TOKEN set) and prints a per-group tally.
import { all, catalogClear } from "./lib.mjs";
import "./g1.mjs";
import "./g2.mjs";
import "./g3.mjs";
import "./g4.mjs";
import "./g5.mjs";
import "./g6.mjs";
import "./g7.mjs";
import "./g8.mjs";
import "./extras.mjs";

const groupName = (g) => (g === 9 ? "extras" : "group " + g);
const tally = new Map();
const failures = [];
const missing = [];

await catalogClear();

for (const t of all()) {
  const key = t.group;
  if (!tally.has(key)) tally.set(key, { pass: 0, fail: 0, notimpl: 0 });
  const row = tally.get(key);
  if (t.notimpl) {
    row.notimpl++;
    missing.push({ n: t.n, group: key, title: t.title, fm: t.fm, reason: t.notimpl });
    console.log(`NOT IMPLEMENTED ${t.n}. ${t.title} [${t.fm}] - ${t.notimpl}`);
    continue;
  }
  const started = Date.now();
  try {
    await t.fn();
    row.pass++;
    console.log(`PASS ${t.n}. ${t.title} [${t.fm}] ${Date.now() - started}ms`);
  } catch (e) {
    row.fail++;
    const why = e && e.message ? e.message : String(e);
    failures.push({ n: t.n, group: key, title: t.title, fm: t.fm, why });
    console.log(`FAIL ${t.n}. ${t.title} [${t.fm}] - ${why}`);
  }
}

let pass = 0;
let fail = 0;
let notimpl = 0;
for (const [g, row] of [...tally.entries()].sort((a, b) => a[0] - b[0])) {
  console.log(`${groupName(g)}: ${row.pass} pass, ${row.fail} fail, ${row.notimpl} not implemented`);
  pass += row.pass;
  fail += row.fail;
  notimpl += row.notimpl;
}
const total = pass + fail + notimpl;
console.log(`TOTAL: ${total} tests - ${pass} pass, ${fail} fail, ${notimpl} not implemented`);

if (failures.length) {
  console.log("\nFAILURES");
  for (const f of failures) console.log(`  ${f.n}. ${f.title} [${f.fm}] -> ${f.why}`);
}
if (missing.length) {
  console.log("\nNOT IMPLEMENTED (counted as not passing)");
  for (const m of missing) console.log(`  ${m.n}. ${m.title} [${m.fm}] -> ${m.reason}`);
}

process.exit(fail === 0 && notimpl === 0 ? 0 : 1);
