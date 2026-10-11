/**
 * Damage direction at the screen edge: every hit on the local player puts a red wedge on the edge
 * of the screen where the line from the player toward the source leaves it, so a shot from out of
 * view, from the dark or from a bush still says where to turn. It complements the close red arc
 * around the player (entities.ts DamageArcSystem): that one is read while looking at the player,
 * this one from the corner of the eye on a phone, where the thumbs and the HUD sit near the player.
 *
 * The direction is the server's (HitMsg.fa, the target's copy only, quantised to 2π/64, sent even
 * when the shooter is hidden). A shooter the client draws right now (HitMsg.s is only set then) is
 * tracked where it is drawn for the wedge's life; a hidden one keeps the coarse angle and never
 * reveals more. Hits from about the same direction refresh one wedge (an SMG burst is one wedge,
 * not twelve). A hit fully absorbed by armor counts too: it still comes from somewhere.
 *
 * The wedges stay inside the safe area and, on touch, between the HUD's top row and its bottom bar
 * (touch-controls.ts hudReservedRects), and slide along the edge out of the minimap and the DOM panels
 * over the canvas (hud-panels.ts), as the edge arrows do (party.ts slideAlongEdge). Only the live
 * view: the death replay and a watched party mate get none. One shared GraphicsContext, pooled
 * Graphics, allocation-free frames.
 */

import { Container, Graphics, GraphicsContext } from "pixi.js";
import type { EventsMsg } from "@extract/shared";
import { rayToRect } from "./crosshair";
import { hudPanelRects, hudPanelsVersion } from "./hud-panels";
import { arrowObstacles, slideAlongEdge, type ScreenRect } from "./party";
import { NO_INSETS, safeInsets, type SafeInsets } from "./safe-area";
import { hudReservedRects } from "./touch-controls";
import { shouldUseTouch } from "./touch-mode";
import type { GameContext, GameSystem } from "./systems";

export const DAMAGE_EDGE = {
  /** Life of a wedge (ms): at full strength until FADE_FROM of it, then fading out. */
  LIFE_MS: 1000,
  FADE_FROM: 0.35,
  /** Hits within this many degrees of a live wedge refresh it instead of adding another. */
  MERGE_DEG: 20,
  MAX: 6,
  /** Kept this far (px) inside the screen edges (plus the safe area). */
  INSET_PX: 16,
  /** Touch: the top edge runs below the HUD's top row of chips (px from the top). */
  TOUCH_TOP_PX: 58,
  /** The band is an arc of this radius (px), bent around the player, ± SPAN_DEG wide. */
  ARC_R: 240,
  SPAN_DEG: 15,
  COLOR: 0xff2d2d,
  /** A shooter the client draws is followed while its lastSeen is this fresh (ms). */
  SEEN_MS: 250,
} as const;

/** Margins (px) of the rect the wedges sit on. */
export interface EdgeRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** Wedge alpha `ageMs` after the (last) hit: full, then a linear fade; heavier hits are stronger. */
export function damageEdgeAlpha(ageMs: number, damage: number): number {
  if (!(ageMs >= 0) || ageMs >= DAMAGE_EDGE.LIFE_MS) return 0;
  const peak = Math.min(1, 0.7 + Math.max(0, damage) / 60);
  const from = DAMAGE_EDGE.LIFE_MS * DAMAGE_EDGE.FADE_FROM;
  return ageMs <= from ? peak : peak * (1 - (ageMs - from) / (DAMAGE_EDGE.LIFE_MS - from));
}

/**
 * The rect (screen px) the wedges sit on for a w × h screen: INSET_PX inside the safe area; on
 * touch below the top chips and above the bottom bar.
 */
export function damageEdgeRect(w: number, h: number, touch: boolean, safe: SafeInsets = NO_INSETS): EdgeRect {
  const i = DAMAGE_EDGE.INSET_PX;
  let top = safe.top + i;
  let bottom = safe.bottom + i;
  if (touch) {
    // hudReservedRects lays out the safe-area width (the HUD lives inside it).
    const bar = hudReservedRects(Math.max(0, w - safe.left - safe.right), h).find((r) => r.id === "bar");
    top = Math.max(top, DAMAGE_EDGE.TOUCH_TOP_PX);
    if (bar) bottom = Math.max(bottom, h - bar.y + i);
  }
  const x0 = safe.left + i;
  const x1 = Math.max(x0 + 1, w - safe.right - i);
  const y0 = Math.min(top, h / 2 - 1);
  const y1 = Math.max(y0 + 1, h - bottom);
  return { x0, y0, x1, y1 };
}

