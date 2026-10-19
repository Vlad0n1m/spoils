import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  HOP,
  PARTY,
  PROTOCOL_V,
  rejoinVerdict,
  worldMetaFile,
  SERVER_RESTARTED_LABEL,
  SEAT,
  TILE,
  WORLD,
  cosmeticDef,
  freeKitLimitLabel,
  hexLayout,
  layoutTile,
  loadBucket,
  lobbyEntryOpen,
  lobbyEntryTiles,
  serverPickErrorLabel,
  tileCycleNow,
  tileCycleOf,
  type WorldJoinHex,
  isSlotKey,
  pickWorldShard,
  worldCycleAt,
  worldCycleOf,
  worldPhase,
  type JoinTicket,
  type LoadoutEntry,
  type PartyDropInfo,
  type SlotKey,
  type WorldJoinParty,
  type WorldJoinResponse,
} from "@extract/shared";
import type { Db } from "../inventory/db";
import { MAX_LOADOUT_ENTRIES, getDraft, lockLoadout, saveDraft, unlockLoadout } from "../inventory/loadout";
import { RAID_USER_VOID_GRACE_MS, voidStaleForUser } from "../inventory/raids";
import { getStash } from "../inventory/stash";
import { freeKitWaitMs, ftueDueSql } from "../inventory/world";
import { isGuestPlayEnabled } from "../guest-play";
import { signJoinTicket } from "../join-ticket";
import { claimPartyDrop, hexPartyJoinPlan, partyDropTile, partyJoinPlan, type PartyJoinPlan } from "../social/party";
import { guildmatesOnShards, membershipOf } from "../guild/guild";
import { maintenancePhaseAt, readMaintenance } from "../world/flags";
import { lobbyAdmin } from "../maintenance/admin";
import { lobbyClosed, lobbyClosedMessage } from "../maintenance/window";
import { levelSource } from "../world/open-level";
import { entryLimitHit, seatDenied } from "../world/metrics";
import { claimLobbySeat, dropLobbyClaim, seatVerdict, sessionSide, tileSeats } from "../world/seats";
import { guildHomeServer, partyServer, recommendServer, serverList } from "../world/servers";
import { heldSeats, tileLiveStates, worldServer } from "../world/world-state";
import { serverRestartOf } from "../world/restart";
import { lastHopOf } from "../inventory/hop";
import { canFollowDrop } from "../social/rules";
import { worldNow } from "../world/clock";
import type { WorldJoinErrorBody } from "./api-types";
import { LOADOUT_ERR_TEXT, draftFromLocked, pruneDraft, sameLoadout } from "./loadout-model";
import type { Caller } from "./route-helpers";

/** PUT /api/loadout/draft and POST /api/world/join bodies. Contents are checked at lock time. */
export const loadoutEntrySchema = z.object({
  key: z.string().refine(isSlotKey, "bad slot key") as unknown as z.ZodType<SlotKey>,
  itemId: z.string().uuid().optional(),
  def: z.string().min(1).max(32),
  qty: z.number().int().min(1).max(1000),
});
export const entriesSchema = z.array(loadoutEntrySchema).max(MAX_LOADOUT_ENTRIES);

export type JoinResult =
  | { ok: true; ticket: JoinTicket; loadoutId: string; entries: LoadoutEntry[]; pruned: boolean }
  | { ok: false; status: number; error: string; message: string; key?: string; matchId?: string };

/**
 * Locks the caller's loadout for the next raid and signs the join ticket (critique "Settlement
 * and loadout flow": the ticket carries only loadoutId). Guests drop with the free kit
 * (loadoutId ""). Registered users lock `entries` if given (also saved as the draft), else their
 * saved draft. The draft is first pruned against today's stash so gear that was sold, listed or
 * lost since the page saved it cannot block the Play button. An already-locked loadout that no
 * longer matches the draft (the player edited it after a cancelled search) is unlocked and
 * re-locked, so the raid always carries what the Loadout tab shows.
 * `world` (WORLD v6, worldJoin) puts the shard's matchId and the freshly minted entryId into the
 * signed ticket, plus the party's partyId / dropId / dropSize for a party member (party.ts).
 */
