/**
 * Birds flushing out of trees (immersion, 11.10): a gunshot, a grenade or the local player running
 * past sends a small flock up out of the nearest tree crown, wings clattering, flying away from the
 * disturbance and climbing toward the camera until they fade out. It makes the woods feel inhabited
 * and gives a firefight a visible echo in the treeline.
 *
 * Fairness: it reacts only to what this client already knows exactly — our own movement and shots,
 * shots of shooters we can see (ShotMsg with a sessionId; the clipped tracers of hidden shooters
 * carry none and are ignored) and the booms we were sent — so a flock never marks a hidden player.
 * Purely local and cosmetic: every client sees its own birds.
 *
 * Cost: one ParticleContainer of MAX_BIRDS (one draw call, hidden when no bird is alive), a
 * UniformGrid query per disturbance, no per-frame allocation. Phones get smaller flocks.
 *
 * Pure parts (`FlushPlanner`, `FlockField`) are tested in world-fx-wildlife.test.ts.
 */

import { ImageSource, Particle, ParticleContainer, Texture } from "pixi.js";
import { TREE_CANOPY_MULT, UniformGrid, type EventsMsg, type MapData } from "@extract/shared";
import { AudioEngine } from "./audio/engine";
import type { FxParticle, FxView } from "./effects";
import type { GameContext, GameSystem } from "./systems";
import { shouldUseTouch } from "./touch-mode";

export const FLUSH = {
  /** How far each disturbance reaches for a tree (world px). */
  SHOT_R: 380,
  BOOM_R: 650,
  RUN_R: 110,
  /** Chance a disturbance flushes a tree. */
  SHOT_P: 0.55,
  BOOM_P: 1,
  RUN_P: 0.2,
  /** A tree that flushed stays empty this long. */
  TREE_COOLDOWN_MS: 120_000,
  /** At most one flock this often: a burst of fire flushes one tree, not ten. */
  GLOBAL_GAP_MS: 2500,
  /** Our own run: checked this often, and only when we covered RUN_MIN_PX since the last check (running, not sneaking). */
  RUN_CHECK_MS: 250,
  RUN_MIN_PX: 45,
  /** After a run flushed a tree, running flushes nothing for this long (a jog through the woods is not a stampede). */
  RUN_GAP_MS: 9000,
  /** Only trees within the camera rect grown by this flush (the flock must be seen). */
  VIEW_MARGIN: 200,
  /** Wing clatter reach (world px). */
  SOUND_RANGE: 1500,
} as const;

export const FLOCK = {
  MAX_BIRDS: 28,
  BIRDS: [4, 7] as const,
  TOUCH_BIRDS: [3, 5] as const,
  /** Take-off speed (px/s), then accelerating. */
  SPEED: [230, 330] as const,
  ACCEL: 120,
  /** Headings spread around the escape direction (rad). */
  SPREAD: 0.7,
  /** Each bird curves a little (rad/s, ±). */
  TURN: 0.35,
  LIFE_MS: 2600,
  FADE_IN_MS: 80,
  FADE_MS: 700,
  /** Scale grows from CLIMB_FROM to 1 over CLIMB_MS while the bird climbs toward the camera. */
  CLIMB_MS: 700,
  CLIMB_FROM: 0.55,
  /** Wing beats per second at take-off; they slow to a glide. */
  FLAP_HZ: [9, 12] as const,
  GLIDE_HZ: 4,
  GLIDE_AFTER_MS: 1200,
  /** Drawn size: texture px × this. */
  SCALE: 0.9,
  TINTS: [0x2b2a2e, 0x3a3631, 0x24262b] as const,
} as const;

/** A tree crown that birds can flush from. */
export interface TreeSpot {
  x: number;
  y: number;
  /** Drawn crown radius (world px). */
  r: number;
}

export function treeSpotsOf(map: Pick<MapData, "circles">): TreeSpot[] {
  const out: TreeSpot[] = [];
  for (const c of map.circles) if (c.k === "tree") out.push({ x: c.x, y: c.y, r: c.r * TREE_CANOPY_MULT });
  return out;
}

/**
 * Which tree a disturbance flushes: the nearest tree within reach that is near the view and not
 * on cooldown, after a chance roll and the global gap. Allocation-free after construction.
 */
