/**
 * The hop through a gate on W (WP-8; docs/HEX_WORLD.md §7.4–§7.6): W is the only arbiter of a hop. Four host calls
 * (HMAC, app/api/raids/hop/*), each idempotent on `hopId`:
 *
 *   reserve  A asks for a seat in B for one session (seats, the side's quota, the stake, arrivals, rate limits, the map
 *            hash, B alive and far enough from its wipe) → a `reserved` row and a seat claim (HOP.RESERVE_TTL_MS).
 *   commit   A froze the raider and sends the TransitSnapshot: the ONLY step that moves anything — the session's
 *            uniques in_raid of A → B (the finds the game created get their rows here), the loadout, the entry
 *            (match_id B, tile, leg_no + 1), the legs (leg A closed with its report, leg B opened), the leg's kills.
 *            The answer — a one-time transit ticket — is stored: a repeat and a late abort get it again.
 *   abort    A gave up waiting: reserved → aborted (the claim goes); already committed → the commit's answer (A moves
 *            the raider to B instead of unfreezing). A reserve W never saw leaves a tombstone.
 *   arrive   B's admission (the transit ticket's join, or B itself after HOP.ARRIVE_GRACE_MS): committed → arrived,
 *            once, with the snapshot; a repeat gets `already_arrived` and B rejoins the live runtime.
 *
 * Lock order of every hop transaction (deadlock-free with raids/end and the voids, which lock their room first):
 * raids rows A and B (by match id: FOR SHARE; the reserve takes B FOR NO KEY UPDATE right here — the seats mode of
 * tileSeats, never an upgrade later) → the hop(s) → the entry → seat claims → the loadout → items by id. The spec writes
 * «хоп → запись → raids A и B»; the rooms come first here because applyEnd(A) and the voids lock the room first and the
 * hops after it (plan §5 decision 541). arrive and the sweeper lock no room: the hop, then the entry.
 */
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  BOSS_KINDS,
  BUDGET,
  GATE,
  GATE_FLAG,
  HOP,
  PARTY,
  SERVER,
  NEWBIE,
  SEAT,
  abortVerdict,
  arriveVerdict,
  commitVerdict,
  drainGateOpen,
  gateKitCents,
  hopClosedReason,
  hexLayout,
  itemDef,
  itemsHashOf,
  layoutTile,
  parseTileKey,
  slotBetween,
  snapshotHashOk,
  stakeCentsOf,
  stakeItemsOf,
  tileCycleNow,
  tileOpenState,
  type EntryResponse,
  type GateDeny,
  type HopAbortRequest,
  type HopAbortResponse,
  type HopArriveRequest,
  type HopArriveResponse,
  type HopCommitRequest,
  type HopCommitResponse,
  type HopCommitted,
  type HopRefusal,
  type HopSettled,
  type HopReserveRequest,
  type HopReserveResponse,
  type HopRoute,
  type ItemLike,
  type LegBossHit,
  type TileTier,
  type TransitItem,
  type TransitSnapshot,
} from "@extract/shared";
import { itemEvents, items } from "../../db/schema";
import type { Db, Tx } from "./db";
import { hopResources } from "../world/resource-events";
import { applyMoves, isUuid, lockItems, type PlannedMove } from "./transition";
import { destroyInRaid } from "./destroy";
import { signJoinTicket } from "../join-ticket";
import { seatVerdict, tileSeats } from "../world/seats";
import { seatDenied } from "../world/metrics";
import { maintenancePhaseAt, readMaintenance } from "../world/flags";
import { levelSource } from "../world/open-level";
import { sendAlert } from "../integrity/alert";

const NIL_UUID = "00000000-0000-0000-0000-000000000000";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** A raids row of a tile room as the hop reads it. */
type RoomRow = {
  match_id: string;
  room_id: string | null;
  status: string;
  kind: string;
  world_id: string | null;
  tile_key: string | null;
  tile_cycle: number | null;
  layout_id: string | null;
  map_id: string;
  map_hash: string | null;
  host_path: string | null;
  protocol_v: number | null;
  ends_at: Date | string;
  started_at: Date | string;
  mode: "live" | "demo";
};

const ROOM_COLS = sql`match_id, room_id, status, kind, world_id, tile_key, tile_cycle, layout_id, map_id, map_hash, host_path, protocol_v, ends_at, started_at, mode`;

type EntryRow = {
  entry_id: string;
  match_id: string;
  user_id: string;
  status: string;
  leg_no: number;
  loadout_id: string | null;
  guild_id: string | null;
  guest: boolean;
  tile_key: string | null;
  world_id: string | null;
  party_id: string | null;
  created_at: Date | string;
  response: EntryResponse | null;
};

type HopRow = {
  hop_id: string;
  entry_id: string;
  user_id: string;
  world_id: string | null;
  leg_no: number;
  from_match: string;
  to_match: string | null;
  from_tile: string | null;
  to_tile: string | null;
  slot: number | null;
  party_id: string | null;
  side: string | null;
  state: "reserved" | "committed" | "arrived" | "aborted" | "expired";
  reserved_at: Date | string;
  committed_at: Date | string | null;
  closed_at: Date | string | null;
  snapshot: TransitSnapshot | null;
  response: HopCommitted | null;
  items_hash?: string | null;
  reason?: string | null;
};

const ms = (d: Date | string | null | undefined): number => (d ? new Date(d).getTime() : 0);

function route(b: RoomRow): HopRoute {
  return {
    toMatch: b.match_id,
    roomId: b.room_id ?? "",
    hostPath: b.host_path ?? "",
    tileKey: b.tile_key ?? "",
    mapId: b.map_id,
    mapHash: b.map_hash ?? "",
  };
}

const deny = (d: GateDeny, extra: { have?: number; need?: number; waitMs?: number } = {}): HopReserveResponse => ({ status: "denied", deny: d, ...extra });

async function lockRooms(tx: Tx, ids: readonly string[]): Promise<Map<string, RoomRow>> {
  const uniq = [...new Set(ids.filter(isUuid).map((x) => x.toLowerCase()))].sort();
  if (uniq.length === 0) return new Map();
  const r = await tx.execute<RoomRow>(sql`
    select ${ROOM_COLS} from raids where match_id in (${sql.join(uniq.map((u) => sql`${u}::uuid`), sql`, `)})
    order by match_id for share`);
  return new Map(r.rows.map((x) => [String(x.match_id).toLowerCase(), x]));
}

/**
 * Rooms locked in id order, each in its own mode: `share` (FOR SHARE) or `seats` (FOR NO KEY UPDATE — the mode of
 * tileSeats, so the reserve takes B's row once, up front, and never upgrades it).
 */