export async function lockAndIssueTicket(
  db: Db,
  c: Caller,
  entries: LoadoutEntry[] | undefined,
  world: {
    matchId: string;
    entryId: string;
    partyId?: string;
    dropId?: string;
    dropSize?: number;
    tutorial?: boolean;
    skin?: string;
    /** Hex world (WP-7): the room's server and tile, the client's protocol. */
    worldId?: string;
    tileKey?: string;
    protoV?: number;
  },
): Promise<JoinResult> {
  if (c.kind === "anon") return { ok: false, status: 401, error: "unauthenticated", message: "Sign in first." };
  if (c.kind === "guest") {
    // A guest cookie sealed while guest play was on stays valid for its TTL: re-check the switch
    // here, or turning guest play off would not stop those sessions from joining (security audit).
    if (!isGuestPlayEnabled()) {
      return { ok: false, status: 403, error: "guest_play_disabled", message: "Guest play is off. Create an account to play." };
    }
    return {
      ok: true,
      ticket: signJoinTicket({ userId: c.userId, nickname: c.nickname, loadoutId: "", ...world }),
      loadoutId: "",
      entries: [],
      pruned: false,
    };
  }
  const stash = await getStash(db, c.userId);
  if (!stash) return { ok: false, status: 401, error: "no_user", message: LOADOUT_ERR_TEXT.no_user };
  if (stash.active?.status === "in_raid") {
    return {
      ok: false,
      status: 409,
      error: "in_raid",
      message: "Your gear is still in a running raid. It comes back when that raid settles.",
      matchId: stash.active.matchId ?? undefined,
    };
  }
  // A locked loadout's gear is out of the stash right now; prune against stash + that gear.
  const lockedEntries = stash.active?.status === "locked" ? stash.active.entries : [];
  const view = {
    uniques: stash.uniques.map((u) => ({
      ...u,
      state: u.state === "in_raid" && u.loadoutId !== null && u.loadoutId === stash.active?.loadoutId ? "in_stash" : u.state,
    })),
    stacks: { ...stash.stacks },
  };
  for (const e of lockedEntries) if (!e.uid) view.stacks[e.def] = (view.stacks[e.def] ?? 0) + e.qty;

  const wanted = entries ?? (await getDraft(db, c.userId)) ?? [];
  const draft = pruneDraft(wanted, view);
  const pruned = draft.length !== wanted.length || !sameLoadout(draft, draftFromLockedLike(wanted));
  if (entries || pruned) await saveDraft(db, c.userId, draft);

  let lock = await lockLoadout(db, c.userId, draft);
  if (lock.ok && lock.reused && !sameLoadout(draft, lock.entries)) {
    const un = await unlockLoadout(db, c.userId);
    if (un.ok) lock = await lockLoadout(db, c.userId, draft);
  }
  if (!lock.ok) {
    const status = lock.code === "in_raid" || lock.code === "conflict" ? 409 : lock.code === "no_user" ? 401 : 400;
    return { ok: false, status, error: lock.code, message: LOADOUT_ERR_TEXT[lock.code], key: lock.key, matchId: lock.matchId };
  }
  return {
    ok: true,
    ticket: signJoinTicket({ userId: c.userId, nickname: c.nickname, loadoutId: lock.loadoutId, ...world }),
    loadoutId: lock.loadoutId,
    entries: lock.loadoutId ? draftFromLocked(lock.entries) : [],
    pruned,
  };
}

/** Draft entries in the {key, uid, def, qty} shape sameLoadout compares against. */
function draftFromLockedLike(entries: readonly LoadoutEntry[]) {
  return entries.map((e) => ({ key: e.key, uid: e.itemId ?? "", def: e.def, qty: e.qty }));
}

// ============================================================================ WORLD v6 join

export type WorldJoinResult =
  | { ok: true; body: WorldJoinResponse }
  | { ok: false; status: number; body: WorldJoinErrorBody };

/** A running shard of the open cycle for the join's pick (humans = its active entries). */
type ShardChoice = { match_id: string; room_id: string; shard: number; humans: number; guildmates?: number };

type ActiveEntryRow = {
  entry_id: string;
  match_id: string;
  loadout_id: string | null;
  raid_status: string | null;
  raid_cycle: number | null;
  room_id: string | null;
  ends_at: Date | string | null;
};

/**
 * POST /api/world/join (spec §4.7, D4/D5/D6): the lobby's PLAY. In order:
 * 1. anon → 401 `unauthenticated`.
 * 2. Lazy void of this user's stale shard (voidStaleForUser), so a crashed process never strands gear.
 * 3. An active entry on a running world row whose map has not wiped yet (ends_at > now: the open
 *    cycle, or the closing previous one during the overlap) → a rejoin ticket for that same entry on
 *    its own shard (`rejoin: true`, with that shard's cycle, wipeAt and entryClosesAt; a lost
 *    raids/enter reply heals here, D6). Any other active entry → 409 `in_raid` with `settlesAt` = its
 *    ends_at + RAID_USER_VOID_GRACE_MS (when the lazy void frees it).
 *    `opts.rejoinOnly` (the battle screen's reconnect) stops here: no active entry → 409 `not_on_map`.
 * 4. The cycle is the open one (worldCycleAt: overlapping maps, so there is always one — no
 *    "entry closed, wait for the next map"); `entry_closed` only guards a clock at its very edge.
 * 5. Party (lib/social/party.ts partyJoinPlan, registered users in a party of ≥ 2): the first member
 *    to press PLAY, leader or not, starts the party's drop; every other member's PLAY in the window
 *    (`opts.dropId`, else the party's newest live drop) follows it to its own shard and cycle — also
 *    when that map has stopped taking entries meanwhile (the closing previous map; the game server
 *    admits a drop's later members there while the window runs). A drop whose map is gone, or an
 *    expired one, gives way to a fresh drop. Loadout, risk and limits stay per player.
 * 6. WORLD.MAX_ENTRIES_PER_CYCLE entries of this user on the join's cycle → 409 `entry_limit`.
 * 7. No followed drop: no running world row for the open cycle (raids/open has not landed yet) → 503
 *    `world_starting`; else pickWorldShard over the cycle's running shards by active entries — the
 *    fullest one with room for the join (1 seat, or the whole party for a new drop), so players are
 *    packed together; no room anywhere → the emptiest one, and the game server decides (it answers
 *    world_full and opens another shard when allowed). A solo join (no party drop) of a guild member
 *    prefers, among shards with room, the one with the most guildmates on it (docs/GUILDS.md). A new drop is claimed (claimPartyDrop, one live
 *    drop per party under the party row lock): when another member's drop won the race, follow it.
 * 8. lockAndIssueTicket with the shard's matchId, a fresh entryId and the party fields (the web's
 *    raids/enter makes it an entry only when the game server admits it).
 * Every body carries `serverTime` (= `now`, the world clock).
 */