export class FlushPlanner {
  private readonly grid: UniformGrid;
  private readonly lastAt: Float64Array;
  private readonly scratch: number[] = [];
  private nextAt = Number.NEGATIVE_INFINITY;

  constructor(
    readonly trees: readonly TreeSpot[],
    width: number,
    height: number,
  ) {
    this.grid = new UniformGrid(Math.max(1, width), Math.max(1, height), 512);
    trees.forEach((t, i) => this.grid.set(i, t.x, t.y));
    this.lastAt = new Float64Array(trees.length).fill(Number.NEGATIVE_INFINITY);
  }

  /**
   * The index of the tree a disturbance at (x, y) flushes now, or -1. `rnd` is one uniform random
   * number for the chance roll; `view` (world rect) limits it to trees the player can see.
   */
  disturb(x: number, y: number, reach: number, chance: number, now: number, rnd: number, view: FxView | null): number {
    if (now < this.nextAt || !(rnd < chance)) return -1;
    let best = -1;
    let bestD2 = reach * reach;
    const m = FLUSH.VIEW_MARGIN;
    const ids = this.grid.queryCircle(x, y, reach, this.scratch);
    for (let k = 0; k < ids.length; k++) {
      const i = ids[k]!;
      const t = this.trees[i]!;
      if (now - this.lastAt[i]! < FLUSH.TREE_COOLDOWN_MS) continue;
      if (view && (t.x < view.left - m || t.x > view.left + view.w + m || t.y < view.top - m || t.y > view.top + view.h + m)) continue;
      const d2 = (t.x - x) ** 2 + (t.y - y) ** 2;
      if (d2 <= bestD2) {
        bestD2 = d2;
        best = i;
      }
    }
    if (best < 0) return -1;
    this.lastAt[best] = now;
    this.nextAt = now + FLUSH.GLOBAL_GAP_MS;
    return best;
  }

  reset(): void {
    this.lastAt.fill(Number.NEGATIVE_INFINITY);
    this.nextAt = Number.NEGATIVE_INFINITY;
  }
}

const PARK = -1e6;

/** Pooled birds in flight. Every attribute is dynamic; free birds are parked transparent. */
export class FlockField<P extends FxParticle> {
  private readonly born: Float64Array;
  private readonly heading: Float32Array;
  private readonly turn: Float32Array;
  private readonly speed: Float32Array;
  private readonly flap: Float32Array;
  private readonly phase: Float32Array;
  private next = 0;
  live = 0;

  constructor(readonly items: P[]) {
    const n = items.length;
    this.born = new Float64Array(n).fill(-1);
    this.heading = new Float32Array(n);
    this.turn = new Float32Array(n);
    this.speed = new Float32Array(n);
    this.flap = new Float32Array(n);
    this.phase = new Float32Array(n);
    for (const p of items) {
      p.x = p.y = PARK;
      p.alpha = 0;
    }
  }

  /** `n` birds leave a crown of radius `r` at (x, y), heading roughly `dir`. */
  spawn(x: number, y: number, r: number, dir: number, n: number, now: number, rnd: () => number = Math.random): void {
    const len = this.items.length;
    for (let k = 0; k < n && len > 0; k++) {
      const i = this.next;
      this.next = (i + 1) % len;
      if (this.born[i]! < 0) this.live++;
      const p = this.items[i]!;
      const a = rnd() * Math.PI * 2;
      const d = rnd() * r * 0.5;
      p.x = x + Math.cos(a) * d;
      p.y = y + Math.sin(a) * d;
      p.alpha = 0;
      p.scaleX = p.scaleY = FLOCK.SCALE * FLOCK.CLIMB_FROM;
      this.born[i] = now;
      this.heading[i] = dir + (rnd() * 2 - 1) * FLOCK.SPREAD;
      this.turn[i] = (rnd() * 2 - 1) * FLOCK.TURN;
      this.speed[i] = FLOCK.SPEED[0] + rnd() * (FLOCK.SPEED[1] - FLOCK.SPEED[0]);
      this.flap[i] = FLOCK.FLAP_HZ[0] + rnd() * (FLOCK.FLAP_HZ[1] - FLOCK.FLAP_HZ[0]);
      this.phase[i] = rnd() * Math.PI * 2;
      p.rotation = this.heading[i]!;
    }
  }

