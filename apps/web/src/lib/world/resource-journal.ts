/**
 * The resource book's journal (HW §9.11 «Каждая seq: выдача, match_id, цепочка acq, судьба»; WP-10, migration 036):
 * every move of a unit — its mint, each hop A → B, the exit to a stash with its acq chain, a break, the room's end, a
 * crash's void, a donation, a market lot (list, delist, buy) — is one resource_unit_events row next to the guarded
 * UPDATE of resource_units, in the same transaction. resource_units keeps the unit's last state; this keeps its history.
 * UNIQUE (event_id, seq, reason, ref_id): a replayed move journals once, like item_events.
 *
 * Its own table, not item_events: item_events is the journal of unique items — item_id is an items row, the item_state
 * enum has no `donated` / `void`, and the nightly item checks (lib/admin/invariants.ts `item_journal`, `state_counts`)
 * compare every item_events row's last state with the items table, so resource units there would break them.
 */
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../inventory/db";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** Why a unit moved (the journal's reason). */
export type ResJournalReason =
  | "mint" //        null → in_raid, the room's mint post (ref: the room)
  | "mint_late" //   null → in_raid / in_stash: the mint post was still buffered, the hop or the exit wrote the row (ref: the room)
  | "hop" //         in_raid → in_raid, match_id A → B (ref: the hop)
  | "extract" //     in_raid → in_stash, owner = the extractor, the acq chain (ref: the exit's entry, else the room)
  | "break" //       in_raid → destroyed on death (ref: the room)
  | "expire" //      in_raid → destroyed on the ground past its time (ref: the room)
  | "mia" //         in_raid → destroyed at the room's end (ref: the room)
  | "void" //        in_raid → void: the room crashed, or a corrupt hop (ref: the room)
  | "donate" //      in_stash → donated (ref: the donation)
  | "list" //        in_stash → listed (ref: the lot)
  | "delist" //      listed → in_stash, the lot cancelled or expired (ref: the lot)
  | "buy"; //        listed → in_stash of the buyer, clean = false (ref: the lot)

export interface ResJournalMove {
  reason: ResJournalReason;
  from: string | null;
  to: string;
  /** Who: the mint's recipient, the extractor, the donor, the seller (list / delist), the buyer. */
  userId?: string | null;
  /** The room the unit is in after the move (in_raid), or the room it left. */
  matchId?: string | null;
  ref: string;
  /** The acq chain the unit carries after the move (extract). */
  acq?: readonly string[] | null;
}

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOrNull = (v: string | null | undefined): string | null => (v && uuidRe.test(v) ? v.toLowerCase() : null);

/** One journal row per unit `rows` names (an UPDATE … RETURNING event_id, seq), one statement. Returns the rows written. */
export async function journalUnits(q: Q, rows: ReadonlyArray<{ eventId: string; seq: number }>, m: ResJournalMove, at: Date): Promise<number> {
  const ok = rows.filter((r) => uuidRe.test(r.eventId) && Number.isSafeInteger(r.seq));
  if (ok.length === 0) return 0;
  const evs = `{${ok.map((r) => r.eventId.toLowerCase()).join(",")}}`;
  const seqs = `{${ok.map((r) => Math.trunc(r.seq)).join(",")}}`;
  const acq = m.acq && m.acq.length ? `{${m.acq.map((a) => `"${a.replace(/["\\]/g, "")}"`).join(",")}}` : null;
  const r = await q.execute(sql`
    insert into resource_unit_events (event_id, seq, from_state, to_state, user_id, match_id, reason, ref_id, acq, at)
    select t.e, t.s, ${m.from}, ${m.to}, ${uuidOrNull(m.userId)}::uuid, ${uuidOrNull(m.matchId)}::uuid, ${m.reason}, ${m.ref.slice(0, 80)},
      ${acq}::text[], ${at}
    from unnest(${evs}::uuid[], ${seqs}::int[]) as t(e, s)
    on conflict (event_id, seq, reason, ref_id) do nothing`);
  return r.rowCount ?? 0;
}

/** The rows of an UPDATE … RETURNING event_id::text as event_id, seq as journalUnits takes them. */
export function unitKeys(rows: ReadonlyArray<{ event_id: string; seq: number | string }>): Array<{ eventId: string; seq: number }> {
  return rows.map((r) => ({ eventId: String(r.event_id), seq: Number(r.seq) }));
}

/** The history of one unit in the order its moves were written (id; admin, tests). */
export async function unitHistory(q: Q, eventId: string, seq: number): Promise<Array<{ reason: string; from: string | null; to: string; userId: string | null; matchId: string | null; ref: string; acq: string[] | null; at: number }>> {
  if (!uuidRe.test(eventId)) return [];
  const r = await q.execute<{ reason: string; from_state: string | null; to_state: string; user_id: string | null; match_id: string | null; ref_id: string; acq: string[] | null; at: Date | string }>(sql`
    select reason, from_state, to_state, user_id::text as user_id, match_id::text as match_id, ref_id, acq, at
    from resource_unit_events where event_id = ${eventId}::uuid and seq = ${Math.trunc(seq)} order by id`);
  return r.rows.map((x) => ({ reason: x.reason, from: x.from_state, to: x.to_state, userId: x.user_id, matchId: x.match_id, ref: x.ref_id, acq: x.acq, at: new Date(x.at).getTime() }));
}
