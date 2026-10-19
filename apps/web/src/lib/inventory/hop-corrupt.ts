/**
 * A hop whose snapshot does not add up (WP-8; docs/HEX_WORLD.md §7.6 step 8 «B сверяет itemsHash; расхождение — отказ и
 * флаг severity 3»): never placed in B. Either W finds it at the arrive (the snapshot it holds against its own itemsHash
 * and the hash the commit stored), or room B does (what it received; POST /api/raids/hop/corrupt). Both settle it here,
 * once per hop:
 *   - the hop closes (`arrived`, reason `corrupt`): no rejoin, no transit ticket, no claim by B leads back into it;
 *   - the session is voided in B — nothing of it is the player's fault: what is in B (its gear, a commit moved it there)
 *     comes back to the stash, the loadout's fungibles only at leg 0, finds are lost (the void of a crashed host);
 *   - an A-13 `transit_conservation` flag with severity 3 in its evidence (a human looks at it) and an alert.
 * Lock order as every hop transaction (hop.ts): room B (FOR SHARE) → the hop → the entry → the loadout → items.
 */
import { sql } from "drizzle-orm";
import type { HopArriveRequest, HopCorruptRequest, HopCorruptResponse } from "@extract/shared";
import type { Db } from "./db";
import { arriveHop, lockEntry, lockHop, type ArriveOutcome } from "./hop";
import { voidEntryTx } from "./raids";
import { voidUnits } from "../world/resource-events";
import { isUuid } from "./transition";
import { raiseFlags, weekKey } from "../integrity/flags";
import { sendAlert } from "../integrity/alert";
import { seasonAt } from "../season/config";

/** Severity of the flag (HW §7.6 step 8). */
export const CORRUPT_SEVERITY = 3;

/** Who found it: room B (what it received) or W at the arrive (what it holds). */
export type CorruptBy = "B" | "W";

/** Settles hop `req.hopId` into room `req.matchId` as corrupt (module doc). Idempotent: a repeat is `ignored`. */
export async function corruptHop(db: Db, req: HopCorruptRequest, now: number, by: CorruptBy = "B", arrivedBy: "client" | "server" = "server"): Promise<HopCorruptResponse> {
  if (!isUuid(req.hopId) || !isUuid(req.matchId)) return { status: "ignored" };
  const season = await seasonAt(db, now);
  const out = await db.transaction(async (tx) => {
    await tx.execute(sql`select match_id from raids where match_id = ${req.matchId} for share`);
    const hop = await lockHop(tx, req.hopId);
    if (!hop || !hop.to_match || hop.to_match.toLowerCase() !== req.matchId.toLowerCase()) return null;
    if (hop.reason === "corrupt") return null;
    if (hop.state !== "committed" && hop.state !== "arrived") return null;
    const entry = await lockEntry(tx, hop.entry_id);
    await tx.execute(sql`
      update raid_hops set state = 'arrived', reason = 'corrupt', arrived_at = coalesce(arrived_at, ${new Date(now)}),
        arrived_by = coalesce(arrived_by, ${arrivedBy}), closed_at = ${new Date(now)}
      where hop_id = ${hop.hop_id}`);
    await tx.execute(sql`delete from seat_claims where entry_id = ${hop.entry_id} and kind = 'hop'`);
    let voided = false;
    if (entry && entry.status === "active" && entry.match_id.toLowerCase() === hop.to_match.toLowerCase() && Number(entry.leg_no) === Number(hop.leg_no) + 1) {
      await voidEntryTx(tx, hop.to_match, { entry_id: entry.entry_id, user_id: entry.user_id, loadout_id: entry.loadout_id, leg_no: Number(entry.leg_no) }, new Date(now));
      await tx.execute(sql`update raid_legs set left_at = coalesce(left_at, ${new Date(now)}) where entry_id = ${entry.entry_id} and leg_no = ${Number(entry.leg_no)}`);
      // WP-10 (HW §9.9): the resource units the commit moved into B with this session are void (never placed in B).
      await voidUnits(tx, hop.to_match, hop.snapshot?.res ?? [], new Date(now));
      voided = true;
    }
    const [flag] = await raiseFlags(
      tx,
      [
        {
          detector: "transit_conservation",
          subjectKind: "user",
          subjectId: `${hop.user_id}@${hop.hop_id}`,
          side: "self",
          windowKey: weekKey(now),
          userIds: [hop.user_id],
          seasonId: season.pointsId,
          evidence: { hopId: hop.hop_id, severity: CORRUPT_SEVERITY, kind: req.reason, by, matchId: hop.to_match, got: req.got ?? null, want: req.want ?? null, voided },
        },
      ],
      new Date(now),
    );
    return { hopId: hop.hop_id, userId: hop.user_id, voided, flagId: flag?.id ?? null };
  });
  if (!out) return { status: "ignored" };
  void sendAlert(`severity ${CORRUPT_SEVERITY}: hop ${out.hopId} into ${req.matchId}: the snapshot does not add up (${req.reason}, found by ${by}); flag #${out.flagId}, session ${out.voided ? "voided" : "already settled"}`);
  return { status: out.voided ? "voided" : "ignored" };
}

/** POST hop/arrive: arriveHop, and a snapshot W finds corrupt is settled at once (the refusal stays the answer). */
export async function arriveHopChecked(db: Db, req: HopArriveRequest, now: number): Promise<ArriveOutcome> {
  const r = await arriveHop(db, req, now);
  if (r.corrupt) await corruptHop(db, { hopId: req.hopId, matchId: req.matchId, reason: "items_hash", got: r.corrupt.got, want: r.corrupt.want }, now, "W", req.by);
  return r;
}