  step(dtMs: number, now: number): void {
    if (this.live === 0) return;
    const dt = Math.min(100, Math.max(0, dtMs)) / 1000;
    for (let i = 0; i < this.items.length; i++) {
      const b = this.born[i]!;
      if (b < 0) continue;
      const p = this.items[i]!;
      const age = now - b;
      if (age >= FLOCK.LIFE_MS) {
        this.born[i] = -1;
        this.live--;
        p.x = p.y = PARK;
        p.alpha = 0;
        continue;
      }
      const h = (this.heading[i]! += this.turn[i]! * dt);
      const v = (this.speed[i]! += FLOCK.ACCEL * dt);
      p.x += Math.cos(h) * v * dt;
      p.y += Math.sin(h) * v * dt;
      p.rotation = h;
      const climb = Math.min(1, age / FLOCK.CLIMB_MS);
      const s = FLOCK.SCALE * (FLOCK.CLIMB_FROM + (1 - FLOCK.CLIMB_FROM) * (1 - (1 - climb) * (1 - climb)));
      // Wing beat: the span (the texture's y) folds and opens; slower once gliding.
      const hz = age < FLOCK.GLIDE_AFTER_MS ? this.flap[i]! : FLOCK.GLIDE_HZ;
      this.phase[i]! += hz * Math.PI * 2 * dt;
      p.scaleX = s;
      p.scaleY = s * (0.35 + 0.65 * Math.abs(Math.cos(this.phase[i]!)));
      const fadeIn = Math.min(1, age / FLOCK.FADE_IN_MS);
      const fadeOut = Math.min(1, (FLOCK.LIFE_MS - age) / FLOCK.FADE_MS);
      p.alpha = fadeIn * fadeOut;
    }
  }

  clear(): void {
    for (let i = 0; i < this.items.length; i++) {
      this.born[i] = -1;
      const p = this.items[i]!;
      p.x = p.y = PARK;
      p.alpha = 0;
    }
    this.live = 0;
  }
}

/** Bird from above, pointing +x: a slim body and two swept wings along ±y. White, tinted per bird. */
function birdTexture(): Texture {
  const c = document.createElement("canvas");
  c.width = 22;
  c.height = 26;
  const g = c.getContext("2d")!;
  g.fillStyle = "#ffffff";
  g.beginPath();
  g.ellipse(11, 13, 7, 2.6, 0, 0, Math.PI * 2);
  g.fill();
  for (const side of [-1, 1]) {
    g.beginPath();
    g.moveTo(13, 13);
    g.quadraticCurveTo(12, 13 + side * 7, 6, 13 + side * 12);
    g.quadraticCurveTo(9, 13 + side * 6, 7, 13);
    g.closePath();
    g.fill();
  }
  return new Texture({ source: new ImageSource({ resource: c, scaleMode: "linear" }) });
}

class WildlifeSystem implements GameSystem {
  readonly id = "wildlife";
  private tex: Texture | null = null;
  private pc: ParticleContainer | null = null;
  private flocks: FlockField<Particle> | null = null;
  private planner: FlushPlanner | null = null;
  private map: MapData | null = null;
  private readonly touch = shouldUseTouch();
  private readonly view: FxView = { left: 0, top: 0, w: 1, h: 1 };
  private nextRunAt = 0;
  private runFlushAt = 0;
  private runX = Number.NaN;
  private runY = Number.NaN;

  init(ctx: GameContext): void {
    const tex = birdTexture();
    this.tex = tex;
    const birds: Particle[] = [];
    for (let i = 0; i < FLOCK.MAX_BIRDS; i++) {
      birds.push(new Particle({ texture: tex, anchorX: 0.5, anchorY: 0.5, tint: FLOCK.TINTS[i % FLOCK.TINTS.length]! }));
    }
    const pc = new ParticleContainer({ texture: tex, dynamicProperties: { position: true, rotation: true, vertex: true, color: true, uvs: false } });
    pc.addParticle(...birds);
    // ParticleContainers have no bounds: never let a culler drop them.
    pc.cullable = false;
    pc.eventMode = "none";
    pc.label = "fx-wildlife";
    pc.visible = false;
    this.pc = pc;
    this.flocks = new FlockField(birds);
    ctx.layers.worldTop.addChild(pc);
  }