async function lockRoomsAs(tx: Tx, want: ReadonlyArray<{ id: string; mode: "share" | "seats" }>): Promise<Map<string, RoomRow>> {
  const out = new Map<string, RoomRow>();
  const sorted = [...new Map(want.filter((w) => isUuid(w.id)).map((w) => [w.id.toLowerCase(), w.mode])).entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  for (const [id, mode] of sorted) {
    const r = await tx.execute<RoomRow>(
      mode === "seats"
        ? sql`select ${ROOM_COLS} from raids where match_id = ${id} for no key update`
        : sql`select ${ROOM_COLS} from raids where match_id = ${id} for share`,
    );
    if (r.rows[0]) out.set(id, r.rows[0]);
  }
  return out;
}

async function lockEntry(tx: Tx, entryId: string): Promise<EntryRow | null> {
  if (!isUuid(entryId)) return null;
  const r = await tx.execute<EntryRow>(sql`
    select entry_id, match_id, user_id, status, leg_no, loadout_id, guild_id::text as guild_id, guest, tile_key, world_id,
      party_id, created_at, response
    from raid_entries where entry_id = ${entryId} for update`);
  return r.rows[0] ?? null;
}

async function lockHop(tx: Tx, hopId: string): Promise<HopRow | null> {
  if (!isUuid(hopId)) return null;
  const r = await tx.execute<HopRow>(sql`select * from raid_hops where hop_id = ${hopId} for update`);
  return r.rows[0] ?? null;
}

/** The running room of `tileKey`'s current cycle on `worldId` (the newest reopen), unlocked. */
async function currentRoom(q: Q, worldId: string, layoutId: string, tileKey: string, now: number): Promise<RoomRow | null> {
  const lt = layoutTile(hexLayout(layoutId), tileKey);
  if (!lt) return null;
  const cycle = tileCycleNow(lt.phase, now).cycle;
  const r = await q.execute<RoomRow>(sql`
    select ${ROOM_COLS} from raids
    where kind = 'tile' and world_id = ${worldId} and tile_key = ${tileKey} and tile_cycle = ${cycle} and status = 'running'
    order by reopen desc limit 1`);
  return r.rows[0] ?? null;
}

async function heartbeatAt(q: Q, matchId: string): Promise<number | null> {
  const r = await q.execute<{ at: Date | string }>(sql`select at from room_heartbeats where match_id = ${matchId}`);
  return r.rows[0] ? ms(r.rows[0].at) : null;
}

/** The deterministic id of a party's seat hold on room `toMatch` (HW §7.4: one hold per (party, destination)). */
export function partyHoldId(partyId: string, toMatch: string): string {
  const h = createHash("sha256").update(`party-hold:${partyId.toLowerCase()}:${toMatch.toLowerCase()}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The commit's answer with a fresh transit ticket (one-time by hopId, so a re-signed copy admits the same hop). */
function withFreshTicket(r: HopCommitted): HopCommitted {
  const t = r.ticket;
  return {
    ...r,
    ticket: signJoinTicket({
      userId: t.userId,
      nickname: t.nickname,
      loadoutId: t.loadoutId,
      matchId: t.matchId,
      entryId: t.entryId,
      ...(t.partyId ? { partyId: t.partyId } : {}),
      ...(t.skin ? { skin: t.skin } : {}),
      worldId: t.worldId,
      tileKey: t.tileKey,
      protoV: t.protoV,
      hopId: t.hopId,
    }),
  };
}

// ============================================================================ reserve

export interface ReserveOutcome {
  res: HopReserveResponse;
  /** A seat refusal to count (tile_full_denied) after the transaction. */
  metric?: { worldId: string; tileKey: string; side: string; reason: "tile_full" | "side_full" };
}

/**
 * POST /api/raids/hop/reserve (HW §7.6 step 2). One transaction, in the lock order above: A running (FOR SHARE) and B's
 * row (FOR NO KEY UPDATE) → the session's open hops (FOR UPDATE) → the entry active in A on this leg → no open hop →
 * rate limits → B: the running room of the neighbour behind `slot`, alive, more than GATE.CLOSE_MS from its wipe, not
 * sealed, the same protocol, the client's map hash → the newcomer flags → the stake → GATE.MAX_ARRIVALS → seats
 * (tileSeats + the side's quota; a party's hold) → a `reserved` hop and its seat claim. A repeat of the same reserve
 * answers the same route.
 */
export async function reserveHop(db: Db, req: HopReserveRequest, now: number): Promise<ReserveOutcome> {
  const out = await db.transaction(async (tx): Promise<ReserveOutcome> => {
    if (!isUuid(req.fromMatch) || !isUuid(req.entryId) || !isUuid(req.hopId)) return { res: deny("busy") };
    // Lock order (decision 541): the rooms first — A and B read unlocked to learn B (the running room of the tile behind
    // the gate), then locked in id order: A FOR SHARE, B FOR NO KEY UPDATE, the mode tileSeats needs, taken here once (two
    // reserves into B that held FOR SHARE and each upgraded it later would deadlock each other).
    const a0 = (await tx.execute<RoomRow>(sql`select ${ROOM_COLS} from raids where match_id = ${req.fromMatch}`)).rows[0];
    if (!a0 || a0.kind !== "tile" || !a0.world_id || !a0.tile_key || !a0.layout_id) return { res: deny("busy") };
    const b0 = await currentRoom(tx, a0.world_id, a0.layout_id, req.toTile, now);
    const rooms = await lockRoomsAs(tx, [
      { id: a0.match_id, mode: "share" },
      ...(b0 ? [{ id: b0.match_id, mode: "seats" as const }] : []),
    ]);
    const a = rooms.get(a0.match_id.toLowerCase());
    if (!a || a.kind !== "tile" || a.status !== "running" || !a.world_id || !a.tile_key || !a.layout_id) return { res: deny("busy") };
    // Then the hops: this hop id (a repeat of this reserve, a tombstone) and the session's open ones, by hop id.
    const hops = await tx.execute<HopRow>(sql`
      select * from raid_hops where hop_id = ${req.hopId} or (entry_id = ${req.entryId} and state in ('reserved', 'committed'))
      order by hop_id for update`);
    const locked = new Set(hops.rows.map((h) => h.hop_id.toLowerCase()));
    // Then the entry.
    const entry = await lockEntry(tx, req.entryId);
    if (!entry || entry.user_id.toLowerCase() !== req.userId.toLowerCase()) return { res: deny("busy") };

    // A repeat of this reserve (its answer was lost): the same route while it is still open.
    const prev = hops.rows.find((h) => h.hop_id.toLowerCase() === req.hopId.toLowerCase());
    if (prev) {
      if (prev.state === "reserved" && prev.entry_id === entry.entry_id && prev.to_match && ms(prev.reserved_at) + HOP.RESERVE_TTL_MS > now) {
        const b = rooms.get(prev.to_match.toLowerCase()) ?? (await tx.execute<RoomRow>(sql`select ${ROOM_COLS} from raids where match_id = ${prev.to_match}`)).rows[0];
        if (b) return { res: { status: "reserved", ...route(b) } };
      }
      return { res: deny("busy") };
    }

    if (entry.status !== "active" || entry.match_id.toLowerCase() !== a.match_id.toLowerCase() || Number(entry.leg_no) !== req.legNo) return { res: deny("busy") };

    // HW §7.6: one open hop per session; a reserved one past its TTL is expired here, under its lock. An open hop the
    // lock above did not see (a reserve of this session committed in between, under the entry's lock) is `busy` too.
    for (const h of hops.rows) {
      if (h.entry_id !== entry.entry_id || (h.state !== "reserved" && h.state !== "committed")) continue;
      if (h.state === "reserved" && ms(h.reserved_at) + HOP.RESERVE_TTL_MS <= now) {
        await expireHopTx(tx, h, "ttl", now);
        continue;
      }
      return { res: deny("busy") };
    }
    const late = await tx.execute<{ hop_id: string }>(sql`
      select hop_id from raid_hops where entry_id = ${entry.entry_id} and state in ('reserved', 'committed')`);
    if (late.rows.some((h) => !locked.has(h.hop_id.toLowerCase()))) return { res: deny("busy") };

    // Rate limits (HW §7.6 HOP.RESERVE_PER_MIN, ABORT_STREAK / ABORT_PAUSE_MS).
    const recent = await tx.execute<{ reserved_at: Date | string }>(sql`
      select reserved_at from raid_hops where entry_id = ${entry.entry_id} and to_match is not null and reserved_at > ${new Date(now - 60_000)}
      order by reserved_at`);
    if (recent.rows.length >= HOP.RESERVE_PER_MIN) {
      return { res: deny("reserve_cooldown", { waitMs: Math.max(1, ms(recent.rows[0]!.reserved_at) + 60_000 - now) }) };
    }
    // «2 отмены подряд»: A's own aborts (a channel broken or given up) — a refusal of W closes a hop as expired and
    // does not count.
    const last = await tx.execute<{ state: string; reason: string | null; closed_at: Date | string | null }>(sql`
      select state, reason, closed_at from raid_hops where entry_id = ${entry.entry_id} and to_match is not null
      order by reserved_at desc limit ${HOP.ABORT_STREAK}`);
    if (last.rows.length === HOP.ABORT_STREAK && last.rows.every((h) => h.state === "aborted")) {
      const until = ms(last.rows[0]!.closed_at) + HOP.ABORT_PAUSE_MS;
      if (until > now) return { res: deny("reserve_cooldown", { waitMs: until - now }) };
    }

    // B: the neighbour behind the gate slot.
    const layout = hexLayout(a.layout_id);
    const from = parseTileKey(a.tile_key);
    const to = parseTileKey(req.toTile);
    const bt = layoutTile(layout, req.toTile);
    if (!from || !to || !bt || slotBetween(from, to) !== req.slot || !layout.byKey.get(a.tile_key)) return { res: deny("busy") };
    const tier = bt.tier as TileTier;
    const src = await levelSource(tx, a.world_id);
    if (!tileOpenState(src, req.toTile, now, layout)?.open) return { res: deny("busy") };
    // HW §15 step 3 (plan §5 p. 115): in `closing` only a gate one ring inward or T1 ↔ T1 — the host shows the rest
    // as `drain` (sim/gates.ts reads the same drainGateOpen); a reserve past it is refused here.
    const maint = maintenancePhaseAt(await readMaintenance(tx), now);
    if (maint === "closing" && !drainGateOpen(layout.byKey.get(a.tile_key)!, bt)) return { res: deny("busy") };
    const b = b0 ? rooms.get(b0.match_id.toLowerCase()) : undefined;
    if (!b || b.status !== "running" || b.kind !== "tile") return { res: deny("busy") };
    const hb = await heartbeatAt(tx, b.match_id);
    if (hb === null || now - hb > SERVER.OFFLINE_AFTER_MS) return { res: deny("busy") };
    const left = ms(b.ends_at) - now;
    if (left <= GATE.CLOSE_MS) return { res: deny("too_late") };
    if (Number(b.protocol_v ?? 0) !== Number(a.protocol_v ?? 0) || !b.map_hash || req.clientMapHash !== b.map_hash) return { res: deny("update_required") };

    // The newcomer (HW §8.5): the flags W gave the session at its lobby entry.
    const flags = Number(entry.response?.gateFlags ?? 0);
    if (flags & GATE_FLAG.FIRST_RAID) return { res: deny("first_raid") };
    if (flags & GATE_FLAG.NEWBIE && left < NEWBIE.GATE_MIN_LEFT_MS) return { res: deny("newbie") };

    // HW §7.4 «Ставка на глубину»: A's reading of the stake now; the commit checks the snapshot again.
    const need = gateKitCents(tier);
    const kit = entry.guest ? 0 : Math.max(0, Math.floor(req.kitCents));
    if (need > 0 && kit < need) return { res: deny("kit_light", { have: kit, need }) };

    const arrivals = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from raid_hops h join raids r on r.match_id = h.to_match
      where h.entry_id = ${entry.entry_id} and h.state in ('committed', 'arrived')
        and r.tile_key = ${b.tile_key} and r.tile_cycle = ${b.tile_cycle} and r.world_id = ${b.world_id}`);
    if (Number(arrivals.rows[0]?.n ?? 0) >= GATE.MAX_ARRIVALS) return { res: deny("arrivals_limit") };

    // Seats: the party's hold on B, else W's seat rule on B's row (FOR NO KEY UPDATE).
    // WP-10 (HW §9.4): a player who left the session's guild is a solo side for the rest of the session.
    const side = (await soloAfterGuildLeft(tx, entry.entry_id)) ? `u:${entry.user_id}` : (entry.response?.side ?? `u:${entry.user_id}`);
    const partyId = req.partyId && isUuid(req.partyId) ? req.partyId.toLowerCase() : entry.party_id;
    let held = false;
    if (partyId) {
      const hid = partyHoldId(partyId, b.match_id);
      const h = await tx.execute<{ seats: number; user_id: string }>(sql`
        select seats, user_id from seat_claims where id = ${hid} and kind = 'party' and expires_at > ${new Date(now)} for update`);
      const hold = h.rows[0];
      if (hold && hold.user_id !== entry.user_id && Number(hold.seats) > 0) {
        held = true;
        if (Number(hold.seats) <= 1) await tx.execute(sql`delete from seat_claims where id = ${hid}`);
        else await tx.execute(sql`update seat_claims set seats = seats - 1 where id = ${hid}`);
      }
    }
    if (!held) {
      const seats = await tileSeats(tx, b.match_id, side, tier, now);
      if (!seats) return { res: deny("busy") };
      const near = partyId ? Math.max(0, Math.min(PARTY.MAX_SIZE - 1, Math.floor(req.partyNear ?? 0))) : 0;
      const no = seatVerdict(seats, "gate", 1 + near);
      if (no) {
        const alone = near > 0 ? seatVerdict(seats, "gate", 1) : no;
        if (!alone) return { res: deny("party_no_room") };
        const metric = { worldId: b.world_id!, tileKey: b.tile_key!, side, reason: alone };
        if (alone === "side_full") {
          const cap = tier === 1 ? SEAT.CAP.T1_GATE : Math.floor(SEAT.CAP[tier] * SEAT.SIDE_SHARE);
          return { res: deny("guild_limit", { have: seats.sideHeld, need: cap }), metric };
        }
        return { res: deny("tile_full"), metric };
      }
      if (near > 0 && partyId) {
        await tx.execute(sql`
          insert into seat_claims (id, world_id, tile_key, tile_cycle, match_id, user_id, side, kind, seats, entry_id, expires_at, created_at)
          values (${partyHoldId(partyId, b.match_id)}, ${b.world_id}, ${b.tile_key}, ${b.tile_cycle}, ${b.match_id}, ${entry.user_id}, ${side},
            'party', ${near}, null, ${new Date(now + HOP.PARTY_HOLD_MS)}, ${new Date(now)})
          on conflict (id) do update set seats = excluded.seats, expires_at = excluded.expires_at, user_id = excluded.user_id`);
      }
    }

    await tx.execute(sql`
      insert into raid_hops (hop_id, entry_id, user_id, world_id, leg_no, from_match, to_match, from_tile, to_tile, slot, party_id, side,
        kit_cents, state, reserved_at)
      values (${req.hopId}, ${entry.entry_id}, ${entry.user_id}, ${a.world_id}, ${req.legNo}, ${a.match_id}, ${b.match_id}, ${a.tile_key},
        ${req.toTile}, ${req.slot}, ${partyId}, ${side}, ${kit}, 'reserved', ${new Date(now)})`);
    await tx.execute(sql`
      insert into seat_claims (world_id, tile_key, tile_cycle, match_id, user_id, side, kind, seats, entry_id, expires_at, created_at)
      values (${b.world_id}, ${b.tile_key}, ${b.tile_cycle}, ${b.match_id}, ${entry.user_id}, ${side}, 'hop', 1, ${entry.entry_id},
        ${new Date(now + HOP.RESERVE_TTL_MS)}, ${new Date(now)})`);
    return { res: { status: "reserved", ...route(b) } };
  });
  if (out.metric) await seatDenied(db, out.metric.worldId, out.metric.tileKey, out.metric.side, out.metric.reason, now);
  return out;
}