export async function worldJoin(
  db: Db,
  c: Caller,
  entries?: LoadoutEntry[],
  now = worldNow(),
  opts: { dropId?: string; rejoinOnly?: boolean } = {},
): Promise<WorldJoinResult> {
  const fail = (status: number, error: WorldJoinErrorBody["error"], message: string, extra: Partial<WorldJoinErrorBody> = {}) =>
    ({ ok: false, status, body: { error, message, serverTime: now, ...extra } }) as const;
  if (c.kind === "anon") return fail(401, "unauthenticated", "Sign in first.");
  const wc = worldCycleAt(now);

  await voidStaleForUser(db, c.userId, new Date(now));
  const act = await db.execute<ActiveEntryRow>(sql`
    select e.entry_id, e.match_id, e.loadout_id, r.status as raid_status, r.cycle_id as raid_cycle, r.room_id, r.ends_at
    from raid_entries e left join raids r on r.match_id = e.match_id
    where e.user_id = ${c.userId} and e.status = 'active'
    order by e.created_at desc limit 1`);
  const a = act.rows[0];
  if (a) {
    // Overlapping maps: the entry's own map may be the closing previous cycle; it runs until its wipe.
    const own = a.raid_cycle !== null ? worldCycleOf(Number(a.raid_cycle)) : null;
    if (a.raid_status === "running" && own && now < own.wipeAt && a.room_id) {
      const loadoutId = a.loadout_id ?? "";
      return {
        ok: true,
        body: {
          ticket: signJoinTicket({ userId: c.userId, nickname: c.nickname, loadoutId, matchId: a.match_id, entryId: a.entry_id }),
          roomId: a.room_id,
          matchId: a.match_id,
          cycle: own.cycle,
          wipeAt: own.wipeAt,
          entryClosesAt: own.entryClosesAt,
          rejoin: true,
          serverTime: now,
          loadoutId,
          entries: loadoutId ? await lockedEntries(db, loadoutId) : [],
          pruned: false,
        },
      };
    }
    return fail(409, "in_raid", "Your last raid is still settling. Your gear comes back when it does.", {
      ...(a.ends_at ? { settlesAt: new Date(a.ends_at).getTime() + RAID_USER_VOID_GRACE_MS } : {}),
    });
  }
  // The battle screen's automatic reconnect: only ever a rejoin, never a fresh entry (no loadout lock).
  if (opts.rejoinOnly) return fail(409, "not_on_map", "Your raider is no longer on the map.");

  // worldCycleAt is the cycle accepting entries, so this only trips on a clock at its very edge.
  if (worldPhase(wc, now) !== "open") {
    return fail(409, "entry_closed", "A new map is opening. Try again in a moment.", { openAt: worldCycleOf(wc.cycle + 1).openAt });
  }

  // The party plan first: a live drop pins the join to its own shard and cycle (even a closing map);
  // a new drop's shard is picked below, with room for the whole party.
  let plan: PartyJoinPlan | null =
    c.kind === "user"
      ? await partyJoinPlan(db, c.userId, { cycle: wc.cycle, now, dropId: opts.dropId, runs: async (d) => (await dropShard(db, d, now)) !== null })
      : null;
  let shard: ShardChoice | null = null;
  let cycle = wc;
  if (plan?.drop && !plan.isNew) {
    shard = await dropShard(db, plan.drop, now);
    if (shard) cycle = worldCycleOf(plan.drop.cycle);
    else plan = { ...plan, drop: null };
  }

  const limited = await entryLimited(db, c.userId, cycle.cycle);
  if (limited) return fail(409, "entry_limit", `You've dropped into this map ${WORLD.MAX_ENTRIES_PER_CYCLE} times. The next map opens soon.`, { openAt: worldCycleOf(wc.cycle + 1).openAt });

  if (!shard) {
    // The open cycle's running shards with their raiders (the newest row per shard index: a restart's
    // newer row supersedes the older one).
    const cur = await db.execute<{ match_id: string; room_id: string; shard: number | null; humans: number }>(sql`
      select distinct on (r.shard) r.match_id, r.room_id, r.shard,
        (select count(*)::int from raid_entries e where e.match_id = r.match_id and e.status = 'active') as humans
      from raids r
      where r.kind = 'world' and r.cycle_id = ${wc.cycle} and r.status = 'running' and r.room_id is not null
      order by r.shard, r.started_at desc`);
    const shards: ShardChoice[] = cur.rows.map((r) => ({ match_id: r.match_id, room_id: r.room_id, shard: Number(r.shard ?? 0), humans: Number(r.humans ?? 0) }));
    if (shards.length === 0) return fail(503, "world_starting", "The map is starting up. Try again in a few seconds.", { retryInMs: 3000 });
    const need = plan?.drop && plan.isNew ? dropSizeOf(plan.drop.members.length) : 1;
    // Guilds: a solo join leans toward the shard with the most guildmates (soft, after capacity).
    if (c.kind === "user" && !plan?.drop && shards.length > 1) {
      const mates = await guildmatesOnShards(db, c.userId, shards.map((x) => x.match_id));
      for (const x of shards) x.guildmates = mates.get(x.match_id) ?? 0;
    }
    shard = pickWorldShard(shards, need)!;
    if (plan?.drop && plan.isNew) {
      // One drop per party: under the party lock, a drop another member started meanwhile wins and
      // this join follows it instead.
      const claim = await claimPartyDrop(db, { ...plan.drop, matchId: shard.match_id }, plan.replaces);
      if (!claim) plan = { ...plan, drop: null, isNew: false };
      else if (claim.isNew) plan = { ...plan, drop: claim.drop };
      else {
        const other = canFollowDrop(claim.drop, c.userId.toLowerCase(), wc.cycle, now) ? await dropShard(db, claim.drop, now) : null;
        plan = { ...plan, drop: other ? claim.drop : null, isNew: false };
        if (other) {
          shard = other;
          cycle = worldCycleOf(claim.drop.cycle);
        }
      }
    }
  }

  const alpha = await alphaJoinExtras(db, c);
  const r = await lockAndIssueTicket(db, c, entries, {
    matchId: shard.match_id,
    entryId: randomUUID(),
    ...alpha,
    // dropSize: the game server holds this many seats for the drop (not PARTY.MAX_SIZE).
    ...(plan ? { partyId: plan.partyId, ...(plan.drop ? { dropId: plan.drop.dropId, dropSize: dropSizeOf(plan.drop.members.length) } : {}) } : {}),
  });
  if (!r.ok) {
    const extra: Partial<WorldJoinErrorBody> = {};
    if (r.key) extra.key = r.key;
    if (r.error === "in_raid" && r.matchId) {
      const e = await db.execute<{ ends_at: Date | string }>(sql`select ends_at from raids where match_id = ${r.matchId}`);
      const endsAt = e.rows[0]?.ends_at;
      if (endsAt) extra.settlesAt = new Date(endsAt).getTime() + RAID_USER_VOID_GRACE_MS;
    }
    return fail(r.status, r.error as WorldJoinErrorBody["error"], r.message, extra);
  }
  // A drop this PLAY started stays when the ticket fails (a loadout error): the others still land
  // together, and the starter's next PLAY in the window follows it.
  const party: WorldJoinParty | undefined = plan
    ? { partyId: plan.partyId, dropId: plan.drop?.dropId ?? null, dropExpiresAt: plan.drop?.expiresAt ?? null, leader: plan.leader }
    : undefined;
  return {
    ok: true,
    body: {
      ticket: r.ticket,
      roomId: shard.room_id,
      matchId: shard.match_id,
      cycle: cycle.cycle,
      wipeAt: cycle.wipeAt,
      entryClosesAt: cycle.entryClosesAt,
      rejoin: false,
      serverTime: now,
      loadoutId: r.loadoutId,
      entries: r.entries,
      pruned: r.pruned,
      ...(party ? { party } : {}),
    },
  };
}

