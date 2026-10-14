/**
 * The wipe arrow of a hex tile (docs/HEX_WORLD.md §12.4). Once a second the client picks the exit with
 * the smallest ETA = dist × WIPE_ARROW.ETA_FACTOR / PLAYER.SPEED that still makes it:
 *   - a gate: live gate data (not stale), state open or warn, no personal block (first raid; a newbie and
 *     a destination under NEWBIE.GATE_MIN_LEFT_MS), destWipe − now − ETA ≥ GATE.CLOSE_MS + GATE_MARGIN_MS;
 *   - an extract: armed and allowed by the mask, closeAt − clock ≥ ETA + EVAC_MARGIN_MS;
 *   - the paid T2 extract: the same, only with an Evac flare in the bag.
 * Nothing qualifies: the arrow turns red, `No safe exit`, and points at the gate with the most time left —
 * except with stale gate data (HW §7.2: «стрелка вайпа ведёт только к эвакуациям»), when it points at the
 * nearest usable extract instead, or nowhere.
 * Shown from the warn5 threshold (a newbie: from NEWBIE.ARROW_FROM_S). The room clock is the only clock —
 * the client never times a neighbour's wipe by Date.now (HW §7.2).
 *
 * Pure part (pickEscape, arrowVisible) is tested; createWipeEscapeSystem draws it in the screen layer.
 */
import { Container, Graphics, Text } from "pixi.js";
import {
  GATE,
  GATE_FLAG,
  GATE_STATE,
  NEWBIE,
  PLAYER,
  TILE,
  WIPE_ARROW,
  hexLayout,
  parseGates,
  parseHexMapId,
  tierName,
  type GateEntry,
  type MapData,
} from "@extract/shared";
import { hexSelfOf, hexStateOf } from "@/lib/lobby/hex-dto";
import { PX_PER_METER } from "./hud";
import type { GameContext, GameSystem } from "./systems";

export interface EscapeGate {
  slot: number;
  x: number;
  y: number;
  entry: GateEntry;
  /** Destination tile name and tier (layout). */
  name: string;
  tier: number;
}

export interface EscapeEvac {
  id: string;
  x: number;
  y: number;
  /** Room clock it closes at; 0 = open until the wipe. */
  closeAt: number;
  /** Allowed by the extract mask and armed for this player. */
  usable: boolean;
  paid: boolean;
}

export interface EscapeInput {
  x: number;
  y: number;
  clockMs: number;
  /** The room's wipe on its own clock (TILE.CYCLE_MS for a tile). */
  wipeClockMs: number;
  gates: readonly EscapeGate[];
  /** BattleState.gates is older than GATE.STALE_MS. */
  gatesStale: boolean;
  evacs: readonly EscapeEvac[];
  hasFlare: boolean;
  /** SelfState.gateFlags (GATE_FLAG bits). */
  gateFlags: number;
}

export type EscapeKind = "gate" | "evac" | "paid";
export interface EscapeTarget {
  kind: EscapeKind;
  id: string;
  x: number;
  y: number;
  dist: number;
  etaMs: number;
  /** Destination name for a gate ("Ridgeback · T2"), the extract id otherwise. */
  label: string;
}
export interface EscapePick {
  target: EscapeTarget | null;
  /** false: no exit makes it — red arrow, `No safe exit`. */
  safe: boolean;
}

/** ETA to a point, ms (HW §12.4). */
export function etaMs(dist: number): number {
  return (dist * WIPE_ARROW.ETA_FACTOR * 1000) / PLAYER.SPEED;
}

/** Personal gate block (HW §7.2, §8.5): first raid always; a newbie toward a tile with < NEWBIE.GATE_MIN_LEFT_MS left. */
export function gateBlocked(gateFlags: number, destLeftMs: number): "first_raid" | "newbie" | null {
  if (gateFlags & GATE_FLAG.FIRST_RAID) return "first_raid";
  if (gateFlags & GATE_FLAG.NEWBIE && destLeftMs < NEWBIE.GATE_MIN_LEFT_MS) return "newbie";
  return null;
}

