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
import { lobbyEntryOpen, tileCycleAt, tileCycleNow, tileCycleOf } from "./schedule.js";

/** A unit, not a rule number. */
const DAY = 24 * 60 * 60_000;
const MAX_LEVEL = OPEN_LEVEL.LEVELS.length - 1;

/**
 * A level as stored (a level change row, Vlad's override, a caller's constant): a number floors and
 * clamps into L0..L3; anything else (NaN, a string, null) is no level. One bad row must not take the
 * world planner down (levelSet has no set for L7) nor open a level that does not exist.
 */
function levelOf(l: unknown): OpenLevel | null {
  if (typeof l !== "number" || !Number.isFinite(l)) return null;
  return Math.max(0, Math.min(MAX_LEVEL, Math.floor(l))) as OpenLevel;
}

/** A change row that counts: an object with a finite time and a level (levelOf). */
function validChange(c: OpenLevelChange | null | undefined): c is OpenLevelChange {
  return typeof c === "object" && c !== null && Number.isFinite(c.at) && levelOf(c.level) !== null;
}

/** The change rows of a source; null for a constant (or anything that is not a `{ levels: [...] }`). */
function changesOf(src: OpenLevelSource): readonly OpenLevelChange[] | null {
  return typeof src === "object" && src !== null && Array.isArray(src.levels) ? src.levels : null;
}

/** Keys of the tiles a level opens, in layout order (L0 Core — an explicit list; L1–L3 — whole sectors). */
export function tilesAtLevel(level: OpenLevel, layout: HexLayout = hexLayout()): string[] {
  const def = OPEN_LEVEL.LEVELS[levelOf(level) ?? 0]!;
  const listed = new Set<string>(def.tiles);
  const sectors = new Set<string>(def.sectors);
  return layout.tiles.filter((t) => listed.has(t.key) || sectors.has(t.sector)).map((t) => t.key);
}

/** One level change of a server (daily recalculation, rush raise, Vlad's override): from `at` on, the level is `level`. */
export interface OpenLevelChange {
  readonly at: number;
  readonly level: OpenLevel;
}

/**
 * A server's open level: a constant, or its changes (any order; the earliest one also covers the time
 * before it). A row with a non-finite time or a level that is not a number is skipped; a level out of
 * L0..L3 is clamped (a constant that is not a number is L0).
 */
export type OpenLevelSource = OpenLevel | { readonly levels: readonly OpenLevelChange[] };

