/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/entities.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Container, Texture, type Sprite } from "pixi.js";
import { CONTAINER_KINDS, EVENT_OBJECT, NPC_ROLE, RARITY_COLORS, eventObjectOfNick, type EventsMsg } from "@extract/shared";
import { SPRITE_NAMES } from "./sprite-cache";
import { DAMAGE_ARC, DamageArcSystem, PlayerView, ROLL_ANIM_MS, arcAngle, containerSprite, damageArcAlpha, rollSpin, type IconCache } from "./entities";
import type { Textures } from "./assets";
import type { GameContext } from "./systems";

describe("rollSpin", () => {
  it("turns once over the roll, easing in and out", () => {
    assert.equal(rollSpin(0), 0);
    assert.ok(Math.abs(rollSpin(ROLL_ANIM_MS / 2) - Math.PI) < 1e-9);
    assert.equal(rollSpin(ROLL_ANIM_MS), 2 * Math.PI);
    assert.equal(rollSpin(ROLL_ANIM_MS * 3), 2 * Math.PI);
    assert.ok(rollSpin(ROLL_ANIM_MS * 0.1) < 2 * Math.PI * 0.1, "slow start");
  });
});

describe("containerSprite", () => {
  it("gives every container kind its own closed and opened-empty sprite", () => {
    for (const kind of CONTAINER_KINDS) {
      const closed = containerSprite({ kind, tier: 1 });
      const open = containerSprite({ kind, tier: 1 }, true);
      assert.equal(closed.sprite, `box_${kind}`);
      assert.equal(open.sprite, `box_${kind}_open`);
      assert.ok((SPRITE_NAMES as readonly string[]).includes(closed.sprite), closed.sprite);
      assert.ok((SPRITE_NAMES as readonly string[]).includes(open.sprite), open.sprite);
    }
  });

  it("keeps tiers readable: the glow colour by tier, a slightly bigger box higher up", () => {
    assert.equal(containerSprite({ kind: "safe", tier: 0 }).color, RARITY_COLORS[0]);
    assert.equal(containerSprite({ kind: "safe", tier: 1 }).color, RARITY_COLORS[0]);
    assert.equal(containerSprite({ kind: "safe", tier: 2 }).color, RARITY_COLORS[1]);
    assert.equal(containerSprite({ kind: "safe", tier: 4 }).color, RARITY_COLORS[3]);
    assert.equal(containerSprite({ kind: "safe", tier: 99 }).color, RARITY_COLORS[3]);
    assert.equal(containerSprite({ kind: "safe", tier: -3 }).color, RARITY_COLORS[0]);
    assert.ok(containerSprite({ kind: "crate", tier: 4 }).size > containerSprite({ kind: "crate", tier: 0 }).size);
  });
});

describe("damage arcs", () => {
  it("hold, then fade out over their life; bigger hits are brighter", () => {
    assert.equal(damageArcAlpha(-1, 10), 0);
    assert.equal(damageArcAlpha(DAMAGE_ARC.LIFE_MS, 10), 0);
    assert.ok(damageArcAlpha(100, 30) > damageArcAlpha(100, 5));
    assert.equal(damageArcAlpha(100, 10), damageArcAlpha(300, 10), "flat while fresh");
    assert.ok(damageArcAlpha(DAMAGE_ARC.LIFE_MS * 0.9, 10) < damageArcAlpha(100, 10));
    assert.ok(damageArcAlpha(0, 1000) <= 1);
  });

  function fakeCtx(): GameContext {
    const screen = new Container();
    return {
      room: { sessionId: "me" },
      layers: { ground: new Container(), worldFx: new Container(), worldTop: new Container(), screen },
      selfPos: () => ({ x: 0, y: 0 }),
      lastSeen: () => null,
      toScreen: () => ({ x: 800, y: 450 }),
    } as unknown as GameContext;
  }

  it("adds an arc only for hits on the local player that carry fa, and pools them", () => {
    const sys = new DamageArcSystem();
    const ctx = fakeCtx();
    sys.init(ctx);
    const root = ctx.layers.screen.children[0] as Container;
    const ev = (hits: NonNullable<EventsMsg["hits"]>): EventsMsg => ({ hits });
    sys.onEvents(ev([{ t: "other", s: "me", x: 0, y: 0, d: 10, ar: false, fa: 1 }]), ctx);
    sys.onEvents(ev([{ t: "me", s: "", x: 0, y: 0, d: 10, ar: false }]), ctx);
    assert.equal(root.children.length, 0, "no arc for others' hits or without fa");
    sys.onEvents(ev([{ t: "me", s: "x", x: 0, y: 0, d: 12, ar: false, fa: Math.PI / 2 }]), ctx);
    assert.equal(root.children.length, 1);
    assert.equal(root.children[0]!.rotation, Math.PI / 2);
    sys.frame(16, ctx);
    assert.equal(root.position.x, 800);
    for (let i = 0; i < 20; i++) sys.onEvents(ev([{ t: "me", s: "x", x: 0, y: 0, d: 5, ar: false, fa: i / 10 }]), ctx);
    assert.ok(root.children.filter((c) => c.visible).length <= DAMAGE_ARC.MAX);
    sys.dispose();
    sys.dispose();
  });
});

