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
