/**
 * `First crossing` on the game server (WP-8; docs/HEX_WORLD.md §8.5, shared quests.ts FIRST_CROSSING): the newcomer's
 * quest right after the first extraction, for a session W admitted with EntryResponse.firstCrossing.
 *   0 cross a gate into a NEWBIE.FIRST_CROSSING_TIER tile with NEWBIE.FIRST_CROSSING_MIN_LEFT_MS or more to its wipe
 *     (the client lights the gates);
 *   1 open NEWBIE.FIRST_CROSSING_CONTAINERS marked containers there (marked at the arrival: the nearest untouched
 *     containers of the tile);
 *   2 come back to a T1 tile and extract;
 *   3 done — the exit report says so (PlayerExitReport.firstCrossing) and W grants the bound evac flare once.
 * The state crosses gates in TransitSnapshot.firstCrossing; SelfState.quest carries `fc|<step>|<opened>[|<marks>]`.
 */
import { CONTAINER_STATE, FIRST_CROSSING, NEWBIE, encodeFirstCrossing, type TransitQuest } from "@extract/shared";
import type { Match } from "./match.js";
import type { PlayerRuntime } from "./types.js";

export interface FirstCrossingState {
  step: number;
  opened: number;
  /** Marked containers of step 1 (MapData.containers index) on the tile they were marked on. */
  marks: Array<{ idx: number; x: number; y: number; done: boolean }>;
  markTile: string;
}

/** Marked containers lie within this distance of the arrival point (else the nearest anywhere on the tile). */
const MARK_NEAR_PX = 4_500;

/** Starts or restores the quest for `rt` (a lobby entry, or an arrival carrying it), then applies the arrival. */
export function fcStart(m: Match, rt: PlayerRuntime, from: TransitQuest | null): void {
  rt.fc = { step: from ? Math.max(0, Math.min(3, from.step)) : FIRST_CROSSING.CROSS, opened: from ? Math.max(0, from.opened) : 0, marks: [], markTile: "" };
  if (from) fcOnArrive(m, rt);
  fcWrite(rt);
}

/** An arrival through a gate: step 0 completes on a T2 tile with enough time left; step 1 marks this tile's containers. */
export function fcOnArrive(m: Match, rt: PlayerRuntime): void {
  const q = rt.fc;
  if (!q || !m.tile) return;
  const left = m.state.durationMs - m.clock;
  if (q.step === FIRST_CROSSING.CROSS && m.tile.tier === NEWBIE.FIRST_CROSSING_TIER && left >= NEWBIE.FIRST_CROSSING_MIN_LEFT_MS) {
    q.step = FIRST_CROSSING.CONTAINERS;
    q.opened = 0;
  }
  if (q.step === FIRST_CROSSING.CONTAINERS) {
    q.marks = [];
    q.markTile = "";
    if (m.tile.tier === NEWBIE.FIRST_CROSSING_TIER) markContainers(m, rt);
  }
  fcWrite(rt);
}

function markContainers(m: Match, rt: PlayerRuntime): void {
  const q = rt.fc!;
  const p = rt.pub;
  const cs = m.map.containers
    .map((c, idx) => ({ idx, x: c.x, y: c.y, d: Math.hypot(c.x - p.x, c.y - p.y) }))
    .filter((c) => (m.state.containerState[c.idx] ?? CONTAINER_STATE.UNTOUCHED) === CONTAINER_STATE.UNTOUCHED)
    .sort((a, b) => a.d - b.d || a.idx - b.idx);
  const near = cs.filter((c) => c.d <= MARK_NEAR_PX);
  const pick = (near.length >= NEWBIE.FIRST_CROSSING_CONTAINERS ? near : cs).slice(0, NEWBIE.FIRST_CROSSING_CONTAINERS);
  q.marks = pick.map((c) => ({ idx: c.idx, x: Math.round(c.x), y: Math.round(c.y), done: false }));
  q.markTile = m.tile?.key ?? "";
}

/** A container search counted for `rt` (containers.ts countSearch). */
export function fcOnSearched(m: Match, rt: PlayerRuntime, idx: number): void {
  const q = rt.fc;
  if (!q || q.step !== FIRST_CROSSING.CONTAINERS || q.markTile !== (m.tile?.key ?? "")) return;
  const mark = q.marks.find((k) => k.idx === idx && !k.done);
  if (!mark) return;
  mark.done = true;
  q.opened++;
  if (q.opened >= NEWBIE.FIRST_CROSSING_CONTAINERS) {
    q.step = FIRST_CROSSING.RETURN;
    q.marks = [];
  }
  fcWrite(rt);
}

/** The extraction of `rt`: step 2 on a T1 tile completes the quest. */
export function fcOnExtract(m: Match, rt: PlayerRuntime): void {
  const q = rt.fc;
  if (!q || q.step !== FIRST_CROSSING.RETURN || m.tile?.tier !== 1) return;
  q.step = FIRST_CROSSING.DONE;
  fcWrite(rt);
}

function fcWrite(rt: PlayerRuntime): void {
  const q = rt.fc;
  if (!q) return;
  const s = encodeFirstCrossing(q.step, q.opened, q.marks);
  if (rt.self.quest !== s) rt.self.quest = s;
}
