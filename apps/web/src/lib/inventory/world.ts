import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  BUDGET,
  ENTRY,
  GATE_FLAG,
  NEWBIE,
  XP,
  SEAT,
  STAKE,
  STEPPE_BUDGET,
  TILE,
  WEAPON_IDS,
  WORLD,
  hexLayout,
  layoutTile,
  tileCycleOf,
  uniqueTierScore,
  worldTileMeta,
  type TileTier,
  type EntryRejectReason,
  type EntryRequest,
  type EntryResponse,
  type LoadoutSnapshot,
  type ShardOpenRequest,
  type ShardOpenResponse,
  type WorldEventReport,
} from "@extract/shared";
import { loadouts, raidEntries, raids } from "../../db/schema";
import { PARAM, getNumberParam, mintMultParam } from "../economy/params";
import { toRaidDur } from "../economy/value";
import { LOADOUT_LOCK_TTL_MS, type Db, type Tx } from "./db";
import { releaseLoadout } from "./loadout";
import { applyMove, isUuid, lockItem } from "./transition";
import { enqueueBossKill } from "../chain/queue";
import { membershipOf } from "../guild/guild";
import { cyclePlan } from "../world/event-planner";
import { evacLeft } from "../world/evac";
import { claimDefaultHome } from "../world/home-server";
import { entryLimitHit, seatDenied } from "../world/metrics";
import { claimLobbySeat, lingerClaim, seatVerdict, sessionSide, tileSeats } from "../world/seats";

/**
 * WORLD v6 web side of the game server's WorldDirectory (spec §4.2): a shard opens (raids/open),
 * each entry is admitted (raids/enter), the event boss's death is recorded (world/event). Exit and
 * end settlement stay in raids.ts (applyExit / applyEnd, entry-aware).
 */

// ============================================================================ open

/** UTC midnight of `now` (the legendary tokens' day). */
function utcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** A room past its wipe may still send its end report this long (the game server retries). */
export const LEGENDARY_REPORT_GRACE_MS = 15 * 60_000;

/**
 * Loot v2 (HW §10.5): a legendary token for a new room, or null when BUDGET.LEGENDARY_PER_SERVER_DAY
 * legendaries of this UTC day are made or may still be made. The cap is on legendaries, not on rooms:
 * a token of a room opened today counts while that room can still mint one (running, its wipe less
 * than LEGENDARY_REPORT_GRACE_MS ago) and, once the room ended, only when it did mint one
 * (match_results.payload.mint.legendary > 0, MatchEndReport.mint). A room that ended without a
 * legendary, a voided room and a room that never reported give their token back, so tokens keep
 * going round all day instead of the first 12 rooms after midnight taking them all — unless a legendary of that room
 * already reached a stash (a room voided after the extract has no end report; review fix). Each token mints
 * at most BUDGET.LEGENDARY_PER_T4_ROOM (1). The count is per world server. The Steppe: `raids.server_id` of
 * its own rooms (`world_id` null), the game server's GAME_SERVER_ID (a second deployment is a second world
 * with its own day). The hexes (WP-7, `worldId` given): `raids.world_id`, whichever host (eu1-h1..h4, each its
 * own GAME_SERVER_ID) opened the room — one world server, one day's count; a host's id never mixes the two.
 * Concurrent opens of one server serialize on its day's advisory lock (a 13th live token never goes out).
 * Every Steppe shard holds a T4 zone (the Radar), so every room may get one; on the hexes only T4 tiles.
 */
async function issueLegendaryToken(tx: Tx, now: Date, serverId: string, worldId?: string): Promise<string | null> {
  const day = utcDay(now);
  // WP-7: the hex world counts per world server (its rooms open from four hosts, each its own GAME_SERVER_ID).
  const scope = worldId !== undefined ? `world:${worldId}` : serverId;
  const owner = worldId !== undefined ? sql`r.world_id = ${worldId}` : sql`r.server_id = ${serverId} and r.world_id is null`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`legendary-day:${scope}:${day.toISOString().slice(0, 10)}`}))`);
  const r = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from raids r
    left join match_results mr on mr.match_id = r.match_id
    where r.legendary_token is not null and ${owner}
      and r.started_at >= ${day} and r.started_at < ${new Date(day.getTime() + 86_400_000)}
      and (
        (r.status = 'running' and mr.match_id is null and r.ends_at > ${new Date(now.getTime() - LEGENDARY_REPORT_GRACE_MS)})
        or coalesce((mr.payload->'mint'->>'legendary')::int, 0) > 0
        or exists (
          select 1 from item_events e join items i on i.id = e.item_id
          where e.match_id = r.match_id and e.reason in ('mint_found', 'guest_carry') and i.rarity >= 3
            and i.def_id in (${sql.join(WEAPON_IDS.map((w) => sql`${w}`), sql`, `)}))
      )`);
  return Number(r.rows[0]?.n ?? 0) < BUDGET.LEGENDARY_PER_SERVER_DAY ? randomUUID() : null;
}