/**
 * Where the wedge for a hit from `angle` sits: the point where the ray from the player's screen
 * position (sx, sy), pulled into the rect first, leaves the rect, slid along that edge out of every
 * `avoid` rect (the minimap, the HUD panels) it lands in.
 */
export function damageEdgePoint(
  r: EdgeRect,
  sx: number,
  sy: number,
  angle: number,
  out: { x: number; y: number },
  avoid: readonly ScreenRect[] = [],
): { x: number; y: number } {
  const x = Math.max(r.x0, Math.min(r.x1, Number.isFinite(sx) ? sx : (r.x0 + r.x1) / 2));
  const y = Math.max(r.y0, Math.min(r.y1, Number.isFinite(sy) ? sy : (r.y0 + r.y1) / 2));
  const d = rayToRect(x, y, angle, r.x0, r.y0, r.x1, r.y1);
  out.x = x + Math.cos(angle) * d;
  out.y = y + Math.sin(angle) * d;
  return avoid.length > 0 ? slideAlongEdge(out, r.x0, r.y0, r.x1, r.y1, avoid) : out;
}

/** What the wedges keep out of on a w × h screen: the minimap (party.ts arrowObstacles' first rect) and the HUD panels. */
export function damageEdgeAvoid(w: number, h: number, touch: boolean, safe: SafeInsets = NO_INSETS, panels: readonly ScreenRect[] = []): ScreenRect[] {
  return [arrowObstacles(w, h, touch, safe)[0]!, ...panels];
}

/** Shortest angular distance |a − b| in radians. */
function angleGap(a: number, b: number): number {
  const d = Math.abs(a - b) % (Math.PI * 2);
  return d > Math.PI ? Math.PI * 2 - d : d;
}

interface Wedge {
  g: Graphics;
  angle: number;
  born: number;
  dmg: number;
  /** Players-map id of a shooter the client saw when hit ("" = hidden: the angle stays). */
  shooter: string;
}

export class DamageEdgeSystem implements GameSystem {
  readonly id = "damage-edge";
  private root: Container | null = null;
  private shape: GraphicsContext | null = null;
  private wedges: Wedge[] = [];
  private pool: Graphics[] = [];
  private readonly touch = shouldUseTouch();
  private rectFor: { w: number; h: number; safe: SafeInsets | null; panels: number; rect: EdgeRect; avoid: ScreenRect[] } = {
    w: -1,
    h: -1,
    safe: null,
    panels: -1,
    rect: { x0: 0, y0: 0, x1: 1, y1: 1 },
    avoid: [],
  };
  private readonly at = { x: 0, y: 0 };

  init(c: GameContext) {
    this.root = new Container();
    this.root.label = "damage-edge";
    this.root.eventMode = "none";
    this.root.interactiveChildren = false;
    c.layers.screen.addChild(this.root);
    const R = DAMAGE_EDGE.ARC_R;
    const h = (DAMAGE_EDGE.SPAN_DEG * Math.PI) / 180;
    const col = DAMAGE_EDGE.COLOR;
    // Pointing along +x with the band through (0, 0): an arc around a centre R px inward (toward
    // the player), a soft glow under a bright core, and a dark-rimmed arrowhead just inside it.
    this.shape = new GraphicsContext()
      .arc(-R, 0, R, -h, h)
      .stroke({ width: 26, color: col, alpha: 0.16, cap: "round" })
      .arc(-R, 0, R, -h * 0.9, h * 0.9)
      .stroke({ width: 13, color: col, alpha: 0.38, cap: "round" })
      .arc(-R, 0, R, -h * 0.75, h * 0.75)
      .stroke({ width: 5, color: 0xff6a5a, alpha: 0.95, cap: "round" })
      .poly([-30, -11, -13, 0, -30, 11, -25, 0])
      .fill({ color: col, alpha: 0.95 })
      .stroke({ width: 2, color: 0x2a0000, alpha: 0.7, join: "round" });
  }

