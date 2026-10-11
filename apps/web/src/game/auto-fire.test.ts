/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/auto-fire.test.ts
 * Phone auto-fire and aim assist: which aim lines count as "on an enemy", which enemy the aim stick
 * is pulled toward and how the pull eases (auto-fire.ts).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PLAYER, SOLID, buildCollisionIndex } from "@extract/shared";
import {
  AIM_ASSIST,
  AUTO_FIRE_MATE_NEAR_PX,
  AUTO_FIRE_SLACK_PX,
  AimAssist,
  aimAssistPick,
  angleDelta,
  autoFireTarget,
  isPartyMate,
  type AimAssistCandidate,
  type AutoFireCandidate,
} from "./auto-fire";

const R = PLAYER.RADIUS;
const RANGE = 700;
const enemy = (x: number, y: number, o: Partial<AutoFireCandidate> = {}): AutoFireCandidate => ({
  id: "e",
  x,
  y,
  alive: true,
  visible: true,
  mate: false,
  ...o,
});
const open = buildCollisionIndex({ rects: [], circles: [] }, 2000, 2000);
// A wall (SHOT) at x 300..320 and a window (MOVE|VAULT: bullets pass) at x 600..610, both y 0..400.
const walls = buildCollisionIndex(
  {
    rects: [
      { x: 300, y: 0, w: 20, h: 400, f: SOLID.ALL },
      { x: 600, y: 600, w: 10, h: 400, f: SOLID.WINDOW },
    ],
    circles: [],
  },
  2000,
  2000,
);

describe("auto-fire target", () => {
  it("fires when the aim ray is on a visible enemy in range", () => {
    assert.equal(autoFireTarget(open, 100, 100, 0, RANGE, [enemy(400, 100)])?.id, "e");
    // Diagonal, a bit off the centre but inside the body.
    assert.ok(autoFireTarget(open, 100, 100, Math.PI / 4 + 0.02, RANGE, [enemy(400, 400)]));
  });

  it("does not fire off target: beside the body (past the slack), or behind the player", () => {
    const off = R + AUTO_FIRE_SLACK_PX + 2;
    assert.equal(autoFireTarget(open, 100, 100, 0, RANGE, [enemy(400, 100 + off)]), null);
    assert.ok(autoFireTarget(open, 100, 100, 0, RANGE, [enemy(400, 100 + R + AUTO_FIRE_SLACK_PX - 1)]), "inside the slack");
    assert.equal(autoFireTarget(open, 100, 100, Math.PI, RANGE, [enemy(400, 100)]), null, "aiming away");
    assert.equal(autoFireTarget(open, 100, 100, Math.PI / 2, RANGE, [enemy(400, 100)]), null, "aiming 90° off");
  });

  it("never fires at a party mate, a dead or an invisible target", () => {
    assert.equal(autoFireTarget(open, 100, 100, 0, RANGE, [enemy(400, 100, { mate: true })]), null, "ally");
    assert.equal(autoFireTarget(open, 100, 100, 0, RANGE, [enemy(400, 100, { alive: false })]), null, "dead");
    assert.equal(autoFireTarget(open, 100, 100, 0, RANGE, [enemy(400, 100, { visible: false })]), null, "fogged");
    // A mate in front of an enemy: the enemy behind is the target (bullets pass through mates).
    const t = autoFireTarget(open, 100, 100, 0, RANGE, [enemy(250, 100, { id: "m", mate: true }), enemy(400, 100, { id: "x" })]);
    assert.equal(t?.id, "x");
  });

  it("does not fire out of the weapon's range", () => {
    assert.equal(autoFireTarget(open, 100, 100, 0, 250, [enemy(400, 100)]), null);
    assert.ok(autoFireTarget(open, 100, 100, 0, 300, [enemy(400, 100)]));
    assert.equal(autoFireTarget(open, 100, 100, 0, 0, [enemy(400, 100)]), null, "no weapon range");
  });

  it("a wall blocks the line, a window does not", () => {
    assert.equal(autoFireTarget(walls, 100, 100, 0, RANGE, [enemy(450, 100)]), null, "behind the wall");
    assert.ok(autoFireTarget(walls, 100, 100, 0, RANGE, [enemy(280, 100)]), "in front of the wall");
    assert.ok(autoFireTarget(walls, 400, 800, 0, RANGE, [enemy(800, 800)]), "through the window");
  });

  it("picks the nearest enemy on the line", () => {
    const t = autoFireTarget(open, 0, 0, 0, RANGE, [enemy(500, 0, { id: "far" }), enemy(200, 10, { id: "near" })]);
    assert.equal(t?.id, "near");
  });

  it("party mates: by players-map id, or a human at a mate marker whose id is unknown; NPCs never", () => {
    const ids = new Set(["s1"]);
    assert.equal(isPartyMate("s1", 0, 0, 0, ids, []), true);
    assert.equal(isPartyMate("s2", 0, 0, 0, ids, []), false);
    const marker = [{ id: "", x: 500, y: 500 }];
    assert.equal(isPartyMate("s2", 500 + AUTO_FIRE_MATE_NEAR_PX - 1, 500, 0, ids, marker), true);
    assert.equal(isPartyMate("s2", 500 + AUTO_FIRE_MATE_NEAR_PX + 5, 500, 0, ids, marker), false);
    assert.equal(isPartyMate("s1", 0, 0, 3, ids, marker), false, "an NPC (marauder) is never a mate");
  });
});

