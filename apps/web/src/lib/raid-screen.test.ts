/**
 * Edges of a raid: the wipe pill while dropping in, browser Back, "Play again" and the guest's
 * register call.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/raid-screen.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WORLD } from "@extract/shared";
import type { PlayState } from "./lobby/play-state";
import { PLAY_AGAIN, backPressAction, dropInClockMs, guestRegisterCta, localWipeAt, playAgainStep } from "./raid-screen";

describe("wipe pill while dropping in", () => {
  it("moves the join answer's wipeAt onto the device clock", () => {
    // The device runs 4 s behind the server: the wipe is 4 s later on its clock than on the server's.
    assert.equal(localWipeAt(1_000_000, 900_000, 896_000), 996_000);
    assert.equal(localWipeAt(1_000_000, undefined, 896_000), 1_000_000, "no serverTime: as is");
    assert.equal(localWipeAt(1_000_000, 0, 896_000), 1_000_000);
  });

  it("counts down to the real wipe, not a whole map's 55:00", () => {
    const now = 5_000_000;
    // 23 minutes left: the map clock is 55 − 23 = 32 minutes in, so the pill reads 23:00.
    const clock = dropInClockMs(now + 23 * 60_000, now);
    assert.equal(clock, 32 * 60_000);
    assert.equal(WORLD.MAP_MS - clock, 23 * 60_000);
    assert.equal(dropInClockMs(now - 1, now), WORLD.MAP_MS, "past the wipe: nothing left");
    assert.equal(dropInClockMs(now + WORLD.MAP_MS + 60_000, now), 0, "never before the map's opening");
  });
});

describe("browser Back on the raid screen", () => {
  it("asks while the raider is on the map, a second Back closes the question", () => {
    assert.equal(backPressAction(true, false), "ask");
    assert.equal(backPressAction(true, true), "stay");
  });

  it("goes to the lobby when nothing is at stake (result screen, replay, failed join)", () => {
    assert.equal(backPressAction(false, false), "leave");
    assert.equal(backPressAction(false, true), "leave");
  });
});

describe("play again", () => {
  const ready: PlayState = { kind: "ready", sub: "Basic gear · nothing at risk", tone: "lime" };
  const S = PLAY_AGAIN.SETTLE_WAIT_MS;

  it("waits for the menu's fresh data, then presses PLAY", () => {
    assert.equal(playAgainStep(ready, false, 100, Infinity), "wait");
    assert.equal(playAgainStep(ready, true, 100, Infinity), "press");
    assert.equal(playAgainStep(ready, false, PLAY_AGAIN.FRESH_WAIT_MS, Infinity), "press", "the reload failed: press on what we have");
    assert.equal(playAgainStep({ kind: "loading" }, true, 100, Infinity), "wait");
    assert.equal(playAgainStep({ kind: "loading" }, true, S, Infinity), "drop");
  });

  it("goes through the same gate as PLAY: arm for the next map, sign in, retry the status", () => {
    assert.equal(playAgainStep({ kind: "closed", label: "NEXT MAP", nextInS: 90 }, true, 0, Infinity), "press");
    assert.equal(playAgainStep({ kind: "signed_out" }, true, 0, Infinity), "press");
    assert.equal(playAgainStep({ kind: "offline" }, true, 0, Infinity), "press");
    assert.equal(
      playAgainStep({ kind: "error", base: ready, message: "Couldn't reach the server.", fix: "retry" }, true, 0, Infinity),
      "press",
      "an old join error: PLAY joins again",
    );
  });

  it("never cancels an armed PLAY or doubles a join in flight", () => {
    assert.equal(playAgainStep({ kind: "armed", nextInS: 30 }, true, 0, Infinity), "drop");
    assert.equal(playAgainStep({ kind: "joining" }, false, 0, Infinity), "drop");
  });

  it("waits out the settlement of the raid just left, reloading every few seconds", () => {
    const held: PlayState = { kind: "gear_in_raid", settlesAtLocal: "" };
    assert.equal(playAgainStep(held, true, 1_000, Infinity), "reload");
    assert.equal(playAgainStep(held, true, 1_000, 500), "wait");
    assert.equal(playAgainStep(held, true, 4_000, PLAY_AGAIN.RELOAD_EVERY_MS), "reload");
    assert.equal(playAgainStep(held, true, S, 0), "drop", "still held: GEAR IN RAID stays on the lobby's button");
    // The result screen said dead or out: a REJOIN is the settlement lagging, never a reason to rejoin.
    assert.equal(playAgainStep({ kind: "rejoin" }, true, 1_000, Infinity), "reload");
    assert.equal(playAgainStep({ kind: "rejoin" }, true, S, Infinity), "drop");
  });
});

describe("guest register call", () => {
  it("promises this raid's loot after an extract with something brought out", () => {
    const one = guestRegisterCta("extract", 1);
    assert.equal(one.label, "Register — keep this raid's loot");
    assert.match(one.sub, /You brought out 1 item\. .* keep it /);
    assert.match(guestRegisterCta("extract", 5).sub, /You brought out 5 items\. .* keep them /);
    assert.match(guestRegisterCta("extract", 2, 1500).sub, /keep them in your stash\. The credits for your junk come along\.$/);
  });

  it("junk alone: the credits, never items that never reach the stash", () => {
    const junk = guestRegisterCta("extract", 0, 300);
    assert.equal(junk.label, "Register — keep this raid's credits");
    assert.equal(junk.sub, "Register now and the credits for the junk you brought out go to your account.");
    assert.doesNotMatch(junk.sub, /item/);
  });

  it("asks to register for XP and loot after a death, the wipe or an empty extract", () => {
    for (const exit of ["dead", "mia", "timeout"] as const) {
      assert.equal(guestRegisterCta(exit, 0).label, "Register to earn XP and keep your loot");
    }
    assert.equal(guestRegisterCta("extract", 0).label, "Register to earn XP and keep your loot");
  });
});