/**
 * POST /api/raids/open: one raids row per shard-cycle (kind 'world'), idempotent on match_id — a
 * replay answers `exists` and changes nothing. Loot v2: the answer carries the regulator's mint_mult
 * for the room's tier (the Steppe: STEPPE_BUDGET.TIER) and the room's legendary token (stored on the
 * row, so a replay returns the same one; a demo shard takes none — its finds never persist). Nothing is
 * released (the lost pool is gone).
 */
export async function openShard(db: Db, req: ShardOpenRequest, now = new Date()): Promise<ShardOpenResponse> {
  if (req.tile) {
    const r = await openTileRoom(db, req, now);
    if (!r.ok) throw new TileOpenRefused(r.error);
    return r.body;
  }
  return db.transaction(async (tx) => {
    const token = req.mode === "live" ? await issueLegendaryToken(tx, now, req.serverId) : null;
    const ins = await tx
      .insert(raids)
      .values({
        matchId: req.matchId,
        kind: "world",
        mode: req.mode,
        mapId: req.mapId,
        matchSeed: req.matchSeed >>> 0,
        status: "running",
        started: true,
        cycleId: req.cycleId,
        shard: req.shard,
        roomId: req.roomId,
        serverId: req.serverId,
        instanceId: req.instanceId,
        startedAt: now,
        entryClosesAt: new Date(req.entryClosesAt),
        endsAt: new Date(req.endsAt),
        bossKind: req.boss?.kind ?? null,
        bossZone: req.boss?.zone ?? null,
        nextBossKind: req.nextBoss?.kind ?? null,
        nextBossZone: req.nextBoss?.zone ?? null,
        legendaryToken: token,
      })
      .onConflictDoNothing()
      .returning({ matchId: raids.matchId });
    const row = await tx.execute<{ legendary_token: string | null }>(sql`select legendary_token from raids where match_id = ${req.matchId}`);
    return {
      status: ins.length ? "opened" : "exists",
      autosellMult: await getNumberParam(tx, PARAM.AUTOSELL_MULT),
      mintMult: await getNumberParam(tx, mintMultParam(STEPPE_BUDGET.TIER)),
      legendaryToken: row.rows[0]?.legendary_token ?? null,
    };
  });
}

// ============================================================================ enter

type ShardRow = {
  match_id: string;
  kind: string;
  status: string;
  mode: "live" | "demo";
  cycle_id: number | null;
  boss_kind: string | null;
  boss_bag_filled: boolean;
};

type LoadoutCheck =
  | { ok: true; snapshot: LoadoutSnapshot; riskUnits: number; maxTier: number }
  | { ok: false; reason: "not_locked" | "wrong_user" | "expired" };

/**
 * A loadout unique that can count toward the stake (HW §10.2): not bound and at durability ≥
 * STAKE.MIN_DUR. Loot v2 keeps raid_entries.risk_units as the count of such items (KPIs, the season's
 * free-kit rule); the stake itself the game server measures on what is worn (stakeCentsOf).
 */
function stakeItem(it: { bound: boolean; durability: number }): 0 | 1 {
  return !it.bound && it.durability >= STAKE.MIN_DUR * 100 ? 1 : 0;
}

/**
 * Accepts one entry's loadout (raids/enter step 5): the loadout must be `locked`, belong
 * to the user and be younger than LOADOUT_LOCK_TTL_MS (expired → back to the stash); it moves
 * locked → in_raid (match_id set) and its items in_raid with match_id, journal `start` ref entryId.
 * Risk units = stake items (stakeItem); maxTier = max uniqueTierScore among them. Loot v2: a bound
 * item goes into the snapshot with `bound: true`, so the game server never counts it as a stake.
 */