/** The exit the arrow points at (HW §12.4). */
export function pickEscape(i: EscapeInput): EscapePick {
  let best: EscapeTarget | null = null;
  const consider = (t: EscapeTarget) => {
    if (!best || t.etaMs < best.etaMs) best = t;
  };
  for (const g of i.gates) {
    if (i.gatesStale) break;
    const st = g.entry.st;
    if (st !== GATE_STATE.OPEN && st !== GATE_STATE.WARN) continue;
    const dist = Math.hypot(g.x - i.x, g.y - i.y);
    const eta = etaMs(dist);
    const destLeft = g.entry.destWipeS * 1000 - i.clockMs;
    if (gateBlocked(i.gateFlags, destLeft - eta)) continue;
    if (destLeft - eta < GATE.CLOSE_MS + WIPE_ARROW.GATE_MARGIN_MS) continue;
    consider({ kind: "gate", id: `g${g.slot}`, x: g.x, y: g.y, dist, etaMs: eta, label: `${g.name} · ${tierName(g.tier as 1 | 2 | 3 | 4)}` });
  }
  for (const e of i.evacs) {
    if (!e.usable || (e.paid && !i.hasFlare)) continue;
    const dist = Math.hypot(e.x - i.x, e.y - i.y);
    const eta = etaMs(dist);
    const closeAt = e.closeAt > 0 ? e.closeAt : i.wipeClockMs;
    if (closeAt - i.clockMs < eta + WIPE_ARROW.EVAC_MARGIN_MS) continue;
    consider({ kind: e.paid ? "paid" : "evac", id: e.id, x: e.x, y: e.y, dist, etaMs: eta, label: e.id });
  }
  if (best) return { target: best, safe: true };
  // Stale gate data: no gate at all, not even as the last resort — the nearest extract this player may use.
  if (i.gatesStale) {
    let near: EscapeTarget | null = null;
    for (const e of i.evacs) {
      if (!e.usable || (e.paid && !i.hasFlare)) continue;
      const dist = Math.hypot(e.x - i.x, e.y - i.y);
      if (!near || dist < near.dist) near = { kind: e.paid ? "paid" : "evac", id: e.id, x: e.x, y: e.y, dist, etaMs: etaMs(dist), label: e.id };
    }
    return { target: near, safe: false };
  }
  // No safe exit: the gate whose destination has the most time left (any state but sealed / offline).
  let far: EscapeGate | null = null;
  for (const g of i.gates) {
    if (g.entry.st === GATE_STATE.SEALED || g.entry.st === GATE_STATE.OFFLINE) continue;
    if (!far || g.entry.destWipeS > far.entry.destWipeS) far = g;
  }
  if (!far) return { target: null, safe: false };
  const g: EscapeGate = far;
  const dist = Math.hypot(g.x - i.x, g.y - i.y);
  return { target: { kind: "gate", id: `g${g.slot}`, x: g.x, y: g.y, dist, etaMs: etaMs(dist), label: `${g.name} · ${tierName(g.tier as 1 | 2 | 3 | 4)}` }, safe: false };
}

/** The arrow shows from warn5 (TILE.WARN_AT_S[1]); a newbie gets it from NEWBIE.ARROW_FROM_S. */
export function arrowVisible(leftMs: number, newbie: boolean): boolean {
  if (!(leftMs > 0)) return false;
  return leftMs <= (newbie ? NEWBIE.ARROW_FROM_S : TILE.WARN_AT_S[1]!) * 1000;
}

/** The arrow's caption: `Gate → Ridgeback · T2 · 142 m`, an extract by name, or `No safe exit`. */
export function escapeCaption(p: EscapePick, evacName: (id: string) => string): string {
  if (!p.target) return WIPE_ARROW.NO_SAFE_EXIT_LABEL;
  const m = Math.max(0, Math.round(p.target.dist / PX_PER_METER));
  const what = p.target.kind === "gate" ? `Gate → ${p.target.label}` : evacName(p.target.id);
  return p.safe ? `${what} · ${m} m` : `${WIPE_ARROW.NO_SAFE_EXIT_LABEL} · ${what}`;
}

// ---------------------------------------------------------------- inputs from the room

/** Gates of a hex map with their live state (empty on the Steppe or before WP-8's `gates` field). */
export function escapeGatesOf(map: MapData | null, gatesStr: string, clockMs: number): { gates: EscapeGate[]; stale: boolean } {
  const parsed = parseGates(gatesStr, clockMs);
  if (!map?.gates?.length || !map.tile) return { gates: [], stale: parsed.stale };
  const layout = (() => {
    try {
      return hexLayout(map.tile.layoutId);
    } catch {
      return null;
    }
  })();
  const out: EscapeGate[] = [];
  for (const g of map.gates) {
    const entry = parsed.gates.find((e) => e.slot === g.slot);
    if (!entry) continue;
    const dest = layout?.byKey.get(g.to);
    out.push({ slot: g.slot, x: g.x, y: g.y, entry, name: dest?.name ?? g.to, tier: dest?.tier ?? map.tile.tier });
  }
  return { gates: out, stale: parsed.stale };
}

