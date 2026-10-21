/**
 * WORLD v6 map events on the client (GameSystem; server: game-server sim/world-events.ts, rules:
 * @extract/shared world-events.ts):
 * - supply drop: the announced zone circle on the ground, a landing dust burst, the flare and a
 *   smoke column over the crate while the flare burns (the crate itself is a Corpse "sd<n>" drawn by
 *   entities.ts CorpseView);
 * - hot zone: the POI outline on the ground while announced / active;
 * - toasts for every transition and a status list under the minimap with countdowns;
 * - feeds worldEventsView (world-events-marks.ts) for the minimap / full map markers, including
 *   the per-listener fight signals (EventsMsg.fight) and the full-map heat (BattleState.heat).
 * Reads BattleState.wev / .heat and EventsMsg.fight only: every position drawn here is a public
 * world fact or a quantized server signal — and, WP-10, the contested pump's holders the server chose to show this
 * client (EventsMsg.spot, OIL.SPOTLIGHT: rings drawn above the fog), the crash scanner's Signal (a personal notice),
 * the terminals only within RES_MECH.CRASH.SHOW_PX (the scanner finds them) and the crash's smoke column (above the
 * fog, at the screen edge when the crash is off-screen: seen from the whole tile, HW §9.6).
 */

import { Assets, Container, Graphics, Sprite, Text, Texture } from "pixi.js";
import {
  HOT,
  KOTH_CTL,
  OIL,
  RES_EVENTS,
  RES_MECH,
  RES_WEV_KEY,
  SITE_KINDS,
  WEV_KIND,
  WEV_STATE,
  decodeEventAux,
  decodeFight,
  eventObjectHint,
  eventPillLabel,
  getCollisionIndex,
  quotaReachedLabel,
  resEventOfWevKind,
  resFullLabel,
  resourceOfDef,
  setSiteKind,
  resActiveToastLabel,
  unitsToastLabel,
  eventOfResource,
  type EventsMsg,
  type MapData,
  type EventAux,
  type ResEventKind,
  type SiteKind,
  type WorldEvent,
} from "@extract/shared";
import { drawWallSet } from "./ground-chunks";
import { eventPills, eventPillsOf } from "./event-pills";
import { mountYardSprites, yardScene } from "./yard-art";
import { AudioEngine } from "./audio/engine";
import { EXTRACT_PILL_BOTTOM_TOUCH, MINIMAP_MARGIN, minimapSize } from "./hud-layout";
import { safeInsets } from "./safe-area";
import { shouldUseTouch } from "./touch-mode";
import type { GameContext, GameSystem } from "./systems";
import {
  DROP_COLOR,
  FIGHT_MARK_MS,
  HOT_COLOR,
  SPOT_COLOR,
  mmss,
  resetWorldEventsView,
  setHeat,
  spotMarks,
  worldEventsView,
  type WevDropView,
  type WevHotView,
} from "./world-events-marks";
import { COMPACT_SCALE, bottomLaneBottom, bottomLaneBusy, compactScreen } from "./notice-lanes";
import { clearDrawn } from "./gfx-clear";

const FONT = "ui-rounded, 'Trebuchet MS', system-ui, sans-serif";

/** Event toast timing (ms); HOLD_COMPACT on a short phone (notice-lanes.ts). */
const TOAST = { IN: 220, HOLD: 3600, HOLD_COMPACT: 2600, OUT: 600 } as const;
/** Toasts waiting their turn: the newest this many. */
const TOAST_QUEUE_MAX = 4;

export interface ToastMsg {
  title: string;
  sub: string;
  color: number;
}

/** The toast for a world event reaching `state` (null = nothing to say). Pure (tests). */
export function wevToast(kind: number, state: number, zone: string, at: number, until: number, clock: number, wasActive = false): ToastMsg | null {
  const where = zone || "the map";
  if (kind === WEV_KIND.DROP) {
    if (state === WEV_STATE.ANNOUNCED) return { title: "SUPPLY DROP INBOUND", sub: `${where} · lands in ${mmss(at - clock)}`, color: DROP_COLOR };
    if (state === WEV_STATE.ACTIVE) return { title: "SUPPLY DROP LANDED", sub: `${where} · follow the smoke`, color: DROP_COLOR };
    return null;
  }
  if (kind === WEV_KIND.HOT) {
    if (state === WEV_STATE.ANNOUNCED) return { title: "HOT ZONE SOON", sub: `${where} · in ${mmss(at - clock)} · loot refill · ×${HOT.XP_MULT} container XP`, color: HOT_COLOR };
    if (state === WEV_STATE.ACTIVE) return { title: "HOT ZONE ACTIVE", sub: `${where} · containers refilled · ×${HOT.XP_MULT} XP · ${mmss(until - clock)}`, color: HOT_COLOR };
    if (state === WEV_STATE.DONE && wasActive) return { title: "HOT ZONE OVER", sub: where, color: 0xc9ced6 };
  }
  // WP-10 (HW §9.5): a resource event of the tile — announced (the countdown), running, over.
  const res = resEventOfWevKind(kind);
  if (res) {
    const name = RES_EVENTS.KINDS[res].name.toUpperCase();
    if (state === WEV_STATE.ANNOUNCED) return { title: name, sub: eventPillLabel(res, at - clock), color: RES_COLOR };
    if (state === WEV_STATE.ACTIVE) return { title: name, sub: resActiveToastLabel(res, zone), color: RES_COLOR };
    if (state === WEV_STATE.DONE && wasActive) return { title: name, sub: "Over", color: 0xc9ced6 };
  }
  return null;
}

