/**
 * Gates of a hex tile on the client (docs/HEX_WORLD.md §7.1–§7.3, §6.9, §12.3). The server computes every
 * gate state; the client only shows it:
 *   - a zone (the GATE.R half-circle at the middle of the edge) tinted by the state, and its label from
 *     the rules book — `→ Ridgeback · T2 · 31:12`, `… · wipes in 6:12`, `Closed — wipe`, `Tile full`,
 *     `Sealed`, `Offline`, `Maintenance — only toward T1`, or `No live gate data` when BattleState.gates is
 *     older than GATE.STALE_MS;
 *   - the personal state over it: `Finish your first raid to travel`, `Too close to wipe for your first
 *     trips`, `Gate ready in 0:14`, and a refusal of the last reserve for a few seconds (gateDenyLabel);
 *   - the one-time hint at the first gate toward a tier without a free extract (noFreeExtractHint);
 *   - the channel start: Interact inside an open gate sends C2S.GATE {slot, mapHash} with the hash of
 *     the destination map this client generated (or the world meta's, before it is ready) — a stale
 *     generator is refused as `update_required` while the player is still on this tile;
 *   - prefetch: an open gate closer than GATE.PREFETCH_PX asks the map cache to build the neighbour.
 * The protocol names come from lib/lobby/hex-dto.ts (WP-8 mirror).
 */
import { Container, Graphics, Text } from "pixi.js";
import {
  EVAC,
  GATE,
  GATE_FLAG,
  GATE_FLAG_LABEL,
  GATE_STATE,
  GATES_STALE_LABEL,
  NEWBIE,
  gateDenyLabel,
  gateLabel,
  gateReadyLabel,
  hexLayout,
  noFreeExtractHint,
  parseGates,
  worldTileMeta,
  type GateDeny,
  type GateEntry,
  type MapData,
  type TileTier,
} from "@extract/shared";
import { HOP_PROTOCOL, hexSelfOf, hexStateOf, type GateDenyEvent } from "@/lib/lobby/hex-dto";
import { mapCache } from "./map-cache";
import type { GameContext, GameSystem } from "./systems";

export type GateTone = "open" | "warn" | "closed" | "off";

export interface GateView {
  slot: number;
  x: number;
  y: number;
  r: number;
  /** Destination tile key, name, tier and map id. */
  to: string;
  name: string;
  tier: TileTier;
  mapId: string;
  entry: GateEntry | null;
  label: string;
  /** The personal line under the label (block, cooldown, refusal), or null. */
  personal: string | null;
  tone: GateTone;
  /** The player may start a channel here now (state open / warn, live data, no personal block, no cooldown). */
  usable: boolean;
}

export interface GateSelf {
  gateFlags: number;
  gateReadyAt: number;
}

/** A refusal shown under a gate until `until` (performance clock of the caller). */
export interface GateDenyShown {
  slot: number;
  text: string;
  until: number;
}

/** How long a reserve refusal stays under its gate. */
export const GATE_DENY_SHOW_MS = 4_000;

const TONE: Readonly<Record<number, GateTone>> = {
  [GATE_STATE.OPEN]: "open",
  [GATE_STATE.WARN]: "warn",
  [GATE_STATE.CLOSED_WIPE]: "closed",
  [GATE_STATE.FULL]: "closed",
};

/** Label of a refusal event with its numbers (HW §7.2): kit_light have/need stake, guild_limit held/cap, reserve_cooldown waitMs. */
export function denyText(ev: GateDenyEvent, destTier: TileTier): string {
  const deny = ev.deny as GateDeny;
  if (deny === "kit_light") return gateDenyLabel(deny, { tier: destTier, stakeCents: ev.have });
  if (deny === "guild_limit") return gateDenyLabel(deny, { tier: destTier, held: ev.have, cap: ev.need });
  if (deny === "reserve_cooldown") return gateDenyLabel(deny, { waitMs: ev.waitMs });
  return gateDenyLabel(deny, { tier: destTier });
}