/** reserved → expired (TTL, the end of A, a refusal of the commit): the hop's seat claim goes. */
async function expireHopTx(tx: Tx, h: Pick<HopRow, "hop_id" | "entry_id" | "user_id" | "to_match" | "party_id">, reason: string, now: number): Promise<void> {
  await tx.execute(sql`
    update raid_hops set state = 'expired', closed_at = ${new Date(now)}, reason = ${reason} where hop_id = ${h.hop_id} and state = 'reserved'`);
  await dropHopClaims(tx, h);
}

async function dropHopClaims(tx: Tx, h: Pick<HopRow, "entry_id" | "user_id" | "to_match" | "party_id">): Promise<void> {
  await tx.execute(sql`delete from seat_claims where entry_id = ${h.entry_id} and kind = 'hop'`);
  // The party hold this member's reserve placed goes with its abort (HW §7.4).
  if (h.party_id && h.to_match) {
    await tx.execute(sql`delete from seat_claims where id = ${partyHoldId(h.party_id, h.to_match)} and kind = 'party' and user_id = ${h.user_id}`);
  }
}

// ============================================================================ commit

/** Find rows the commit creates get their journal row with the room that minted them (mint_conservation counts per room). */
const FIND_REASON: Record<"mint" | "field" | "alpha" | "first_raid", string> = {
  mint: "mint_found",
  field: "field_found",
  alpha: "alpha_found",
  first_raid: "first_raid",
};

