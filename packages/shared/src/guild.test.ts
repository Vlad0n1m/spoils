import { test } from "node:test";
import assert from "node:assert/strict";
import { GUILD, parseGuildTag, taggedName } from "./guild.js";

test("parseGuildTag: 2–4 of A–Z 0–9, upper-cased, brackets and spaces dropped", () => {
  assert.equal(parseGuildTag(" ab1 "), "AB1");
  assert.equal(parseGuildTag("[SPL]"), "SPL");
  assert.equal(parseGuildTag("A"), null);
  assert.equal(parseGuildTag("ABCDE"), null);
  assert.equal(parseGuildTag("A-B"), null);
  assert.equal(parseGuildTag(42), null);
});

test("taggedName and the guild limits of docs/GUILDS.md", () => {
  assert.equal(taggedName("Rook", "SPL"), "[SPL] Rook");
  assert.equal(taggedName("Rook", ""), "Rook");
  assert.equal(GUILD.MAX_MEMBERS, 20);
  assert.equal(GUILD.CREATE_CR, 5_000, "pivot 21.10: a guild is founded for 5 000 CR");
  assert.ok(!("CREATE_USD_CENTS" in GUILD), "no SPOILS founding");
  assert.equal(GUILD.MAX_OPEN_REQUESTS, 5);
  assert.equal(GUILD.LEAVE_COOLDOWN_MS, 12 * 3_600_000);
});