  onEvents(ev: EventsMsg, c: GameContext) {
    if (!ev.hits || !this.root || !this.shape) return;
    const me = c.room.sessionId;
    const now = performance.now();
    for (const h of ev.hits) {
      if (h.t !== me || typeof h.fa !== "number" || !(h.d > 0 || h.ar)) continue;
      const shooter = h.s && h.s !== me ? h.s : "";
      const angle = this.shooterAngle(shooter, c, now) ?? h.fa;
      this.add(angle, h.d, shooter, now);
    }
  }

  /** A hit from `angle`: refreshes a live wedge within MERGE_DEG, else a new one (oldest dropped past MAX). */
  add(angle: number, dmg: number, shooter: string, now: number): void {
    if (!this.root || !this.shape) return;
    const merge = (DAMAGE_EDGE.MERGE_DEG * Math.PI) / 180;
    for (const w of this.wedges) {
      if (now - w.born >= DAMAGE_EDGE.LIFE_MS || angleGap(w.angle, angle) > merge) continue;
      w.angle = angle;
      w.born = now;
      w.dmg = Math.max(w.dmg, dmg);
      w.shooter = shooter;
      return;
    }
    const g = this.pool.pop() ?? new Graphics(this.shape);
    if (!g.parent) this.root.addChild(g);
    g.visible = false;
    this.wedges.push({ g, angle, born: now, dmg, shooter });
    if (this.wedges.length > DAMAGE_EDGE.MAX) this.release(this.wedges.shift()!);
  }

  /** Live wedges (tests, debugging). */
  get count(): number {
    return this.wedges.length;
  }

  frame(_dt: number, c: GameContext) {
    const root = this.root;
    if (!root || this.wedges.length === 0) return;
    // The death replay and a watched mate show someone else's moment: no wedges for our hits.
    root.visible = (c.view?.() ?? "live") === "live";
    const now = performance.now();
    const cam = c.camera();
    const safe = safeInsets();
    const rf = this.rectFor;
    const panels = hudPanelsVersion();
    if (rf.w !== cam.width || rf.h !== cam.height || rf.safe !== safe || rf.panels !== panels) {
      this.rectFor = {
        w: cam.width,
        h: cam.height,
        safe,
        panels,
        rect: damageEdgeRect(cam.width, cam.height, this.touch, safe),
        avoid: damageEdgeAvoid(cam.width, cam.height, this.touch, safe, hudPanelRects()),
      };
    }
    const self = c.selfPos();
    const s = c.toScreen(self.x, self.y);
    let n = 0;
    for (const w of this.wedges) {
      const alpha = damageEdgeAlpha(now - w.born, w.dmg);
      if (alpha <= 0) {
        this.release(w);
        continue;
      }
      if (w.shooter) w.angle = this.shooterAngle(w.shooter, c, now) ?? w.angle;
      const p = damageEdgePoint(this.rectFor.rect, s.x, s.y, w.angle, this.at, this.rectFor.avoid);
      w.g.visible = true;
      w.g.alpha = alpha;
      w.g.position.set(p.x, p.y);
      w.g.rotation = w.angle;
      // Heavier hits draw a slightly longer band.
      w.g.scale.set(1, Math.min(1.35, 1 + w.dmg / 90));
      this.wedges[n++] = w;
    }
    this.wedges.length = n;
  }

  /** Direction to a shooter the client draws right now (lastSeen fresh), else null. */
  private shooterAngle(id: string, c: GameContext, now: number): number | null {
    if (!id) return null;
    const seen = c.lastSeen(id);
    if (!seen || now - seen.at > DAMAGE_EDGE.SEEN_MS) return null;
    const p = c.selfPos();
    const dx = seen.x - p.x;
    const dy = seen.y - p.y;
    return dx * dx + dy * dy > 1 ? Math.atan2(dy, dx) : null;
  }

  private release(w: Wedge) {
    w.g.visible = false;
    this.pool.push(w.g);
  }

  dispose() {
    this.root?.destroy({ children: true });
    this.root = null;
    this.shape?.destroy();
    this.shape = null;
    this.wedges = [];
    this.pool = [];
  }
}

export function createDamageEdgeSystem(): GameSystem {
  return new DamageEdgeSystem();
}
