/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/guest-nickname.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { NICKNAME_RE, generateGuestNickname } from "./guest-nickname";

describe("generateGuestNickname", () => {
  it("always fits the nickname rule, at the edges of the random range too", () => {
    for (const r of [0, 0.5, 0.999999]) assert.match(generateGuestNickname(() => r), NICKNAME_RE);
    for (let i = 0; i < 500; i++) assert.match(generateGuestNickname(), NICKNAME_RE);
  });

  it("is an adjective, an animal and two digits", () => {
    assert.equal(generateGuestNickname(() => 0), "DustyFox10");
    assert.equal(generateGuestNickname(() => 0.999999), "NightShrike99");
  });

  it("varies between calls", () => {
    const names = new Set(Array.from({ length: 50 }, () => generateGuestNickname()));
    assert.ok(names.size > 40);
  });
});

describe("NICKNAME_RE", () => {
  it("2–16 letters, digits or underscores", () => {
    for (const ok of ["ab", "raider_1", "A".repeat(16)]) assert.match(ok, NICKNAME_RE);
    for (const bad of ["a", "A".repeat(17), "with space", "dash-name", "ВасяПупкин", ""]) assert.doesNotMatch(bad, NICKNAME_RE);
  });
});