function utcDayOf(now: number): Date {
  return new Date(Math.floor(now / 86_400_000) * 86_400_000);
}

/**
 * A snapshot line as W stores it for B after the commit: every unique has its row in B now (origin `loadout`), and its
 * `bound` is the row's — a find created at this commit may have been bound by W (the daily soft cap), which A could not
 * know; B builds its bound set (stake, find classes) from this flag.
 */
function keptItem(it: TransitItem, bound: boolean): TransitItem {
  const { bound: _b, ...rest } = it;
  void _b;
  return { ...rest, origin: "loadout", ...(bound ? { bound: true } : {}) };
}

/** stakeCentsOf of a snapshot's equipped gear (W's own reading at the commit; guests have none). */
export function snapshotStakeCents(s: Pick<TransitSnapshot, "items" | "guest">): number {
  if (s.guest) return 0;
  const store = new Map<string, ItemLike>();
  for (const it of s.items) {
    store.set(it.key, {
      uid: it.uid ?? "",
      def: it.def,
      qty: it.qty,
      rarity: it.rarity,
      dur: it.dur,
      mag: it.mag ?? 0,
      flags: it.flags ?? 0,
      label: it.label ?? "",
      lvl: it.lvl ?? 0,
      ref: "",
    });
  }
  const bound = new Set(s.items.filter((i) => i.uid && (i.bound || i.mintClass === "worn" || i.origin === "first_raid")).map((i) => i.uid!));
  return stakeCentsOf(stakeItemsOf(store as never, (it) => !!it.uid && bound.has(it.uid), true));
}

/** The first uid a snapshot lists more than once across `items` and `destroyed` (case-insensitive), or null. */
export function repeatedUid(s: Pick<TransitSnapshot, "items" | "destroyed">): string | null {
  const seen = new Set<string>();
  for (const it of [...s.items, ...(s.destroyed ?? [])]) {
    if (!it.uid) continue;
    const uid = it.uid.toLowerCase();
    if (seen.has(uid)) return uid;
    seen.add(uid);
  }
  return null;
}

export interface CommitOutcome {
  res: HopCommitResponse;
  /** HTTP status: 200 committed (also a repeat), 409 refused. */
  status: 200 | 409;
}

const refused = (reason: HopRefusal): CommitOutcome => ({ res: { status: "refused", reason }, status: 409 });

/**
 * POST /api/raids/hop/commit (HW §7.6 step 5). The only step that moves anything; idempotent (a committed hop
 * answers its stored route with a fresh ticket). A refusal closes a reserved hop (expired) so the session is free
 * again — A unfreezes the raider at the gate.
 */