/** Is this map a hex tile (the arrow and the gates only run there)? */
export function isHexMap(map: MapData | null): boolean {
  return !!map && parseHexMapId(map.id) !== null;
}

// ---------------------------------------------------------------- the system

const COLOR_SAFE = 0xccff00;
const COLOR_UNSAFE = 0xef4444;
/** Arrow ring radius around the player, CSS px. */
const RING_PX = 84;

export function createWipeEscapeSystem(): GameSystem {
  const root = new Container();
  const arrow = new Graphics();
  const caption = new Text({ text: "", style: { fontFamily: "ui-rounded, system-ui, sans-serif", fontSize: 13, fontWeight: "800", fill: 0xffffff, stroke: { color: 0x000000, width: 4 } } });
  caption.anchor.set(0.5, 0);
  root.addChild(arrow, caption);
  root.visible = false;
  let attached = false;
  let nextPickAt = 0;
  let pick: EscapePick = { target: null, safe: false };

  return {
    id: "wipeEscape",
    init(ctx) {
      ctx.layers.screen.addChild(root);
      attached = true;
    },
    frame(_dt, ctx) {
      const map = ctx.map();
      const state = ctx.state();
      const self = ctx.self();
      const me = ctx.me();
      if (!attached || !map || !state || !self || !me || !isHexMap(map) || self.extractedAt > 0 || (ctx.view?.() ?? "live") !== "live") {
        root.visible = false;
        return;
      }
      const clock = ctx.clockMs();
      const left = TILE.CYCLE_MS - clock;
      const flags = hexSelfOf(self).gateFlags;
      if (!arrowVisible(left, (flags & GATE_FLAG.NEWBIE) !== 0)) {
        root.visible = false;
        return;
      }
      const pos = ctx.selfPos();
      const now = performance.now();
      if (now >= nextPickAt) {
        nextPickAt = now + WIPE_ARROW.TICK_MS;
        const { gates, stale } = escapeGatesOf(map, hexStateOf(state).gates, clock);
        const evacs: EscapeEvac[] = [];
        map.extracts.forEach((x, i) => {
          const live = state.extracts.get(x.id);
          const allowed = ((self.extractMask >> i) & 1) === 1;
          const armed = clock >= (self.extractArmAt || 0);
          evacs.push({ id: x.id, x: x.x, y: x.y, closeAt: live?.closeAt ?? 0, usable: allowed && armed, paid: x.kind === "paid" });
        });
        let hasFlare = false;
        self.slots?.forEach((s) => {
          if (s?.def === "evac_flare" && s.qty > 0) hasFlare = true;
        });
        pick = pickEscape({ x: pos.x, y: pos.y, clockMs: clock, wipeClockMs: TILE.CYCLE_MS, gates, gatesStale: stale, evacs, hasFlare, gateFlags: flags });
        const names = new Map(map.extracts.map((e) => [e.id, e.name] as const));
        caption.text = escapeCaption(pick, (id) => names.get(id) ?? id);
      }
      const t = pick.target;
      if (!t) {
        root.visible = false;
        return;
      }
      const c = ctx.toScreen(pos.x, pos.y);
      const ang = Math.atan2(t.y - pos.y, t.x - pos.x);
      const color = pick.safe ? COLOR_SAFE : COLOR_UNSAFE;
      const ax = c.x + Math.cos(ang) * RING_PX;
      const ay = c.y + Math.sin(ang) * RING_PX;
      arrow.clear();
      arrow
        .poly([
          ax + Math.cos(ang) * 16, ay + Math.sin(ang) * 16,
          ax + Math.cos(ang + 2.4) * 12, ay + Math.sin(ang + 2.4) * 12,
          ax + Math.cos(ang + Math.PI) * 4, ay + Math.sin(ang + Math.PI) * 4,
          ax + Math.cos(ang - 2.4) * 12, ay + Math.sin(ang - 2.4) * 12,
        ])
        .fill({ color })
        .stroke({ color: 0x000000, width: 3 });
      caption.position.set(ax, ay + 18);
      caption.style.fill = pick.safe ? 0xffffff : 0xfca5a5;
      root.visible = true;
    },
    dispose() {
      root.destroy({ children: true });
      attached = false;
    },
  };
}