describe("damage arc direction", () => {
  it("points at a shooter drawn right now, else keeps the server's coarse angle", () => {
    const self = { x: 100, y: 100 };
    assert.equal(arcAngle(1.2, null, self, 1000), 1.2);
    assert.ok(Math.abs(arcAngle(1.2, { x: 100, y: 300, at: 1000 }, self, 1000) - Math.PI / 2) < 1e-9);
    // A stale sighting (the shooter left view) must not steer the arc.
    assert.equal(arcAngle(1.2, { x: 100, y: 300, at: 0 }, self, 1000), 1.2);
  });
});

describe("WP-10 event objects (HW §9.6): the convoy truck and the vault drill draw as their own sprite", () => {
  const fakeTex = new Proxy({}, { get: () => Texture.WHITE }) as unknown as Textures;
  const loaded = new Map<string, Texture>([
    ["evt_truck", new Texture({ source: Texture.WHITE.source, frame: Texture.WHITE.frame })],
    ["evt_drill", new Texture({ source: Texture.WHITE.source, frame: Texture.WHITE.frame })],
  ]);
  const icons = (ready: boolean) => ({ get: (n: string) => (ready ? (loaded.get(n) ?? null) : null) }) as unknown as IconCache;
  const inner = (v: PlayerView) => v as unknown as { sprite: Sprite; ring: Container; legs: Container; weapon: Sprite; backpack: Sprite; body: Container; name: { text: string } };

  it("an NPC named as an event object takes its sprite, its width and turns to its heading; no legs, gun, pack or ring", () => {
    const v = new PlayerView(fakeTex, icons(true), "npc1", false, "Supply truck");
    v.setRole(NPC_ROLE.MARAUDER, EVENT_OBJECT.truck.nick);
    assert.equal(v.eventObject, "truck");
    const p = inner(v);
    assert.equal(p.sprite.texture, loaded.get("evt_truck"));
    assert.equal(Math.round(p.sprite.width), EVENT_OBJECT.truck.px);
    assert.equal(p.ring.visible, false);
    assert.equal(p.name.text, "Supply truck");
    v.setWeapon("rifle");
    v.setBackpack(3);
    assert.equal(p.weapon.visible, false);
    assert.equal(p.backpack.visible, false);
    v.place(100, 200, 1.25, 1_000);
    assert.equal(p.body.rotation, 1.25, "turned to Player.aim, nothing bobs");
    assert.equal(p.legs.visible, false);
    // The drill too.
    const d = new PlayerView(fakeTex, icons(true), "npc2", false, "Drill");
    d.setRole(NPC_ROLE.MARAUDER, EVENT_OBJECT.drill.nick);
    assert.equal(d.eventObject, "drill");
    assert.equal(Math.round(inner(d).sprite.width), EVENT_OBJECT.drill.px);
  });

  it("until its picture loads it is a marauder body, then switches; a pooled view goes back to a body; a human is never one", () => {
    let ready = false;
    const cache = { get: (n: string) => (ready ? (loaded.get(n) ?? null) : null) } as unknown as IconCache;
    const v = new PlayerView(fakeTex, cache, "npc3", false, "Supply truck");
    v.setRole(NPC_ROLE.MARAUDER, "Supply truck");
    assert.equal(inner(v).sprite.texture, fakeTex.player, "the body until the sprite is there");
    ready = true;
    v.setRole(NPC_ROLE.MARAUDER, "Supply truck");
    assert.equal(inner(v).sprite.texture, loaded.get("evt_truck"));
    v.reset("p9", "Drill");
    assert.equal(v.eventObject, null, "a human called Drill is a human");
    assert.equal(inner(v).ring.visible, true);
    // Any other NPC name is a body (its badge needs a canvas to measure: the shared check is enough here).
    assert.equal(eventObjectOfNick("Marauder"), null);
    assert.equal(eventObjectOfNick(EVENT_OBJECT.drill.nick), "drill");
  });
});
