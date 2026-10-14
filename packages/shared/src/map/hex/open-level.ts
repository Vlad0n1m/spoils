/**
 * The open part of the world (docs/HEX_WORLD.md §4): which tiles of a server run, by the open level
 * L0–L3 (OPEN_LEVEL). The level follows the p75 of concurrent active players (openLevelForP75):
 * up at once, down only after OPEN_LEVEL.DOWN_AFTER_DAYS days in a row, an emergency raise when the
 * open tiles stay full; Vlad's manual override is just another level change.
 *
 * A tile opens and seals only on its own wipe: the room of the next cycle simply opens (or does
 * not). The level that decides cycle k of a tile is the one in force when that room is created
 * (prewarmAt = startsAt − TILE.PREWARM_MS); a change later than that waits for the next wipe. So the
 * set of open tiles changes without MIA, and one cycle ahead the world map shows `Closes after this
 * wipe`. Events and bosses are planned only on open tiles (openTiles).
 */
import { OPEN_LEVEL, openLevelForP75, tileSeatCap, type OpenLevel } from "../../world-rules.js";
import { hexLayout, type HexLayout } from "./layout.js";
import { lobbyEntryOpen, tileCycleNow, tileCycleOf } from "./schedule.js";

const DAY = 86_400_000;
const MAX_LEVEL = OPEN_LEVEL.LEVELS.length - 1;

/** Keys of the tiles a level opens, in layout order (L0 Core — an explicit list; L1–L3 — whole sectors). */
export function tilesAtLevel(level: OpenLevel, layout: HexLayout = hexLayout()): string[] {
  const def = OPEN_LEVEL.LEVELS[Math.max(0, Math.min(MAX_LEVEL, Math.floor(level)))]!;
  const listed = new Set<string>(def.tiles);
  const sectors = new Set<string>(def.sectors);
  return layout.tiles.filter((t) => listed.has(t.key) || sectors.has(t.sector)).map((t) => t.key);
}

/** One level change of a server (daily recalculation, rush raise, Vlad's override): from `at` on, the level is `level`. */
export interface OpenLevelChange {
  readonly at: number;
  readonly level: OpenLevel;
}

/** A server's open level: a constant, or its changes (any order; the earliest one also covers the time before it). */
export type OpenLevelSource = OpenLevel | { readonly levels: readonly OpenLevelChange[] };

/** Level in force at `at`. Equal timestamps: the later entry wins. No changes at all: L0. */
export function openLevelAt(src: OpenLevelSource, at: number): OpenLevel {
  if (typeof src === "number") return src;
  let best: OpenLevelChange | null = null;
  let first: OpenLevelChange | null = null;
  for (const c of src.levels) {
    if (first === null || c.at < first.at) first = c;
    if (c.at <= at && (best === null || c.at >= best.at)) best = c;
  }
  return (best ?? first)?.level ?? 0;
}

/** Open state of one tile at `at` (the world map DTO: open, closesAfterWipe). */
export interface TileOpenState {
  key: string;
  /** The cycle running at `at` has a room (the tile is open). */
  open: boolean;
  /** The next cycle will open, as far as is known at `at`. */
  nextOpen: boolean;
  /** Open now, sealed from its next wipe: the `Closes after this wipe` badge. */
  closesAfterWipe: boolean;
  /** Sealed now, opens on its next wipe. */
  opensAfterWipe: boolean;
  /** The running cycle and its wipe. */
  cycle: number;
  wipeAt: number;
}

function cache(layout: HexLayout): Map<OpenLevel, Set<string>> {
  const m = new Map<OpenLevel, Set<string>>();
  for (const l of OPEN_LEVEL.LEVELS) m.set(l.level as OpenLevel, new Set(tilesAtLevel(l.level as OpenLevel, layout)));
  return m;
}
const sets = new WeakMap<HexLayout, Map<OpenLevel, Set<string>>>();
function levelSet(layout: HexLayout, level: OpenLevel): Set<string> {
  let m = sets.get(layout);
  if (!m) {
    m = cache(layout);
    sets.set(layout, m);
  }
  return m.get(level)!;
}

/** Open state of tile `key` at `at`; null for a key the layout does not have. */
export function tileOpenState(src: OpenLevelSource, key: string, at: number, layout: HexLayout = hexLayout()): TileOpenState | null {
  const t = layout.byKey.get(key);
  if (!t) return null;
  const cur = tileCycleNow(t.phase, at);
  const next = tileCycleOf(t.phase, cur.cycle + 1);
  const open = levelSet(layout, openLevelAt(src, cur.prewarmAt)).has(key);
  // The next room is decided at its own prewarm; before that the level in force now is the best guess.
  const nextOpen = levelSet(layout, openLevelAt(src, Math.min(at, next.prewarmAt))).has(key);
  return { key, open, nextOpen, closesAfterWipe: open && !nextOpen, opensAfterWipe: !open && nextOpen, cycle: cur.cycle, wipeAt: cur.wipeAt };
}