const DEG = Math.PI / 180;
/** A target `d` px from (0, 0) at `deg` degrees. */
const at = (deg: number, d: number, o: Partial<AimAssistCandidate> = {}): AimAssistCandidate => ({
  id: "t",
  x: Math.cos(deg * DEG) * d,
  y: Math.sin(deg * DEG) * d,
  alive: true,
  visible: true,
  mate: false,
  npc: true,
  ...o,
});
const SHOOTER = { x: 0, y: 0, range: RANGE };
/** The same target moved by (dx, dy). */
const moved = (t: AimAssistCandidate, dx: number, dy: number): AimAssistCandidate => ({ ...t, x: t.x + dx, y: t.y + dy });

describe("aim assist cone", () => {
  it("pulls toward an NPC within ±NPC_CONE_DEG of the stick, a human only within ±HUMAN_CONE_DEG", () => {
    const npcIn = AIM_ASSIST.NPC_CONE_DEG - 1;
    const humanIn = AIM_ASSIST.HUMAN_CONE_DEG - 1;
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(npcIn, 400)])?.target.id, "t", "NPC inside its cone");
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(-npcIn, 400)])?.target.id, "t", "either side");
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(AIM_ASSIST.NPC_CONE_DEG + 1, 400)]), null, "NPC outside");
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(npcIn, 400, { npc: false })]), null, "a human at the NPC angle: outside its cone");
    assert.ok(aimAssistPick(null, SHOOTER, 0, [at(humanIn, 400, { npc: false })]), "a human inside its cone");
    // Across ±π.
    assert.ok(aimAssistPick(null, SHOOTER, Math.PI, [at(-180 + npcIn, 400)]));
  });

  it("aims at the target itself when it stands still", () => {
    const p = aimAssistPick(null, SHOOTER, 0, [at(7, 400)])!;
    assert.ok(Math.abs(p.angle - 7 * DEG) < 1e-9);
    assert.ok(Math.abs(p.x - Math.cos(7 * DEG) * 400) < 1e-9);
  });

  it("only within the weapon's range", () => {
    assert.ok(aimAssistPick(null, SHOOTER, 0, [at(5, RANGE - 5)]));
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(5, RANGE + 5)]), null);
    assert.equal(aimAssistPick(null, { ...SHOOTER, range: 0 }, 0, [at(5, 100)]), null, "no weapon");
  });

  it("never toward a fogged, dead or allied target", () => {
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(3, 300, { visible: false })]), null, "behind the fog");
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(3, 300, { alive: false })]), null, "dead");
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(3, 300, { mate: true, npc: false })]), null, "party mate");
  });

  it("never through a wall; a window does not block", () => {
    // From (100, 100): the wall spans x 300..320, y 0..400.
    const from = { x: 100, y: 100, range: RANGE };
    assert.equal(aimAssistPick(walls, from, 0, [moved(at(5, 350), 100, 100)]), null, "behind the wall");
    assert.ok(aimAssistPick(walls, from, 0, [moved(at(5, 180), 100, 100)]), "in front of the wall");
    // Through the window (x 600..610, y 600..1000).
    assert.ok(aimAssistPick(walls, { x: 400, y: 800, range: RANGE }, 0, [moved(at(5, 400), 400, 800)]));
    assert.ok(aimAssistPick(open, { x: 1000, y: 1000, range: RANGE }, 0, [moved(at(5, 400), 1000, 1000)]), "open ground");
  });

  it("a target close enough that the bare stick's ray touches its body counts at any angle", () => {
    // 40 px away, 50° off: asin((R + slack) / 40) is wider than both cones.
    assert.ok(aimAssistPick(null, SHOOTER, 0, [at(50, 40, { npc: false })]));
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(80, 40, { npc: false })]), null, "beside it");
  });

  it("picks the target closest to the stick in cones, the nearer one when about as close", () => {
    const near = at(6, 150, { id: "near" });
    const far = at(1, 600, { id: "far" });
    assert.equal(aimAssistPick(null, SHOOTER, 0, [near, far])?.target.id, "far", "1° off beats 6° off");
    const a = at(4, 150, { id: "a" });
    const b = at(4.5, 650, { id: "b" });
    assert.equal(aimAssistPick(null, SHOOTER, 0, [b, a])?.target.id, "a", "about as close: the nearer");
    // The same angle: an NPC's wider cone makes it the better pick over a human.
    const npc = at(5, 400, { id: "npc" });
    const human = at(-5, 400, { id: "human", npc: false });
    assert.equal(aimAssistPick(null, SHOOTER, 0, [human, npc])?.target.id, "npc");
  });

  it("keeps the locked target out to KEEP_MUL × its cone and prefers it over a slightly better newcomer", () => {
    const edge = AIM_ASSIST.NPC_CONE_DEG * (1 + (AIM_ASSIST.KEEP_MUL - 1) / 2);
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(edge, 400, { id: "x" })]), null, "not acquired that far out");
    assert.equal(aimAssistPick(null, SHOOTER, 0, [at(edge, 400, { id: "x" })], "x")?.target.id, "x", "but kept once locked");
    const locked = at(5, 400, { id: "locked" });
    const other = at(-4, 400, { id: "other" });
    assert.equal(aimAssistPick(null, SHOOTER, 0, [locked, other])?.target.id, "other", "unlocked: the closer one");
    assert.equal(aimAssistPick(null, SHOOTER, 0, [locked, other], "locked")?.target.id, "locked", "locked: no flicker");
  });

  it("leads a moving target by the drawn lag plus the bullet's flight, capped", () => {
    const shooter = { ...SHOOTER, bulletSpeed: 1700, lagMs: 150 };
    // 340 px straight ahead, running down at 200 px/s: (0.15 s + 0.2 s) × 200 × LEAD.
    const p = aimAssistPick(null, shooter, 0, [{ ...at(0, 340), vy: 200 }])!;
    const want = (0.15 + 340 / 1700) * 200 * AIM_ASSIST.LEAD;
    assert.ok(Math.abs(p.y - want) < 1e-6, `lead ${p.y} vs ${want}`);
    assert.ok(p.angle > 0, "aims ahead of it");
    const fast = aimAssistPick(null, { ...shooter, lagMs: 5000 }, 0, [{ ...at(0, 340), vy: 600 }])!;
    assert.ok(Math.abs(Math.hypot(fast.x - 340, fast.y) - AIM_ASSIST.LEAD_MAX_PX) < 1e-6, "capped");
    // Standing: no lead whatever the lag.
    assert.equal(aimAssistPick(null, shooter, 0, [at(0, 340)])!.y, 0);
  });
});

