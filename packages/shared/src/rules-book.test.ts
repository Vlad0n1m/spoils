import { test } from "node:test";
import assert from "node:assert/strict";
import { RULES_BOOK, canonicalJson, rulesCanonicalJson } from "./rules-book.js";
import { SEASON_RULES_V } from "./season-rules.js";
import { WORLD_RULES_V } from "./world-rules.js";

test("rules book: canonical JSON sorts keys, keeps arrays, drops functions, refuses non-finite numbers", () => {
  assert.equal(canonicalJson({ b: 1, a: [3, { d: 1, c: "x" }], f: () => 1, u: undefined }), '{"a":[3,{"c":"x","d":1}],"b":1}');
  assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  assert.throws(() => canonicalJson({ x: Infinity }), /non-finite/);
  assert.equal(canonicalJson(10n), '"10"');
});

test("rules book: both parts serialise, carry their versions and are stable", () => {
  const world = rulesCanonicalJson("world");
  const season = rulesCanonicalJson("season");
  assert.ok(world.length > 1_000 && season.length > 1_000);
  assert.equal(RULES_BOOK.world.version, WORLD_RULES_V);
  assert.equal(RULES_BOOK.season.version, SEASON_RULES_V);
  assert.equal(rulesCanonicalJson("world"), world);
  assert.ok(rulesCanonicalJson().includes(world));
  // Every number of the book is finite (the canonical JSON would throw otherwise).
  assert.doesNotThrow(() => rulesCanonicalJson());
});

test("rules book: every exported constant of the rule modules is in the book (the hash covers it)", async () => {
  const parts: Array<[keyof typeof RULES_BOOK, Record<string, unknown>]> = [
    ["world", await import("./world-rules.js")],
    ["world", await import("./resource-events.js")],
    ["world", await import("./tile-loot.js")],
    ["world", await import("./chat.js")],
    ["season", await import("./season-rules.js")],
    ["season", await import("./guild-base.js")],
  ];
  const versions = new Set([WORLD_RULES_V, SEASON_RULES_V]);
  const missing: string[] = [];
  for (const [part, mod] of parts) {
    const book = RULES_BOOK[part] as Record<string, unknown>;
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === "function" || (typeof value === "string" && versions.has(value) && /_V$/.test(name))) continue;
      if (book[name] !== value) missing.push(`${part}.${name}`);
    }
  }
  assert.deepEqual(missing, []);
});