export async function acceptLoadout(
  tx: Tx,
  a: { loadoutId: string; userId: string; matchId: string; entryId: string; level: number; now: Date },
): Promise<LoadoutCheck> {
  if (!isUuid(a.loadoutId)) return { ok: false, reason: "not_locked" };
  const lr = await tx.execute<{ id: string; user_id: string; status: string; locked_at: Date; entries: LoadoutSnapshot["entries"] }>(
    sql`select id, user_id, status, locked_at, entries from loadouts where id = ${a.loadoutId} for update`,
  );
  const lo = lr.rows[0];
  if (!lo || lo.status !== "locked") return { ok: false, reason: "not_locked" };
  if (lo.user_id !== a.userId) return { ok: false, reason: "wrong_user" };
  if (new Date(lo.locked_at).getTime() < a.now.getTime() - LOADOUT_LOCK_TTL_MS) {
    await releaseLoadout(tx, lo.id, lo.user_id, "cancelled", "expire");
    return { ok: false, reason: "expired" };
  }
  await tx
    .update(loadouts)
    .set({ status: "in_raid", matchId: a.matchId, startedAt: a.now })
    .where(and(eq(loadouts.id, lo.id), eq(loadouts.status, "locked")));
  const entries: LoadoutSnapshot["entries"] = [];
  let riskUnits = 0;
  let maxTier = 0;
  for (const e of lo.entries) {
    if (!e.uid) {
      entries.push({ ...e, dur: toRaidDur(e.def, e.dur) });
      continue;
    }
    const it = await lockItem(tx, e.uid);
    // A locked item can only be in_raid with this loadout; anything else is dropped from the
    // snapshot so the server can never spawn an item the DB does not hold for it.
    if (!it || it.state !== "in_raid" || it.loadoutId !== lo.id || it.matchId !== null) continue;
    await applyMove(tx, it, { state: "in_raid", matchId: a.matchId }, { reason: "start", refId: a.entryId });
    entries.push({ key: e.key, uid: it.id, def: it.defId, qty: 1, rarity: it.rarity, dur: toRaidDur(it.defId, it.durability), ...(it.bound ? { bound: true } : {}) });
    const r = stakeItem(it);
    riskUnits += r;
    if (r) maxTier = Math.max(maxTier, uniqueTierScore(it.defId, it.rarity));
  }
  return { ok: true, snapshot: { loadoutId: lo.id, userId: lo.user_id, level: a.level, entries }, riskUnits, maxTier };
}

/** A refusal (`pool` / `bossFill` stay [] for a game server from before loot v2, which reads them). */
function rejected(reason: EntryRejectReason, autosellMult: number): EntryResponse {
  return { status: "rejected", reason, snapshot: null, level: 0, guest: false, pool: [], bossFill: [], autosellMult };
}

/**
 * FTUE (Vlad 13.10): the first-raid quest chain (game-server first-raid.ts) is due for every account
 * or guest id that has not completed it — not only a first raid ever, so accounts from before the
 * chain shipped (11.10) and anyone who died or quit on it get it on their next raid. Complete = an
 * extract whose report ran the chain (PlayerExitReport.firstRaid is set only on chain entries; a
 * guest's completed extract carried into an account counts for that account). A boolean SQL
 * expression; one active entry per user keeps two admissions from running it at once.
 */
export function ftueDueSql(userId: string) {
  return sql`not exists (select 1 from raid_exits x
                         where x.user_id = ${userId} and x.exit = 'extract' and x.report ? 'firstRaid')`;
}

/**
 * POST /api/raids/enter (spec §4.2, D5/D6/D17/D19): admits one entry, in one transaction with
 * `lock_timeout = 2s`.
 * 1. Replay: a stored response for entry_id is returned unchanged (a lost reply heals itself).
 * 2. The shard row must be a running world row (`for key share`, so concurrent entries do not block
 *    each other until the release part) → else `shard_closed`.
 * 3. ≤ WORLD.MAX_ENTRIES_PER_CYCLE entries of this user this cycle → else `entry_limit`.
 * 4. The entry row (one active per user: a conflict is a concurrent replay or `already_active`).
 * 5. Registered user on a live shard with a loadout: acceptLoadout (a failure deletes the entry row:
 *    nothing stored, a replay re-evaluates). Guests and demo shards enter on the free kit.
 * 6. Live: raids.risk_units (Σ the users' max stake items, KPIs) is refreshed. Loot v2: nothing is
 *    released (no lost pool, no boss bag fill — the room mints from its own budget).
 * 7. The entry's response / guild_id (the session's guild snapshot, GS P-1) are written.
 * `firstRaid` (the first-raid quest chain, game-server first-raid.ts): the user has not completed the
 * chain yet (ftueDueSql), decided here at admission. The ticket's `tutorial` is only the lobby's guess
 * when it was issued.
 */
export async function enterRaid(db: Db, req: EntryRequest, now = new Date()): Promise<EntryResponse> {
  // Hex world counters of a refusal (lib/world/metrics.ts), written after the transaction, never inside it.
  const notes: MetricNote[] = [];
  const res = await enterRaidTx(db, req, now, notes);
  for (const n of notes) await n(db);
  return res;
}

/** A counter a tile entry's refusal leaves for after its transaction (tile_full_denied, entry_limit_hit). */
type MetricNote = (db: Db) => Promise<void>;