describe("aim assist pull", () => {
  it("eases the sent aim from the stick onto the target, and fires once the line is on the body", () => {
    const a = new AimAssist();
    const t = [at(8, 500)];
    const r0 = a.step(1000, 0, null, SHOOTER, t);
    assert.equal(r0.angle, 0, "the first step has no time to pull yet");
    assert.equal(r0.target?.id, "t", "but it locks");
    assert.equal(r0.fire, false, "8° off at 500 px: the bare line misses the body");
    assert.equal(a.step(1000, 0, null, SHOOTER, t).angle, 0, "a second call at the same time changes nothing");
    let r = r0;
    const seen: number[] = [];
    for (let now = 1033; now <= 1400; now += 33) {
      r = a.step(now, 0, null, SHOOTER, t);
      seen.push(r.angle);
    }
    assert.ok(seen.every((v, i) => i === 0 || v >= seen[i - 1]!), "moves one way, no overshoot");
    assert.ok(Math.abs(r.angle - 8 * DEG) < 1e-3, `settled on the target: ${r.angle / DEG}°`);
    assert.equal(r.fire, true);
    // The first sample whose line is on the body fires (well before it settles).
    const b = new AimAssist();
    b.step(0, 0, null, SHOOTER, t);
    const firstFire = [33, 66, 99, 132].find((now) => b.step(now, 0, null, SHOOTER, t).fire);
    assert.ok(firstFire !== undefined && firstFire <= 66, `fires after ${firstFire} ms`);
  });

  it("the stick still turns the aim one to one while locked", () => {
    const a = new AimAssist();
    const t = [at(0, 400)];
    a.step(0, 5 * DEG, null, SHOOTER, t);
    const r1 = a.step(500, 5 * DEG, null, SHOOTER, t);
    assert.ok(Math.abs(r1.angle) < 1e-3, "pulled onto the target");
    // Swing the stick far off: the lock breaks, and the aim follows the stick (easing the pull out).
    const r2 = a.step(516, 60 * DEG, null, SHOOTER, t);
    assert.equal(r2.target, null);
    assert.ok(r2.angle > 50 * DEG && r2.angle < 60 * DEG, `${r2.angle / DEG}°`);
    const r3 = a.step(1000, 60 * DEG, null, SHOOTER, t);
    assert.ok(Math.abs(r3.angle - 60 * DEG) < 1e-3, "back to the bare stick");
    assert.equal(r3.fire, false);
  });

  it("follows a moving target smoothly while firing", () => {
    const a = new AimAssist();
    let prev = Number.NaN;
    let fired = 0;
    for (let now = 0, deg = 2; now <= 1000; now += 16, deg += 0.1) {
      const r = a.step(now, 0, null, SHOOTER, [at(deg, 400)]);
      if (Number.isFinite(prev)) assert.ok(Math.abs(angleDelta(r.angle, prev)) < 2 * DEG, "no jumps");
      prev = r.angle;
      if (now >= 200) {
        assert.ok(Math.abs(r.angle - deg * DEG) < 1 * DEG, `tracking at ${now} ms`);
        if (r.fire) fired++;
      }
    }
    assert.ok(fired > 40, `kept firing (${fired})`);
  });

  it("lets go when the target dies, and never pulls toward a human outside the narrow cone", () => {
    const a = new AimAssist();
    a.step(0, 0, null, SHOOTER, [at(5, 400)]);
    assert.ok(a.step(300, 0, null, SHOOTER, [at(5, 400)]).fire);
    const dead = a.step(316, 0, null, SHOOTER, [at(5, 400, { alive: false })]);
    assert.equal(dead.target, null);
    assert.equal(dead.fire, false, "no fire the moment the lock is gone");
    a.reset();
    a.step(0, 0, null, SHOOTER, [at(8, 400, { npc: false })]);
    const h = a.step(300, 0, null, SHOOTER, [at(8, 400, { npc: false })]);
    assert.equal(h.target, null, "a human 8° off is not pulled");
    assert.equal(h.angle, 0);
  });

  it("fires at once at an enemy the bare stick is already on", () => {
    const r = new AimAssist().step(0, 0, null, SHOOTER, [at(0, 200, { npc: false, id: "on-line" })]);
    assert.equal(r.fire, true);
    assert.equal(r.target?.id, "on-line");
  });

  it("reset() drops the lock and the pull", () => {
    const a = new AimAssist();
    a.step(0, 0, null, SHOOTER, [at(8, 400)]);
    a.step(400, 0, null, SHOOTER, [at(8, 400)]);
    a.reset();
    assert.equal(a.step(500, 0, null, SHOOTER, [at(8, 400)]).angle, 0, "starts from the bare stick again");
  });
});