/** Resource events' colour (pills, rings, toasts). */
export const RES_COLOR = 0xf2b84b;

/** The toast of a personal resource notice (EventsMsg.res); null = nothing to say. Pure (tests). */
export function resToast(msg: NonNullable<EventsMsg["res"]>[number]): ToastMsg | null {
  switch (msg.t) {
    case "res": {
      const r = resourceOfDef(msg.def);
      return r ? { title: unitsToastLabel(eventOfResource(r), msg.qty), sub: "", color: RES_COLOR } : null;
    }
    case "res_full":
      return { title: resFullLabel(msg.kind, msg.why), sub: "", color: 0xff8a6a };
    case "res_quota":
      return { title: quotaReachedLabel(msg.kind, msg.tag), sub: "", color: 0xff8a6a };
    default:
      return null;
  }
}

/** Status line of one event under the minimap (null = not listed). Pure (tests). */
export function wevStatusLine(kind: number, state: number, zoneName: string, at: number, until: number, clock: number): string | null {
  if (state === WEV_STATE.DONE) return null;
  const zone = zoneName || "open ground";
  if (kind === WEV_KIND.DROP) return state === WEV_STATE.ANNOUNCED ? `Supply drop · ${zone} · ${mmss(at - clock)}` : `Supply drop · ${zone} · landed`;
  if (kind === WEV_KIND.HOT) return state === WEV_STATE.ANNOUNCED ? `Hot zone · ${zone} · in ${mmss(at - clock)}` : `Hot zone · ${zone} · ${mmss(until - clock)}`;
  return null;
}

/**
 * The Satellite Crash's smoke column (HW §9.6 «дым виден со всего тайла»): puffs a column keeps, its rise, and where the
 * edge column may stand — inside the screen, clear of the HUD's top row (wipe, XP, the extract chip) and its bottom bar.
 */
export const CRASH_SMOKE = { PUFFS: 11, RISE_PX: 230, PERIOD_MS: 3_600, PUFF_R: 20, EDGE: { TOP: 110, BOTTOM: 150, SIDE: 48 } } as const;

/**
 * One frame of the crash column in screen px around its foot (pure, for the tests): PUFFS puffs, each rising RISE_PX
 * over PERIOD_MS with a phase of its own, growing and fading as it climbs, drifting a little with the wind.
 */
export function crashSmokePuffs(nowMs: number, scale = 1): Array<{ dx: number; dy: number; r: number; a: number }> {
  const c = CRASH_SMOKE;
  const out: Array<{ dx: number; dy: number; r: number; a: number }> = [];
  for (let i = 0; i < c.PUFFS; i++) {
    const u = (((nowMs / c.PERIOD_MS + i / c.PUFFS) % 1) + 1) % 1;
    out.push({
      dx: (Math.sin(i * 2.4 + u * 3) * 7 + u * 26) * scale,
      dy: -u * c.RISE_PX * scale,
      r: (c.PUFF_R + u * 22) * scale,
      a: (u < 0.15 ? u / 0.15 : 1 - (u - 0.15) / 0.85) * 0.75,
    });
  }
  return out;
}

/**
 * Where the column stands on the screen: at its point when that is inside the screen (margin kept for the plume), else
 * at the screen edge toward it (`edge`, with the direction `angle` for the pip) — so it is seen from the whole tile.
 */
export function crashSmokeAnchor(
  p: { x: number; y: number },
  w: number,
  h: number,
  m: { TOP: number; BOTTOM: number; SIDE: number } = CRASH_SMOKE.EDGE,
): { x: number; y: number; edge: boolean; angle: number } {
  const inside = p.x >= 0 && p.y >= 0 && p.x <= w && p.y <= h;
  const cx = w / 2;
  const cy = h / 2;
  const angle = Math.atan2(p.y - cy, p.x - cx);
  if (inside) return { x: p.x, y: p.y, edge: false, angle };
  // Along the ray from the screen's centre, to the first side of the inner box (the HUD's rows kept clear).
  const dx = p.x - cx;
  const dy = p.y - cy;
  const left = Math.min(cx, m.SIDE);
  const top = Math.min(cy, m.TOP);
  const bottom = Math.min(cy, m.BOTTOM);
  const kx = dx === 0 ? Infinity : (cx - left) / Math.abs(dx);
  const ky = dy === 0 ? Infinity : (dy < 0 ? cy - top : cy - bottom) / Math.abs(dy);
  const k = Math.min(kx, ky);
  return { x: cx + dx * k, y: cy + dy * k, edge: true, angle };
}

