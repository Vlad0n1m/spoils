/**
 * WORLD v6 map events on the minimap and the full map (world-events.ts system → this view →
 * minimap.ts / fullmap.ts). The system writes `worldEventsView` once per frame; the two maps own a
 * MinimapWorldMarks / FullmapWorldMarks layer and redraw it from the view (a handful of shapes).
 *
 * Nothing here knows a player position other than the local player's: drop circles, crate points
 * and hot POIs are public world facts (BattleState.wev), fight markers are the server's quantized
 * [sector, band] entries (EventsMsg.fight) placed at the band's middle distance, and the full-map
 * heat is BattleState.heat (2 km cells). First raid: the quest's own marks (quest-marks.ts writes
 * `quest` from SelfState.quest: the raider's crates, its target marauder, a body, its extract).
 */

import { Container, Graphics, Text } from "pixi.js";
import { FIGHT, RES_EVENTS, WEV_STATE, bandMid, decodeHeat, eventPillLabel, fightCellCentre, heldByLabel, sectorAngle, type Band, type MapData, type Rect, type ResEventKind } from "@extract/shared";
import { clearDrawn } from "./gfx-clear";

export const DROP_COLOR = 0xffb020;
/** WP-10: the tile's resource event (the pump zone, valves, objects). */
export const RES_EVENT_COLOR = 0xf2b84b;
export const HOT_COLOR = 0xff6a2a;
export const FIGHT_COLOR = 0xff3b3b;
/** In-raid objectives (objectives.ts system): clue circles and locked rooms on the full map. */
export const CLUE_COLOR = 0x7fe0c8;
export const LOCK_COLOR = 0xe8c060;
/** First raid (quest-marks.ts): the quest's red marker, also the ring of the raider's own crates. */
export const QUEST_COLOR = 0xff4d4d;

/** One first-raid quest mark (the local player's own quest, SelfState.quest). */
export interface QuestMarkView {
  x: number;
  y: number;
  /** Searched marked crate: drawn dim with a check. */
  done: boolean;
  /** Full-map tag ("MARAUDER", "MARKED CRATE" …). */
  label: string;
}

/** A clue note's fuzzy circle (the holder's own notes only). */
export interface ClueMark {
  n: number;
  x: number;
  y: number;
  r: number;
  text: string;
}

/** A locked room's gate (public layout + BattleState.lockState). */
export interface LockMark {
  x: number;
  y: number;
  open: boolean;
}

export interface WevDropView {
  key: string;
  state: number;
  /** Announced: circle centre; landed: crate point. */
  x: number;
  y: number;
  r: number;
  at: number;
  until: number;
  zone: string;
}

export interface WevHotView {
  key: string;
  state: number;
  rect: Rect | null;
  x: number;
  y: number;
  at: number;
  until: number;
  zone: string;
}

export interface FightMark {
  a: number;
  b: Band;
  /** performance.now() when it fades out completely. */
  until: number;
  /** Where the local player stood when it arrived (the sector is relative to that point). */
  fromX: number;
  fromY: number;
}

/** What the maps draw (written by the world-events system every frame). */
export const worldEventsView = {
  drops: [] as WevDropView[],
  hots: [] as WevHotView[],
  fights: [] as FightMark[],
  heat: [] as Array<{ cell: number; level: number }>,
  heatRaw: "",
  clockMs: 0,
  mapW: 0,
  /** Written by the objectives system (objectives.ts) every frame. */
  clues: [] as ClueMark[],
  locks: [] as LockMark[],
  /** The local player's running objective channel (unlock / crack), for the HUD's F hint. */
  channel: null as "unlock" | "crack" | null,
  /** Written by the first-raid quest system (quest-marks.ts) every frame; empty off the chain. */
  quest: [] as QuestMarkView[],
  /**
   * Hex world (WP-8, HW §7.1 «Gate watch»): while the local raider's arrival shield holds, the strangers who stood
   * at its gate (EventsMsg.gw, written by gates-system.ts); each fades at `until` (performance.now()).
   */
  gateWatch: [] as Array<{ x: number; y: number; until: number }>,
  /**
   * WP-10 (HW §9.5 OIL.SPOTLIGHT): the contested pump's holders the server showed through the fog (EventsMsg.spot, written
   * by world-events.ts); each fades at `until` (performance.now()).
   */
  spot: [] as Array<{ x: number; y: number; until: number }>,
  /** WP-10 (HW §9.5): the tile's resource event (written by world-events.ts from BattleState.wev "e"), null without one. */
  res: null as WevResView | null,
};