/** Level in force at `at`. Equal timestamps: the later entry wins. No changes at all: L0. */
export function openLevelAt(src: OpenLevelSource, at: number): OpenLevel {
  const rows = changesOf(src);
  if (rows === null) return levelOf(src) ?? 0;
  let best: OpenLevelChange | null = null;
  let first: OpenLevelChange | null = null;
  for (const c of rows) {
    if (!validChange(c)) continue;
    if (first === null || c.at < first.at) first = c;
    if (c.at <= at && (best === null || c.at >= best.at)) best = c;
  }
  return levelOf((best ?? first)?.level) ?? 0;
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
 * UTC day boundaries (00:00) passed since the open level last changed (openLevelChangedAt), at `now`:
 * how many daily recalculations ran on the level in force. Midnights, not 00:05 marks, so a cron that
 * fires a little early or late counts the same. Infinity for a level that never changed.
 */
function daysOnLevel(src: OpenLevelSource, now: number): number {
  const changed = openLevelChangedAt(src, now);
  if (changed === -Infinity) return Infinity;
  return Math.floor(now / DAY) - Math.floor(changed / DAY);
}

/**
 * Daily recalculation (OPEN_LEVEL.RECALC_AT_UTC, cron economy-daily) at `now` from the daily p75 of
 * concurrent active players, oldest first; `src` — the server's level history (as for openTiles and
 * rushRaise), the current level is the one in force at `now`. Up at once to what the latest day earns.
 * Down only when each of the last OPEN_LEVEL.DOWN_AFTER_DAYS days earned less than the current level
 * AND the current level has run that many UTC days (an emergency raise or Vlad's override is not
 * undone by the next 00:05 run, whose 7-day p75 has not seen it yet) — then to the highest level
 * those days earned. A non-finite p75 is a missing measurement, not an empty server: a missing
 * latest day changes nothing, a missing day among the last DOWN_AFTER_DAYS blocks the way down.
 * Fewer days than that: never down.
 */
export function recalcOpenLevel(src: OpenLevelSource, dailyP75: readonly number[], now: number): OpenLevel {
  const current = openLevelAt(src, now);
  if (dailyP75.length === 0) return current;
  const last = dailyP75[dailyP75.length - 1]!;
  if (!Number.isFinite(last)) return current;
  const latest = openLevelForP75(last);
  if (latest >= current) return latest;
  const n = OPEN_LEVEL.DOWN_AFTER_DAYS;
  if (dailyP75.length < n || daysOnLevel(src, now) < n) return current;
  const days = dailyP75.slice(-n);
  if (!days.every((d) => Number.isFinite(d))) return current;
  const top = Math.max(...days.map(openLevelForP75)) as OpenLevel;
  return top < current ? top : current;
}

/** Σ tileSeatCap over `keys` (no event extra; T1 by the gate seats). */
function seatsOf(keys: readonly string[], layout: HexLayout): number {
  let sum = 0;
  for (const k of keys) {
    const t = layout.byKey.get(k);
    if (t) sum += tileSeatCap(t.tier);
  }
  return sum;
}

/**
 * Seats of the tiles open at `at` (openTiles — a level change opens and seals tiles only on their own
 * wipes, so this is not the seat count of the level's tile set): the RUSH_FILL denominator.
 */
export function openSeatCap(src: OpenLevelSource, at: number, layout: HexLayout = hexLayout()): number {
  return seatsOf(openTiles(src, at, layout), layout);
}

/**
 * Share of the open tiles' seats held at `at`: Σ held over the tiles open at `at` / openSeatCap.
 * `held` — seats held by tile key; a sealed tile (still open by its level, or not yet) does not count.
 */
export function openSeatFill(src: OpenLevelSource, at: number, held: Readonly<Record<string, number>>, layout: HexLayout = hexLayout()): number {
  const open = openTiles(src, at, layout);
  const cap = seatsOf(open, layout);
  if (!(cap > 0)) return 0;
  let sum = 0;
  for (const k of open) {
    const h = held[k];
    if (h !== undefined && Number.isFinite(h) && h > 0) sum += h;
  }
  return sum / cap;
}

/** One sample of the open tiles' seat fill (openSeatFill at `at`). */
export interface FillSample {
  readonly at: number;
  readonly fill: number;
}

/**
 * When the open level last changed at or before `at`: the latest entry whose level differs from the
 * level in force just before it (an entry that repeats the level is no change). −Infinity for a
 * constant level or a list that never changes.
 */
export function openLevelChangedAt(src: OpenLevelSource, at: number): number {
  const rows = changesOf(src);
  if (rows === null) return -Infinity;
  // Same rows and order as openLevelAt: by time, equal timestamps in list order (the later entry wins).
  const sorted = rows
    .map((c, i) => ({ c, i }))
    .filter(({ c }) => validChange(c))
    .sort((a, b) => a.c.at - b.c.at || a.i - b.i);
  let cur = levelOf(sorted[0]?.c.level);
  let changed = -Infinity;
  for (const { c } of sorted) {
    if (!(c.at <= at)) break;
    const l = levelOf(c.level);
    if (l !== cur) {
      changed = c.at;
      cur = l;
    }
  }
  return changed;
}

/**
 * Has the open set been exactly the tile set of the level in force at `to` all through [from, to]?
 * `from` is at or after the last level change `changedAt`, so every cycle with prewarm ≥ changedAt is
 * decided by the current level; only a cycle decided before the change (the one running at `from`,
 * or the next one inside its PREWARM_MS) can still show the old level — a raise not yet in force on
 * that tile's wipe.
 */
function openSetSettled(src: OpenLevelSource, from: number, to: number, changedAt: number, layout: HexLayout): boolean {
  if (changedAt === -Infinity) return true;
  const target = levelSet(layout, openLevelAt(src, to));
  for (const t of layout.tiles) {
    const want = target.has(t.key);
    for (let k = tileCycleAt(t.phase, from); ; k++) {
      const c = tileCycleOf(t.phase, k);
      if (c.startsAt > to || c.prewarmAt >= changedAt) break;
      if (levelSet(layout, openLevelAt(src, c.prewarmAt)).has(t.key) !== want) return false;
    }
  }
  return true;
}

/**
 * Emergency raise (OPEN_LEVEL.RUSH_FILL / RUSH_HOLD_MS): the open tiles held ≥ RUSH_FILL of their
 * seats for RUSH_HOLD_MS — a sample at or before now − RUSH_HOLD_MS (the anchor) and every sample
 * since are at or above RUSH_FILL. The samples must cover the window: from the anchor through `now`
 * no two neighbours (and not the last sample and `now`) are more than RUSH_SAMPLE_GAP_MS apart, so a
 * stale anchor, two lone samples or a stalled sampler raise nothing. The window measures the current
 * level only: the anchor is at or after the last level change (openLevelChangedAt), and from the
 * anchor on every tile of the level is already open (a raise opens tiles on their own wipes, up to a
 * tile cycle later). So the next rush raise needs the raised level fully open and full for
 * RUSH_HOLD_MS — one level at a time, never two on the same samples. Samples in any order; samples
 * after `now` or with a non-finite time are ignored.
 */
export function rushRaiseDue(src: OpenLevelSource, samples: readonly FillSample[], now: number, layout: HexLayout = hexLayout()): boolean {
  const from = now - OPEN_LEVEL.RUSH_HOLD_MS;
  const seen = samples.filter((s) => Number.isFinite(s.at) && s.at <= now).sort((a, b) => a.at - b.at || a.fill - b.fill);
  let i = -1;
  while (i + 1 < seen.length && seen[i + 1]!.at <= from) i++;
  if (i < 0) return false;
  // Every sample taken at the anchor's time counts, whatever the input order.
  while (i > 0 && seen[i - 1]!.at === seen[i]!.at) i--;
  const anchor = seen[i]!.at;
  const changedAt = openLevelChangedAt(src, now);
  if (anchor < changedAt) return false;
  let prev = anchor;
  for (let j = i; j < seen.length; j++) {
    const s = seen[j]!;
    if (!(s.fill >= OPEN_LEVEL.RUSH_FILL) || s.at - prev > OPEN_LEVEL.RUSH_SAMPLE_GAP_MS) return false;
    prev = s.at;
  }
  if (now - prev > OPEN_LEVEL.RUSH_SAMPLE_GAP_MS) return false;
  return openSetSettled(src, anchor, now, changedAt, layout);
}

/** Level after the rush check: the level in force at `now`, one up when due (L3 stays). */
export function rushRaise(src: OpenLevelSource, samples: readonly FillSample[], now: number, layout: HexLayout = hexLayout()): OpenLevel {
  const current = openLevelAt(src, now);
  return current < MAX_LEVEL && rushRaiseDue(src, samples, now, layout) ? ((current + 1) as OpenLevel) : current;
}

/** Vlad's manual override (`economy_params.world.open_level_override`) is refused in the last OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS of a season. */
export function openLevelOverrideAllowed(now: number, seasonEndsAt: number): boolean {
  return now < seasonEndsAt - OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS * DAY;
}
