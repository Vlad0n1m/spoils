/**
 * GS P-2 "впервые найдено" for fungible loot (docs/GUILD_SEASON_RULES.md §2.3; HW §7.5 "хлам … несут foundBy на стаке"):
 * the units of each tracked def (junk; resources carry their own per-unit book, sim/res-book.ts) a human first took from the game
 * this session — out of a container, an NPC body, an airdrop / cache / personal crate, or off the map's own floor — and
 * still holds. A stack taken from a human body or picked up from another human's drop is not this human's find; a
 * human's own drop picked up again is (up to what they dropped as found). On the way out, PlayerExitReport.extracted
 * junk lines carry `foundQty` (≤ qty): the web counts only those units into the session's loot value (lib/season).
 *
 * Kept per runtime, never in BattleState (the client merges stacks as before — the split lives here, not on the
 * stack the client sees). Dog tags are never "found loot" (P-2: "Жетоны … в лут не входят").
 */
import { itemDef, type SettledItem } from "@extract/shared";
import type { PlayerRuntime } from "./types.js";

/**
 * Item categories whose stacks carry the find mark. Not resources: WP-10 tracks each resource unit by its lot in
 * sim/res-book.ts (the acq chain, GS P-4 points 1–2), which the find mark cannot express.
 */
export const FOUND_TRACKED_CATS: ReadonlySet<string> = new Set(["junk"]);

/** Where a stack came from: the game (a find), another human, or this human's own earlier drop. */
export type FindSource = "game" | "human" | "own";

export interface FoundBook {
  /** def → units held that this human found. */
  have: Map<string, number>;
  /** def → found units this human dropped (a re-pick gives them back). */
  dropped: Map<string, number>;
}

export function foundTracked(def: string): boolean {
  const d = itemDef(def);
  return !!d && !d.unique && FOUND_TRACKED_CATS.has(d.cat) && d.id !== "junk_dogtag";
}

function bookOf(rt: PlayerRuntime): FoundBook {
  return (rt.found ??= { have: new Map(), dropped: new Map() });
}

const add = (m: Map<string, number>, k: string, v: number) => {
  const n = (m.get(k) ?? 0) + v;
  if (n > 0) m.set(k, n);
  else m.delete(k);
};

/** `qty` units of `def` went into `rt`'s inventory from `source`. */
export function onFungibleTaken(rt: PlayerRuntime, def: string, qty: number, source: FindSource): void {
  if (rt.isNpc || !(qty > 0) || !foundTracked(def) || source === "human") return;
  const b = bookOf(rt);
  if (source === "game") {
    add(b.have, def, qty);
    return;
  }
  const back = Math.min(qty, b.dropped.get(def) ?? 0);
  if (back > 0) {
    add(b.have, def, back);
    add(b.dropped, def, -back);
  }
}

/** `qty` units of `def` left `rt`'s inventory onto the ground (a drop, an overflow): found units leave first. */
export function onFungibleDropped(rt: PlayerRuntime, def: string, qty: number): void {
  if (rt.isNpc || !(qty > 0) || !foundTracked(def) || !rt.found) return;
  const out = Math.min(qty, rt.found.have.get(def) ?? 0);
  if (out <= 0) return;
  add(rt.found.have, def, -out);
  add(rt.found.dropped, def, out);
}

/**
 * Hex hop (WP-8, HW §7.5): the find marks of the session's lines across a gate. `lineFoundQty` gives a carried line its
 * TransitItem.foundQty out of `left` (a copy of the book's `have`, allocated in line order like markFound); room B puts
 * them back with `carryFound`, so junk found in an earlier leg is still the session's find at the exit (GS P-2). Units
 * the raider dropped in A stay with A (`dropped` does not cross: a re-pick there in a later leg is not a find again).
 */
export function lineFoundQty(left: Map<string, number>, def: string, qty: number): number {
  if (!foundTracked(def)) return 0;
  const f = Math.min(qty, left.get(def) ?? 0);
  if (f > 0) left.set(def, (left.get(def) ?? 0) - f);
  return Math.max(0, f);
}

/** Room B: `qty` units of a carried line of `def` were this session's finds in an earlier leg (TransitItem.foundQty). */
export function carryFound(rt: PlayerRuntime, def: string, qty: number): void {
  if (rt.isNpc || !(qty > 0) || !foundTracked(def)) return;
  add(bookOf(rt).have, def, Math.floor(qty));
}

/**
 * The exit report's extracted lines with `foundQty` on every tracked fungible line (0 when none of it was found here),
 * allocated from the book in line order. Lines of other kinds pass unchanged.
 */
export function markFound(rt: PlayerRuntime, lines: SettledItem[]): SettledItem[] {
  const left = new Map(rt.found?.have ?? []);
  return lines.map((l) => {
    if (l.uid || !foundTracked(l.def)) return l;
    const f = Math.min(l.qty, left.get(l.def) ?? 0);
    if (f > 0) left.set(l.def, (left.get(l.def) ?? 0) - f);
    return { ...l, foundQty: f };
  });
}
