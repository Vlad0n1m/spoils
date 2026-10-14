/**
 * Seats of a tile room (HW §7.4): W is the only arbiter. `tileSeats` is the one function the lobby join
 * and (WP-8) the hop reserve call, inside their transaction, under `FOR NO KEY UPDATE` of the target's
 * raids row — so two concurrent claims on one room serialize and never pass SEAT.CAP or the side's quota.
 * Held = the room heartbeat's seat holders + live seat_claims (lobby tickets, hop reserves, party holds).
 * The error is only ever on the safe side: for a few seconds after an admission the player is counted
 * twice (the claim lingers SEAT.CLAIM_LINGER_MS to cover the heartbeat delay).
 */
import { sql } from "drizzle-orm";
import { SEAT, seatRefusal, sideKey, type SeatRefusal, type TileTier } from "@extract/shared";
import type { Tx } from "../inventory/db";

/**
 * The side of a session (HW §9.4, plan §5 p. 125) — one definition for the lobby claim (hexJoin), the entry
 * (raids/enter) and the hop reserve (WP-8): the player's guild, else the guild most of its party mates are
 * in, else "u:<userId>". `guildId` = the player's own guild when the caller already read it.
 */
export async function sessionSide(tx: Pick<Tx, "execute">, userId: string, guildId: string | null): Promise<string> {
  if (guildId) return sideKey(guildId, null, userId);
  const r = await tx.execute<{ guild_id: string }>(sql`
    select g.guild_id from party_members me
    join party_members pm on pm.party_id = me.party_id and pm.user_id <> me.user_id
    join guild_members g on g.user_id = pm.user_id
    where me.user_id = ${userId}
    group by g.guild_id order by count(*) desc, g.guild_id limit 1`);
  return sideKey(null, r.rows[0]?.guild_id ?? null, userId);
}

export interface TileSeats {
  matchId: string;
  worldId: string;
  tileKey: string;
  tileCycle: number;
  tier: TileTier;
  /** The room runs an event this cycle (SEAT.RIVAL_EXTRA for small sides). */
  eventTile: boolean;
  held: number;
  sideHeld: number;
  /** Runtime indexes the room has left (heartbeat), minus the live claims; null without a heartbeat. */
  runtimesSpare: number | null;
}

/**
 * Seats of the running tile room `matchId` for `side` at `now`, with the raids row locked FOR NO KEY
 * UPDATE (the caller's transaction). null when the row is not a running tile room.
 */
export async function tileSeats(tx: Tx, matchId: string, side: string, tier: TileTier, now: number): Promise<TileSeats | null> {
  const r = await tx.execute<{ world_id: string; tile_key: string; tile_cycle: number; status: string; kind: string; site_kind: string | null }>(sql`
    select world_id, tile_key, tile_cycle, status, kind, site_kind from raids where match_id = ${matchId} for no key update`);
  const row = r.rows[0];
  if (!row || row.kind !== "tile" || row.status !== "running") return null;
  const hb = await tx.execute<{ seat_holders: number; side_n: number | null; runtimes_left: number }>(sql`
    select seat_holders, (by_side ->> ${side})::int as side_n, runtimes_left from room_heartbeats where match_id = ${matchId}`);
  const c = await tx.execute<{ seats: number; side_seats: number }>(sql`
    select coalesce(sum(seats), 0)::int as seats, coalesce(sum(seats) filter (where side = ${side}), 0)::int as side_seats
    from seat_claims where match_id = ${matchId} and expires_at > ${new Date(now)}`);
  const h = hb.rows[0];
  return {
    matchId,
    worldId: row.world_id,
    tileKey: row.tile_key,
    tileCycle: Number(row.tile_cycle),
    tier,
    eventTile: !!row.site_kind && row.site_kind !== "idle",
    held: Number(h?.seat_holders ?? 0) + Number(c.rows[0]?.seats ?? 0),
    sideHeld: Number(h?.side_n ?? 0) + Number(c.rows[0]?.side_seats ?? 0),
    runtimesSpare: h ? Number(h.runtimes_left) - Number(c.rows[0]?.seats ?? 0) : null,
  };
}

/**
 * The seat rule on a tileSeats reading (seatRefusal, shared), and the runtime spare (HW §7.4): a new
 * session only while the room's runtimes_left − claims ≥ SEAT.RUNTIME_SPARE (no heartbeat yet: no check).
 */
export function seatVerdict(s: TileSeats, via: "lobby" | "gate", need = 1): SeatRefusal | null {
  if (s.runtimesSpare !== null && s.runtimesSpare - need < SEAT.RUNTIME_SPARE) return "tile_full";
  return seatRefusal({ tier: s.tier, via, held: s.held, sideHeld: s.sideHeld, need, eventTile: s.eventTile });
}

/** Drops the user's lobby claim (a new PLAY replaces it; a failed join gives it back). */
export async function dropLobbyClaim(tx: Pick<Tx, "execute">, userId: string): Promise<void> {
  await tx.execute(sql`delete from seat_claims where user_id = ${userId} and kind = 'lobby'`);
}

/**
 * A lobby seat claim for the ticket's entry (SEAT.LOBBY_CLAIM_TTL_MS, or `ttlMs`): one per user, a new one
 * replaces the old. Call after tileSeats + seatVerdict in the same transaction. An upsert on the one-per-user
 * index (seat_claims_user_lobby): two PLAYs of one player at once (a double tap, two tabs) lock different rows
 * or none, and a delete-then-insert would let the second fail on the unique index with a 500.
 */
export async function claimLobbySeat(
  tx: Pick<Tx, "execute">,
  s: Pick<TileSeats, "matchId" | "worldId" | "tileKey" | "tileCycle">,
  a: { userId: string; side: string; entryId: string; seats?: number; ttlMs?: number },
  now: number,
): Promise<void> {
  await tx.execute(sql`
    insert into seat_claims (world_id, tile_key, tile_cycle, match_id, user_id, side, kind, seats, entry_id, expires_at, created_at)
    values (${s.worldId}, ${s.tileKey}, ${s.tileCycle}, ${s.matchId}, ${a.userId}, ${a.side}, 'lobby', ${Math.max(1, a.seats ?? 1)},
      ${a.entryId}, ${new Date(now + (a.ttlMs ?? SEAT.LOBBY_CLAIM_TTL_MS))}, ${new Date(now)})
    on conflict (user_id) where kind = 'lobby' do update set
      world_id = excluded.world_id, tile_key = excluded.tile_key, tile_cycle = excluded.tile_cycle, match_id = excluded.match_id,
      side = excluded.side, seats = excluded.seats, entry_id = excluded.entry_id, expires_at = excluded.expires_at,
      created_at = excluded.created_at`);
}

/** The entry was admitted: its claim lingers SEAT.CLAIM_LINGER_MS more (until the heartbeat shows it). Returns whether one existed. */
export async function lingerClaim(tx: Pick<Tx, "execute">, entryId: string, now: number): Promise<boolean> {
  const r = await tx.execute(sql`
    update seat_claims set expires_at = ${new Date(now + SEAT.CLAIM_LINGER_MS)}
    where entry_id = ${entryId} and expires_at > ${new Date(now)}`);
  return (r.rowCount ?? 0) > 0;
}

/** Deletes claims that expired before `now` (W's world minute). */
export async function expireClaims(db: Pick<Tx, "execute">, now: number): Promise<number> {
  const r = await db.execute(sql`delete from seat_claims where expires_at <= ${new Date(now)}`);
  return r.rowCount ?? 0;
}