/** The tile's resource event on the maps: its zone or objects and whether it is contested / guarded. */
export interface WevResView {
  kind: ResEventKind;
  state: number;
  x: number;
  y: number;
  /** The pump zone's radius (0 for the kinds without one). */
  r: number;
  at: number;
  until: number;
  holder: string;
  warn: boolean;
  /** Valves / wrecks / terminals / the drill (the yard set's anchors). */
  anchors: ReadonlyArray<{ x: number; y: number }>;
}

/** A Gate watch dot lives this long after the server's last word about it (it repeats every second). */
export const GATE_WATCH_MARK_MS = 1_600;
/** Gate watch dots: a stranger at the gate — not an enemy marker, not a fight. */
export const GATE_WATCH_COLOR = 0xffd166;

/** Spotlight marks: the pump's holders shown through the fog — warm red, like a contest. */
export const SPOT_COLOR = 0xff6a3d;

/** EventsMsg.spot (WP-10): [x, y] pairs → marks until `until` (≤ OIL.SPOTLIGHT.MAX_PTS); null when absent or malformed. */
export function spotMarks(spot: unknown, until: number, max: number): Array<{ x: number; y: number; until: number }> | null {
  if (!Array.isArray(spot)) return null;
  const out: Array<{ x: number; y: number; until: number }> = [];
  for (let i = 0; i + 1 < spot.length && out.length < max; i += 2) {
    const x = spot[i];
    const y = spot[i + 1];
    if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) out.push({ x, y, until });
  }
  return out;
}

/** Fight markers live this long on the minimap. */
export const FIGHT_MARK_MS = 2_600;

/** Reset (a new battle). */
export function resetWorldEventsView(): void {
  worldEventsView.drops = [];
  worldEventsView.hots = [];
  worldEventsView.fights = [];
  worldEventsView.heat = [];
  worldEventsView.heatRaw = "";
  worldEventsView.clockMs = 0;
  worldEventsView.clues = [];
  worldEventsView.locks = [];
  worldEventsView.quest = [];
  worldEventsView.gateWatch = [];
  worldEventsView.spot = [];
  worldEventsView.res = null;
}

/** Keep the decoded heat in sync with BattleState.heat (decoded only when it changes). */
export function setHeat(raw: string, mapW: number): void {
  if (raw === worldEventsView.heatRaw && mapW === worldEventsView.mapW) return;
  worldEventsView.heatRaw = raw;
  worldEventsView.mapW = mapW;
  worldEventsView.heat = decodeHeat(raw);
}

/** World point of a fight marker: the band's middle distance along the sector from where it was heard. */
export function fightPoint(f: Pick<FightMark, "a" | "b" | "fromX" | "fromY">): { x: number; y: number } {
  const ang = sectorAngle(f.a);
  const d = bandMid(f.b) * FIGHT.RADIUS;
  return { x: f.fromX + Math.cos(ang) * d, y: f.fromY + Math.sin(ang) * d };
}