  private sync(ctx: GameContext): FlushPlanner | null {
    const map = ctx.map();
    if (!map) return null;
    if (map !== this.map) {
      this.map = map;
      this.planner = new FlushPlanner(treeSpotsOf(map), map.width, map.height);
      this.flocks?.clear();
    }
    return this.planner;
  }

  onEvents(ev: EventsMsg, ctx: GameContext): void {
    // The death replay shows the past: live shots must not flush its trees.
    if (!this.flocks || (!ev.shots && !ev.booms) || ctx.view?.() === "replay") return;
    const planner = this.sync(ctx);
    if (!planner) return;
    const now = performance.now();
    this.readView(ctx);
    if (ev.shots) {
      for (const s of ev.shots) {
        // Only shooters we see (s set); the crossbow is too quiet to scare anything.
        if (!s || !s.s || s.w === "crossbow") continue;
        this.disturb(planner, s.cx, s.cy, FLUSH.SHOT_R, FLUSH.SHOT_P, now, ctx);
      }
    }
    if (ev.booms) for (const b of ev.booms) if (b) this.disturb(planner, b.x, b.y, FLUSH.BOOM_R, FLUSH.BOOM_P, now, ctx);
  }

  frame(dtMs: number, ctx: GameContext): void {
    const flocks = this.flocks;
    const pc = this.pc;
    if (!flocks || !pc) return;
    const now = performance.now();
    if (now >= this.nextRunAt) {
      this.nextRunAt = now + FLUSH.RUN_CHECK_MS;
      this.ownRun(ctx, now);
    }
    flocks.step(dtMs, now);
    pc.visible = flocks.live > 0;
  }

  /** Running (not sneaking) past a tree may flush it. */
  private ownRun(ctx: GameContext, now: number): void {
    const me = ctx.me();
    const self = ctx.self();
    const p = ctx.selfPos();
    const moved = Number.isFinite(this.runX) ? Math.hypot(p.x - this.runX, p.y - this.runY) : 0;
    this.runX = p.x;
    this.runY = p.y;
    if (!me || !me.alive || !self || self.walking || (ctx.view?.() ?? "live") !== "live") return;
    if (moved < FLUSH.RUN_MIN_PX || moved > 600 || now < this.runFlushAt) return; // standing / sneaking, a teleport, or just flushed one
    const planner = this.sync(ctx);
    if (!planner) return;
    this.readView(ctx);
    if (this.disturb(planner, p.x, p.y, FLUSH.RUN_R, FLUSH.RUN_P, now, ctx)) this.runFlushAt = now + FLUSH.RUN_GAP_MS;
  }

  /** True when a tree flushed. */
  private disturb(planner: FlushPlanner, x: number, y: number, reach: number, chance: number, now: number, ctx: GameContext): boolean {
    const i = planner.disturb(x, y, reach, chance, now, Math.random(), this.view);
    if (i < 0) return false;
    const t = planner.trees[i]!;
    const dx = t.x - x;
    const dy = t.y - y;
    const dir = dx * dx + dy * dy > 1 ? Math.atan2(dy, dx) : Math.random() * Math.PI * 2;
    const size = this.touch ? FLOCK.TOUCH_BIRDS : FLOCK.BIRDS;
    this.flocks!.spawn(t.x, t.y, t.r, dir, size[0] + Math.floor(Math.random() * (size[1] - size[0] + 1)), now);
    this.pc!.visible = true;
    const me = ctx.selfPos();
    AudioEngine.get().playAt("wings", { dx: t.x - me.x, dy: t.y - me.y, range: FLUSH.SOUND_RANGE, facing: ctx.aim() });
    return true;
  }

  private readView(ctx: GameContext): void {
    const cam = ctx.camera();
    const z = cam.zoom > 0 ? cam.zoom : 1;
    const v = this.view;
    v.w = cam.width / z;
    v.h = cam.height / z;
    v.left = cam.x - v.w / 2;
    v.top = cam.y - v.h / 2;
  }

  dispose(): void {
    if (this.pc) {
      this.pc.removeFromParent();
      this.pc.destroy({ children: true, texture: false, textureSource: false });
      this.pc = null;
    }
    this.flocks = null;
    this.planner = null;
    this.map = null;
    if (this.tex) {
      this.tex.destroy(true);
      this.tex = null;
    }
  }
}

/** GameSystem factory for the renderer registry (systems-registry.ts). */
export function createWildlifeSystem(): GameSystem {
  return new WildlifeSystem();
}