/** Keys of the tiles open at `at` (layout order): events, bosses and lobby entry only go here. */
export function openTiles(src: OpenLevelSource, at: number, layout: HexLayout = hexLayout()): string[] {
  return layout.tiles.filter((t) => tileOpenState(src, t.key, at, layout)!.open).map((t) => t.key);
}

/** Open T1 tiles whose lobby entry is open at `at` (before wipeAt − TILE.LOBBY_ENTRY_CLOSE_MS). */
export function lobbyEntryTiles(src: OpenLevelSource, at: number, layout: HexLayout = hexLayout()): string[] {
  const open = new Set(openTiles(src, at, layout));
  return layout.tiles.filter((t) => t.tier === 1 && open.has(t.key) && lobbyEntryOpen(t.phase, at)).map((t) => t.key);
}

/**
 * Daily recalculation (OPEN_LEVEL.RECALC_AT_UTC, cron economy-daily) from the daily p75 of concurrent
 * active players, oldest first: up at once to what the latest day earns; down only when each of the
 * last OPEN_LEVEL.DOWN_AFTER_DAYS days earned less than `current` — then to the highest level those
 * days earned. Fewer days than that: never down.
 */
export function recalcOpenLevel(current: OpenLevel, dailyP75: readonly number[]): OpenLevel {
  if (dailyP75.length === 0) return current;
  const latest = openLevelForP75(dailyP75[dailyP75.length - 1]!);
  if (latest >= current) return latest;
  const n = OPEN_LEVEL.DOWN_AFTER_DAYS;
  if (dailyP75.length < n) return current;
  const earned = dailyP75.slice(-n).map(openLevelForP75);
  const top = Math.max(...earned) as OpenLevel;
  return top < current ? top : current;
}

/** Seats of the tiles open at a level (tileSeatCap of each tile, no event extra): the RUSH_FILL denominator. */
export function openSeatCap(level: OpenLevel, layout: HexLayout = hexLayout()): number {
  const set = levelSet(layout, level);
  return layout.tiles.filter((t) => set.has(t.key)).reduce((s, t) => s + tileSeatCap(t.tier), 0);
}

/** Share of the open tiles' seats held: Σ held over open tiles / openSeatCap. `held` — seats held by tile key. */
export function openSeatFill(level: OpenLevel, held: Readonly<Record<string, number>>, layout: HexLayout = hexLayout()): number {
  const cap = openSeatCap(level, layout);
  if (!(cap > 0)) return 0;
  let sum = 0;
  for (const k of levelSet(layout, level)) {
    const h = held[k];
    if (h !== undefined && Number.isFinite(h) && h > 0) sum += h;
  }
  return sum / cap;
}

/** One sample of the open tiles' seat fill. */
export interface FillSample {
  readonly at: number;
  readonly fill: number;
}

/**
 * Emergency raise (OPEN_LEVEL.RUSH_FILL / RUSH_HOLD_MS): the open tiles held ≥ RUSH_FILL of their
 * seats for RUSH_HOLD_MS — a sample at or before now − RUSH_HOLD_MS and every sample since are at
 * or above RUSH_FILL. Samples in any order.
 */
export function rushRaiseDue(samples: readonly FillSample[], now: number): boolean {
  const from = now - OPEN_LEVEL.RUSH_HOLD_MS;
  let anchor: FillSample | null = null;
  for (const s of samples) if (s.at <= from && (anchor === null || s.at > anchor.at)) anchor = s;
  if (anchor === null) return false;
  return samples.every((s) => s.at < anchor!.at || s.at > now || s.fill >= OPEN_LEVEL.RUSH_FILL);
}

/** Level after the rush check: one up when due (L3 stays). */
export function rushRaise(current: OpenLevel, samples: readonly FillSample[], now: number): OpenLevel {
  return current < MAX_LEVEL && rushRaiseDue(samples, now) ? ((current + 1) as OpenLevel) : current;
}

/** Vlad's manual override (`economy_params.world.open_level_override`) is refused in the last OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS of a season. */
export function openLevelOverrideAllowed(now: number, seasonEndsAt: number): boolean {
  return now < seasonEndsAt - OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS * DAY;
}
