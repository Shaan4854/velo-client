// Builds the static asset tree the game fetches: /v1/assets/file/<sha256> for every art file in
// server/cosmetics-seed, plus /v1/assets/index listing the hashes this server can serve.
// Output goes to workers-backend/public (gitignored) and Cloudflare Workers Static Assets uploads it
// with the Worker, so these requests are served from the edge and never reach the Worker script.
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = join(here, "..", "..");
const seedDir = join(repoRoot, "server", "cosmetics-seed");
const outDir = join(repoRoot, "workers-backend", "public");
const fileDir = join(outDir, "v1", "assets", "file");

// Metadata, not art: the store catalog and the jar's own asset index.
const SKIP = new Set(["seed.json", "assets/index.json"]);

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

await mkdir(fileDir, { recursive: true });

const seen = new Map(); // sha256 -> source path, so identical art is stored once
let read = 0;
let duplicates = 0;
let bytes = 0;
for await (const path of walk(seedDir)) {
  const rel = relative(seedDir, path).split(sep).join("/");
  if (SKIP.has(rel)) continue;
  const buf = await readFile(path);
  const sha = createHash("sha256").update(buf).digest("hex");
  read++;
  if (seen.has(sha)) {
    duplicates++;
    continue;
  }
  seen.set(sha, rel);
  bytes += buf.length;
  await writeFile(join(fileDir, sha), buf);
}

const hashes = [...seen.keys()].sort();
await writeFile(join(outDir, "v1", "assets", "index"), JSON.stringify({ sha256: hashes }));

// The file names are content hashes, so they never change: cache them forever. The index is
// rebuilt on every deploy, so it keeps its default (revalidate).
await writeFile(
  join(outDir, "_headers"),
  "/v1/assets/file/*\n  Cache-Control: public, max-age=31536000, immutable\n",
);

console.log(
  `assets: ${read} files read, ${seen.size} unique hashes, ${duplicates} duplicates skipped, ` +
    `${(bytes / 1048576).toFixed(1)} MB written to ${relative(repoRoot, fileDir)}`,
);