/**
 * The event yard of a hex tile (WP-10, HW §6.6): when BattleState.siteKind switches a building set on, its solids join
 * the client's collision index (setSiteKind: the prediction meets the walls the server's match has), its solids are
 * drawn (cartoon walls, silo discs) and the kind's art (yard-art.ts yardScene: its ground and decals under them, the oil
 * pumpjack over them) is mounted by mountYardSprites, as the bench /dev/yard-art draws it (yard-layer-guard.test.ts).
 */
class YardLayer {
  readonly root = new Container();
  private readonly ground = new Container();
  private readonly solids = new Graphics();
  private readonly props = new Container();
  private kind = -1;
  private map: MapData | null = null;
  private disposed = false;

  constructor() {
    this.root.addChild(this.ground, this.solids, this.props);
    this.root.eventMode = "none";
  }

  update(map: MapData, kind: number): void {
    if (this.map === map && this.kind === kind) return;
    this.map = map;
    this.kind = kind;
    this.solids.clear();
    for (const c of [...this.ground.children, ...this.props.children]) c.destroy();
    const site = map.site;
    if (!site) return;
    setSiteKind(getCollisionIndex(map), map, Math.max(0, kind));
    if (kind <= 0) return;
    const set = site.sets[kind];
    if (!set) return;
    drawWallSet(this.solids, set.rects, 0x6b5a44, 0xb9a37f);
    for (const c of set.circles) {
      this.solids.circle(c.x + 5, c.y + 7, c.r).fill({ color: 0x000000, alpha: 0.25 });
      this.solids.circle(c.x, c.y, c.r + 4).fill({ color: 0x1b1712 });
      this.solids.circle(c.x, c.y, c.r).fill({ color: 0x8a8378 });
      this.solids.circle(c.x - c.r * 0.25, c.y - c.r * 0.25, c.r * 0.45).fill({ color: 0xb8b0a2, alpha: 0.7 });
    }
    // The ground, the props and the decals (yard-art.ts yardScene), each sprite in its layer now in the list's order
    // (draw order = list order, whichever texture arrives first), textured and placed (centred, turned) once it loads.
    void mountYardSprites(
      yardScene(site, (SITE_KINDS[kind] ?? "idle") as SiteKind),
      { ground: this.ground, prop: this.props },
      () => new Sprite(Texture.EMPTY),
      (src) => Assets.load<Texture>(src),
      () => !this.disposed && this.kind === kind && this.map === map,
    );
  }

  dispose(): void {
    this.disposed = true;
    this.root.destroy({ children: true });
  }
}

/** Toast top (screen px): under the zone toast. */
export function eventToastY(screenH: number): number {
  return screenH < 480 ? 176 : Math.round(screenH * 0.27);
}

interface Puff {
  s: Sprite;
  born: number;
  life: number;
  vx: number;
  vy: number;
  x: number;
  y: number;
}

/** A queued title + subtitle toast (also used by the objectives system). */
export class EventToast {
  readonly root = new Container();
  private readonly bar = new Graphics();
  private readonly title: Text;
  private readonly sub: Text;
  private shownAt = -Infinity;
  private readonly queue: ToastMsg[] = [];
  /** Short phone (notice-lanes.ts): smaller, lighter, shorter, in the bottom lane. */
  private compact = false;

  /** `slot`: compact bottom-lane row from the bottom (0 = event toasts, 1 = objective toasts above them). */
  constructor(private readonly slot = 0) {
    this.title = new Text({ text: "", style: { fontFamily: FONT, fontSize: 24, fontWeight: "900", fill: 0xffffff, stroke: { color: 0x101010, width: 5 }, letterSpacing: 2 } });
    this.sub = new Text({ text: "", style: { fontFamily: FONT, fontSize: 14, fontWeight: "800", fill: 0xffffff, stroke: { color: 0x101010, width: 4 }, letterSpacing: 1 } });
    this.title.anchor.set(0.5, 0);
    this.sub.anchor.set(0.5, 0);
    this.sub.y = 32;
    this.root.addChild(this.bar, this.title, this.sub);
    this.root.visible = false;
    this.root.eventMode = "none";
  }

  push(m: ToastMsg) {
    this.queue.push(m);
    // A backgrounded tab queues without showing: on return only the newest few play, not a backlog.
    if (this.queue.length > TOAST_QUEUE_MAX) this.queue.splice(0, this.queue.length - TOAST_QUEUE_MAX);
  }