export async function commitHop(db: Db, req: HopCommitRequest, now: number): Promise<CommitOutcome> {
  if (!isUuid(req.hopId)) return refused("unknown_hop");
  // Which rooms to lock first (lock order: rooms → hop → entry): an unlocked read, checked again under the hop's lock.
  const peek = await db.execute<{ from_match: string; to_match: string | null }>(sql`select from_match, to_match from raid_hops where hop_id = ${req.hopId}`);
  const p = peek.rows[0];
  if (!p) return refused("unknown_hop");
  const alerts: string[] = [];
  const out = await db.transaction(async (tx): Promise<CommitOutcome> => {
    const rooms = await lockRooms(tx, [p.from_match, ...(p.to_match ? [p.to_match] : [])]);
    const hop = await lockHop(tx, req.hopId);
    if (!hop || hop.from_match !== p.from_match || hop.to_match !== p.to_match) return refused("unknown_hop");
    const v = commitVerdict({ state: hop.state, reservedAt: ms(hop.reserved_at), reason: hop.reason ?? null }, now);
    if (v === "replay") return { res: withFreshTicket(hop.response!), status: 200 };
    // Committed, then closed with B before the arrival (plan §5 п. 570): settled there — no ticket into a room that is gone.
    if (v === "settled") return { res: settledOf(hop), status: 200 };
    if (v === "expire") {
      await expireHopTx(tx, hop, "ttl", now);
      return refused("expired");
    }
    if (typeof v === "object") return refused(v.refuse);
    const close = async (reason: HopRefusal): Promise<CommitOutcome> => {
      await expireHopTx(tx, hop, reason, now);
      return refused(reason);
    };

    const entry = await lockEntry(tx, hop.entry_id);
    if (!entry || entry.status !== "active" || entry.match_id !== hop.from_match || Number(entry.leg_no) !== Number(hop.leg_no)) return close("entry_moved");
    const a = rooms.get(hop.from_match.toLowerCase());
    const b = hop.to_match ? rooms.get(hop.to_match.toLowerCase()) : undefined;
    if (!a || a.status !== "running") return close("room_ended");
    if (!b || b.status !== "running" || ms(b.ends_at) - now <= HOP.COMMIT_MIN_LEFT_MS) return close("dest_closing");
    const hb = await heartbeatAt(tx, b.match_id);
    if (hb === null || now - hb > SERVER.OFFLINE_AFTER_MS) return close("dest_offline");

    const s = req.snapshot;
    if (
      s.v !== HOP.SNAPSHOT_V || s.hopId.toLowerCase() !== hop.hop_id || s.entryId.toLowerCase() !== hop.entry_id ||
      s.userId.toLowerCase() !== hop.user_id || Number(s.legNo) !== Number(hop.leg_no)
    ) {
      return close("bad_snapshot");
    }
    // One uid in two places (twice in items, or in items and destroyed) is a broken host: refused cleanly, not left to
    // applyMoves' throw and an 8 s run of 500s until the abort (plan §5 п. 574).
    const twice = repeatedUid(s);
    if (twice) {
      alerts.push(`hop ${hop.hop_id}: snapshot from ${hop.from_match} lists uid ${twice} twice — refused (bad_snapshot)`);
      return close("bad_snapshot");
    }
    if ((s.guildId ?? null)?.toLowerCase() !== (entry.guild_id ?? null)?.toLowerCase()) return close("guild_mismatch");
    if (!snapshotHashOk(s)) return close("hash_mismatch");
    const bt = b.layout_id && b.tile_key ? layoutTile(hexLayout(b.layout_id), b.tile_key) : null;
    const tier = (bt?.tier ?? 1) as TileTier;
    const need = gateKitCents(tier);
    if (need > 0 && snapshotStakeCents(s) < need) return close("kit_light");

    // Loadout, then the items by id (lockItems sorts).
    if (entry.loadout_id) await tx.execute(sql`select id from loadouts where id = ${entry.loadout_id} for update`);
    const uniques = s.items.filter((i) => i.uid && isUuid(i.uid));
    const rows = await lockItems(tx, uniques.map((i) => i.uid!));
    const moves: PlannedMove[] = [];
    const kept: TransitItem[] = [];
    const dropped: string[] = [];
    let createdToday: number | null = null;
    for (const it of s.items) {
      if (!it.uid) {
        kept.push(it);
        continue;
      }
      const uid = it.uid.toLowerCase();
      const row = isUuid(uid) ? rows.get(uid) : undefined;
      if (row && row.state === "in_raid" && row.matchId === a.match_id) {
        moves.push({ it: row, patch: { state: "in_raid", matchId: b.match_id }, ev: { reason: "hop", refId: hop.hop_id } });
        // B reads `bound` off the snapshot (its stake and find classes, HW §10.2/§10.8): W's row says it.
        kept.push(keptItem(it, row.bound || it.bound === true));
        continue;
      }
      if (!row && isUuid(uid) && (it.origin === "mint" || it.origin === "alpha" || it.origin === "first_raid")) {
        // A find the game created: its row now, in_raid in B, no owner yet (HW §7.5, §7.6 step 5).
        const isMint = it.origin === "mint";
        const by = it.foundBy && isUuid(it.foundBy) ? it.foundBy.toLowerCase() : null;
        let bound = it.origin !== "mint" || it.mintClass === "worn";
        if (!bound && by && a.mode === "live") {
          createdToday ??= Number(
            (await tx.execute<{ n: number }>(sql`
              select count(*)::int as n from items where found_by = ${by} and found_at >= ${utcDayOf(now)} and mint_class = 'tradable'`)).rows[0]?.n ?? 0,
          );
          bound = createdToday >= BUDGET.DAILY_TRADABLE_SOFT_CAP;
          createdToday++;
        }
        const ins = await tx
          .insert(items)
          .values({
            id: uid,
            defId: it.def,
            rarity: Math.max(0, Math.floor(it.rarity)),
            durability: 100,
            maxDurability: 100,
            state: "in_raid",
            ownerId: null,
            matchId: b.match_id,
            origin: isMint ? "mint" : "alpha",
            bound,
            lockRaids: 0,
            ...(isMint
              ? {
                  foundBy: by,
                  foundEntryId: it.foundEntryId && isUuid(it.foundEntryId) ? it.foundEntryId : null,
                  foundTier: Math.max(1, Math.min(4, Math.floor(it.foundTier ?? tier))),
                  foundAt: new Date(now),
                  foundWorld: a.world_id ?? "steppe",
                  mintClass: it.mintClass === "worn" ? ("worn" as const) : ("tradable" as const),
                }
              : {}),
          })
          .onConflictDoNothing()
          .returning({ id: items.id });
        if (ins.length > 0) {
          await tx.insert(itemEvents).values({
            itemId: uid,
            toState: "in_raid",
            matchId: a.match_id,
            reason: FIND_REASON[isMint ? (it.src === "field" ? "field" : "mint") : it.origin === "first_raid" ? "first_raid" : "alpha"],
            refId: hop.hop_id,
          }).onConflictDoNothing();
          // The row's class as W decided it (a mint past BUDGET.DAILY_TRADABLE_SOFT_CAP is bound): B must not count it in
          // the stake (the gates' kit, the class of its own finds) as A did not know it yet.
          kept.push(keptItem(it, bound));
          continue;
        }
      }
      // HW §7.6 step 5: a uid that does not check out is dropped from the hop, journaled and alerted.
      dropped.push(uid);
      if (row) {
        // Journaled under A (the room whose snapshot claimed it; the row stays where it is): the nightly transit check
        // finds a hop's drops by room (lib/admin/invariants/transit.ts).
        await tx.insert(itemEvents).values({
          itemId: uid,
          fromState: row.state,
          toState: row.state,
          matchId: a.match_id,
          reason: "hop_dropped",
          refId: hop.hop_id,
        }).onConflictDoNothing();
      }
    }
    await applyMoves(tx, moves);
    // What wore out in A on the way (armor at 0, a weapon worn out) is destroyed there, journaled with the hop.
    const worn = (s.destroyed ?? []).filter((i) => i.uid && isUuid(i.uid));
    if (worn.length > 0) {
      await destroyInRaid(tx, a.match_id, worn.map((i) => ({ id: i.uid!, reportedPct: 0, reason: itemDef(i.def)?.cat === "weapon" ? "wear_zero" : "armor_zero", refId: hop.hop_id })));
    }
    if (dropped.length) alerts.push(`hop ${hop.hop_id}: dropped ${dropped.length} uid(s) that did not check out (${dropped.slice(0, 4).join(", ")})`);
    // WP-10 (HW §9.9): the resource units move A → B with the session; a seq that is not in A is dropped from the hop
    // (`hop_dropped`, alerted by hopResources) and leaves the stored snapshot, so B's itemsHash check sees what moved.
    const resMove = await hopResources(tx, { fromMatch: a.match_id, toMatch: b.match_id, worldId: a.world_id ?? "", hopId: hop.hop_id }, s.res ?? [], new Date(now));
    const lost = new Set(resMove.dropped.map((d) => `${d.ev.toLowerCase()}:${d.seq}`));
    const keptRes = (s.res ?? [])
      .map((r) => ({ ...r, seqs: r.seqs.filter((q) => !lost.has(`${r.ev.toLowerCase()}:${q}`)) }))
      .filter((r) => r.seqs.length > 0);

    if (entry.loadout_id) {
      await tx.execute(sql`update loadouts set match_id = ${b.match_id} where id = ${entry.loadout_id} and status = 'in_raid'`);
    }
    // Legs: leg A closes with its report (opened at the lobby entry when it is leg 0), leg B opens.
    const legNo = Number(hop.leg_no);
    await tx.execute(sql`
      insert into raid_legs (entry_id, leg_no, match_id, tile_key, tier, hop_id, entered_at)
      values (${entry.entry_id}, ${legNo}, ${a.match_id}, ${a.tile_key}, ${s.leg.tier}, null, ${new Date(ms(entry.created_at))})
      on conflict (entry_id, leg_no) do nothing`);
    await tx.execute(sql`
      update raid_legs set left_at = ${new Date(now)}, left_hop_id = ${hop.hop_id}, leg = ${JSON.stringify(s.leg)}::jsonb
      where entry_id = ${entry.entry_id} and leg_no = ${legNo}`);
    await tx.execute(sql`
      insert into raid_legs (entry_id, leg_no, match_id, tile_key, tier, hop_id, entered_at)
      values (${entry.entry_id}, ${legNo + 1}, ${b.match_id}, ${b.tile_key}, ${tier}, ${hop.hop_id}, ${new Date(now)})
      on conflict (entry_id, leg_no) do nothing`);
    await insertLegKills(tx, { entryId: entry.entry_id, legNo, killerId: entry.user_id, matchId: a.match_id, tileKey: a.tile_key, startedAt: ms(a.started_at) }, s.leg.kills);
    await insertLegBossHits(tx, { entryId: entry.entry_id, legNo, matchId: a.match_id, tier: s.leg.tier }, s.leg.bossHits ?? [], s.leg.stats?.bossKills ?? 0, now);
    await tx.execute(sql`
      update raid_entries set match_id = ${b.match_id}, tile_key = ${b.tile_key}, world_id = ${b.world_id}, leg_no = ${legNo + 1}
      where entry_id = ${entry.entry_id}`);

    const stored: TransitSnapshot = { ...s, items: kept, res: keptRes, itemsHash: itemsHashOf(kept, keptRes) };
    const nick = await tx.execute<{ nickname: string }>(sql`select nickname from users where id = ${entry.user_id}`);
    const ticket = signJoinTicket({
      userId: entry.user_id,
      nickname: nick.rows[0]?.nickname ?? s.nickname,
      loadoutId: entry.loadout_id ?? "",
      matchId: b.match_id,
      entryId: entry.entry_id,
      ...(s.partyId && isUuid(s.partyId) ? { partyId: s.partyId } : {}),
      ...(s.skin ? { skin: s.skin } : {}),
      worldId: b.world_id ?? undefined,
      tileKey: b.tile_key ?? undefined,
      protoV: Number(b.protocol_v ?? 0),
      hopId: hop.hop_id,
    });
    const response: HopCommitted = { status: "committed", ticket, ...route(b) };
    await tx.execute(sql`
      update raid_hops set state = 'committed', committed_at = ${new Date(now)}, snapshot = ${JSON.stringify(stored)}::jsonb,
        response = ${JSON.stringify(response)}::jsonb, items_hash = ${stored.itemsHash}
      where hop_id = ${hop.hop_id}`);
    // The seat stays claimed until B shows the arrival (B claims it itself after HOP.ARRIVE_GRACE_MS).
    await tx.execute(sql`
      update seat_claims set expires_at = ${new Date(now + HOP.ARRIVE_GRACE_MS + SEAT.CLAIM_LINGER_MS)}
      where entry_id = ${entry.entry_id} and kind = 'hop'`);
    return { res: response, status: 200 };
  });
  for (const a of alerts) {
    console.error(`[hop] ${a}`);
    void sendAlert(`[hop] ${a}`);
  }
  return out;
}