/**
 * Alpha extras of a join (signed into the ticket):
 * - `tutorial` (the first-raid quest chain, game-server first-raid.ts) until the player has completed
 *   it (ftueDueSql: accounts and guest ids alike). Party members too: in a drop the game server lands
 *   them with the party and still runs their chain. Only the guess at issue time: raids/enter decides
 *   again at admission (EntryResponse.firstRaid).
 * - the equipped skin of an account that owns it (pass_unlocks).
 */
async function alphaJoinExtras(db: Db, c: Exclude<Caller, { kind: "anon" }>): Promise<{ tutorial?: boolean; skin?: string }> {
  if (c.kind === "guest") {
    const g = await db.execute<{ first: boolean }>(sql`select ${ftueDueSql(c.userId)} as first`);
    return g.rows[0]?.first ? { tutorial: true } : {};
  }
  const r = await db.execute<{ skin: string | null; owned: boolean; first: boolean }>(sql`
    select u.skin,
      exists (select 1 from pass_unlocks p where p.user_id = u.id and p.reward_id = u.skin) as owned,
      ${ftueDueSql(c.userId)} as first
    from users u where u.id = ${c.userId}`);
  const row = r.rows[0];
  if (!row) return {};
  const out: { tutorial?: boolean; skin?: string } = {};
  if (row.first) out.tutorial = true;
  if (row.skin && row.owned && cosmeticDef(row.skin)?.kind === "skin") out.skin = row.skin;
  return out;
}

/** The entries of a loadout row in the lobby's LoadoutEntry shape ([] when missing). */
async function lockedEntries(db: Db, loadoutId: string): Promise<LoadoutEntry[]> {
  const r = await db.execute<{ entries: Array<{ key: string; uid: string; def: string; qty: number }> }>(
    sql`select entries from loadouts where id = ${loadoutId}`,
  );
  const e = r.rows[0]?.entries;
  return Array.isArray(e) ? draftFromLocked(e) : [];
}

/**
 * The running shard of a party drop (its own cycle: the open one, or the closing previous one before
 * its wipe), or null when that map is gone.
 */
async function dropShard(db: Db, d: PartyDropInfo, now: number): Promise<ShardChoice | null> {
  if (!d.matchId || now >= worldCycleOf(d.cycle).wipeAt) return null;
  const r = await db.execute<{ match_id: string; room_id: string; shard: number | null; humans: number }>(sql`
    select r.match_id, r.room_id, r.shard,
      (select count(*)::int from raid_entries e where e.match_id = r.match_id and e.status = 'active') as humans
    from raids r
    where r.match_id = ${d.matchId} and r.kind = 'world' and r.cycle_id = ${d.cycle} and r.status = 'running' and r.room_id is not null`);
  const x = r.rows[0];
  return x ? { match_id: x.match_id, room_id: x.room_id, shard: Number(x.shard ?? 0), humans: Number(x.humans ?? 0) } : null;
}