  private show(m: ToastMsg, now: number) {
    this.title.text = m.title;
    this.title.style.fill = m.color;
    this.sub.text = m.sub;
    const w = Math.max(this.title.width, this.sub.width) + 44;
    this.bar.clear();
    this.bar.roundRect(-w / 2, -8, w, 66, 12).fill({ color: 0x120c06, alpha: this.compact ? 0.45 : 0.7 });
    this.bar.rect(-w / 2 + 14, 58, w - 28, 3).fill({ color: m.color, alpha: 0.95 });
    this.shownAt = now;
  }

  private screenH = 0;

  layout(w: number, h: number) {
    this.compact = compactScreen(h);
    this.screenH = h;
    if (this.compact) {
      this.root.scale.set(COMPACT_SCALE);
      this.root.position.set(w / 2, this.laneY());
    } else {
      this.root.scale.set(1);
      this.root.position.set(w / 2, eventToastY(h));
    }
  }

  /** Compact: the bottom lane (the bar's lower edge at local y 58), the objective row 44 px above. */
  private laneY(): number {
    return Math.round(bottomLaneBottom(this.screenH) - 58 * COMPACT_SCALE - this.slot * 44);
  }

  frame(now: number) {
    const hold = this.compact ? TOAST.HOLD_COMPACT : TOAST.HOLD;
    const t = now - this.shownAt;
    const total = TOAST.IN + hold + TOAST.OUT;
    // Compact: the drop-in card holds the bottom lane; queued toasts wait for it.
    if (t >= total && this.queue.length > 0 && !(this.compact && bottomLaneBusy(now))) this.show(this.queue.shift()!, now);
    // The bottom bar may report (or move) after the resize.
    if (this.compact) this.root.y = this.laneY();
    const u = now - this.shownAt;
    const a = u < 0 ? 0 : u < TOAST.IN ? u / TOAST.IN : u < TOAST.IN + hold ? 1 : u < total ? 1 - (u - TOAST.IN - hold) / TOAST.OUT : 0;
    this.root.visible = a > 0;
    this.root.alpha = a;
  }
}

class WorldEventsSystem implements GameSystem {
  readonly id = "world-events";
  private built = false;
  private mapRef: MapData | null = null;
  private readonly ground = new Graphics();
  private readonly top = new Container();
  private readonly flare = new Graphics();
  private readonly puffLayer = new Container();
  private readonly toast = new EventToast();
  private readonly yard = new YardLayer();
  private readonly resRings = new Graphics();
  /** OIL.SPOTLIGHT rings on the screen layer (above the fog). */
  private readonly spotRings = new Graphics();
  /** The Satellite Crash's smoke on the screen layer (above the fog; at the screen edge when the crash is off-screen). */
  private readonly crashSmoke = new Graphics();
  private resKind: ResEventKind | null = null;
  private resAnchors: Array<{ x: number; y: number }> = [];
  /** The resource event's aux string and its decoding (drawRes). */
  private auxStr = "";
  private aux: EventAux = {};
  /** The crash scanner's last Signal (EventsMsg.res `res_sig`), −1 out of range. */
  private signal = -1;
  private readonly status = new Container();
  private readonly statusLines: Text[] = [];
  private smoke: Texture | null = null;
  private readonly puffs: Puff[] = [];
  private readonly free: Sprite[] = [];
  private readonly lastPuff = new Map<string, number>();
  /** Last seen state per event key (transitions → toasts). */
  private readonly seen = new Map<string, number>();
  private readonly wasActive = new Set<string>();
  /** Landing bursts: key → performance.now() of the landing seen live. */
  private readonly bursts = new Map<string, number>();
  private eng: AudioEngine | null = null;
  private size = { w: 0, h: 0 };
  /** Touch mode, read once (drawStatus runs every frame). */
  private readonly touch = shouldUseTouch();
  private disposed = false;

  private ctxRef: GameContext | null = null;

  init(ctx: GameContext) {
    this.ctxRef = ctx;
    eventPills.reset();
    resetWorldEventsView();
    try {
      this.eng = AudioEngine.get();
    } catch {
      this.eng = null;
    }
    void Assets.load<Texture>("/sprites/smoke.png").then((t) => {
      if (!this.disposed) this.smoke = t;
    }).catch(() => undefined);
    this.top.addChild(this.flare, this.puffLayer);
    this.status.eventMode = "none";
    ctx.layers.ground.addChild(this.yard.root, this.resRings);
    ctx.layers.ground.addChild(this.ground);
    ctx.layers.worldTop.addChild(this.top);
    this.spotRings.eventMode = "none";
    this.crashSmoke.eventMode = "none";
    ctx.layers.screen.addChild(this.crashSmoke, this.spotRings, this.status, this.toast.root);
    const cam = ctx.camera();
    this.resize(cam.width, cam.height);
    this.built = true;
  }