function enterRaidTx(db: Db, req: EntryRequest, now: Date, notes: MetricNote[]): Promise<EntryResponse> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set local lock_timeout = '2s'`);
    const autosellMult = await getNumberParam(tx, PARAM.AUTOSELL_MULT);

    const replay = await storedResponse(tx, req);
    if (replay) return replay;

    const kind = await tx.execute<{ kind: string }>(sql`select kind from raids where match_id = ${req.matchId}`);
    if (kind.rows[0]?.kind === "tile") return enterTileTx(tx, req, now, autosellMult, notes);

    const sr = await tx.execute<ShardRow>(sql`
      select match_id, kind, status, mode, cycle_id, boss_kind, boss_bag_filled
      from raids where match_id = ${req.matchId} for key share`);
    const shard = sr.rows[0];
    if (!shard || shard.kind !== "world" || shard.status !== "running" || shard.cycle_id === null) {
      return rejected("shard_closed", autosellMult);
    }
    const cycleId = Number(shard.cycle_id);

    const cnt = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from raid_entries where cycle_id = ${cycleId} and user_id = ${req.userId}`,
    );
    if (Number(cnt.rows[0]?.n ?? 0) >= WORLD.MAX_ENTRIES_PER_CYCLE) return rejected("entry_limit", autosellMult);

    const atMs = Math.max(0, Math.min(WORLD.MAP_MS, Math.floor(req.atMs) || 0));
    const ins = await tx
      .insert(raidEntries)
      .values({
        entryId: req.entryId,
        matchId: req.matchId,
        cycleId,
        userId: req.userId,
        loadoutId: req.loadoutId && isUuid(req.loadoutId) ? req.loadoutId : null,
        atMs,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ entryId: raidEntries.entryId });
    if (ins.length === 0) {
      // Same entry committed by a concurrent call (the conflict waited for it), or another active entry.
      const again = await storedResponse(tx, req);
      return again ?? rejected("already_active", autosellMult);
    }

    const ur = await tx.execute<{ id: string; level: number }>(sql`select id, level from users where id = ${req.userId}`);
    const user = ur.rows[0] ?? null;
    const guest = !user;
    const level = user ? Number(user.level) : 0;
    const live = shard.mode === "live";

    let snapshot: LoadoutSnapshot | null = null;
    let riskUnits = 0;
    let maxTier = 0;
    if (!guest && live && req.loadoutId) {
      const acc = await acceptLoadout(tx, { loadoutId: req.loadoutId, userId: req.userId, matchId: req.matchId, entryId: req.entryId, level, now });
      if (!acc.ok) {
        await tx.delete(raidEntries).where(eq(raidEntries.entryId, req.entryId));
        return rejected(acc.reason, autosellMult);
      }
      snapshot = acc.snapshot;
      riskUnits = acc.riskUnits;
      maxTier = acc.maxTier;
    }
    const fr = await tx.execute<{ first: boolean }>(sql`select ${ftueDueSql(req.userId)} as first`);
    const firstRaid = fr.rows[0]?.first === true;
    const freeKit = !snapshot || !snapshot.entries.some((e) => !!e.uid);
    await tx
      .update(raidEntries)
      .set({ guest, freeKit, riskUnits, maxTier, loadoutId: snapshot ? snapshot.loadoutId : null })
      .where(eq(raidEntries.entryId, req.entryId));

    if (live) {
      // KPIs only (loot v2 releases nothing): the shard's Σ of its users' largest stake-item counts.
      await tx.execute(sql`select 1 from raids where match_id = ${req.matchId} for no key update`);
      const sum = await tx.execute<{ risk: number }>(sql`
        select coalesce(sum(m), 0)::int as risk from (
          select max(risk_units) as m from raid_entries
          where match_id = ${req.matchId} and status <> 'voided' group by user_id) x`);
      await tx.execute(sql`update raids set risk_units = ${Number(sum.rows[0]?.risk ?? 0)} where match_id = ${req.matchId}`);
    }

    // Guild tag (docs/GUILDS.md "В рейде"): drawn as "[TAG] Nick"; stored with the response, so a replay keeps it.
    // The same membership is the session's guild snapshot (GS P-1, migration 032): season points of
    // this entry go to that guild only (lib/season/points.ts), whatever the player joins mid-raid.
    const guild = guest ? null : await membershipOf(tx, req.userId);
    const tag = guild?.tag ?? null;
    const response: EntryResponse = {
      status: "accepted",
      snapshot,
      level,
      guest,
      pool: [],
      bossFill: [],
      autosellMult,
      ...(firstRaid ? { firstRaid } : {}),
      ...(tag ? { guild: tag } : {}),
    };
    await tx
      .update(raidEntries)
      .set({ released: 0, response, guildId: guild?.guildId ?? null })
      .where(eq(raidEntries.entryId, req.entryId));
    return response;
  });
}

