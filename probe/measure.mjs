import { readFileSync } from "node:fs";
const shas = readFileSync(process.argv[2] || "art-shas.txt", "utf8").split("\n").map(s => s.trim()).filter(Boolean);
const CONC = Number(process.env.CONC || 4);
const W = "https://velo-fork.shaaanansari786.workers.dev";
const U = "https://api.velo-client.com";
async function pass(name, base, query, note) {
  let next = 0, bytes = 0, errors = 0, statuses = {}, cf = {};
  let slowest = { ms: 0 };
  const times = [];
  const t0 = Date.now();
  await Promise.all(Array.from({ length: CONC }, async () => {
    while (next < shas.length) {
      const sha = shas[next++];
      const t = Date.now();
      try {
        const r = await fetch(base + "/v1/assets/file/" + sha + (query || ""));
        const buf = Buffer.from(await r.arrayBuffer());
        const ms = Date.now() - t;
        statuses[r.status] = (statuses[r.status] || 0) + 1;
        if (r.status !== 200) errors++;
        bytes += buf.length;
        times.push(ms);
        const c = r.headers.get("cf-cache-status") || "-";
        cf[c] = (cf[c] || 0) + 1;
        if (ms > slowest.ms) slowest = { ms, sha: sha.slice(0, 12), bytes: buf.length };
      } catch (e) { errors++; }
    }
  }));
  const total = (Date.now() - t0) / 1000;
  times.sort((a, b) => a - b);
  const p = q => times[Math.min(times.length - 1, Math.floor(q * times.length))] || 0;
  console.log(JSON.stringify({ pass: name, note, files: shas.length, ok: statuses[200] || 0, statuses, bytes, total_s: +total.toFixed(2),
    files_per_s: +(shas.length / total).toFixed(1), mb_per_s: +(bytes / 1048576 / total).toFixed(1),
    p50_ms: p(0.5), p95_ms: p(0.95), slowest, cf, errors }));
}
const only = process.env.ONLY;
if (!only || only === "worker") { await pass("worker-pass1", W, "", "edge cache as-is"); await pass("worker-pass2", W, "", "second pass, same edge"); }
if (!only || only === "bypass") await pass("worker-bypass", W, "?cb=" + Date.now(), "query string bypasses the edge cache (origin cost)");
if (!only || only === "upstream") await pass("upstream", U, "", "api.velo-client.com direct");