  resize(w: number, h: number) {
    this.size = { w, h };
    this.toast.layout(w, h);
  }

  onEvents(ev: EventsMsg, ctx: GameContext) {
    // WP-10: personal resource notices (a grant, no room, the side's quota, the scanner's Signal).
    for (const r of ev.res ?? []) {
      if (r.t === "res_sig") {
        this.signal = r.s;
        continue;
      }
      const t = resToast(r);
      if (t) this.toast.push(t);
    }
    // WP-10 (OIL.SPOTLIGHT): the contested pump's holders through the fog, the latest set.
    const spot = spotMarks(ev.spot, performance.now() + OIL.SPOTLIGHT.MARK_MS, OIL.SPOTLIGHT.MAX_PTS);
    if (spot) worldEventsView.spot = spot;
    if (!ev.fight?.length) return;
    const now = performance.now();
    const at = ctx.selfPos();
    const v = worldEventsView;
    for (const f of decodeFight(ev.fight)) {
      v.fights = v.fights.filter((o) => o.a !== f.a || o.b !== f.b);
      v.fights.push({ a: f.a, b: f.b, until: now + FIGHT_MARK_MS, fromX: at.x, fromY: at.y });
    }
  }

  frame(dtMs: number, ctx: GameContext) {
    if (!this.built || this.disposed) return;
    const state = ctx.state();
    const map = ctx.map();
    if (!state || !map) return;
    if (map !== this.mapRef) {
      this.mapRef = map;
      this.seen.clear();
      this.wasActive.clear();
    }
    const now = performance.now();
    const clock = ctx.clockMs();
    const v = worldEventsView;
    v.clockMs = clock;
    setHeat(state.heat ?? "", map.width);
    const drops: WevDropView[] = [];
    const hots: WevHotView[] = [];
    const lines: string[] = [];
    // WP-10: the tile's yard set (collisions + art), its resource event (rings, pills, map marks).
    const siteKind = typeof state.siteKind === "number" ? state.siteKind : 0;
    if (map.site) this.yard.update(map, siteKind);
    const res = state.wev?.get(RES_WEV_KEY);
    const self = ctx.self();
    if (!res || resEventOfWevKind(res.kind) !== "crash" || res.state !== WEV_STATE.ACTIVE) this.signal = -1;
    eventPills.set(eventPillsOf(res, clock, self ? Number((self as unknown as { load?: number }).load ?? 0) : 0, this.signal));
    this.drawRes(res, map, now, ctx.selfPos());
    this.drawCrashSmoke(res, now, ctx);
    this.drawSpot(now, ctx);
    state.wev?.forEach((e: WorldEvent, key: string) => {
      this.transition(key, e, clock, now);
      if (e.kind === WEV_KIND.DROP) drops.push({ key, state: e.state, x: e.x, y: e.y, r: e.r, at: e.at, until: e.until, zone: e.zone });
      else if (e.kind === WEV_KIND.HOT) {
        const z = map.zones.find((q) => q.id === e.zoneId);
        hots.push({ key, state: e.state, rect: z?.rect ?? null, x: e.x, y: e.y, at: e.at, until: e.until, zone: e.zone });
      }
      if (key === RES_WEV_KEY) return;
      const line = wevStatusLine(e.kind, e.state, e.zone, e.at, e.until, clock);
      if (line) lines.push(line);
    });
    v.drops = drops;
    v.hots = hots;
    this.drawGround(drops, hots, now);
    this.drawFlares(drops, now, dtMs, ctx);
    this.drawStatus(lines);
    this.toast.frame(now);
  }

  private transition(key: string, e: WorldEvent, clock: number, now: number) {
    const prev = this.seen.get(key);
    if (prev === e.state) return;
    this.seen.set(key, e.state);
    if (e.state === WEV_STATE.ACTIVE) this.wasActive.add(key);
    // A drop that landed while we watched gets the dust burst (not one we joined into later).
    if (e.kind === WEV_KIND.DROP && e.state === WEV_STATE.ACTIVE && prev === WEV_STATE.ANNOUNCED) this.bursts.set(key, now);
    // A crate whose flare burnt out says nothing; neither does a drop seen for the first time as done.
    if (e.kind === WEV_KIND.DROP && e.state === WEV_STATE.DONE) return;
    const msg = wevToast(e.kind, e.state, e.zone, e.at, e.until, clock, prev === WEV_STATE.ACTIVE);
    if (!msg) return;
    this.toast.push(msg);
    this.eng?.play("boss_sting", { priority: 3, db: -10 });
  }