/** raid_kills of one leg (seq = order in the report); `startedAt` = the room's clock 0 in W ms. */
export async function insertLegKills(
  tx: Pick<Tx, "execute">,
  leg: { entryId: string; legNo: number; killerId: string; matchId: string; tileKey: string | null; startedAt: number },
  kills: TransitSnapshot["leg"]["kills"],
): Promise<void> {
  let seq = 0;
  for (const k of kills.slice(0, 64)) {
    seq++;
    if (!isUuid(k.victimUserId)) continue;
    await tx.execute(sql`
      insert into raid_kills (entry_id, leg_no, seq, killer_id, victim_id, victim_entry_id, match_id, tile_key, tier, at_ms,
        victim_stake_cents, victim_on_map_ms, victim_dmg, at)
      values (${leg.entryId}, ${leg.legNo}, ${seq}, ${leg.killerId}, ${k.victimUserId}, ${k.victimEntryId && isUuid(k.victimEntryId) ? k.victimEntryId : null},
        ${leg.matchId}, ${leg.tileKey}, ${k.tier}, ${Math.max(0, Math.floor(k.atMs))}, ${Math.max(0, Math.floor(k.victimStakeCents))},
        ${Math.max(0, Math.floor(k.victimOnMapMs))}, ${Math.max(0, Math.floor(k.victimDmgDealt))}, ${new Date(leg.startedAt + Math.max(0, Math.floor(k.atMs)))})
      on conflict (entry_id, leg_no, seq) do nothing`);
  }
}