/** Every gate of a hex map with its label at the room clock (empty on the Steppe). */
export function gateViews(map: MapData | null, gatesStr: string, clockMs: number, self: GateSelf, denies: readonly GateDenyShown[] = [], nowPerf = 0): GateView[] {
  if (!map?.gates?.length || !map.tile) return [];
  const parsed = parseGates(gatesStr, clockMs);
  let layout: ReturnType<typeof hexLayout> | null = null;
  try {
    layout = hexLayout(map.tile.layoutId);
  } catch {
    layout = null;
  }
  return map.gates.map((g) => {
    const dest = layout?.byKey.get(g.to);
    const tier = (dest?.tier ?? map.tile!.tier) as TileTier;
    const name = dest?.name ?? g.to;
    const entry = parsed.gates.find((e) => e.slot === g.slot) ?? null;
    const stale = parsed.stale || !entry;
    const label = stale ? GATES_STALE_LABEL : gateLabel(entry!, { name, tier }, clockMs);
    const tone: GateTone = stale ? "off" : (TONE[entry!.st] ?? "off");
    let personal: string | null = null;
    const destLeft = entry ? entry.destWipeS * 1000 - clockMs : Infinity;
    if (self.gateFlags & GATE_FLAG.FIRST_RAID) personal = GATE_FLAG_LABEL.FIRST_RAID;
    else if (self.gateFlags & GATE_FLAG.NEWBIE && destLeft < NEWBIE.GATE_MIN_LEFT_MS) personal = GATE_FLAG_LABEL.NEWBIE;
    else if (self.gateReadyAt > clockMs) personal = gateReadyLabel(self.gateReadyAt - clockMs);
    const deny = denies.find((d) => d.slot === g.slot && d.until > nowPerf);
    if (deny) personal = deny.text;
    const usable = (tone === "open" || tone === "warn") && !(self.gateFlags & GATE_FLAG.FIRST_RAID) && !(self.gateFlags & GATE_FLAG.NEWBIE && destLeft < NEWBIE.GATE_MIN_LEFT_MS) && self.gateReadyAt <= clockMs;
    return { slot: g.slot, x: g.x, y: g.y, r: g.r || GATE.R, to: g.to, name, tier, mapId: dest?.mapId ?? `hex/${map.tile!.layoutId}/${g.to.replace(",", "/")}`, entry, label, personal, tone, usable };
  });
}

/** The gate whose half-circle holds (x, y), or null. */
export function gateAt(views: readonly GateView[], x: number, y: number): GateView | null {
  for (const v of views) if ((v.x - x) ** 2 + (v.y - y) ** 2 <= v.r * v.r) return v;
  return null;
}

/** Destination maps to prepare: open / warn gates closer than GATE.PREFETCH_PX (HW §6.9). */
export function prefetchMapIds(views: readonly GateView[], x: number, y: number): string[] {
  const out: string[] = [];
  for (const v of views) {
    if (v.tone !== "open" && v.tone !== "warn") continue;
    if ((v.x - x) ** 2 + (v.y - y) ** 2 <= GATE.PREFETCH_PX * GATE.PREFETCH_PX) out.push(v.mapId);
  }
  return out;
}

/** The hash C2S.GATE carries: this client's generated destination map, else the world meta's (HW §7.3). */
export function destMapHash(mapId: string, cached: string | null): string {
  return cached ?? worldTileMeta(mapId)?.hash ?? "";
}

/** The first gate toward a tier without a free extract shows noFreeExtractHint once (HW §8.5). */
export function needsNoExtractHint(view: GateView, seen: boolean): boolean {
  return !seen && EVAC.BY_TIER[view.tier] !== "free";
}

// ---------------------------------------------------------------- the system

const TONE_COLOR: Readonly<Record<GateTone, number>> = { open: 0xccff00, warn: 0xfbbf24, closed: 0xef4444, off: 0x9ca3af };
const HINT_KEY = "spoils.hint.noFreeExtract";
const FONT = "ui-rounded, 'Trebuchet MS', system-ui, sans-serif";

interface GateSprite {
  zone: Graphics;
  label: Text;
  personal: Text;
}

