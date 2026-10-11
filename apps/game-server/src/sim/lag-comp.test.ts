/**
 * Lag compensation (lag-comp.ts): a human's bullets meet NPCs where that human's client drew them
 * (InputSample.vt), so a tracer that visibly passes through a marauder's body registers, while
 * bullets at humans, NPC bullets and clients without vt keep the present positions.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { PLAYER, WEAPONS } from "@extract/shared";
import { LAG_COMP } from "./lag-comp.js";
import type { Match } from "./match.js";
import { giveStack, giveWeapon, ids, npcOpts, npcsOf, place, rtOf, send, testMatch, testPost } from "./test-utils.js";
import type { PlayerRuntime } from "./types.js";

const SHOOTER = { x: 2000, y: 2000 };
const RANGE_PX = 300;
/** A strafing marauder runs at the player speed across the line of fire (+x). */
const STRAFE = PLAYER.SPEED;

/**
 * `target` runs across the line of fire at STRAFE px/s (placed by hand every tick, the brain's own
 * steps are frozen), and the shooter fires `shots` pistol rounds the way a client `lagMs` behind
 * would: aimed where the drawn target will be when the drawn tracer gets there (the lead a player
 * gives a runner), with vt = the drawn world's clock (or no vt at all, an old client). Returns the hits.
 */
function shootRunner(m: Match, shooter: PlayerRuntime, target: PlayerRuntime, lagMs: number, withVt: boolean, shots = 5): number {
  const t0 = m.clock;
  const yAt = (clock: number) => SHOOTER.y - 400 + ((clock - t0) / 1000) * STRAFE;
  const x = SHOOTER.x + RANGE_PX;
  target.moveMult = 0;
  const flightMs = (RANGE_PX / WEAPONS.pistol.bulletSpeed) * 1000;
  let hits = 0;
  const step = () => {
    target.pub.x = x;
    target.pub.y = yAt(m.clock + 50);
    target.pub.hp = 1e6;
    shooter.pub.hp = 1e6;
    place(m, shooter.id, SHOOTER.x, SHOOTER.y);
    m.step(50);
    for (const e of m.drainEvents()) if (e.type === "hit" && e.src === shooter.rosterIndex && e.target === target.rosterIndex) hits++;
  };
  // Enough history for the largest rewind, then one pressed and a few released inputs per shot.
  for (let i = 0; i < 30; i++) step();
  for (let s = 0; s < shots; s++) {
    for (let i = 0; i < 8; i++) {
      const vt = m.clock - lagMs;
      const aim = Math.atan2(yAt(vt + flightMs) - SHOOTER.y, x - SHOOTER.x);
      send(m, shooter.id, { aim, fire: i === 0, ...(withVt ? { vt } : {}) });
      step();
    }
  }
  return hits;
}

function npcArena(): { m: Match; me: PlayerRuntime; npc: PlayerRuntime } {
  const m = testMatch(1, npcOpts([testPost(0, SHOOTER.x + RANGE_PX, SHOOTER.y)]));
  const me = rtOf(m, ids(m)[0]!);
  const npc = npcsOf(m)[0]!;
  m.npcs.brain(npc)!.tune({ aim: 0, rollChance: 0 });
  giveWeapon(m, me.id, "w1", "pistol", 0, WEAPONS.pistol.magSize);
  giveStack(m, me.id, "ammo_light", 200);
  return { m, me, npc };
}

test("a shot aimed at a running marauder where the client draws it hits, whatever the client's lag", () => {
  for (const lag of [100, 200, LAG_COMP.MAX_REWIND_MS - 50]) {
    const { m, me, npc } = npcArena();
    assert.equal(shootRunner(m, me, npc, lag, true), 5, `lag ${lag} ms`);
  }
});

test("without vt (an older client) bullets meet the marauder where it is now: the same lead misses", () => {
  const { m, me, npc } = npcArena();
  assert.equal(shootRunner(m, me, npc, 200, false), 0);
});

test("the rewind stops at LAG_COMP.MAX_REWIND_MS: a view older than that is not honoured", () => {
  const { m, me, npc } = npcArena();
  assert.equal(shootRunner(m, me, npc, LAG_COMP.MAX_REWIND_MS + 400, true), 0);
});

test("humans are never rewound: the same shot at a running raider meets them where they are now", () => {
  const m = testMatch(2);
  const [a, b] = ids(m);
  giveWeapon(m, a!, "w1", "pistol", 0, WEAPONS.pistol.magSize);
  giveStack(m, a!, "ammo_light", 200);
  assert.equal(shootRunner(m, rtOf(m, a!), rtOf(m, b!), 200, true), 0);
});