  /**
   * HW §9.6 «Падение в 7:00, дым виден со всего тайла»: while the Satellite Crash is ACTIVE a grey column rises over its
   * centre — drawn on the screen layer, so the fog never hides it, and at the screen edge toward it when the crash is
   * off-screen (a small column and a pip pointing at it). A handful of circles a frame: nothing on a phone's budget.
   */
  private drawCrashSmoke(e: WorldEvent | undefined, now: number, ctx: GameContext) {
    const g = this.crashSmoke;
    clearDrawn(g);
    if (!e || resEventOfWevKind(e.kind) !== "crash" || e.state !== WEV_STATE.ACTIVE) return;
    const cam = ctx.camera();
    const at = crashSmokeAnchor(ctx.toScreen(e.x, e.y), cam.width, cam.height);
    const scale = at.edge ? 0.55 : Math.max(0.7, Math.min(1.4, cam.zoom * 1.6));
    for (const p of crashSmokePuffs(now, scale)) {
      g.circle(at.x + p.dx + 3, at.y + p.dy + 4, p.r).fill({ color: 0x000000, alpha: p.a * 0.18 });
      g.circle(at.x + p.dx, at.y + p.dy, p.r).fill({ color: 0x8f949b, alpha: p.a * 0.6 });
      g.circle(at.x + p.dx - p.r * 0.3, at.y + p.dy - p.r * 0.3, p.r * 0.5).fill({ color: 0xd6dadf, alpha: p.a * 0.45 });
    }
    if (at.edge) {
      const a = at.angle;
      const tip = { x: at.x + Math.cos(a) * 18, y: at.y + Math.sin(a) * 18 };
      const l = { x: at.x + Math.cos(a + 2.5) * 9, y: at.y + Math.sin(a + 2.5) * 9 };
      const r = { x: at.x + Math.cos(a - 2.5) * 9, y: at.y + Math.sin(a - 2.5) * 9 };
      g.poly([tip.x, tip.y, l.x, l.y, r.x, r.y]).fill({ color: RES_COLOR, alpha: 0.95 }).stroke({ width: 1.5, color: 0x111111, alpha: 0.8 });
    }
  }

  /** OIL.SPOTLIGHT: a pulsing ring over each holder the server showed (screen space: the fog never hides it). */
  private drawSpot(now: number, ctx: GameContext) {
    const g = this.spotRings;
    clearDrawn(g);
    const marks = worldEventsView.spot.filter((m) => m.until > now);
    if (marks.length === 0) return;
    const cam = ctx.camera();
    const pulse = 0.5 + 0.5 * Math.sin(now / 160);
    for (const m of marks) {
      const p = ctx.toScreen(m.x, m.y);
      if (p.x < -40 || p.y < -40 || p.x > cam.width + 40 || p.y > cam.height + 40) continue;
      const fade = Math.min(1, (m.until - now) / 600);
      const r = (26 + 6 * pulse) * Math.max(0.6, cam.zoom);
      g.circle(p.x, p.y, r).stroke({ width: 4, color: 0x111111, alpha: 0.55 * fade }).circle(p.x, p.y, r).stroke({ width: 2.5, color: SPOT_COLOR, alpha: 0.95 * fade });
      g.circle(p.x, p.y, 4).fill({ color: SPOT_COLOR, alpha: 0.9 * fade });
    }
  }