/**
 * The stored response of an entry (replay); a row of another user / shard is never replayed. Nor is one of a session
 * that crossed a gate (WP-8, leg_no > 0): raids/enter is the lobby's leg 0 only — after a hop W may have committed the
 * session back into its first room, and replaying its lobby answer there (a stale lobby or rejoin ticket) would hand the
 * host the entry's original loadout for a second runtime (`already_active`: the host answers in_raid).
 */
async function storedResponse(tx: Tx, req: EntryRequest): Promise<EntryResponse | null> {
  const r = await tx.execute<{ user_id: string; match_id: string; leg_no: number | null; response: EntryResponse | null }>(
    sql`select user_id, match_id, leg_no, response from raid_entries where entry_id = ${req.entryId}`,
  );
  const row = r.rows[0];
  if (!row?.response) return null;
  if (row.user_id !== req.userId || row.match_id !== req.matchId) {
    return rejected("wrong_user", row.response.autosellMult);
  }
  if (Number(row.leg_no ?? 0) > 0) return rejected("already_active", row.response.autosellMult);
  return row.response;
}

// ============================================================================ world event

export interface WorldEventResult {
  status: "applied" | "duplicate" | "unknown";
}

/**
 * POST /api/world/event (boss_killed): the lobby's "killed by" line and the News feed. Idempotent:
 * only the first report sets boss_killed_by / boss_killed_at.
 */
export async function recordWorldEvent(db: Db, ev: WorldEventReport, now = new Date()): Promise<WorldEventResult> {
  const up = await db.execute(sql`
    update raids set boss_killed_by = ${ev.by}, boss_killed_at = ${now}
    where match_id = ${ev.matchId} and kind = 'world' and boss_killed_at is null`);
  if ((up.rowCount ?? 0) > 0) await enqueueBossKill(db, ev, now);
  if ((up.rowCount ?? 0) > 0) return { status: "applied" };
  const r = await db.execute<{ n: number }>(sql`select count(*)::int as n from raids where match_id = ${ev.matchId} and kind = 'world'`);
  return { status: Number(r.rows[0]?.n ?? 0) > 0 ? "duplicate" : "unknown" };
}

// ============================================================================ hex world (WP-7)

/** raids/open of a tile room refused (the route answers 409 with the code; the host refreshes its assignment). */
export class TileOpenRefused extends Error {
  constructor(readonly code: TileOpenError) {
    super(code);
  }
}

export type TileOpenError = "bad_tile" | "layout_mismatch" | "no_server" | "reopen_taken" | "bad_reopen" | "bad_cycle";

/**
 * POST /api/raids/open of a hex tile room (HW §5.4–§5.5): one raids row (kind 'tile') per (world, tile,
 * tile cycle, reopen). Checks: the tile is in the layout and its map hash is the shipped world meta's
 * (`layout_mismatch`: the host builds other maps than the clients), the server exists, the cycle's times
 * are the schedule's, `reopen > 0` only with `reopen_empty` and only as the next free number. A replay of
 * the same matchId answers `exists`; another room already holding (world, tile, cycle, reopen) →
 * `reopen_taken`. The host that opened the room becomes the tile's host when it was its next_host_id
 * (a blue/green move lands on the wipe). Answers the regulator's mint_mult of the tile's tier, a legendary
 * token (T4 live rooms only, not an empty reopen; BUDGET.LEGENDARY_PER_SERVER_DAY counted per world_id across
 * its hosts), the paid
 * extracts left (T2) and the cycle's event plan (WP-10, lib/world/event-planner.ts cyclePlan; the room becomes the event's
 * match; an empty reopen gets none).
 */
