import type { DestroyReason } from "@extract/shared";
import type { Tx } from "./db";
import { applyMoves, lockItems, nextOf, type PlannedMove } from "./transition";

/**
 * Loot v2 (docs/HEX_WORLD.md §10.12; WP-3): an item that leaves a raid without its owner is destroyed —
 * there is no lost pool any more. Journal reasons are the rules book's DestroyReason (break | mia |
 * expire | armor_zero | wear_zero) plus the settlement's own: `guest` (a guest extracted a row it can
 * never own), `void` (a voided raid's item no loadout holds), `sweep` (an in-raid row no report named).
 */
export type DestroyEventReason = DestroyReason | "guest" | "void" | "sweep";

export interface DestroyCandidate {
  id: string;
  /** Durability % the game server reported (min with the DB value, never raises it). */
  reportedPct?: number;
  reason: DestroyEventReason;
  /** item_events ref_id (the entryId at an exit, the matchId at the end). */
  refId: string;
}

export interface DestroyResult {
  destroyed: string[];
  /** Unknown uids, or rows not in_raid in this match (already settled / never this match's). */
  skipped: string[];
}

/**
 * Destroys in-raid rows of `matchId`, set-based (one lock statement, one batch of moves): every move is
 * guarded by state = in_raid AND match_id = matchId, so a replayed report finds nothing to move and a
 * candidate listed twice is skipped the second time.
 */
export async function destroyInRaid(tx: Tx, matchId: string, cands: readonly DestroyCandidate[]): Promise<DestroyResult> {
  const out: DestroyResult = { destroyed: [], skipped: [] };
  if (cands.length === 0) return out;
  const rows = await lockItems(tx, cands.map((c) => c.id));
  const moves: PlannedMove[] = [];
  for (const c of cands) {
    const it = rows.get(c.id.toLowerCase());
    if (!it || it.state !== "in_raid" || it.matchId !== matchId) {
      out.skipped.push(c.id);
      continue;
    }
    const dur = c.reportedPct !== undefined && Number.isFinite(c.reportedPct) ? Math.min(it.durability, c.reportedPct) : it.durability;
    const patch = { state: "destroyed" as const, ownerId: null, matchId: null, loadoutId: null, durability: Math.max(0, dur) };
    rows.set(it.id, nextOf(it, patch));
    moves.push({ it, patch, ev: { reason: c.reason, refId: c.refId } });
    out.destroyed.push(it.id);
  }
  await applyMoves(tx, moves);
  return out;
}