  /** The resource event's rings on the ground: the pump zone, the valves (their holder's colour), the convoy truck. */
  private drawRes(e: WorldEvent | undefined, map: MapData, now: number, me: { x: number; y: number }) {
    const g = this.resRings;
    clearDrawn(g);
    const kind = e ? resEventOfWevKind(e.kind) : null;
    worldEventsView.res = null;
    if (!e || !kind || e.state === WEV_STATE.DONE) return;
    if (kind !== this.resKind) {
      this.resKind = kind;
      const set = map.site?.sets.find((s) => s.kind === RES_EVENTS.KINDS[kind].site);
      const k = kind === "water" ? "valve" : kind === "scrap" ? "wreck" : kind === "crash" ? "terminal" : kind === "vault" ? "drill" : "";
      this.resAnchors = k ? (set?.anchors ?? []).filter((a) => a.k === k).map((a) => ({ x: a.x, y: a.y })) : [];
    }
    const pulse = 0.5 + 0.5 * Math.sin(now / 300);
    // Decoded once per change of the string (this runs every frame; aux changes a few times a second at most).
    if (e.aux !== this.auxStr) {
      this.auxStr = e.aux;
      this.aux = decodeEventAux(e.aux);
    }
    const aux = this.aux;
    const active = e.state === WEV_STATE.ACTIVE;
    const warn = e.ctl === KOTH_CTL.CONTESTED || e.ctl === KOTH_CTL.GUARDED;
    const color = warn ? 0xff5a4a : RES_COLOR;
    if (kind === "oil") {
      g.circle(e.x, e.y, OIL.ZONE_R).fill({ color, alpha: active ? 0.06 + 0.04 * pulse : 0.04 });
      g.circle(e.x, e.y, OIL.ZONE_R).stroke({ width: 10, color, alpha: active ? 0.7 : 0.4 });
    } else if (kind === "water") {
      this.resAnchors.forEach((v, i) => {
        const owned = (aux.v?.[i] ?? "") !== "";
        g.circle(v.x, v.y, RES_MECH.WATER.VALVE_R).fill({ color: owned ? 0x6ec6ff : RES_COLOR, alpha: 0.08 }).stroke({ width: 8, color: owned ? 0x6ec6ff : RES_COLOR, alpha: 0.75 });
      });
    } else if (kind === "convoy") {
      if (!aux.s) g.circle(e.x, e.y, 220).stroke({ width: 8, color: RES_COLOR, alpha: 0.5 + 0.3 * pulse });
    } else if (kind === "vault") {
      // The vault door (the drill's spot): the drill itself is an event object the server draws as a body.
      const drilling = aux.d !== undefined;
      for (const p of this.resAnchors) g.circle(p.x, p.y, RES_MECH.OBJECT.REACH_PX).stroke({ width: 6, color: drilling ? 0xff5a4a : RES_COLOR, alpha: 0.5 + (drilling ? 0.3 * pulse : 0.2) });
    } else {
      this.resAnchors.forEach((p, i) => {
        const left = aux.o?.[i] ?? -1;
        if (left === 0 || !this.anchorShown(kind, p, me)) return;
        g.circle(p.x, p.y, RES_MECH.OBJECT.REACH_PX).stroke({ width: 6, color: left < 0 ? 0x8a8a8a : RES_COLOR, alpha: left < 0 ? 0.3 : 0.7 });
      });
    }
    const anchors = kind === "crash" ? this.resAnchors.filter((p) => this.anchorShown(kind, p, me)) : this.resAnchors;
    worldEventsView.res = { kind, state: e.state, x: e.x, y: e.y, r: kind === "oil" ? OIL.ZONE_R : 0, at: e.at, until: e.until, holder: e.holder, warn, anchors };
  }

  /** The Satellite Crash's terminals are found with the scanner (HW §9.6): drawn only within RES_MECH.CRASH.SHOW_PX. */
  private anchorShown(kind: ResEventKind, p: { x: number; y: number }, me: { x: number; y: number }): boolean {
    if (kind !== "crash") return true;
    const r = RES_MECH.CRASH.SHOW_PX;
    return (p.x - me.x) ** 2 + (p.y - me.y) ** 2 <= r * r;
  }

  /** F at an open event object (the server's Match.interact takes it first): the hint of the nearest one in reach. */
  interactHint(): string | null {
    const v = worldEventsView.res;
    if (!v || v.state !== WEV_STATE.ACTIVE || !this.ctxRef) return null;
    const hint = eventObjectHint(v.kind);
    if (!hint) return null;
    const me = this.ctxRef.selfPos();
    const r2 = RES_MECH.OBJECT.REACH_PX * RES_MECH.OBJECT.REACH_PX;
    return v.anchors.some((a) => (a.x - me.x) ** 2 + (a.y - me.y) ** 2 <= r2) ? hint : null;
  }

  private drawGround(drops: readonly WevDropView[], hots: readonly WevHotView[], now: number) {
    const g = this.ground;
    clearDrawn(g);
    const pulse = 0.5 + 0.5 * Math.sin(now / 260);
    for (const h of hots) {
      if (h.state === WEV_STATE.DONE || !h.rect) continue;
      const r = h.rect;
      const active = h.state === WEV_STATE.ACTIVE;
      g.roundRect(r.x, r.y, r.w, r.h, 24).stroke({ width: active ? 14 : 8, color: HOT_COLOR, alpha: active ? 0.35 + 0.25 * pulse : 0.3 });
    }
    for (const d of drops) {
      if (d.state !== WEV_STATE.ANNOUNCED) continue;
      g.circle(d.x, d.y, d.r).fill({ color: DROP_COLOR, alpha: 0.05 + 0.04 * pulse });
      // A dashed rim: 24 arcs.
      const n = 24;
      for (let i = 0; i < n; i += 1) {
        if (i % 2) continue;
        const a0 = (i / n) * Math.PI * 2 + now / 4000;
        const a1 = ((i + 1) / n) * Math.PI * 2 + now / 4000;
        g.moveTo(d.x + Math.cos(a0) * d.r, d.y + Math.sin(a0) * d.r).arc(d.x, d.y, d.r, a0, a1);
      }
      g.stroke({ width: 10, color: DROP_COLOR, alpha: 0.75 });
    }
    for (const [key, t0] of this.bursts) {
      const d = drops.find((q) => q.key === key);
      const u = (now - t0) / 700;
      if (!d || u >= 1) {
        this.bursts.delete(key);
        continue;
      }
      g.circle(d.x, d.y, 40 + 220 * u).stroke({ width: 10 * (1 - u), color: 0xd8c8a0, alpha: 0.8 * (1 - u) });
    }
  }