/** A leg lists at most this many boss lives (a bug guard; GS P-10 caps the row anyway). */
const LEG_BOSS_HITS_MAX = 16;

/**
 * raid_boss_hits of one leg (HW §7.5, GS P-6): the bosses the leg's room says the session hit (LegBossHit), one row per
 * boss life. A room that reports kills but no hits (an older host; current hosts send damage shares, death.ts) gets
 * the Steppe adapter's reading: each boss kill of the leg is one hit of share 1 on a boss of the leg's tier, `boss_id`
 * `<matchId>#kill<n>` (deterministic, so a repeat writes nothing new). Idempotent (primary key).
 */
export async function insertLegBossHits(
  tx: Pick<Tx, "execute">,
  leg: { entryId: string; legNo: number; matchId: string; tier: number },
  hits: readonly LegBossHit[],
  bossKills: number,
  now: number,
): Promise<void> {
  const tier = Math.max(1, Math.min(4, Math.floor(leg.tier) || 1));
  const kills = Math.max(0, Math.min(LEG_BOSS_HITS_MAX, Math.floor(Number(bossKills)) || 0));
  const rows: Array<{ bossId: string; kind: string | null; tier: number; bps: number }> =
    hits.length > 0
      ? hits.slice(0, LEG_BOSS_HITS_MAX).map((h) => ({
          bossId: String(h.bossId).slice(0, 120),
          kind: h.kind && (BOSS_KINDS as readonly string[]).includes(h.kind) ? h.kind : null,
          tier: Math.max(1, Math.min(4, Math.floor(Number(h.tier)) || tier)),
          bps: Math.max(0, Math.min(10_000, Math.floor(Number(h.dmgBps)) || 0)),
        }))
      : Array.from({ length: kills }, (_, i) => ({ bossId: `${leg.matchId.toLowerCase()}#kill${i + 1}`, kind: null, tier, bps: 10_000 }));
  for (const r of rows) {
    if (!r.bossId) continue;
    await tx.execute(sql`
      insert into raid_boss_hits (entry_id, leg_no, boss_id, match_id, kind, tier, dmg_bps, at)
      values (${leg.entryId}, ${leg.legNo}, ${r.bossId}, ${leg.matchId}, ${r.kind}, ${r.tier}, ${r.bps}, ${new Date(now)})
      on conflict (entry_id, leg_no, boss_id) do nothing`);
  }
}

// ============================================================================ abort

/**
 * The answer for a hop W committed and then closed before B placed the session (hopClosedReason: B's end or void, a
 * corrupt snapshot; plan §5 п. 563, 568, 570): what the raider carried moved to B at the commit and was settled there, so
 * A lets the runtime go without a ticket (a late commit retry or abort of a still-frozen A).
 */
function settledOf(hop: Pick<HopRow, "state" | "reason">): HopSettled {
  return { status: "settled", reason: hopClosedReason({ state: hop.state, reason: hop.reason ?? null }) ?? "room_end" };
}

/**
 * POST /api/raids/hop/abort (HW §7.6 step 6) under the hop's lock: reserved → aborted (claims dropped); aborted /
 * expired → `aborted` again; committed / arrived → the commit's answer (A moves the raider to B instead of
 * unfreezing) — or `settled` when the committed hop closed with B before the arrival (п. 570). An abort of a reserve W
 * never saw leaves a tombstone, so that reserve is refused if it lands late.
 */
export async function abortHop(db: Db, req: HopAbortRequest, now: number): Promise<HopAbortResponse> {
  if (!isUuid(req.hopId)) return { status: "aborted" };
  return db.transaction(async (tx) => {
    const hop = await lockHop(tx, req.hopId);
    const v = abortVerdict(hop ? { state: hop.state, reason: hop.reason ?? null } : null);
    if (v === "replay") return withFreshTicket(hop!.response!);
    if (v === "settled") return settledOf(hop!);
    if (v === "aborted") return { status: "aborted" } as const;
    if (v === "abort") {
      await tx.execute(sql`
        update raid_hops set state = 'aborted', closed_at = ${new Date(now)}, reason = 'abort' where hop_id = ${hop!.hop_id} and state = 'reserved'`);
      await dropHopClaims(tx, hop!);
      return { status: "aborted" } as const;
    }
    const e = isUuid(req.entryId)
      ? (await tx.execute<{ user_id: string }>(sql`select user_id from raid_entries where entry_id = ${req.entryId}`)).rows[0]
      : undefined;
    await tx.execute(sql`
      insert into raid_hops (hop_id, entry_id, user_id, leg_no, from_match, state, reserved_at, closed_at, reason)
      values (${req.hopId}, ${isUuid(req.entryId) ? req.entryId : NIL_UUID}, ${e?.user_id ?? NIL_UUID}, 0,
        ${isUuid(req.fromMatch) ? req.fromMatch : NIL_UUID}, 'aborted', ${new Date(now)}, ${new Date(now)}, 'tombstone')
      on conflict (hop_id) do nothing`);
    // A reserve that landed between the read and this insert is aborted by the same rule.
    const again = await lockHop(tx, req.hopId);
    if (again && again.state === "reserved") {
      await tx.execute(sql`update raid_hops set state = 'aborted', closed_at = ${new Date(now)}, reason = 'abort' where hop_id = ${req.hopId}`);
      await dropHopClaims(tx, again);
    }
    const late = again ? abortVerdict({ state: again.state, reason: again.reason ?? null }) : "aborted";
    if (late === "replay") return withFreshTicket(again!.response!);
    if (late === "settled") return settledOf(again!);
    return { status: "aborted" } as const;
  });
}

// ============================================================================ arrive

export interface ArriveOutcome {
  res: HopArriveResponse;
  status: 200 | 409;
  /**
   * The snapshot W holds does not add up (its own itemsHash, or the hash the commit stored): never handed out. The
   * caller settles the hop as corrupt (hop-corrupt.ts: the A-13 flag of severity 3, the session voided).
   */
  corrupt?: { got: string; want: string };
}