/** The user has used up WORLD.MAX_ENTRIES_PER_CYCLE entries on `cycle`. */
async function entryLimited(db: Db, userId: string, cycle: number): Promise<boolean> {
  const cnt = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from raid_entries where cycle_id = ${cycle} and user_id = ${userId}`);
  return Number(cnt.rows[0]?.n ?? 0) >= WORLD.MAX_ENTRIES_PER_CYCLE;
}

/** Seats a party drop holds on its shard: its member count, within PARTY.MIN_SIZE..PARTY.MAX_SIZE. */
export function dropSizeOf(members: number): number {
  return Math.max(PARTY.MIN_SIZE, Math.min(PARTY.MAX_SIZE, Math.floor(members) || PARTY.MAX_SIZE));
}

// ============================================================================ hex world join (WP-7)

/** POST /api/world/join body of the hex client (HW §8.3). */
export interface HexJoinBody {
  /** World server id; default: the user's pick (users.world_server), else the recommended one. */
  server?: string;
  /** "q,r" of a T1 tile, or "auto" (default). */
  tile?: string;
  /** The client's PROTOCOL_V; anything else is `update_required` (the ticket is not spent). */
  protocolV?: number;
  /**
   * The client's world digest of the server's layout (worldMetaFile(layout).worldDigest), when it sends one: another
   * digest is `update_required` before anything is locked (HW §12.2). PROTOCOL_WORLD_DIGESTS already ties the
   * digests to PROTOCOL_V; this catches a shell built from a tree that broke that rule.
   */
  worldDigest?: string;
  entries?: LoadoutEntry[];
  dropId?: string;
  rejoinOnly?: boolean;
}

/** A running tile room for the join (the room of the tile's running cycle). */
type TileRoomRow = {
  match_id: string;
  room_id: string;
  world_id: string;
  tile_key: string;
  tile_cycle: number;
  map_id: string;
  map_hash: string;
  host_path: string | null;
  layout_id: string;
  ends_at: Date | string;
};

const TILE_ROOM_COLS = sql`r.match_id, r.room_id, r.world_id, r.tile_key, r.tile_cycle, r.map_id, r.map_hash, r.host_path, r.layout_id, r.ends_at`;

function hexBody(room: TileRoomRow): WorldJoinHex {
  return {
    worldId: room.world_id,
    tileKey: room.tile_key,
    mapId: room.map_id,
    mapHash: room.map_hash,
    protocolV: PROTOCOL_V,
    hostPath: room.host_path ?? "",
    tileCycle: Number(room.tile_cycle),
  };
}

/** The room of a party drop, while its T1 still takes lobby entries (HW §7.7: the party lands together). */
async function hexDropRoom(db: Db, d: PartyDropInfo, now: number): Promise<TileRoomRow | null> {
  if (!d.matchId) return null;
  const r = await db.execute<TileRoomRow>(sql`
    select ${TILE_ROOM_COLS} from raids r
    where r.match_id = ${d.matchId} and r.kind = 'tile' and r.status = 'running' and r.room_id is not null`);
  const x = r.rows[0];
  if (!x) return null;
  const t = layoutTile(hexLayout(x.layout_id), x.tile_key);
  if (!t || tileCycleNow(t.phase, now).cycle !== Number(x.tile_cycle) || !lobbyEntryOpen(t.phase, now)) return null;
  return x;
}

/** Guildmates of the user on each tile of a server (active entries), for `Auto`. */
async function guildmatesByTile(db: Db, userId: string, worldId: string): Promise<Map<string, number>> {
  const r = await db.execute<{ tile_key: string; n: number }>(sql`
    select e.tile_key, count(*)::int as n from guild_members me
    join guild_members m on m.guild_id = me.guild_id and m.user_id <> me.user_id
    join raid_entries e on e.user_id = m.user_id and e.status = 'active' and e.world_id = ${worldId}
    where me.user_id = ${userId} and e.tile_key is not null group by e.tile_key`);
  return new Map(r.rows.map((x) => [x.tile_key, Number(x.n)]));
}

/** The user's draft (or `entries`) holds no unique: the free kit. */
async function draftIsFreeKit(db: Db, userId: string, entries: LoadoutEntry[] | undefined): Promise<boolean> {
  const e = entries ?? (await getDraft(db, userId)) ?? [];
  return !e.some((x) => !!x.itemId);
}

/**
 * Picks the T1 room for a lobby join (HW §8.3, §8.5) among the server's open T1 tiles whose room of the
 * running cycle is registered and whose lobby entry is open, with a free lobby seat for `need`:
 *  - first raid: the tile with the smallest load bucket ≥ 1 (somebody is there), ≥ AUTO_PICK_MIN_LEFT_MS left;
 *  - explicit "q,r": that tile (refused when it is not such a tile);
 *  - Auto: ≥ AUTO_PICK_MIN_LEFT_MS left, the most guildmates, then the most people, then the most time left
 *    (people are brought together, not spread over empty tiles); none with that much time: the most time left.
 */
export function pickLobbyTile(
  cands: ReadonlyArray<{ key: string; held: number; msLeft: number; guildmates: number }>,
  pick: { tile: string | "auto"; firstRaid: boolean; need: number },
): { key: string } | { error: "bad_tile" | "tile_closed" | "tile_full" } {
  const room = cands.filter((c) => c.held + pick.need <= SEAT.CAP.T1_LOBBY);
  if (pick.firstRaid) {
    const ok = room.filter((c) => c.msLeft >= TILE.AUTO_PICK_MIN_LEFT_MS);
    // The load bucket the world map shows for a T1 (of its lobby seats, lib/world/hex.ts).
    const busy = ok.filter((c) => c.held >= 1).sort((a, b) => loadBucket(a.held, SEAT.CAP.T1_LOBBY) - loadBucket(b.held, SEAT.CAP.T1_LOBBY) || b.msLeft - a.msLeft);
    const pickIt = busy[0] ?? [...ok].sort((a, b) => b.msLeft - a.msLeft)[0];
    if (pickIt) return { key: pickIt.key };
  } else if (pick.tile !== "auto") {
    const c = cands.find((x) => x.key === pick.tile);
    if (!c) return { error: "tile_closed" };
    return c.held + pick.need <= SEAT.CAP.T1_LOBBY ? { key: c.key } : { error: "tile_full" };
  }
  const long = room.filter((c) => c.msLeft >= TILE.AUTO_PICK_MIN_LEFT_MS);
  const pool = long.length ? long : room;
  const best = [...pool].sort((a, b) =>
    long.length ? b.guildmates - a.guildmates || b.held - a.held || b.msLeft - a.msLeft : b.msLeft - a.msLeft)[0];
  if (best) return { key: best.key };
  return { error: cands.length ? "tile_full" : "tile_closed" };
}

/**
 * POST /api/world/join in the hex world (HW §5.3, §7.4, §8.3, §8.6, §15). In order:
 * 1. anon → 401; a client of another PROTOCOL_V → 426 `update_required` (nothing locked). PROTOCOL_V pins the
 *    world digests (PROTOCOL_WORLD_DIGESTS, HW §12.2), so the right version has the right maps; a body
 *    `worldDigest` other than the chosen server's layout digest is 426 too (step 4, still nothing locked).
 * 2. Lazy void, then an active entry on a running tile room before its wipe → a rejoin ticket for that
 *    room (`rejoin: true`); any other active entry → 409 `in_raid`. `rejoinOnly` stops here (`not_on_map`).
 * 3. Maintenance `closing` / `deploying` → 503 `maintenance` with the Steppe gate's body (lobbyClosedMessage of the
 *    phase, `maintenanceAt`); admins pass (lobbyAdmin: findAdmin with the session's epoch — the smoke test, plan §5
 *    p. 112 — on an open server, whose `maintenance` status in the list then counts as open).
 * 4. The server: a party member's is the leader's (the party is always on one server, HW §7.7); else the
 *    body's, the user's pick, the recommended one. It must be open and below SERVER.CAPACITY; the join
 *    makes it the user's pick.
 * 5. Party: follow the party's live drop to its room, else start one (hexPartyJoinPlan).
 * 6. The tile: pickLobbyTile over the open T1 rooms with lobby entry open. In a party the leader picks
 *    (HW §8.3): a member starting the drop goes to the leader's pick (parties.drop_tile, else Auto) whatever
 *    its body says; the leader's body `tile` wins over its stored pick.
 * 7. Free-kit limit (ENTRY.FREE_KIT_LIMIT): 409 `entry_limit` with retryInMs and freeKitLimitLabel.
 * 8. The seat (HW §7.4): under the room's row lock tileSeats + the seat rule, then a lobby claim
 *    (SEAT.LOBBY_CLAIM_TTL_MS) for the fresh entry id; a new party drop also holds its other members'
 *    seats (a `party` claim for PARTY.DROP_TTL_MS that each follower takes one seat from).
 * 9. lockAndIssueTicket with the room's matchId, the entry id, the party fields and worldId / tileKey /
 *    protoV; a failure gives the claims back.
 */
export async function hexJoin(db: Db, c: Caller, body: HexJoinBody, now = worldNow()): Promise<WorldJoinResult> {
  const fail = (status: number, error: WorldJoinErrorBody["error"], message: string, extra: Partial<WorldJoinErrorBody> = {}) =>
    ({ ok: false, status, body: { error, message, serverTime: now, ...extra } }) as const;
  if (c.kind === "anon") return fail(401, "unauthenticated", "Sign in first.");
  if (body.protocolV !== PROTOCOL_V) return fail(426, "update_required", "Update required");

  await voidStaleForUser(db, c.userId, new Date(now));
  const act = await db.execute<TileRoomRow & { entry_id: string; loadout_id: string | null; status: string; kind: string; room_ends: Date | string }>(sql`
    select e.entry_id, e.loadout_id, r.status, r.kind, r.ends_at as room_ends, ${TILE_ROOM_COLS}
    from raid_entries e left join raids r on r.match_id = e.match_id
    where e.user_id = ${c.userId} and e.status = 'active'
    order by e.created_at desc limit 1`);
  const a = act.rows[0];
  if (a) {
    // WP-8 (HW §7.6 step 10): rejoin by the state of the session's last hop — reserved: the raider is frozen in a
    // gate, ask again shortly; committed: a fresh transit ticket into B (the entry's room since the commit).
    const lastHop = a.kind === "tile" ? await lastHopOf(db, a.entry_id) : null;
    const hopVerdict = rejoinVerdict(lastHop ? { state: lastHop.state, reservedAt: lastHop.reservedAt } : null, now);
    if (hopVerdict === "in_transit") return fail(409, "in_transit", "Crossing…", { retryInMs: HOP.REJOIN_RETRY_MS });
    if (a.kind === "tile" && a.status === "running" && a.room_id && now < new Date(a.room_ends).getTime()) {
      const loadoutId = a.loadout_id ?? "";
      const t = layoutTile(hexLayout(a.layout_id), a.tile_key);
      const cyc = t ? tileCycleOf(t.phase, Number(a.tile_cycle)) : null;
      return {
        ok: true,
        body: {
          ticket: signJoinTicket({
            userId: c.userId, nickname: c.nickname, loadoutId, matchId: a.match_id, entryId: a.entry_id,
            worldId: a.world_id, tileKey: a.tile_key, protoV: PROTOCOL_V,
            ...(hopVerdict === "transit" && lastHop?.toMatch === a.match_id ? { hopId: lastHop.hopId } : {}),
          }),
          roomId: a.room_id,
          matchId: a.match_id,
          cycle: Number(a.tile_cycle),
          wipeAt: new Date(a.room_ends).getTime(),
          entryClosesAt: cyc?.lobbyCloseAt ?? new Date(a.room_ends).getTime(),
          rejoin: true,
          serverTime: now,
          loadoutId,
          entries: loadoutId ? await lockedEntries(db, loadoutId) : [],
          pruned: false,
          hex: hexBody(a),
        },
      };
    }
    return fail(409, "in_raid", "Your last raid is still settling. Your gear comes back when it does.", {
      ...(a.room_ends ? { settlesAt: new Date(a.room_ends).getTime() + RAID_USER_VOID_GRACE_MS } : {}),
    });
  }
  // HW §5.5: a session a host crash voided says so (the gear is back in the stash).
  if (body.rejoinOnly) return fail(409, "not_on_map", (await serverRestartOf(db, c.userId)) ? SERVER_RESTARTED_LABEL : "Your raider is no longer on the map.");

  // The same reader, player phrase and admin check as the Steppe gate (lib/maintenance: window.ts, admin.ts).
  const maint = await readMaintenance(db);
  const phase = maintenancePhaseAt(maint, now);
  let smoke = false;
  if (maint && lobbyClosed(phase)) {
    if (!(await lobbyAdmin(db, c))) return fail(503, "maintenance", lobbyClosedMessage(phase), { maintenanceAt: maint.at });
    smoke = true;
  }

  // 4. the server
  const servers = await serverList(db, now);
  const party = c.kind === "user" ? await partyServer(db, c.userId) : null;
  const picked = c.kind === "user"
    ? (await db.execute<{ world_server: string | null }>(sql`select world_server from users where id = ${c.userId}`)).rows[0]?.world_server ?? null
    : null;
  const serverId =
    (party && party.leaderId !== c.userId && party.leaderServer) ||
    body.server ||
    picked ||
    recommendServer(servers, c.kind === "user" ? await guildHomeServer(db, c.userId) : null, { guildmates: {}, friends: {} });
  const server = servers.find((s) => s.id === serverId);
  if (!server) return fail(404, "no_server", "Pick a server first.");
  const row = await worldServer(db, server.id);
  if (!row) return fail(404, "no_server", "Pick a server first.");
  // An admin's smoke test in the window (plan §5 p. 112): the picker's `maintenance` hides the server's own status.
  const status = server.status === "maintenance" && smoke ? (row.status === "open" ? "open" : "starting") : server.status;
  if (status === "starting" || status === "draining" || status === "maintenance") {
    return fail(409, "server_closed", "That server is not taking new raiders.");
  }
  if (status === "full") {
    const other = servers.find((s) => s.status === "open" && s.id !== server.id);
    return fail(409, "server_full", serverPickErrorLabel("server_full", other?.name ?? server.name));
  }
  if (body.worldDigest !== undefined && body.worldDigest !== worldMetaFile(row.layoutId)?.worldDigest) {
    return fail(426, "update_required", "Update required");
  }
  if (c.kind === "user" && picked !== server.id) await db.execute(sql`update users set world_server = ${server.id} where id = ${c.userId}`);

  // 5. party
  let plan: PartyJoinPlan | null =
    c.kind === "user" ? await hexPartyJoinPlan(db, c.userId, { now, dropId: body.dropId, runs: async (d) => (await hexDropRoom(db, d, now)) !== null }) : null;
  let room: TileRoomRow | null = null;
  if (plan?.drop && !plan.isNew) {
    room = await hexDropRoom(db, plan.drop, now);
    if (!room) plan = { ...plan, drop: null };
  }

  // 6. the tile
  const layout = hexLayout(row.layoutId);
  const firstRaid = (await db.execute<{ first: boolean }>(sql`select ${ftueDueSql(c.userId)} as first`)).rows[0]?.first === true;
  const need = plan?.drop && plan.isNew ? dropSizeOf(plan.drop.members.length) : 1;
  if (!room) {
    // HW §8.3, §12.2: in a party the leader picks the tile — whoever presses PLAY first starts the drop on the
    // leader's pick (parties.drop_tile, null = Auto); a member's own `tile` is not theirs to choose.
    const leaderPick = plan ? await partyDropTile(db, plan.partyId) : null;
    const want = (plan && !plan.leader ? (leaderPick ?? "auto") : (body.tile ?? leaderPick ?? "auto")).trim();
    if (want !== "auto" && layout.byKey.get(want)?.tier !== 1) return fail(400, "bad_tile", "Pick a T1 tile.");
    const src = await levelSource(db, row.id);
    const live = await tileLiveStates(db, row.id, row.layoutId, now);
    const mates = c.kind === "user" ? await guildmatesByTile(db, c.userId, row.id) : new Map<string, number>();
    const cands: Array<{ key: string; held: number; msLeft: number; guildmates: number }> = [];
    for (const k of lobbyEntryTiles(src, now, layout)) {
      const l = live.get(k);
      if (!l?.room?.roomId) continue;
      cands.push({ key: k, held: heldSeats(l), msLeft: l.room.wipeAt - now, guildmates: mates.get(k) ?? 0 });
    }
    const p = pickLobbyTile(cands, { tile: want, firstRaid, need });
    if ("error" in p) {
      if (p.error === "tile_full") {
        const side = await sessionSide(db, c.userId, c.kind === "user" ? ((await membershipOf(db, c.userId))?.guildId ?? null) : null);
        await seatDenied(db, row.id, want, side, "tile_full", now);
        return fail(409, "tile_full", "That tile is full. Try another one.");
      }
      return fail(409, "tile_closed", "That tile is not taking new raiders right now.");
    }
    const rr = await db.execute<TileRoomRow>(sql`
      select ${TILE_ROOM_COLS} from raids r where r.match_id = ${live.get(p.key)!.room!.matchId}`);
    room = rr.rows[0] ?? null;
    if (!room) return fail(503, "world_starting", "The tile is starting up. Try again in a few seconds.", { retryInMs: 3000 });
  }

  // 7. free-kit limit
  if (c.kind === "user") {
    const lvl = await db.execute<{ level: number }>(sql`select level from users where id = ${c.userId}`);
    const level = Number(lvl.rows[0]?.level ?? 0);
    const waitMs = await freeKitWaitMs(db, c.userId, level, await draftIsFreeKit(db, c.userId, body.entries), now);
    if (waitMs > 0) {
      await entryLimitHit(db, level, now);
      return fail(409, "entry_limit", freeKitLimitLabel(waitMs), { retryInMs: waitMs });
    }
  }

  // 8. the seat
  const entryId = randomUUID();
  const tier = layout.byKey.get(room.tile_key)?.tier ?? 1;
  const following = !!plan?.drop && !plan.isNew;
  // The side as raids/enter will count it (HW §9.4: own guild, else the party's majority guild, else solo).
  const side = await sessionSide(db, c.userId, c.kind === "user" ? ((await membershipOf(db, c.userId))?.guildId ?? null) : null);
  const seat = await db.transaction(async (tx) => {
    const s = await tileSeats(tx, room!.match_id, side, tier, now);
    if (!s) return { error: "tile_closed" as const };
    // A follower takes one of the seats its drop holds; with none left (expired, or taken), it needs a free seat like anyone.
    const held = following
      ? await tx.execute(sql`
          update seat_claims set seats = seats - 1
          where kind = 'party' and entry_id = ${plan!.drop!.dropId} and seats > 0 and expires_at > ${new Date(now)}
          returning id`)
      : { rows: [] };
    if (held.rows.length === 0) {
      const no = seatVerdict(s, "lobby", need);
      if (no) return { error: no };
    }
    await claimLobbySeat(tx, s, { userId: c.userId, side, entryId }, now);
    if (plan?.drop && plan.isNew && need > 1) {
      await tx.execute(sql`
        insert into seat_claims (world_id, tile_key, tile_cycle, match_id, user_id, side, kind, seats, entry_id, expires_at)
        values (${s.worldId}, ${s.tileKey}, ${s.tileCycle}, ${s.matchId}, ${c.userId}, ${side}, 'party', ${need - 1},
          ${plan.drop.dropId}, ${new Date(now + PARTY.DROP_TTL_MS)})`);
    }
    return { error: null };
  });
  if (seat.error === "tile_full" || seat.error === "side_full") await seatDenied(db, room.world_id, room.tile_key, side, seat.error, now);
  if (seat.error === "tile_full") return fail(409, "tile_full", "That tile is full. Try another one.");
  if (seat.error === "side_full") return fail(409, "side_full", "Your side holds every seat it may on that tile.");
  if (seat.error) return fail(409, "tile_closed", "That tile is not taking new raiders right now.");

  if (plan?.drop && plan.isNew) {
    const mine = plan.drop.dropId;
    const claim = await claimPartyDrop(db, { ...plan.drop, matchId: room.match_id, cycle: Number(room.tile_cycle) }, plan.replaces);
    if (claim?.isNew) plan = { ...plan, drop: claim.drop };
    else {
      // Another member's drop won the race (or the party is gone): this PLAY lands on its own, so the seats it
      // held for the rest of the party go back at once.
      await db.execute(sql`delete from seat_claims where kind = 'party' and entry_id = ${mine}`);
      plan = { ...plan, drop: null, isNew: false };
    }
  }

  const alpha = await alphaJoinExtras(db, c);
  const r = await lockAndIssueTicket(db, c, body.entries, {
    matchId: room.match_id,
    entryId,
    ...alpha,
    ...(plan ? { partyId: plan.partyId, ...(plan.drop ? { dropId: plan.drop.dropId, dropSize: dropSizeOf(plan.drop.members.length) } : {}) } : {}),
    worldId: room.world_id,
    tileKey: room.tile_key,
    protoV: PROTOCOL_V,
  });
  if (!r.ok) {
    // A drop this PLAY started stays (the others still land together) with the seats it holds for them.
    await dropLobbyClaim(db, c.userId);
    return fail(r.status, r.error as WorldJoinErrorBody["error"], r.message, r.key ? { key: r.key } : {});
  }
  const t = layout.byKey.get(room.tile_key)!;
  const cyc = tileCycleOf(t.phase, Number(room.tile_cycle));
  const partyDto: WorldJoinParty | undefined = plan
    ? { partyId: plan.partyId, dropId: plan.drop?.dropId ?? null, dropExpiresAt: plan.drop?.expiresAt ?? null, leader: plan.leader }
    : undefined;
  return {
    ok: true,
    body: {
      ticket: r.ticket,
      roomId: room.room_id,
      matchId: room.match_id,
      cycle: cyc.cycle,
      wipeAt: cyc.wipeAt,
      entryClosesAt: cyc.lobbyCloseAt,
      rejoin: false,
      serverTime: now,
      loadoutId: r.loadoutId,
      entries: r.entries,
      pruned: r.pruned,
      ...(partyDto ? { party: partyDto } : {}),
      hex: hexBody(room),
    },
  };
}
