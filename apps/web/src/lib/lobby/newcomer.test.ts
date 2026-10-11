/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/lobby/newcomer.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LastRaidDto, MeWorldDto } from "@extract/shared";
import { coachStageDue, hasRaided } from "./newcomer";

const NONE: MeWorldDto = { serverTime: 1, activeEntry: null, lastRaid: null };
const RAIDED: MeWorldDto = { ...NONE, lastRaid: { entryId: "e" } as LastRaidDto };

describe("hasRaided", () => {
  it("a last raid or any XP means the player has raided", () => {
    assert.equal(hasRaided(RAIDED, 0), true);
    assert.equal(hasRaided(NONE, 120), true);
    assert.equal(hasRaided(undefined, 5), true);
  });

  it("a fresh account (or a guest) has not", () => {
    assert.equal(hasRaided(NONE, 0), false);
    assert.equal(hasRaided(NONE, undefined), false);
    // /api/me/world failed: nothing says otherwise.
    assert.equal(hasRaided(null, null), false);
  });

  it("unknown while /api/me/world is still loading", () => {
    assert.equal(hasRaided(undefined, undefined), null);
    assert.equal(hasRaided(undefined, 0), null);
  });
});

describe("coachStageDue", () => {
  it("a first visit gets the PLAY tip alone, once", () => {
    assert.equal(coachStageDue(null, false), "play");
    assert.equal(coachStageDue("play", false), null);
  });

  it("Gear and Shop wait for a raid behind the account, PLAY seen or not", () => {
    assert.equal(coachStageDue("play", true), "gear");
    assert.equal(coachStageDue(null, true), "gear");
  });

  it("a skip (or the old three-tip tour) ends every tip", () => {
    assert.equal(coachStageDue("1", false), null);
    assert.equal(coachStageDue("1", true), null);
  });
});
