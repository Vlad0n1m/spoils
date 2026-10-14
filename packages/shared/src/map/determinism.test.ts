/**
 * Source-grep guard for the generator's determinism rules (map/types.ts header, map memo §4).
 * Trig/hypot/pow/exp/log differ across V8, JavaScriptCore and SpiderMonkey; Math.random/Date make
 * output non-reproducible; sorting with a random comparator depends on the engine's sort. Any of
 * them would give the browser a different map from the server (walls in different places,
 * prediction rubber-banding). legacy.ts is v1 (seeded per match, deleted after WP-M2) and exempt.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));
const EXEMPT = new Set(["legacy.ts"]);

const FORBIDDEN: ReadonlyArray<[RegExp, string]> = [
  [/\bMath\.(sin|cos|tan|asin|acos|atan|atan2|sinh|cosh|tanh|asinh|acosh|atanh|hypot|pow|exp|expm1|log|log2|log10|log1p|cbrt|fround|random)\b/, "non-portable or random Math function"],
  [/\*\*/, "exponent operator (Math.pow semantics)"],
  [/\bDate\b/, "Date"],
  [/\bperformance\b/, "performance clock"],
  [/\bcrypto\b/, "crypto randomness"],
  [/\.sort\(\s*\([^)]*\)\s*=>[^)]*\brng\b/, "random sort comparator"],
  [/\bfor\s*\(\s*(const|let|var)\s+\w+\s+in\b/, "for…in (key order dependence)"],
];

/** Strip comments so prose like "no Math.random" in docs does not trip the grep. */
function code(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** Sources of map/ and its subfolders (map/hex/*: the hex math, HW §6.8), paths relative to map/. */
function sources(sub = ""): string[] {
  return readdirSync(dir + sub, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return sources(`${sub}${e.name}/`);
    const f = `${sub}${e.name}`;
    return f.endsWith(".ts") && !f.endsWith(".test.ts") && !EXEMPT.has(f) ? [f] : [];
  });
}

test("map generator sources use only deterministic math", () => {
  const files = sources();
  assert.ok(files.includes("generate.ts") && files.includes("buildings.ts") && files.includes("query.ts"));
  assert.ok(files.includes("hex/shape.ts") && files.includes("hex/schedule.ts"), "map/hex/* is covered");
  // The hex tile generator (WP-5): every module of it is under the same rules.
  for (const f of ["hex/tile.ts", "hex/plan.ts", "hex/gates.ts", "hex/site.ts", "hex/recipe.ts", "hex/biomes.ts"]) assert.ok(files.includes(f), f);
  const hits: string[] = [];
  for (const f of files) {
    const lines = code(readFileSync(dir + f, "utf8")).split("\n");
    lines.forEach((line, i) => {
      for (const [re, why] of FORBIDDEN) if (re.test(line)) hits.push(`${f}:${i + 1}: ${why}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, []);
});

/**
 * A sort comparator with a full tie-break (HW §6.8): `(a, b) => a - b` on primitives (equal values are
 * the same value), or a chain with `||` down to a key no two elements share (an index, a position).
 * `.sort()` without a comparator only sorts typed arrays of numbers here.
 */
function sortWithoutTieBreak(line: string): boolean {
  for (let at = line.indexOf(".sort("); at >= 0; at = line.indexOf(".sort(", at + 1)) {
    const rest = line.slice(at + ".sort(".length);
    if (rest.startsWith(")")) continue;
    if (/^\(\s*(\w+)\s*,\s*(\w+)\s*\)\s*=>\s*(\1\s*-\s*\2|\2\s*-\s*\1)\s*\)/.test(rest)) continue;
    if (!rest.includes("||")) return true;
  }
  return false;
}

test("map generator sort comparators break every tie (HW §6.8)", () => {
  const hits: string[] = [];
  for (const f of sources()) {
    code(readFileSync(dir + f, "utf8")).split("\n").forEach((line, i) => {
      if (sortWithoutTieBreak(line)) hits.push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, []);
  // Self-check.
  assert.ok(sortWithoutTieBreak("cands.sort((p, q) => q.tier - p.tier);"));
  assert.ok(sortWithoutTieBreak("xs.sort((a, b) => a.at - b.at)"));
  assert.ok(!sortWithoutTieBreak("xs.sort((a, b) => a.at - b.at || a.i - b.i)"));
  assert.ok(!sortWithoutTieBreak("ns.sort((a, b) => a - b)"));
  assert.ok(!sortWithoutTieBreak("const s = Float64Array.from(v).sort();"));
});

test("the grep itself catches violations (self-check)", () => {
  const bad = ["const a = Math.hypot(1, 2);", "x = 2 ** 3;", "const t = Date.now();", "arr.sort(() => rng() - 0.5);", "for (const k in obj) {}"];
  for (const b of bad) assert.ok(FORBIDDEN.some(([re]) => re.test(code(b))), b);
  assert.ok(!FORBIDDEN.some(([re]) => re.test(code("/** no Math.random here */ const x = Math.sqrt(2);"))));
});
