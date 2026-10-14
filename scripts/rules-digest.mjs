#!/usr/bin/env node
// Rules digest: sha256 of the canonical JSON of the rules book (packages/shared/src/rules-book.ts),
// per part and for the whole book. The season hash is what /season/rules publishes for Rules v1.0
// (docs/HEX_WORLD.md §0, docs/GUILD_SEASON_RULES.md §0 p. 3).
//
//   pnpm --filter @extract/shared build      # the script reads the built package
//   node scripts/rules-digest.mjs            # text
//   node scripts/rules-digest.mjs --json     # {world:{version,sha256}, season:{…}, book:{sha256}}
//   node scripts/rules-digest.mjs --dump world > world-rules.json   # the canonical JSON itself
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, "../packages/shared/dist/index.js");
if (!existsSync(dist)) {
  console.error("rules-digest: packages/shared/dist is missing — run `pnpm shared:build` first.");
  process.exit(1);
}
const shared = await import(pathToFileURL(dist).href);
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

const args = process.argv.slice(2);
const dump = args.indexOf("--dump");
if (dump >= 0) {
  const part = args[dump + 1];
  if (part !== undefined && part !== "world" && part !== "season") {
    console.error("rules-digest: --dump takes world | season (or nothing for the whole book)");
    process.exit(1);
  }
  process.stdout.write(shared.rulesCanonicalJson(part) + "\n");
  process.exit(0);
}

const world = shared.rulesCanonicalJson("world");
const season = shared.rulesCanonicalJson("season");
const book = shared.rulesCanonicalJson();
const out = {
  world: { version: shared.WORLD_RULES_V, sha256: sha(world), bytes: Buffer.byteLength(world) },
  season: { version: shared.SEASON_RULES_V, sha256: sha(season), bytes: Buffer.byteLength(season) },
  book: { sha256: sha(book), bytes: Buffer.byteLength(book) },
};

if (args.includes("--json")) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log("SPOILS rules digest (sha256 of canonical JSON)");
  console.log(`  WORLD_RULES_V  ${out.world.version.padEnd(10)} ${out.world.sha256}  (${out.world.bytes} B)`);
  console.log(`  SEASON_RULES_V ${out.season.version.padEnd(10)} ${out.season.sha256}  (${out.season.bytes} B)`);
  console.log(`  whole book     ${"".padEnd(10)} ${out.book.sha256}  (${out.book.bytes} B)`);
}