/** Countdown "m:ss" of `ms` (≥ 0). */
export function mmss(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

type Win = { x: number; y: number; w: number; h: number };

/** Clamp a minimap point to the frame (an edge pip) when it is outside. */
function clampMini(px: number, py: number, base: number, inset: number): { x: number; y: number; edge: boolean } {
  const inside = px >= 0 && px <= base && py >= 0 && py <= base;
  if (inside) return { x: px, y: py, edge: false };
  return { x: Math.max(inset, Math.min(base - inset, px)), y: Math.max(inset, Math.min(base - inset, py)), edge: true };
}

/**
 * The Gate watch dots of the minimap window `win` (HW §7.1): the live marks of worldEventsView.gateWatch (expired ones
 * dropped from the view) in minimap pixels, clamped to an edge pip when outside the window.
 */
export function gateWatchDots(win: Win, base: number, nowMs: number): Array<{ x: number; y: number; edge: boolean }> {
  const v = worldEventsView;
  v.gateWatch = v.gateWatch.filter((w) => w.until > nowMs);
  const s = base / win.w;
  return v.gateWatch.map((w) => clampMini((w.x - win.x) * s, (w.y - win.y) * s, base, 6));
}

/** The spotlight marks of the minimap window `win` (live ones; expired dropped from the view), clamped like Gate watch. */
export function spotDots(win: Win, base: number, nowMs: number): Array<{ x: number; y: number; edge: boolean }> {
  const v = worldEventsView;
  v.spot = v.spot.filter((w) => w.until > nowMs);
  const s = base / win.w;
  return v.spot.map((w) => clampMini((w.x - win.x) * s, (w.y - win.y) * s, base, 6));
}

/** Minimap layer: drop circles / crates, hot POIs and fight bursts, redrawn every frame. */
export class MinimapWorldMarks {
  readonly root = new Graphics();

  constructor() {
    this.root.eventMode = "none";
  }

  update(win: Win, base: number, nowMs: number, self: { x: number; y: number } | null): void {
    const g = this.root;
    clearDrawn(g);
    const v = worldEventsView;
    const s = base / win.w;
    const toMini = (x: number, y: number) => ({ x: (x - win.x) * s, y: (y - win.y) * s });
    const pulse = 0.5 + 0.5 * Math.sin(nowMs / 220);

    for (const h of v.hots) {
      if (h.state === WEV_STATE.DONE) continue;
      const active = h.state === WEV_STATE.ACTIVE;
      if (h.rect) {
        const a = toMini(h.rect.x, h.rect.y);
        const w = h.rect.w * s, hh = h.rect.h * s;
        const inside = a.x + w >= 0 && a.x <= base && a.y + hh >= 0 && a.y <= base;
        if (inside) {
          const x0 = Math.max(0, a.x), y0 = Math.max(0, a.y);
          const x1 = Math.min(base, a.x + w), y1 = Math.min(base, a.y + hh);
          g.rect(x0, y0, x1 - x0, y1 - y0).fill({ color: HOT_COLOR, alpha: active ? 0.18 + 0.12 * pulse : 0.1 });
          g.rect(x0, y0, x1 - x0, y1 - y0).stroke({ width: 2, color: HOT_COLOR, alpha: active ? 0.95 : 0.6 });
          continue;
        }
      }
      const p = clampMini(toMini(h.x, h.y).x, toMini(h.x, h.y).y, base, 6);
      g.poly([p.x, p.y - 6, p.x + 6, p.y, p.x, p.y + 6, p.x - 6, p.y]).fill({ color: HOT_COLOR, alpha: 0.9 }).stroke({ width: 1.5, color: 0x111111 });
    }

    for (const d of v.drops) {
      if (d.state === WEV_STATE.DONE) continue;
      const m = toMini(d.x, d.y);
      if (d.state === WEV_STATE.ANNOUNCED) {
        const r = Math.max(6, d.r * s);
        const inside = m.x + r >= 0 && m.x - r <= base && m.y + r >= 0 && m.y - r <= base;
        if (inside) {
          g.circle(m.x, m.y, r).fill({ color: DROP_COLOR, alpha: 0.12 + 0.1 * pulse }).stroke({ width: 2, color: DROP_COLOR, alpha: 0.9 });
          continue;
        }
      }
      const p = clampMini(m.x, m.y, base, 6);
      const r = p.edge ? 4.5 : 5 + 1.5 * pulse;
      g.circle(p.x, p.y, r + 3).fill({ color: DROP_COLOR, alpha: 0.25 });
      g.rect(p.x - r, p.y - r, r * 2, r * 2).fill({ color: DROP_COLOR }).stroke({ width: 1.5, color: 0x111111 });
    }

    if (self) {
      v.fights = v.fights.filter((f) => f.until > nowMs);
      for (const f of v.fights) {
        const w = fightPoint(f);
        const m = toMini(w.x, w.y);
        const p = clampMini(m.x, m.y, base, 7);
        const life = Math.max(0, Math.min(1, (f.until - nowMs) / FIGHT_MARK_MS));
        const r = p.edge ? 5 : 6;
        g.moveTo(p.x - r, p.y - r).lineTo(p.x + r, p.y + r).moveTo(p.x + r, p.y - r).lineTo(p.x - r, p.y + r).stroke({ width: 4, color: 0x111111, alpha: 0.6 * life });
        g.moveTo(p.x - r, p.y - r).lineTo(p.x + r, p.y + r).moveTo(p.x + r, p.y - r).lineTo(p.x - r, p.y + r).stroke({ width: 2.2, color: FIGHT_COLOR, alpha: life });
        g.circle(p.x, p.y, r + 3 + (1 - life) * 6).stroke({ width: 1.5, color: FIGHT_COLOR, alpha: 0.6 * life });
      }
    }

    // WP-10: the tile's resource event — its zone ring (or its objects), an edge pip outside the window.
    const res = v.res;
    if (res && res.state !== WEV_STATE.DONE) {
      const color = res.warn ? FIGHT_COLOR : RES_EVENT_COLOR;
      const m = toMini(res.x, res.y);
      const r = Math.max(5, res.r * s);
      const inside = m.x + r >= 0 && m.x - r <= base && m.y + r >= 0 && m.y - r <= base;
      if (inside && res.r > 0) g.circle(m.x, m.y, r).fill({ color, alpha: 0.12 + 0.1 * pulse }).stroke({ width: 2, color, alpha: 0.95 });
      else {
        const p = clampMini(m.x, m.y, base, 6);
        g.poly([p.x, p.y - 6, p.x + 6, p.y, p.x, p.y + 6, p.x - 6, p.y]).fill({ color, alpha: 0.95 }).stroke({ width: 1.5, color: 0x111111 });
      }
      for (const a of res.anchors) {
        const q = toMini(a.x, a.y);
        if (q.x < 0 || q.y < 0 || q.x > base || q.y > base) continue;
        g.circle(q.x, q.y, 3).fill({ color, alpha: 0.9 });
      }
    }

    // The pump's spotlight (HW §9.5): its holders through the fog — filled dots, an edge pip outside.
    for (const p of spotDots(win, base, nowMs)) {
      g.circle(p.x, p.y, 4.5).fill({ color: SPOT_COLOR, alpha: 0.95 }).stroke({ width: 1.5, color: 0x111111, alpha: 0.8 });
    }

    // Gate watch (HW §7.1): who stood at the arrival gate, while the shield holds — hollow dots, an edge pip outside.
    for (const p of gateWatchDots(win, base, nowMs)) {
      g.circle(p.x, p.y, 5).stroke({ width: 3.5, color: 0x111111, alpha: 0.7 }).circle(p.x, p.y, 5).stroke({ width: 2, color: GATE_WATCH_COLOR, alpha: 0.95 });
    }

    // First raid: the quest's marks on top, an edge pip when outside the window.
    for (const q of v.quest) {
      const m = toMini(q.x, q.y);
      const p = clampMini(m.x, m.y, base, 7);
      if (q.done) {
        g.circle(p.x, p.y, 4).fill({ color: QUEST_COLOR, alpha: 0.35 }).stroke({ width: 1.5, color: 0x111111, alpha: 0.6 });
        continue;
      }
      const r = p.edge ? 5 : 5.5 + 1.5 * pulse;
      g.circle(p.x, p.y, r + 4 + 2 * pulse).stroke({ width: 2, color: QUEST_COLOR, alpha: 0.45 + 0.3 * pulse });
      g.poly([p.x, p.y - r, p.x + r, p.y, p.x, p.y + r, p.x - r, p.y]).fill({ color: QUEST_COLOR }).stroke({ width: 1.5, color: 0x111111 });
    }
  }

  destroy(): void {
    this.root.destroy();
  }
}

/** Full-map layer: fight heat cells, hot POIs, drop circles / crates with short labels. */
export class FullmapWorldMarks {
  /** Shapes (heat, hot zones, drop circles, clue circles): under the map's name labels. */
  readonly root = new Container();
  /** Timer labels: the full map puts this layer above its name labels so countdowns stay readable. */
  readonly labelLayer = new Container();
  private readonly g = new Graphics();
  /** Pooled labels: a dark pill behind the text, redrawn only when the text or its size changes. */
  private readonly labels: Array<{ t: Text; pill: Graphics; key: string }> = [];
  /** Boxes (panel px) of the labels shown last update, for the full map's label placement. */
  readonly boxes: Array<{ x: number; y: number; w: number; h: number }> = [];
  /** Changes when a label appears, disappears, moves or resizes (not on a countdown tick of equal width). */
  boxKey = "";

  constructor(private readonly font: string) {
    this.root.addChild(this.g);
    this.root.eventMode = "none";
    this.labelLayer.eventMode = "none";
  }

  private label(i: number): { t: Text; pill: Graphics; key: string } {
    while (this.labels.length <= i) {
      const t = new Text({ text: "", style: { fontFamily: this.font, fontSize: 12, fontWeight: "900", fill: 0xffffff, letterSpacing: 0.5 } });
      t.anchor.set(0.5, 1);
      const pill = new Graphics();
      this.labelLayer.addChild(pill, t);
      this.labels.push({ t, pill, key: "" });
    }
    return this.labels[i]!;
  }

  update(map: Pick<MapData, "width">, k: number, nowMs: number, fontScale: number): void {
    const g = this.g;
    clearDrawn(g);
    const v = worldEventsView;
    const pulse = 0.5 + 0.5 * Math.sin(nowMs / 260);
    const cell = FIGHT.HEAT_CELL * k;
    for (const h of v.heat) {
      const c = fightCellCentre(h.cell, map.width, FIGHT.HEAT_CELL);
      const a = [0, 0.16, 0.28, 0.42][h.level] ?? 0.16;
      g.roundRect((c.x * k) - cell / 2 + 1, (c.y * k) - cell / 2 + 1, cell - 2, cell - 2, 4).fill({ color: FIGHT_COLOR, alpha: a * (0.8 + 0.2 * pulse) });
    }
    let li = 0;
    this.boxes.length = 0;
    let boxKey = "";
    const size = Math.max(9, Math.round(12 * fontScale * 2) / 2);
    const put = (text: string, x: number, y: number, color: number) => {
      const l = this.label(li++);
      const t = l.t;
      t.visible = l.pill.visible = true;
      if (t.text !== text) t.text = text;
      if (t.style.fontSize !== size) t.style.fontSize = size;
      t.style.fill = color;
      const key = `${text}|${size}|${color}`;
      if (l.key !== key) {
        l.key = key;
        const w = t.width + 12;
        const h = t.height + 4;
        l.pill.clear().roundRect(-w / 2, -h, w, h, h / 2).fill({ color: 0x0d1210, alpha: 0.85 }).stroke({ width: 1, color, alpha: 0.6 });
      }
      t.position.set(x, y - 2);
      l.pill.position.set(x, y);
      // Width bucketed to 8 px so a ticking countdown does not re-place the map's labels every second.
      const bw = Math.ceil((t.width + 12) / 8) * 8;
      const bh = t.height + 4;
      this.boxes.push({ x: x - bw / 2, y: y - bh, w: bw, h: bh });
      boxKey += `${Math.round(x)},${Math.round(y)},${bw};`;
    };
    const clock = v.clockMs;
    for (const h of v.hots) {
      if (h.state === WEV_STATE.DONE || !h.rect) continue;
      const active = h.state === WEV_STATE.ACTIVE;
      const r = h.rect;
      g.roundRect(r.x * k, r.y * k, r.w * k, r.h * k, 6).fill({ color: HOT_COLOR, alpha: active ? 0.2 + 0.12 * pulse : 0.12 });
      g.roundRect(r.x * k, r.y * k, r.w * k, r.h * k, 6).stroke({ width: 3, color: HOT_COLOR, alpha: 0.95 });
      put(active ? `HOT ZONE · ${mmss(h.until - clock)}` : `HOT ZONE IN ${mmss(h.at - clock)}`, (r.x + r.w / 2) * k, r.y * k - 4, 0xffb08a);
    }
    for (const d of v.drops) {
      if (d.state === WEV_STATE.DONE) continue;
      const x = d.x * k, y = d.y * k;
      if (d.state === WEV_STATE.ANNOUNCED) {
        const r = Math.max(8, d.r * k);
        g.circle(x, y, r).fill({ color: DROP_COLOR, alpha: 0.18 + 0.12 * pulse }).stroke({ width: 3, color: DROP_COLOR, alpha: 0.95 });
        put(`SUPPLY DROP · ${mmss(d.at - clock)}`, x, y - r - 3, 0xffd27a);
      } else {
        const r = 6 + 1.5 * pulse;
        g.circle(x, y, r + 7).fill({ color: DROP_COLOR, alpha: 0.28 });
        g.roundRect(x - r, y - r, r * 2, r * 2, 2).fill({ color: DROP_COLOR }).stroke({ width: 2, color: 0x111111 });
        // Crate straps.
        g.moveTo(x - r, y).lineTo(x + r, y).moveTo(x, y - r).lineTo(x, y + r).stroke({ width: 1.5, color: 0x5a3a00, alpha: 0.8 });
        put("SUPPLY DROP", x, y - r - 8, 0xffd27a);
      }
    }
    // WP-10: the tile's resource event — its zone (or objects) and its pill text: the countdown, then the holder.
    const res = v.res;
    if (res && res.state !== WEV_STATE.DONE) {
      const color = res.warn ? FIGHT_COLOR : RES_EVENT_COLOR;
      const x = res.x * k, y = res.y * k;
      const r = Math.max(8, res.r * k);
      g.circle(x, y, r).fill({ color, alpha: 0.18 + 0.12 * pulse }).stroke({ width: 3, color, alpha: 0.95 });
      for (const a of res.anchors) g.circle(a.x * k, a.y * k, 4).fill({ color }).stroke({ width: 1.5, color: 0x111111 });
      const text = res.state === WEV_STATE.ANNOUNCED
        ? eventPillLabel(res.kind, res.at - clock)
        : res.holder ? `${RES_EVENTS.KINDS[res.kind].name.toUpperCase()} · ${heldByLabel(res.holder)}` : RES_EVENTS.KINDS[res.kind].name.toUpperCase();
      put(text, x, y - r - 3, 0xffd27a);
    }
    // In-raid objectives: locked rooms (padlock) and the holder's clue circles (dashed, "?").
    for (const l of v.locks) {
      const x = l.x * k, y = l.y * k;
      const c = l.open ? 0x9aa3ad : LOCK_COLOR;
      g.roundRect(x - 5, y - 2, 10, 8, 2).fill({ color: c }).stroke({ width: 1.5, color: 0x111111 });
      g.moveTo(x - 3, y - 2).arc(x, y - 2, 3, Math.PI, 0).stroke({ width: 2, color: c });
    }
    for (const c of v.clues) {
      const x = c.x * k, y = c.y * k, r = Math.max(10, c.r * k);
      g.circle(x, y, r).fill({ color: CLUE_COLOR, alpha: 0.1 + 0.08 * pulse });
      const n = 28;
      for (let i = 0; i < n; i += 2) {
        const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
        g.moveTo(x + Math.cos(a0) * r, y + Math.sin(a0) * r).arc(x, y, r, a0, a1);
      }
      g.stroke({ width: 2.5, color: CLUE_COLOR, alpha: 0.95 });
      put(`? ${c.text}`, x, y - r - 3, CLUE_COLOR);
    }
    // First raid: the quest's marks (a red target; searched marked crates dim with a check).
    for (const q of v.quest) {
      const x = q.x * k, y = q.y * k;
      if (q.done) {
        g.circle(x, y, 7).fill({ color: QUEST_COLOR, alpha: 0.3 }).stroke({ width: 1.5, color: 0x111111, alpha: 0.6 });
        g.moveTo(x - 3.5, y).lineTo(x - 1, y + 3).lineTo(x + 4, y - 3).stroke({ width: 2, color: 0xffffff, alpha: 0.9 });
        continue;
      }
      const r = 6 + 1.5 * pulse;
      g.circle(x, y, r + 8 + 3 * pulse).stroke({ width: 2.5, color: QUEST_COLOR, alpha: 0.5 + 0.3 * pulse });
      g.poly([x, y - r, x + r, y, x, y + r, x - r, y]).fill({ color: QUEST_COLOR }).stroke({ width: 2, color: 0x111111 });
      if (q.label) put(q.label, x, y - r - 11, 0xff9a8c);
    }
    for (let i = li; i < this.labels.length; i++) this.labels[i]!.t.visible = this.labels[i]!.pill.visible = false;
    this.boxKey = boxKey;
  }

  destroy(): void {
    this.root.destroy({ children: true });
    if (!this.labelLayer.destroyed) this.labelLayer.destroy({ children: true });
  }
}