export function createGatesSystem(): GameSystem {
  const root = new Container();
  const sprites = new Map<number, GateSprite>();
  const denies: GateDenyShown[] = [];
  let views: GateView[] = [];
  let nextAt = 0;
  let hintSeen = (() => {
    try {
      return typeof localStorage !== "undefined" && localStorage.getItem(HINT_KEY) === "1";
    } catch {
      return false;
    }
  })();
  let hint: Text | null = null;
  let ctxRef: GameContext | null = null;

  const sprite = (slot: number): GateSprite => {
    let s = sprites.get(slot);
    if (!s) {
      const zone = new Graphics();
      const label = new Text({ text: "", style: { fontFamily: FONT, fontSize: 64, fontWeight: "900", fill: 0xffffff, stroke: { color: 0x000000, width: 12 } } });
      const personal = new Text({ text: "", style: { fontFamily: FONT, fontSize: 48, fontWeight: "800", fill: 0xfde68a, stroke: { color: 0x000000, width: 10 } } });
      label.anchor.set(0.5, 1);
      personal.anchor.set(0.5, 0);
      root.addChild(zone, label, personal);
      s = { zone, label, personal };
      sprites.set(slot, s);
    }
    return s;
  };

  return {
    id: "gates",
    init(ctx) {
      ctxRef = ctx;
      ctx.layers.worldTop.addChild(root);
    },
    frame(_dt, ctx) {
      const map = ctx.map();
      const state = ctx.state();
      if (!map?.gates?.length || !state) {
        root.visible = false;
        return;
      }
      root.visible = true;
      const now = performance.now();
      const clock = ctx.clockMs();
      // Labels carry seconds: rebuild them a few times a second, not every frame.
      if (now >= nextAt) {
        nextAt = now + 250;
        const self = hexSelfOf(ctx.self());
        views = gateViews(map, hexStateOf(state).gates, clock, self, denies, now);
        for (const v of views) {
          const s = sprite(v.slot);
          const color = TONE_COLOR[v.tone];
          s.zone.clear();
          s.zone.circle(v.x, v.y, v.r).fill({ color, alpha: 0.16 }).stroke({ color, width: 10, alpha: 0.85 });
          if (s.label.text !== v.label) s.label.text = v.label;
          s.label.style.fill = color;
          s.label.position.set(v.x, v.y - v.r - 24);
          const p = v.personal ?? "";
          if (s.personal.text !== p) s.personal.text = p;
          s.personal.position.set(v.x, v.y - v.r - 18);
        }
        const pos = ctx.selfPos();
        for (const id of prefetchMapIds(views, pos.x, pos.y)) mapCache.prefetch(id);
        const near = gateAt(views, pos.x, pos.y) ?? views.find((v) => (v.x - pos.x) ** 2 + (v.y - pos.y) ** 2 <= (GATE.R * 4) ** 2) ?? null;
        if (near && needsNoExtractHint(near, hintSeen)) {
          hintSeen = true;
          try {
            localStorage.setItem(HINT_KEY, "1");
          } catch {
            /* private mode: once per page */
          }
          hint ??= new Text({ text: noFreeExtractHint(), style: { fontFamily: FONT, fontSize: 52, fontWeight: "800", fill: 0xffffff, stroke: { color: 0x000000, width: 10 }, wordWrap: true, wordWrapWidth: 1400, align: "center" } });
          hint.anchor.set(0.5, 0);
          hint.position.set(near.x, near.y + near.r + 40);
          root.addChild(hint);
          const h = hint;
          setTimeout(() => {
            if (!h.destroyed) h.visible = false;
          }, 8_000);
        }
      }
    },
    onEvents(ev) {
      const list = (ev as unknown as { gate?: GateDenyEvent[] }).gate;
      if (!Array.isArray(list)) return;
      const map = ctxRef?.map();
      for (const e of list) {
        const v = views.find((x) => x.slot === e.slot);
        const tier = (v?.tier ?? map?.tile?.tier ?? 1) as TileTier;
        const i = denies.findIndex((d) => d.slot === e.slot);
        const shown = { slot: e.slot, text: denyText(e, tier), until: performance.now() + GATE_DENY_SHOW_MS };
        if (i >= 0) denies[i] = shown;
        else denies.push(shown);
      }
      nextAt = 0;
    },
    command(name) {
      if (name !== "interact" || !ctxRef) return false;
      const pos = ctxRef.selfPos();
      const v = gateAt(views, pos.x, pos.y);
      if (!v || !v.usable) return false;
      ctxRef.room.send(HOP_PROTOCOL.GATE, { slot: v.slot, mapHash: destMapHash(v.mapId, mapCache.hashOf(v.mapId)) });
      mapCache.prefetch(v.mapId);
      return true;
    },
    dispose() {
      root.destroy({ children: true });
      sprites.clear();
      denies.length = 0;
      views = [];
      ctxRef = null;
      hint = null;
    },
  };
}