  /** Flare glow + smoke column over landed crates while the flare burns (only near the camera). */
  private drawFlares(drops: readonly WevDropView[], now: number, dtMs: number, ctx: GameContext) {
    const f = this.flare;
    clearDrawn(f);
    const cam = ctx.camera();
    const halfW = cam.width / (2 * cam.zoom) + 600;
    const halfH = cam.height / (2 * cam.zoom) + 900;
    const clock = worldEventsView.clockMs;
    for (const d of drops) {
      if (d.state !== WEV_STATE.ACTIVE || clock > d.until) continue;
      if (Math.abs(d.x - cam.x) > halfW || Math.abs(d.y - cam.y) > halfH) continue;
      const flick = 0.75 + 0.25 * Math.sin(now / 47) * Math.sin(now / 113);
      f.circle(d.x + 30, d.y - 26, 46 * flick).fill({ color: 0xff3020, alpha: 0.22 });
      f.circle(d.x + 30, d.y - 26, 16 * flick).fill({ color: 0xffd0a0, alpha: 0.9 });
      const last = this.lastPuff.get(d.key) ?? 0;
      if (this.smoke && now - last > 85 && this.puffs.length < 90) {
        this.lastPuff.set(d.key, now);
        const s = this.free.pop() ?? new Sprite(this.smoke);
        s.texture = this.smoke;
        s.anchor.set(0.5);
        this.puffLayer.addChild(s);
        this.puffs.push({ s, born: now, life: 4200 + Math.random() * 1400, vx: 10 + Math.random() * 16, vy: -(70 + Math.random() * 30), x: d.x + 30, y: d.y - 26 });
      }
    }
    const dt = Math.min(100, dtMs) / 1000;
    for (let i = this.puffs.length - 1; i >= 0; i--) {
      const p = this.puffs[i]!;
      const u = (now - p.born) / p.life;
      if (u >= 1) {
        p.s.removeFromParent();
        this.free.push(p.s);
        this.puffs.splice(i, 1);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.s.position.set(p.x, p.y);
      const size = 70 + 260 * u;
      p.s.width = p.s.height = size;
      p.s.rotation = u * 2;
      // Red-orange flare smoke at the base, grey higher up.
      p.s.tint = u < 0.18 ? 0xff7a5a : u < 0.4 ? 0xf0c8b8 : 0xeeeeee;
      p.s.alpha = (u < 0.1 ? u / 0.1 : 1 - (u - 0.1) / 0.9) * 0.42;
    }
  }

  private drawStatus(lines: readonly string[]) {
    const { w, h } = this.size;
    if (w === 0) return;
    // Touch and short screens: left of the minimap (under it sit the touch action buttons), below
    // the HUD v3 extract pill that holds the top edge there.
    const short = h < 480;
    const side = short || this.touch;
    // The canvas is full-bleed: the minimap and this text keep to the safe area (safe-area.ts).
    const ins = safeInsets();
    const sw = Math.max(0, w - ins.left - ins.right);
    const mini = minimapSize(sw, h);
    const top = side ? EXTRACT_PILL_BOTTOM_TOUCH + 6 : MINIMAP_MARGIN + mini + 8;
    const right = ins.left + (side ? sw - MINIMAP_MARGIN - mini - 8 : sw - MINIMAP_MARGIN);
    while (this.statusLines.length < lines.length) {
      const t = new Text({ text: "", style: { fontFamily: FONT, fontSize: 13, fontWeight: "800", fill: 0xffffff, stroke: { color: 0x0b0b0b, width: 4 } } });
      t.anchor.set(1, 0);
      this.status.addChild(t);
      this.statusLines.push(t);
    }
    for (let i = 0; i < this.statusLines.length; i++) {
      const t = this.statusLines[i]!;
      const line = lines[i];
      t.visible = !!line;
      if (!line) continue;
      if (t.text !== line) t.text = line;
      t.style.fill = line.startsWith("Hot") ? 0xffb08a : 0xffd27a;
      t.scale.set(short ? 0.8 : 1);
      t.position.set(right, top + i * (short ? 14 : 18));
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.ground.destroy();
    this.top.destroy({ children: true });
    for (const s of this.free) s.destroy();
    this.status.destroy({ children: true });
    this.toast.root.destroy({ children: true });
    this.yard.dispose();
    this.resRings.destroy();
    this.spotRings.destroy();
    this.crashSmoke.destroy();
    eventPills.reset();
    resetWorldEventsView();
  }
}

export function createWorldEventsSystem(): GameSystem {
  return new WorldEventsSystem();
}