export async function openTileRoom(
  db: Db,
  req: ShardOpenRequest,
  now = new Date(),
): Promise<{ ok: true; body: ShardOpenResponse } | { ok: false; error: TileOpenError }> {
  const t = req.tile!;
  let lt: ReturnType<typeof layoutTile> = null;
  try {
    lt = layoutTile(hexLayout(t.layoutId), t.tileKey);
  } catch {
    lt = null;
  }
  if (!lt || lt.mapId !== req.mapId) return { ok: false, error: "bad_tile" };
  const meta = worldTileMeta(req.mapId);
  if (!meta || meta.hash !== t.mapHash) {
    console.error(`[raids/open] layout_mismatch: ${req.serverId} opens ${req.mapId} with hash ${t.mapHash}, the world meta has ${meta?.hash ?? "none"}`);
    return { ok: false, error: "layout_mismatch" };
  }
  if (t.reopen > 0 !== t.reopenEmpty) return { ok: false, error: "bad_reopen" };
  const cyc = tileCycleOf(lt.phase, t.tileCycle);
  if (req.cycleId !== t.tileCycle || req.endsAt !== cyc.wipeAt) return { ok: false, error: "bad_cycle" };
  const plan = await cyclePlan(db, t.worldId, t.tileKey, t.tileCycle);
  return db.transaction(async (tx) => {
    const server = await tx.execute<{ status: string }>(sql`select status from world_servers where id = ${t.worldId}`);
    if (!server.rows[0] || server.rows[0].status === "closed") return { ok: false, error: "no_server" } as const;
    // Serialize the opens of one tile cycle: the reopen number is checked against what is there. The replay is
    // read under that lock: a retry of the host that overtook its own first attempt (that one still running, a
    // lost answer, a timeout) must see its row and answer `exists` — read before the lock, it would count that row
    // as another room's and answer `reopen_taken`, and the host would dispose its registered room.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`tile-open:${t.worldId}:${t.tileKey}:${t.tileCycle}`}))`);
    const replay = await tx.execute<{ legendary_token: string | null; world_id: string | null }>(sql`
      select legendary_token, world_id from raids where match_id = ${req.matchId}`);
    if (!replay.rows[0]) {
      const have = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from raids where world_id = ${t.worldId} and tile_key = ${t.tileKey} and tile_cycle = ${t.tileCycle}`);
      if (Number(have.rows[0]?.n ?? 0) !== t.reopen) return { ok: false, error: "reopen_taken" } as const;
      // An empty reopen mints nothing (HW §5.5): a token there would hold a place in the day's count for nothing.
      const token = req.mode === "live" && lt.tier === 4 && !t.reopenEmpty ? await issueLegendaryToken(tx, now, req.serverId, t.worldId) : null;
      const ins = await tx
        .insert(raids)
        .values({
          matchId: req.matchId,
          kind: "tile",
          mode: req.mode,
          mapId: req.mapId,
          matchSeed: req.matchSeed >>> 0,
          status: "running",
          started: true,
          cycleId: t.tileCycle,
          shard: 0,
          roomId: req.roomId,
          serverId: req.serverId,
          instanceId: req.instanceId,
          startedAt: now,
          entryClosesAt: new Date(lt.tier === 1 ? cyc.lobbyCloseAt : cyc.gateCloseAt),
          endsAt: new Date(cyc.wipeAt),
          bossKind: req.boss?.kind ?? null,
          bossZone: req.boss?.zone ?? null,
          nextBossKind: null,
          nextBossZone: null,
          legendaryToken: token,
          worldId: t.worldId,
          tileKey: t.tileKey,
          tileCycle: t.tileCycle,
          layoutId: t.layoutId,
          mapHash: t.mapHash,
          hostPath: t.hostPath,
          reopen: t.reopen,
          reopenEmpty: t.reopenEmpty,
          protocolV: t.protocolV,
          siteKind: plan.siteKind,
        })
        .onConflictDoNothing()
        .returning({ matchId: raids.matchId });
      if (ins.length === 0) return { ok: false, error: "reopen_taken" } as const;
      // WP-10 (HW §9.2): the cycle's event runs in this room (an empty reopen runs none; the crashed room's event is VOID).
      if (plan.plan && !t.reopenEmpty) {
        await tx.execute(sql`update world_events set match_id = ${req.matchId}::uuid where id = ${plan.plan.id}::uuid and match_id is null and state <> 'VOID'`);
      }
      // A move scheduled by bluegreen.sh lands here: the next host opened the tile's cycle.
      await tx.execute(sql`
        update world_tiles set host_id = next_host_id, next_host_id = null, updated_at = ${now}
        where world_id = ${t.worldId} and tile_key = ${t.tileKey} and next_host_id = ${req.serverId}`);
    } else if (replay.rows[0].world_id !== t.worldId) {
      return { ok: false, error: "reopen_taken" } as const;
    }
    const row = await tx.execute<{ legendary_token: string | null }>(sql`select legendary_token from raids where match_id = ${req.matchId}`);
    const body: ShardOpenResponse = {
      status: replay.rows[0] ? "exists" : "opened",
      autosellMult: await getNumberParam(tx, PARAM.AUTOSELL_MULT),
      mintMult: t.reopenEmpty ? 0 : await getNumberParam(tx, mintMultParam(lt.tier)),
      legendaryToken: row.rows[0]?.legendary_token ?? null,
      plan: t.reopenEmpty ? null : plan.plan,
      ...(lt.tier === 2 ? { evacLeft: await evacLeft(tx, t.worldId, t.tileKey, t.tileCycle) } : {}),
    };
    return { ok: true, body } as const;
  });
}

/**
 * ENTRY.FREE_KIT_LIMIT (HW §8.6): a level ≥ MIN_LEVEL player on the free kit gets MAX entries per sliding
 * WINDOW_MS (counted on raid_entries.free_kit); ms until the next one, or 0 when allowed. Hops never
 * create entries, so they never count.
 */
export async function freeKitWaitMs(tx: Pick<Tx, "execute">, userId: string, level: number, freeKit: boolean, now: number): Promise<number> {
  const L = ENTRY.FREE_KIT_LIMIT;
  if (!freeKit || level < L.MIN_LEVEL) return 0;
  const r = await tx.execute<{ created_at: Date | string }>(sql`
    select created_at from raid_entries
    where user_id = ${userId} and free_kit and status <> 'voided' and created_at > ${new Date(now - L.WINDOW_MS)}
    order by created_at desc limit ${L.MAX}`);
  if (r.rows.length < L.MAX) return 0;
  const oldest = new Date(r.rows[r.rows.length - 1]!.created_at).getTime();
  return Math.max(1, oldest + L.WINDOW_MS - now);
}

/** A loadout carries no unique (or there is none): the free kit (raid_entries.free_kit). */
export async function loadoutIsFreeKit(tx: Pick<Tx, "execute">, loadoutId: string | null | undefined): Promise<boolean> {
  if (!loadoutId || !isUuid(loadoutId)) return true;
  const r = await tx.execute<{ any_uid: boolean }>(sql`
    select exists (select 1 from loadouts l, jsonb_array_elements(l.entries) x
                   where l.id = ${loadoutId} and coalesce(x->>'uid', '') <> '') as any_uid`);
  return r.rows[0]?.any_uid !== true;
}

/**
 * raids/enter of a tile room (HW §7.4, §8.3, §8.6), inside enterRaid's transaction (replays already
 * answered): the room must be a running tile row; the free-kit limit (ENTRY.FREE_KIT_LIMIT, `entry_limit`
 * with waitMs) replaces the Steppe's per-cycle count; the entry's lobby claim lingers SEAT.CLAIM_LINGER_MS
 * (or, past its TTL, the seat is checked again under the row lock — `tile_full` / `side_full` — and held by
 * a fresh claim for SEAT.CLAIM_LINGER_MS); the entry row gets the world, tile and party; the session's side
 * (sessionSide, the same as the lobby claim's) goes back to the host; the guild's first session picks its
 * home server (GS §5.6). Refusals are counted after the transaction (enterRaid: lib/world/metrics.ts).
 */
async function enterTileTx(tx: Tx, req: EntryRequest, nowDate: Date, autosellMult: number, notes: MetricNote[]): Promise<EntryResponse> {
  const now = nowDate.getTime();
  const rr = await tx.execute<{ status: string; mode: "live" | "demo"; tile_cycle: number; world_id: string; tile_key: string; layout_id: string }>(sql`
    select status, mode, tile_cycle, world_id, tile_key, layout_id from raids where match_id = ${req.matchId} and kind = 'tile' for key share`);
  const room = rr.rows[0];
  if (!room || room.status !== "running") return rejected("shard_closed", autosellMult);
  let lt: ReturnType<typeof layoutTile> = null;
  try {
    lt = layoutTile(hexLayout(room.layout_id), room.tile_key);
  } catch {
    lt = null;
  }
  const tier: TileTier = lt?.tier ?? 1;

  const ur = await tx.execute<{ id: string; level: number }>(sql`select id, level from users where id = ${req.userId}`);
  const user = ur.rows[0] ?? null;
  const guest = !user;
  const level = user ? Number(user.level) : 0;
  const live = room.mode === "live";
  const freeKitGuess = guest || !live || (await loadoutIsFreeKit(tx, req.loadoutId));
  const waitMs = await freeKitWaitMs(tx, req.userId, level, freeKitGuess, now);
  if (waitMs > 0) {
    notes.push((db) => entryLimitHit(db, level, now));
    return { ...rejected("entry_limit", autosellMult), waitMs };
  }

  const guild = guest ? null : await membershipOf(tx, req.userId);
  const side = await sessionSide(tx, req.userId, guild?.guildId ?? null);
  if (!(await lingerClaim(tx, req.entryId, now))) {
    const seats = await tileSeats(tx, req.matchId, side, tier, now);
    if (!seats) return rejected("shard_closed", autosellMult);
    const no = seatVerdict(seats, tier === 1 ? "lobby" : "gate");
    if (no) {
      notes.push((db) => seatDenied(db, room.world_id, room.tile_key, side, no, now));
      return rejected(no, autosellMult);
    }
    // The seat counts from now until the room's heartbeat shows the session (SEAT.CLAIM_LINGER_MS), so an
    // enter running right after this one under the same row lock sees it.
    await claimLobbySeat(tx, seats, { userId: req.userId, side, entryId: req.entryId, ttlMs: SEAT.CLAIM_LINGER_MS }, now);
  }

  // A tile room's clock runs one TILE.CYCLE_MS (45 min), not the Steppe map's WORLD.MAP_MS (55 min).
  const atMs = Math.max(0, Math.min(TILE.CYCLE_MS, Math.floor(req.atMs) || 0));
  const ins = await tx
    .insert(raidEntries)
    .values({
      entryId: req.entryId,
      matchId: req.matchId,
      cycleId: Number(room.tile_cycle),
      userId: req.userId,
      loadoutId: req.loadoutId && isUuid(req.loadoutId) ? req.loadoutId : null,
      atMs,
      createdAt: nowDate,
      worldId: room.world_id,
      tileKey: room.tile_key,
      partyId: req.partyId && isUuid(req.partyId) ? req.partyId : null,
    })
    .onConflictDoNothing()
    .returning({ entryId: raidEntries.entryId });
  if (ins.length === 0) {
    const again = await storedResponse(tx, req);
    return again ?? rejected("already_active", autosellMult);
  }

  let snapshot: LoadoutSnapshot | null = null;
  let riskUnits = 0;
  let maxTier = 0;
  if (!guest && live && req.loadoutId) {
    const acc = await acceptLoadout(tx, { loadoutId: req.loadoutId, userId: req.userId, matchId: req.matchId, entryId: req.entryId, level, now: nowDate });
    if (!acc.ok) {
      await tx.delete(raidEntries).where(eq(raidEntries.entryId, req.entryId));
      return rejected(acc.reason, autosellMult);
    }
    snapshot = acc.snapshot;
    riskUnits = acc.riskUnits;
    maxTier = acc.maxTier;
  }
  const fr = await tx.execute<{ first: boolean }>(sql`select ${ftueDueSql(req.userId)} as first`);
  const firstRaid = fr.rows[0]?.first === true;
  const freeKit = !snapshot || !snapshot.entries.some((e) => !!e.uid);
  // WP-8 (HW §7.2, §8.5): the newcomer's gate flags and `First crossing` for this session.
  const gates = await newcomerGates(tx, req.userId, guest, firstRaid);
  await tx
    .update(raidEntries)
    .set({ guest, freeKit, riskUnits, maxTier, loadoutId: snapshot ? snapshot.loadoutId : null })
    .where(eq(raidEntries.entryId, req.entryId));
  if (live) {
    const sum = await tx.execute<{ risk: number }>(sql`
      select coalesce(sum(m), 0)::int as risk from (
        select max(risk_units) as m from raid_entries
        where match_id = ${req.matchId} and status <> 'voided' group by user_id) x`);
    await tx.execute(sql`update raids set risk_units = ${Number(sum.rows[0]?.risk ?? 0)} where match_id = ${req.matchId}`);
  }
  if (guild) await claimDefaultHome(tx, guild.guildId, room.world_id);
  const response: EntryResponse = {
    status: "accepted",
    snapshot,
    level,
    guest,
    pool: [],
    bossFill: [],
    autosellMult,
    side,
    ...(firstRaid ? { firstRaid } : {}),
    ...(guild?.tag ? { guild: guild.tag } : {}),
    ...(gates.gateFlags ? { gateFlags: gates.gateFlags } : {}),
    ...(gates.firstCrossing ? { firstCrossing: true } : {}),
    ...(guild?.guildId ? { guildId: guild.guildId } : {}),
  };
  await tx
    .update(raidEntries)
    .set({ released: 0, response, guildId: guild?.guildId ?? null })
    .where(eq(raidEntries.entryId, req.entryId));
  return response;
}

/**
 * The newcomer's gates (WP-8; HW §7.2, §8.5): GATE_FLAG.FIRST_RAID while the first raid is due (no gate until the first
 * extraction); GATE_FLAG.NEWBIE while the player has fewer than NEWBIE.RAIDS counted raids (an exit after
 * XP.MIN_ONMAP_MS on the map) — no gate into a tile with less than NEWBIE.GATE_MIN_LEFT_MS to its wipe; `First
 * crossing` for a registered player past the first raid who has not finished it (users.first_crossing_at).
 */
export async function newcomerGates(tx: Pick<Tx, "execute">, userId: string, guest: boolean, firstRaid: boolean): Promise<{ gateFlags: number; firstCrossing: boolean }> {
  let gateFlags = firstRaid ? GATE_FLAG.FIRST_RAID : 0;
  const r = await tx.execute<{ n: number; done: boolean }>(sql`
    select (select count(*)::int from raid_exits where user_id = ${userId} and on_map_ms >= ${XP.MIN_ONMAP_MS}) as n,
      coalesce((select first_crossing_at is not null from users where id = ${userId}), false) as done`);
  if (Number(r.rows[0]?.n ?? 0) < NEWBIE.RAIDS) gateFlags |= GATE_FLAG.NEWBIE;
  return { gateFlags, firstCrossing: !guest && !firstRaid && r.rows[0]?.done !== true };
}
