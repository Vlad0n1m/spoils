/**
 * Link codes, pure parts. Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/account/link.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CODE_ALPHABET, CODE_LENGTH, formatCode, generateCode, hashCode, normalizeCode } from "./link";
import { choosePrimary } from "./merge";

test("alphabet has no look-alikes", () => {
  for (const ch of "0O1IL") assert.ok(!CODE_ALPHABET.includes(ch), ch);
  assert.equal(new Set(CODE_ALPHABET).size, CODE_ALPHABET.length);
});

test("generateCode: length, alphabet, variety", () => {
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) {
    const c = generateCode();
    assert.equal(c.length, CODE_LENGTH);
    for (const ch of c) assert.ok(CODE_ALPHABET.includes(ch));
    seen.add(c);
  }
  assert.equal(seen.size, 2000);
});

test("generateCode rejects biased bytes", () => {
  // 255 is above the unbiased limit and must be skipped; 0 maps to the first letter.
  const c = generateCode((n) => Buffer.from(Array.from({ length: n }, (_, i) => (i % 2 === 0 ? 255 : 0))));
  assert.equal(c, CODE_ALPHABET[0]!.repeat(CODE_LENGTH));
});

test("formatCode / normalizeCode round trip and lenient input", () => {
  assert.equal(formatCode("ABCDEFGH"), "ABCD-EFGH");
  assert.equal(normalizeCode("ABCD-EFGH"), "ABCDEFGH");
  assert.equal(normalizeCode("abcd efgh"), "ABCDEFGH");
  assert.equal(normalizeCode("  abcdefgh \n"), "ABCDEFGH");
  assert.equal(normalizeCode("ab-cd-ef-gh"), "ABCDEFGH");
  assert.equal(normalizeCode("ABCD-EFG"), null);
  assert.equal(normalizeCode("ABCD-EFGHJ"), null);
  assert.equal(normalizeCode("ABCD-EFG0"), null, "0 is not in the alphabet");
  assert.equal(normalizeCode("ABCD-EFGI"), null);
  assert.equal(normalizeCode(12345678), null);
  assert.equal(normalizeCode("A".repeat(100)), null);
  const c = generateCode();
  assert.equal(normalizeCode(formatCode(c).toLowerCase()), c);
});

test("hashCode is sha256 hex of the normalized code", () => {
  assert.match(hashCode("ABCDEFGH"), /^[0-9a-f]{64}$/);
  assert.equal(hashCode("ABCDEFGH"), hashCode(normalizeCode("abcd-efgh")!));
});

test("choosePrimary: more XP wins, tie → older, tie → smaller id", () => {
  const old = new Date("2026-01-01");
  const young = new Date("2026-05-01");
  const a = { id: "a", xp: 10, createdAt: young };
  const b = { id: "b", xp: 5, createdAt: old };
  assert.equal(choosePrimary(a, b).primary.id, "a");
  assert.equal(choosePrimary(b, a).primary.id, "a");
  const c = { id: "c", xp: 10, createdAt: old };
  assert.equal(choosePrimary(a, c).primary.id, "c");
  const d = { id: "d", xp: 10, createdAt: old };
  assert.equal(choosePrimary(d, c).primary.id, "c");
});