/**
 * POST /api/raids/hop/arrive (HW §7.6 step 8): committed → arrived once, with the snapshot; W checks the entry is
 * active in B (`matchId`) on the hop's next leg. A repeat — the client and B racing, two joins — gets
 * `already_arrived` (B rejoins the runtime it already placed, or answers exit_settling).
 */
export async function arriveHop(db: Db, req: HopArriveRequest, now: number): Promise<ArriveOutcome> {
  if (!isUuid(req.hopId) || !isUuid(req.matchId)) return { res: { status: "refused", reason: "unknown_hop" }, status: 409 };
  return db.transaction(async (tx): Promise<ArriveOutcome> => {
    const hop = await lockHop(tx, req.hopId);
    const v = arriveVerdict(hop && hop.to_match ? { state: hop.state, toMatch: hop.to_match } : null, req.matchId);
    if (v === "already_arrived") {
      const legNo = Number(hop!.leg_no) + 1;
      const res: HopArriveResponse = { status: "already_arrived", entryId: hop!.entry_id, legNo };
      // Plan §5 п. 562: the first answer may have been lost — the same snapshot again while the session is still on
      // this leg in this room (B places it only when it holds no runtime of that leg). Never after a corrupt settle.
      const again = hop!.snapshot;
      if (again && hop!.reason !== "corrupt" && itemsHashOf(again.items ?? [], again.res ?? []) === again.itemsHash && (!hop!.items_hash || hop!.items_hash === again.itemsHash)) {
        const entry = await lockEntry(tx, hop!.entry_id);
        if (entry && entry.status === "active" && entry.match_id === req.matchId.toLowerCase() && Number(entry.leg_no) === legNo) res.snapshot = again;
      }
      return { res, status: 200 };
    }
    if (typeof v === "object") return { res: { status: "refused", reason: v.refuse }, status: 409 };
    const entry = await lockEntry(tx, hop!.entry_id);
    if (!entry || entry.status !== "active" || entry.match_id !== req.matchId.toLowerCase() || Number(entry.leg_no) !== Number(hop!.leg_no) + 1) {
      return { res: { status: "refused", reason: "entry_moved" }, status: 409 };
    }
    // HW §7.6 step 8: what W hands out must add up — its own itemsHash and the hash the commit stored. Never placed
    // otherwise (the caller settles the hop as corrupt).
    const snap = hop!.snapshot;
    const got = snap ? itemsHashOf(snap.items ?? [], snap.res ?? []) : "";
    if (!snap || got !== snap.itemsHash || (hop!.items_hash && hop!.items_hash !== snap.itemsHash)) {
      return { res: { status: "refused", reason: "hash_mismatch" }, status: 409, corrupt: { got, want: hop!.items_hash ?? snap?.itemsHash ?? "" } };
    }
    await tx.execute(sql`
      update raid_hops set state = 'arrived', arrived_at = ${new Date(now)}, arrived_by = ${req.by === "server" ? "server" : "client"}
      where hop_id = ${hop!.hop_id} and state = 'committed'`);
    await tx.execute(sql`
      update seat_claims set expires_at = ${new Date(now + SEAT.CLAIM_LINGER_MS)} where entry_id = ${entry.entry_id} and kind = 'hop'`);
    return { res: { status: "arrived", snapshot: hop!.snapshot! }, status: 200 };
  });
}

// ============================================================================ readers

/** The session's last hop (rejoin by its state, HW §7.6 step 10); tombstones excluded. */
export async function lastHopOf(q: Q, entryId: string): Promise<{ hopId: string; state: HopRow["state"]; reservedAt: number; toMatch: string | null; response: HopCommitted | null } | null> {
  if (!isUuid(entryId)) return null;
  const r = await q.execute<HopRow>(sql`
    select hop_id, state, reserved_at, to_match, response from raid_hops
    where entry_id = ${entryId} and to_match is not null order by reserved_at desc limit 1`);
  const h = r.rows[0];
  return h ? { hopId: h.hop_id, state: h.state, reservedAt: ms(h.reserved_at), toMatch: h.to_match, response: h.response } : null;
}

/** Open hops into rooms of `worldId` on `tileKeys` (WorldAssignment.hops). */
export async function hopsInto(q: Q, worldId: string, tileKeys: readonly string[]): Promise<Array<{ hopId: string; entryId: string; userId: string; toMatch: string; state: "reserved" | "committed"; committedAt: number | null }>> {
  if (tileKeys.length === 0) return [];
  const r = await q.execute<{ hop_id: string; entry_id: string; user_id: string; to_match: string; state: "reserved" | "committed"; committed_at: Date | string | null }>(sql`
    select h.hop_id, h.entry_id, h.user_id, h.to_match, h.state, h.committed_at
    from raid_hops h join raids r on r.match_id = h.to_match
    where h.state in ('reserved', 'committed') and r.world_id = ${worldId} and r.status = 'running'
      and r.tile_key in (${sql.join(tileKeys.map((k) => sql`${k}`), sql`, `)})
    order by h.reserved_at limit 256`);
  return r.rows.map((h) => ({ hopId: h.hop_id, entryId: h.entry_id, userId: h.user_id, toMatch: h.to_match, state: h.state, committedAt: h.committed_at ? ms(h.committed_at) : null }));
}

/** Reserved hops past HOP.RESERVE_TTL_MS: expired, their claims dropped (the world minute's sweeper; idempotent). */
export async function expireStaleHops(db: Db, now: number): Promise<number> {
  const r = await db.execute<{ hop_id: string }>(sql`
    select hop_id from raid_hops where state = 'reserved' and reserved_at <= ${new Date(now - HOP.RESERVE_TTL_MS)} limit 500`);
  let n = 0;
  for (const { hop_id } of r.rows) {
    await db.transaction(async (tx) => {
      const h = await lockHop(tx, hop_id);
      if (!h || h.state !== "reserved" || ms(h.reserved_at) + HOP.RESERVE_TTL_MS > now) return;
      await expireHopTx(tx, h, "ttl", now);
      n++;
    });
  }
  return n;
}

export { randomUUID as newHopId, expireHopTx, dropHopClaims, lockHop, lockEntry };
export type { HopRow };

/** WP-10 (HW §9.4): the session's guild snapshot is set and its player is no longer in that guild (as guildLeftEntries). */
async function soloAfterGuildLeft(tx: Pick<Tx, "execute">, entryId: string): Promise<boolean> {
  const r = await tx.execute<{ left: boolean }>(sql`
    select (e.guild_id is not null and not exists (
      select 1 from guild_members m join guilds g on g.id = m.guild_id and g.disbanded_at is null
      where m.user_id = e.user_id and m.guild_id = e.guild_id)) as left
    from raid_entries e where e.entry_id = ${entryId}::uuid`);
  return r.rows[0]?.left === true;
}
