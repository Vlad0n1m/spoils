import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  BOSS_KINDS,
  BUDGET,
  LOOT_V2,
  STEPPE_BUDGET,
  DOG_TAG,
  FREE_KIT,
  MATCH,
  NPC,
  SERVER,
  WORLD,
  XP,
  dogTagCr,
  dogTagPairMult,
  itemDef,
  junkSellCr,
  bossTrophyId,
  cosmeticDef,
  levelForXp,
  xpForExit,
  type BossKind,
  type TileTier,
  type ExitFind,
  type ExitType,
  type GameServerBoot,
  type JunkSellLine,
  type MatchEndReport,
  type PlayerExitReport,
  type SettledItem,
  type XpLine,
} from "@extract/shared";
import {
  dogTagPayouts,
  itemEvents,
  items,
  loadouts,
  matchResults,
  pvpKills,
  raidEntries,
  raidExits,
  raids,
  type MatchResultPayload,
} from "../../db/schema";
import { credit } from "../economy/ledger";
import { PARAM, getNumberParam, setParam } from "../economy/params";
import { fromRaidDur, itemRvValue } from "../economy/value";
import { destroyInRaid, type DestroyCandidate, type DestroyEventReason } from "./destroy";
import type { Db, Tx } from "./db";
import { breakResources, endRoomResources, extractResources, voidRoomResources } from "../world/resource-events";
import { releaseLoadout } from "./loadout";
import { signJoinTicket } from "../join-ticket";
import { applyMove, applyMoves, isUuid, lockItem, lockItems, lockLoadoutItems, lockMatchItems, addStack, type PlannedMove } from "./transition";
import { worldDate } from "../world/clock";
import { enqueueMatchSettled, enqueueRareExtracts } from "../chain/queue";
import { advanceQuestsForExit } from "../quests/quests";
import { advancePassForExit } from "../pass/pass";
import { enqueueSpoilsGrants } from "../idos/spoils-grants";
import { awardSessionPoints } from "../season/award";
import { FIRST_CROSSING, HOP, hexLayout, layoutTile, tierName, type EndTransit, type InflightHop } from "@extract/shared";
import { postFeed, type FeedPost } from "../world/events";
import { closeFinalLeg, firstCrossingLegsOk, legRoomEnds, mergeSessionReport, sessionBossHits, sessionKills, sessionLegs, sessionOnMapMs, type SessionVictim } from "./legs";
import { expireHopTx } from "./hop";

/**
 * The game server keeps retrying an exit report this long (apps/game-server net/web-api.ts
 * EXIT_RETRY_WINDOW_MS) and sends the end report after them. A void must not land inside it, or a
 * late extract is refused and an MIA loss refunded after a web / DB outage around the wipe
 * (security audit "exit/end vs lazy void race").
 */
export const GS_EXIT_RETRY_WINDOW_MS = 10 * 60_000;
/**
 * A raid still `running` this long after its `ends_at` (the wipe of a world shard) never reported
 * its end: void it (spec §4.5, D29). Longer than the game server's whole exit retry window.
 */
export const RAID_VOID_GRACE_MS = 15 * 60_000;
/**
 * Lazy per-user void (lobby load, world join): the caller's own raid is voided a little sooner than
 * the global sweep, but only after the game server's exit retries and its end report had their time
 * (a crashed server's shards are voided at once anyway: void-orphans, superseded rows).
 */
export const RAID_USER_VOID_GRACE_MS = GS_EXIT_RETRY_WINDOW_MS + 2 * 60_000;
/** economy_params key of the last boot of a game server (GameServerBoot), per serverId. */
export const GS_BOOT_PARAM = (serverId: string) => `gs_boot:${serverId}`;

type RaidRow = {
  match_id: string;
  status: "running" | "settled" | "voided";
  mode: "live" | "demo";
  started: boolean;
  /** Hex world (WP-7): the room's world server (items.found_world of its finds); null on the Steppe. */
  world_id: string | null;
  /** Hex world (WP-8): the room's clock 0 (raid_kills times) and its tile. */
  started_at: Date | string;
  tile_key: string | null;
  layout_id: string | null;
};

async function lockRaid(tx: Tx, matchId: string, mode: "share" | "update"): Promise<RaidRow | null> {
  const res = await tx.execute<RaidRow>(
    mode === "share"
      ? sql`select match_id, status, mode, started, world_id, started_at, tile_key, layout_id from raids where match_id = ${matchId} for share`
      : sql`select match_id, status, mode, started, world_id, started_at, tile_key, layout_id from raids where match_id = ${matchId} for update`,
  );
  return res.rows[0] ?? null;
}

/**
 * Items the lost pool put into this match (containers, bosses, carriers; WORLD v6 per-entry releases
 * and boss bags), queried by item_events.match_id (D21: the alloc refs are entry ids). Loot v2 releases
 * nothing: this only finds allocations still in flight when the pool closed (migration 033), so the D21
 * rule keeps binding them for a no-stake extractor until those raids are settled.
 */
export async function poolAllocatedIds(tx: Tx, matchId: string): Promise<Set<string>> {
  const r = await tx.execute<{ item_id: string }>(
    sql`select distinct item_id from item_events where match_id = ${matchId} and reason in ('alloc', 'alloc_boss', 'alloc_npc')`,
  );
  return new Set(r.rows.map((x) => x.item_id));
}

/** Junk lines (not dog tags) of a free-kit raid's sale at FREE_KIT.AUTOSELL_MULT. */
function freeKitSale(sale: { total: number; lines: JunkSellLine[] }): { total: number; lines: JunkSellLine[] } {
  const lines = sale.lines.map((l) => (l.def === "junk_dogtag" ? l : { ...l, cr: Math.floor(l.cr * FREE_KIT.AUTOSELL_MULT) }));
  return { total: lines.reduce((a, l) => a + l.cr, 0), lines };
}

/**
 * An end report for a match whose raids/open never reached the web still settles: the row is created
 * lazily as a demo row with started=false (kind 'world' with its cycle when the report names one, so
 * the KPIs and the events feed see the map it was). No item of such a match is in_raid in the DB, and
 * it has no entries, so nothing but the scoreboard is stored.
 */
async function ensureRaid(tx: Tx, report: MatchEndReport, now: Date): Promise<void> {
  const cycleId = Number.isSafeInteger(report.cycleId) ? report.cycleId! : null;
  await tx
    .insert(raids)
    .values({
      matchId: report.matchId,
      mode: "demo",
      mapId: report.mapId,
      matchSeed: report.matchSeed >>> 0,
      status: "running",
      started: false,
      startedAt: now,
      endsAt: cycleId !== null ? new Date((cycleId + 1) * WORLD.CYCLE_MS) : new Date(now.getTime() + MATCH.DURATION_MS),
      // A hex tile room (WP-7) stays kind 'tile', so the Steppe's shard rules (SUPERSEDED_SQL) never see it.
      ...(cycleId !== null ? { kind: report.mapId.startsWith("hex/") ? ("tile" as const) : ("world" as const), cycleId, shard: report.shard ?? 0 } : {}),
    })
    .onConflictDoNothing();
}

// ============================================================================ exit

export interface ExitResult {
  /** unknown_entry (HTTP 409): a world report whose entry the web does not hold for this user / match. */
  status: "applied" | "duplicate" | "voided" | "unknown_entry";
  guest: boolean;
  /** CR credited (registered) — 0 for guests. */
  credits: number;
  /** Receipt at the applied multiplier (guests: what it would have paid). */
  sold: JunkSellLine[];
  autosellMult: number;
  xp: number;
  /** Level after this exit (0 for guests). */
  level: number;
  /** Uniques the report named that the DB did not hold in_raid for this match. */
  skipped: string[];
  /** WORLD v6: xpForExit lines (empty for guests). */
  xpLines: XpLine[];
  levelBefore: number;
  levelUp: boolean;
}

type EntryRow = {
  entry_id: string;
  match_id: string;
  cycle_id: number;
  user_id: string;
  loadout_id: string | null;
  guest: boolean;
  free_kit: boolean;
  status: "active" | "exited" | "voided";
  risk_units: number;
  /** GS P-1 snapshot (migration 032): the session's guild, null for guests and players without one. */
  guild_id: string | null;
  created_at: Date | string;
  /** Hex world (WP-7/WP-8): the session's leg (0 = never crossed a gate), tile and world. */
  leg_no: number;
  tile_key: string | null;
  world_id: string | null;
  /** The entry's stored answer (WP-8: `firstCrossing` — the session was offered the quest at its lobby entry). */
  response: { firstCrossing?: boolean } | null;
};

/** Loot v2: why a lost item was destroyed (HW §10.12 item_events.reason). */
const LOST_REASON: Record<ExitType, DestroyEventReason> = { dead: "break", mia: "mia", timeout: "mia", extract: "mia" };

/** The world a Steppe find was made in (items.found_world); a hex tile room's finds carry its world id (raids.world_id, WP-7). */
const STEPPE_WORLD = "steppe";

function utcDayStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * POST /api/raids/exit: one human left the map (extract, death, MIA at the wipe).
 * WORLD v6 reports carry `entryId` (spec §4.3): the entry row must exist for this user and match
 * (else `unknown_entry`, HTTP 409, the server stops retrying); raid_exits is keyed by entry_id, so
 * two exits of one user in one match both settle, and a replay returns the stored result.
 * - extracted uniques: in_raid → in_stash, owner = extractor, durability the reported one (loot v2: a
 *   weapon that fired carries ITEM_SINKS.WEAPON_WEAR_PER_RAID); lock_raids − 1 only when the entry stayed
 *   ≥ WORLD.MIN_EXPOSURE_MS on the map (D21); a lost-pool allocation still in flight from before
 *   migration 033 extracted by an entry that risked nothing arrives BOUND. A guest keeps nothing: an
 *   extracted row is destroyed (reason guest); the guest's finds are created when it registers
 *   (carryGuestExtract).
 * - Loot v2 finds (`finds`, live raids, registered users): a new row in the stash (createFind: origin
 *   'mint', found_*, mint_class) — BOUND when the class is "worn" or when its finder already has
 *   BUDGET.DAILY_TRADABLE_SOFT_CAP tradable finds this UTC day. `alphaFound` of a pre-v2 server is
 *   created bound (unbudgeted).
 * - lost: destroyed (loot v2, HW §10.12: dead → reason break, MIA → mia); `destroyed` → destroyed
 *   (armor_zero, or wear_zero for `wornOut`); a pre-v2 `unplaced` list is ignored (the end's sweep
 *   destroys those rows). Ref entryId.
 * - junk: autosell × autosell_mult; dog tags with the 24 h pair rule and × DOG_TAG.NON_KILLER_MULT
 *   unless `by` is this user (D22); free-kit entries of live shards × FREE_KIT.AUTOSELL_MULT; one
 *   credit_ledger row (autosell, exit:<entryId>).
 * - XP (registered): xpForExit with ranked PvP victims (D24, pvp_kills rows), the daily soft cap
 *   and the first extract of the UTC day, plus the daily tasks this exit finished (lib/quests, the
 *   "quest" line, not in xp_grind); users.xp / level / matches_played; the entry's loadout →
 *   settled; the entry → exited.
 * - Season points (GS P-2): the value of the finds this entry made itself (found_by = the extractor,
 *   found_entry_id = this entry) joins the extract row once; scored_at is set on them. One listed in
 *   `firstRaidFound` (this entry's own first-raid crates) gets a row too, BOUND, and never scores.
 * A report without entryId (pre-v6 roster matches, removed in S8) is `unknown_entry` (HTTP 409).
 * Refused (status voided → HTTP 409) once the raid was voided.
 */
export async function applyExit(db: Db, report: PlayerExitReport, now = new Date()): Promise<ExitResult> {
  const feed: FeedPost[] = [];
  const r = await db.transaction((tx) => applyExitTx(tx, report, now, feed));
  // WP-8 (HW §11.1): the world feed's lines of this exit (boss_killed, legendary_extracted), after the commit —
  // a feed failure never fails a settlement.
  for (const f of feed) {
    try {
      await postFeed(db, f);
    } catch (e) {
      console.error(`[raids/exit] feed line ${f.kind} not posted:`, e);
    }
  }
  return r;
}

/**
 * applyExit inside the caller's transaction (raids/exit; WP-8: applyEnd settles a frozen session's MIA by its leg,
 * and a session committed into a room that ended before it arrived, in the end's transaction).
 */
export async function applyExitTx(tx: Tx, report: PlayerExitReport, now = new Date(), feed: FeedPost[] | null = null): Promise<ExitResult> {
  {
    const autosellMult = await getNumberParam(tx, PARAM.AUTOSELL_MULT);
    const base: ExitResult = {
      status: "voided",
      guest: false,
      credits: 0,
      sold: [],
      autosellMult,
      xp: 0,
      level: 0,
      skipped: [],
      xpLines: [],
      levelBefore: 0,
      levelUp: false,
    };

    if (!report.entryId) {
      console.warn(`[raids/exit] ${report.matchId} ${report.userId}: report without entryId (pre-v6 server)`);
      return { ...base, status: "unknown_entry" };
    }
    const entryId = report.entryId;
    // GS P-1: the session's guild is the entry's snapshot. An entry the pre-WP-1 web admitted (between
    // migration 032 and the deploy, or during a rollback) has none; its stored response names the guild
    // tag it was admitted with, so it gets what enterRaid would have snapshot — that live guild, if the
    // player's membership in it began at or before the entry (the 032 fill, here at the exit: such a
    // raid does not lose its points for settling before preseason-sweep.sql ran). A WP-1 entry with a
    // tag always has the snapshot; one without a tag had no guild at entry.
    const er = await tx.execute<EntryRow>(sql`
      select e.entry_id, e.match_id, e.cycle_id, e.user_id, e.loadout_id, e.guest, e.free_kit, e.status, e.risk_units, e.created_at,
        e.leg_no, e.tile_key, e.world_id, e.response,
        coalesce(e.guild_id, (
          select m.guild_id from guild_members m join guilds g on g.id = m.guild_id
          where e.guild_id is null and not e.guest and e.response->>'guild' = g.tag and g.disbanded_at is null
            and m.user_id = e.user_id and m.joined_at <= e.created_at)) as guild_id
      from raid_entries e where e.entry_id = ${entryId} for update of e`);
    const entry = er.rows[0] ?? null;
    if (!entry || entry.user_id !== report.userId || entry.match_id !== report.matchId) {
      console.warn(`[raids/exit] ${report.matchId} ${report.userId}: unknown entry ${entryId}`);
      return { ...base, status: "unknown_entry" };
    }
    const raid = await lockRaid(tx, report.matchId, "share");
    if (!raid) return { ...base, status: "unknown_entry" };
    if (raid.status === "voided") return base;
    // Voided entries (never materialized, or a voided shard) take no exit.
    if (entry.status === "voided") return base;
    // Settled items and the credit are referenced by the entry (D30).
    const ref = entryId;

    const userRes = await tx.execute<{ id: string; xp: number; level: number }>(
      sql`select id, xp, level from users where id = ${report.userId} for update`,
    );
    const user = userRes.rows[0] ?? null;
    const guest = !user;

    const ins = await tx
      .insert(raidExits)
      .values({
        entryId,
        matchId: report.matchId,
        userId: report.userId,
        exit: report.exit,
        report,
        guest,
        at: now,
        cycleId: Number(entry.cycle_id),
        telemetry: report.telemetry ?? null, // WP-13 (GS §8.3 A-11): the exit's telemetry counters
      })
      .onConflictDoNothing()
      .returning({ entryId: raidExits.entryId });
    if (ins.length === 0) {
      const prev = await tx.select().from(raidExits).where(eq(raidExits.entryId, entryId));
      const r = prev[0]!;
      const level = Number(user?.level ?? 0);
      const levelBefore = user ? levelForXp(Math.max(0, Number(user.xp) - r.xp)) : 0;
      return {
        status: "duplicate",
        guest: r.guest,
        credits: r.credits,
        sold: r.sold,
        autosellMult,
        xp: r.xp,
        level,
        skipped: [],
        xpLines: r.xpLines ?? [],
        levelBefore,
        levelUp: !!user && level > levelBefore,
      };
    }
    // Hex world (WP-8, HW §7.5): the report is the final leg's; the session is the sum of its legs.
    const hex = raid.world_id !== null;
    const legNo = Number(entry.leg_no ?? 0);
    let sessionMs: number | null = null;
    let sessionVictims: SessionVictim[] | null = null;
    if (hex) {
      const lt = raid.layout_id && raid.tile_key ? layoutTile(hexLayout(raid.layout_id), raid.tile_key) : null;
      await closeFinalLeg(
        tx,
        { entryId, legNo, userId: report.userId, matchId: report.matchId, tileKey: raid.tile_key, createdAt: new Date(entry.created_at).getTime() },
        report,
        { startedAt: new Date(raid.started_at).getTime(), tier: lt?.tier ?? null },
        now.getTime(),
      );
      const legs = await sessionLegs(tx, entryId);
      if (legNo > 0) {
        sessionMs = sessionOnMapMs(legs, now.getTime());
        report = mergeSessionReport(report, legs, legNo);
      }
      const ks = await sessionKills(tx, entryId);
      if (ks.length > 0 || report.victimKills !== undefined) sessionVictims = ks;
    }
    const skipped: string[] = [];
    const destroy: DestroyCandidate[] = [];
    const junk: SettledItem[] = [];
    const live = raid.mode === "live";
    // D21 (transitional): a lost-pool allocation in flight from before migration 033 that an entry
    // with no risk extracts arrives BOUND.
    const bindPool = !guest && live && Number(entry.risk_units) === 0;
    const allocated = bindPool ? await poolAllocatedIds(tx, report.matchId) : new Set<string>();
    const onMapMs = sessionMs ?? (Number.isFinite(report.enteredAtMs) ? Math.max(0, Math.floor(report.atMs - Number(report.enteredAtMs))) : 0);
    const lockRaidsDelta = onMapMs >= WORLD.MIN_EXPOSURE_MS ? -1 : 0;
    // Loot v2 finds (no item row yet): live raids of registered users only (demo finds never persist; a
    // guest keeps nothing); capped as a bug guard. A pre-v2 server's alphaFound is created bound.
    const finds = new Map<string, ExitFind>();
    if (!guest && live) for (const f of (report.finds ?? []).slice(0, LOOT_V2.MAX_PER_EXIT)) finds.set(f.uid.toLowerCase(), f);
    const alphaFound = new Set(!guest && live ? (report.alphaFound ?? []).slice(0, LOOT_V2.MAX_PER_EXIT).map((u) => u.toLowerCase()) : []);
    const firstRaidFound = new Set(!guest && live ? (report.firstRaidFound ?? []).slice(0, LOOT_V2.MAX_PER_EXIT).map((u) => u.toLowerCase()) : []);
    // Season points (lib/season, GS P-2): RV value (cents × durability) of the uniques this entry found
    // itself in this raid (finds with found_by = the extractor and found_entry_id = this entry; a pre-v2
    // server's alpha finds) — never gear from a loadout (own, a guildmate's handed over, a body's), and
    // not a first raider's bound crate find. A created uid gets a row once, so it scores once (scored_at).
    let foundGearRv = 0;
    const scored: string[] = [];
    await lockSoftCaps(tx, finds.values(), now);

    for (const s of report.extracted) {
      const d = itemDef(s.def);
      if (!d) continue;
      if (d.unique) {
        if (!s.uid) continue;
        const uid = s.uid.toLowerCase();
        if (guest) {
          destroy.push({ id: s.uid, reportedPct: fromRaidDur(s.def, s.dur), reason: "guest", refId: ref });
          continue;
        }
        const find = finds.get(uid);
        // HW §7.5: a find a hop already gave a row (in_raid in this room) goes the usual way (applyMove below), never
        // created twice nor dropped.
        const carried = legNo > 0 && isUuid(s.uid) && (find || alphaFound.has(uid) || firstRaidFound.has(uid)) ? await lockItem(tx, s.uid) : null;
        if ((find || alphaFound.has(uid) || firstRaidFound.has(uid)) && isUuid(s.uid) && !(carried && carried.state === "in_raid" && carried.matchId === report.matchId)) {
          const first = firstRaidFound.has(uid);
          const kind: FindKind = find ? MINT_FIND : first ? FIRST_RAID_FIND : ALPHA_FIND;
          const made = await createFind(tx, s, user!.id, report.matchId, ref, kind, find ?? null, now, undefined, raid.world_id);
          if (!made) skipped.push(s.uid);
          else if (!first && (find ? find.by === user!.id && (find.entry ?? entryId).toLowerCase() === entryId.toLowerCase() : true)) {
            foundGearRv += itemRvValue({ def: s.def, rarity: s.rarity, dur: fromRaidDur(s.def, s.dur) });
            scored.push(s.uid);
          }
          continue;
        }
        const it = await lockItem(tx, s.uid);
        if (!it || it.state !== "in_raid" || it.matchId !== report.matchId) {
          skipped.push(s.uid);
          continue;
        }
        // WP-8 (HW §7.5): a find a hop carried has its row already (in_raid here): it moves like gear, and scores
        // once (GS P-2) for the session that found it.
        if (legNo > 0 && it.ownerId === null) {
          const f = await tx.execute<{ origin: string; found_by: string | null; found_entry_id: string | null; scored_at: Date | null }>(sql`
            select origin, found_by, found_entry_id, scored_at from items where id = ${it.id}`);
          const row = f.rows[0];
          if (row?.origin === "mint" && row.scored_at === null && row.found_by === user!.id && row.found_entry_id?.toLowerCase() === entryId.toLowerCase()) {
            foundGearRv += itemRvValue({ def: s.def, rarity: s.rarity, dur: fromRaidDur(s.def, s.dur) });
            scored.push(s.uid);
          }
        }
        await applyMove(
          tx,
          it,
          {
            state: "in_stash",
            ownerId: user!.id,
            matchId: null,
            loadoutId: null,
            durability: Math.min(it.durability, fromRaidDur(s.def, s.dur)),
            lockRaidsDelta,
            bind: allocated.has(it.id),
          },
          { reason: "extract", refId: ref },
        );
      } else if (d.cat === "junk") {
        junk.push(s);
      } else if (d.cat === "resource") {
        // WP-10: resources are never stash stacks — the book carries them (report.resources, below).
        continue;
      } else if (!guest && s.qty > 0 && Number.isSafeInteger(s.qty)) {
        await addStack(tx, user!.id, d.id, s.qty);
      }
    }
    await enqueueRareExtracts(tx, { entryId, matchId: report.matchId, cycleId: Number(entry.cycle_id), userId: user?.id ?? null, live, extracted: report.extracted }, now);
    for (const s of report.lost) {
      if (!s.uid || !itemDef(s.def)?.unique) continue;
      destroy.push({ id: s.uid, reportedPct: fromRaidDur(s.def, s.dur), reason: LOST_REASON[report.exit] ?? "mia", refId: ref });
    }
    const wornOut = new Set((report.wornOut ?? []).map((u) => u.toLowerCase()));
    for (const s of report.destroyed) {
      if (!s.uid) continue;
      destroy.push({ id: s.uid, reportedPct: 0, reason: wornOut.has(s.uid.toLowerCase()) ? "wear_zero" : "armor_zero", refId: ref });
    }
    skipped.push(...(await destroyInRaid(tx, report.matchId, destroy)).skipped);
    // WP-10 (HW §9.9): the resource book — an extract stashes the stacks carried out (a guest keeps none: they burn with
    // the room), a death breaks what the report says broke (the rest stays in the body, in this room).
    if (report.exit === "extract" && report.resources?.length && !guest) await extractResources(tx, report, now);
    if (report.resBroken?.length) await breakResources(tx, report.matchId, report.resBroken, now);

    // Junk autosell with the dog-tag rules (registered extractors only; guests see the plain amount).
    let sale: { total: number; lines: JunkSellLine[] };
    if (guest) {
      sale = junkSellCr(junk, autosellMult);
    } else {
      const mults = await dogTagMults(tx, user!.id, report.matchId, junk, now);
      sale = junkSellCr(junk, autosellMult, 0, (i) => mults[i] ?? 1);
    }
    // A live entry with no unique (the free kit): junk sells at FREE_KIT.AUTOSELL_MULT (dog tags keep their price).
    if (live && entry.free_kit) sale = freeKitSale(sale);
    let credited = 0;
    if (!guest && sale.total > 0) {
      const c = await credit(tx, user!.id, sale.total, "autosell", `exit:${ref}`);
      if (c.ok && c.applied) credited = sale.total;
    }

    const npcKills = npcKillCount(report);
    const guardKills = Math.min(npcKills, Math.max(0, Math.floor(Number(report.stats?.guardKills ?? 0)) || 0));
    const bossKills = Math.max(0, Math.min(16, Math.floor(Number(report.stats?.bossKills ?? 0)) || 0));
    let xp = 0;
    let level = 0;
    let levelBefore = 0;
    let xpLines: XpLine[] = [];
    let xpGrind = 0;
    let pvpRanked = 0;
    if (!guest) {
      levelBefore = levelForXp(Number(user!.xp));
      const pvp = await recordPvpKills(tx, {
        killerId: user!.id,
        victims: sessionVictims ?? (report.victims ?? []).map((v) => ({ victimId: v })),
        killerGuildId: entry.guild_id ? String(entry.guild_id) : null,
        matchId: report.matchId,
        entryId,
        cycleId: Number(entry.cycle_id),
        now,
      });
      pvpRanked = pvp.ranked;
      const dayStart = utcDayStart(now);
      const g = await tx.execute<{ grind: number; first: number; pvp: number }>(sql`
        select coalesce(sum(xp_grind), 0)::int as grind,
               count(*) filter (where exit = 'extract' and on_map_ms >= ${XP.MIN_ONMAP_MS})::int as first,
               (select count(*)::int from pvp_kills
                where killer_id = ${user!.id} and ranked and at >= ${dayStart} and entry_id <> ${entryId}) as pvp
        from raid_exits where user_id = ${user!.id} and at >= ${dayStart} and entry_id <> ${entryId}`);
      // XP.PVP_DAILY_MAX ranked kills a UTC day pay the pvp line; the Kills board counts every ranked kill.
      const pvpPaid = Math.min(pvpRanked, Math.max(0, XP.PVP_DAILY_MAX - Number(g.rows[0]?.pvp ?? 0)));
      const haulCr = sale.lines.filter((l) => l.def !== "junk_dogtag").reduce((a, l) => a + l.cr, 0);
      const r = xpForExit({
        exit: report.exit,
        onMapMs,
        haulCr,
        containers: Number(report.stats?.containersSearched ?? 0),
        hotContainers: Number(report.stats?.hotContainers ?? 0),
        objectives: Number(report.stats?.objectives ?? 0),
        marauders: npcKills - guardKills,
        guards: guardKills,
        bosses: bossKills,
        rankedPvp: pvpPaid,
        grindToday: Number(g.rows[0]?.grind ?? 0),
        firstExtractToday: Number(g.rows[0]?.first ?? 0) === 0,
      });
      // Daily tasks (lib/quests): progress from this report's counters; their XP joins the receipt as
      // the "quest" line, after the first-extract bonus and outside xp_grind (the daily soft cap).
      const quests = await advanceQuestsForExit(
        tx,
        user!.id,
        {
          exit: report.exit,
          onMapMs,
          haulCr,
          containers: Number(report.stats?.containersSearched ?? 0),
          marauders: npcKills - guardKills,
          bodies: Number(report.stats?.corpsesSearched ?? 0),
        },
        entryId,
        now,
      );
      // Alpha Pass (lib/pass): AP for the tasks above, weekly and tester tasks. Cosmetics only, no XP.
      await advancePassForExit(tx, user!.id, { report, onMapMs, npcKills, guardKills, bossKills, daily: quests.completed }, entryId, now);
      // Boss trophies (BOSS_FIGHT): a permanent title per boss kind, once (pass_unlocks primary key).
      await grantBossTrophies(tx, user!.id, report.bossTrophies ?? [], now);
      // `First crossing` (HW §8.5, WP-8): done — crossed to T2, opened the marked containers, came back to T1 and
      // extracted — one bound evac flare, once a player.
      // W checks the route itself (raid_legs): the session crossed into a NEWBIE.FIRST_CROSSING_TIER tile with
      // NEWBIE.FIRST_CROSSING_MIN_LEFT_MS or more to its wipe and ends on T1 — the host's word alone grants nothing.
      if (live && hex && report.exit === "extract" && report.firstCrossing === FIRST_CROSSING.DONE && entry.response?.firstCrossing === true) {
        if (firstCrossingLegsOk(await sessionLegs(tx, entryId), await legRoomEnds(tx, entryId))) await grantFirstCrossing(tx, user!.id, now);
        else console.warn(`[raids/exit] ${report.matchId} ${report.userId}: First crossing reported done, the legs say otherwise (no flare)`);
      }
      xp = r.total + quests.xp;
      xpLines = quests.completed.length > 0 ? [...r.lines, { key: "quest", qty: quests.completed.length, xp: quests.xp }] : r.lines;
      xpGrind = r.grind;
      const total = Number(user!.xp) + xp;
      level = levelForXp(total);
      await tx.execute(
        sql`update users set xp = ${total}, level = ${level}, matches_played = matches_played + 1 where id = ${user!.id}`,
      );
      // Season points v1 (lib/season/award.ts, GS §2): every row journaled, also with 0 and its zero_reason, for
      // the session's guild (the entry's snapshot); scored_at is set with the extract row that counts it. Live raids.
      if (live) {
        const hexLegs = hex ? await sessionLegs(tx, entryId) : [];
        await awardSessionPoints(tx, {
          userId: user!.id,
          entryId,
          matchId: report.matchId,
          sessionGuildId: entry.guild_id ? String(entry.guild_id) : null,
          enteredAt: new Date(entry.created_at),
          exit: report.exit,
          onMapMs,
          lootCr: Math.floor(foundGearRv),
          junk,
          bossKills,
          rankedKills: pvp.rankedKills,
          scoredItemIds: scored,
          freeKit: Boolean(entry.free_kit),
          level: levelBefore,
          now,
          // WP-8: the hex session — its legs by tier and W-clock time, the boss shares of every leg.
          ...(hexLegs.length > 0
            ? {
                hex: {
                  legs: hexLegs.map((l) => ({ no: l.legNo + 1, tier: Math.max(1, Math.min(4, l.tier ?? 1)) as TileTier, ms: Math.max(0, (l.leftAt ?? now.getTime()) - l.enteredAt) })),
                  // GS P-6 over the legs: raid_boss_hits merged by boss life (one life — one hit, the highest share).
                  bossHits: (await sessionBossHits(tx, entryId)).map((b) => ({ bossId: b.bossId, tier: b.tier, share: b.dmgBps / 10_000, legNo: b.legNo + 1 })),
                },
              }
            : {}),
        });
      }
      // SPOILS for the tasks above (lib/idos/spoils-grants, off unless SPOILS_REWARDS_ENABLED): pending
      // grants for linked iDos accounts, sent later with the player's live iDos ticket. Never throws.
      if (quests.completed.length > 0) await enqueueSpoilsGrants(tx, user!.id, quests.completed, level, now);
      if (entry.loadout_id) {
        await tx
          .update(loadouts)
          .set({ status: "settled", closedAt: now })
          .where(and(eq(loadouts.id, entry.loadout_id), eq(loadouts.status, "in_raid")));
      }
    }
    await tx
      .update(raidEntries)
      .set({ status: "exited", settledAt: now })
      .where(and(eq(raidEntries.entryId, entryId), eq(raidEntries.status, "active")));
    await tx
      .update(raidExits)
      .set({
        credits: credited,
        sold: sale.lines,
        xp,
        xpLines,
        xpGrind,
        onMapMs: Math.min(onMapMs, 2_000_000_000),
        npcKills,
        bossKills,
        pvpRanked,
      })
      .where(eq(raidExits.entryId, entryId));
    if (skipped.length) console.warn(`[raids/exit] ${report.matchId} ${report.userId}: skipped uids ${skipped.join(",")}`);
    if (feed && hex && !guest && raid.world_id) feed.push(...(await exitFeed(tx, { report, legs: legNo > 0 ? await sessionLegs(tx, entryId) : [], legNo, world: raid.world_id, userId: user!.id, guildId: entry.guild_id ? String(entry.guild_id) : null, tileKey: raid.tile_key, layoutId: raid.layout_id })));
    return {
      status: "applied",
      guest,
      credits: credited,
      sold: sale.lines,
      autosellMult,
      xp,
      level,
      skipped,
      xpLines,
      levelBefore,
      levelUp: !guest && level > levelBefore,
    };
  }
}

/**
 * Boss trophies: the bossTrophyId title of every boss kind the report names (the killer and the
 * party mates who damaged it, game server boss-fight.ts), as a pass_unlocks row with source
 * 'trophy' — cosmetic only (no CR, items or SOL), permanent, idempotent (primary key: a repeat kill
 * or a retried report changes nothing). Registered users only. Returns the ids newly granted.
 */
export async function grantBossTrophies(tx: Tx, userId: string, kinds: readonly BossKind[], now: Date): Promise<string[]> {
  const out: string[] = [];
  for (const kind of new Set(kinds)) {
    if (!(BOSS_KINDS as readonly string[]).includes(kind)) continue;
    const id = bossTrophyId(kind);
    if (!cosmeticDef(id)) continue;
    const r = await tx.execute<{ reward_id: string }>(sql`
      insert into pass_unlocks (user_id, reward_id, source, at) values (${userId}, ${id}, 'trophy', ${now})
      on conflict do nothing returning reward_id`);
    if (r.rows.length > 0) out.push(id);
  }
  return out;
}

/** How createFind creates a find: its origin, journal reason and whether it always arrives bound. */
interface FindKind {
  origin: "mint" | "alpha";
  reason: "mint_found" | "field_found" | "alpha_found" | "first_raid" | "guest_carry";
  bound: boolean;
}
/** A loot v2 find (`finds`): bound by its class and the daily soft cap (createFind). */
const MINT_FIND: FindKind = { origin: "mint", reason: "mint_found", bound: false };
/** A pre-v2 server's ALPHA LOOT find (alphaFound, unbudgeted): BOUND since loot v2 (HW §10.3, migration 033). */
const ALPHA_FIND: FindKind = { origin: "alpha", reason: "alpha_found", bound: true };
/**
 * A first raider's own crate find (firstRaidFound: the starter gun, the basic backpack): BOUND, so a
 * stream of throwaway first raids never feeds the market (FTUE review 11.10).
 */
const FIRST_RAID_FIND: FindKind = { origin: "alpha", reason: "first_raid", bound: true };

/** UTC midnight before `now`. */
function utcDayOf(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * The daily soft cap's count (createFind) under a lock: one advisory transaction lock per (UTC day,
 * finder) of this report's tradable-class finds, taken in sorted order before any find is created, so
 * two exits carrying finds of one finder (a squad mate extracts what the finder picked up) cannot both
 * read 39 and both come out tradable — and two such exits never wait on each other in a cycle.
 */
async function lockSoftCaps(tx: Tx, finds: Iterable<ExitFind>, now: Date): Promise<void> {
  const day = utcDayOf(now).toISOString().slice(0, 10);
  const finders = new Set<string>();
  for (const f of finds) if (f.cls === "tradable" && isUuid(f.by)) finders.add(f.by.toLowerCase());
  for (const by of [...finders].sort()) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`soft-cap:${day}:${by}`}))`);
}

/**
 * The item row of an extracted find, straight into `userId`'s stash with the server's uid. A loot v2
 * find (`find`) carries its record: found_by / found_entry_id (uuids only; a guest finder's id too),
 * found_tier (the room's tier), found_at = now, found_world, mint_class. It arrives BOUND when its class
 * is "worn" (HW §10.8: a find first picked up without a stake, every field find) or when its finder
 * already has BUDGET.DAILY_TRADABLE_SOFT_CAP tradable finds this UTC day (HW §10.5: the 41st comes
 * bound; the count is every tradable-class find of that finder today, bound or not, whoever extracted
 * it — so a staked "hoover" handing finds to mules never gets past the cap; HW §10.17; counted under
 * lockSoftCaps). One item_events
 * row (mint_found / field_found, alpha_found, first_raid, or guest_carry for a guest's find carried
 * into an account; ref entryId). False when the uid already exists (never overwritten).
 */
async function createFind(
  tx: Tx,
  s: SettledItem,
  userId: string,
  matchId: string,
  ref: string,
  kind: FindKind,
  find: ExitFind | null,
  now: Date,
  reason: FindKind["reason"] = find?.src === "field" ? "field_found" : kind.reason,
  /** The room's world server (raids.world_id: a hex tile room, WP-7), else the Steppe. */
  world: string | null = null,
): Promise<boolean> {
  const durability = Math.max(0, Math.min(100, fromRaidDur(s.def, s.dur)));
  let bound = kind.bound;
  let found: Partial<typeof items.$inferInsert> = {};
  if (find) {
    const by = isUuid(find.by) ? find.by : null;
    const tier = Math.max(1, Math.min(4, Math.floor(find.tier) || STEPPE_BUDGET.TIER));
    bound ||= find.cls === "worn";
    if (!bound && by) {
      const n = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from items
        where found_by = ${by} and found_at >= ${utcDayOf(now)} and mint_class = 'tradable'`);
      bound = Number(n.rows[0]?.n ?? 0) >= BUDGET.DAILY_TRADABLE_SOFT_CAP;
    }
    found = {
      foundBy: by,
      foundEntryId: find.entry && isUuid(find.entry) ? find.entry : null,
      foundTier: tier,
      foundAt: now,
      foundWorld: world ?? STEPPE_WORLD,
      mintClass: find.cls,
    };
  }
  const rows = await tx
    .insert(items)
    .values({
      id: s.uid,
      defId: s.def,
      rarity: s.rarity,
      durability,
      maxDurability: 100,
      state: "in_stash",
      ownerId: userId,
      origin: kind.origin,
      bound,
      lockRaids: 0,
      ...found,
    })
    .onConflictDoNothing()
    .returning({ id: items.id });
  if (rows.length === 0) return false;
  await tx
    .insert(itemEvents)
    .values({ itemId: s.uid, toState: "in_stash", toOwner: userId, matchId, reason, refId: ref, durability });
  return true;
}

/** A ranked kill of this exit (pvp_kills row id): season points count kills one by one (GS P-7). */
export interface RankedKill {
  killId: number;
  victimId: string;
}

/**
 * D24: one pvp_kills row per registered victim of this session (guests and self are skipped). A kill
 * is ranked while the (killer, victim) pair has fewer than XP.PVP_PAIR_PER_DAY ranked kills in the
 * last 24 h, earlier victims of this report included. Idempotent through the raid_exits insert of
 * the same transaction. Returns the ranked count.
 * WP-8 (GS P-7, HW §7.5): a hex session's kills come from raid_kills (every leg) with the victim's session and the
 * kill time: the row keeps the guild snapshots of both sessions (killer_guild_id, victim_guild_id = the victim
 * entry's raid_entries.guild_id), the victim's entry, stake and damage, the tile, its tier and killed_at.
 */
async function recordPvpKills(
  tx: Tx,
  a: { killerId: string; victims: readonly SessionVictim[]; killerGuildId?: string | null; matchId: string; entryId: string; cycleId: number; now: Date },
): Promise<{ ranked: number; rankedKills: RankedKill[] }> {
  const ids = [...new Set(a.victims.map((v) => v.victimId).filter((v) => isUuid(v) && v !== a.killerId))];
  if (ids.length === 0) return { ranked: 0, rankedKills: [] };
  const reg = await tx.execute<{ id: string; xp: number; created_at: Date | string }>(
    sql`select id, xp, created_at from users where id in (${sql.join(ids.map((v) => sql`${v}::uuid`), sql`, `)})`,
  );
  const registered = new Set(reg.rows.map((r) => r.id));
  // Review fix: fresh accounts (no e-mail check) and low levels are never ranked victims, so a pack
  // of new alts cannot feed a main's PvP XP or the Kills board. Their kills are still recorded.
  const bornBefore = a.now.getTime() - XP.PVP_VICTIM_MIN_AGE_MS;
  const rankable = new Set(
    reg.rows
      .filter((r) => new Date(r.created_at).getTime() <= bornBefore && levelForXp(Number(r.xp)) >= XP.PVP_VICTIM_MIN_LEVEL)
      .map((r) => r.id),
  );
  const since = new Date(a.now.getTime() - 24 * 3600_000);
  let ranked = 0;
  const rankedKills: RankedKill[] = [];
  for (const k of a.victims) {
    const v = k.victimId;
    if (!registered.has(v)) continue;
    // Rows of this report are inserted as we go, so the count already includes earlier victims here.
    const prior = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from pvp_kills
      where killer_id = ${a.killerId} and victim_id = ${v} and ranked and at > ${since}`);
    const isRanked = rankable.has(v) && Number(prior.rows[0]?.n ?? 0) < XP.PVP_PAIR_PER_DAY;
    const ve = k.victimEntryId && isUuid(k.victimEntryId) ? k.victimEntryId : null;
    const vg = ve ? (await tx.execute<{ guild_id: string | null }>(sql`select guild_id::text as guild_id from raid_entries where entry_id = ${ve}`)).rows[0]?.guild_id ?? null : null;
    const killedAt = k.killedAt !== undefined && Number.isFinite(k.killedAt) ? new Date(Math.min(k.killedAt, a.now.getTime())) : null;
    const [row] = await tx
      .insert(pvpKills)
      .values({
        killerId: a.killerId,
        victimId: v,
        matchId: a.matchId,
        entryId: a.entryId,
        cycleId: a.cycleId,
        ranked: isRanked,
        at: a.now,
        ...(a.killerGuildId !== undefined ? { killerGuildId: a.killerGuildId } : {}),
        ...(ve ? { victimEntryId: ve, victimGuildId: vg } : {}),
        ...(k.stakeCents !== undefined ? { victimStakeCents: Math.max(0, Math.floor(k.stakeCents)) } : {}),
        ...(k.dmg !== undefined ? { victimDmg: Math.max(0, Math.floor(k.dmg)) } : {}),
        ...(k.tileKey ? { tileKey: k.tileKey } : {}),
        ...(k.tier ? { tier: k.tier } : {}),
        ...(killedAt ? { killedAt } : {}),
        ...(k.legNo !== undefined && Number.isFinite(k.legNo) ? { legNo: Math.max(0, Math.floor(k.legNo)) } : {}),
      })
      .returning({ id: pvpKills.id });
    if (isRanked) {
      ranked++;
      rankedKills.push({ killId: Number(row!.id), victimId: v });
    }
  }
  return { ranked, rankedKills };
}

/**
 * `First crossing` done (HW §8.5, WP-8): one bound evac flare (a stack: never tradable) into the stash and
 * users.first_crossing_at, once a player. Returns whether it was granted now.
 */
export async function grantFirstCrossing(tx: Tx, userId: string, now: Date): Promise<boolean> {
  const r = await tx.execute(sql`update users set first_crossing_at = ${now} where id = ${userId} and first_crossing_at is null`);
  if ((r.rowCount ?? 0) === 0) return false;
  await addStack(tx, userId, FIRST_CROSSING.REWARD_DEF, FIRST_CROSSING.REWARD_QTY);
  return true;
}

/**
 * NPC MODEL v5: marauders + guards this human killed (RaidStats.npcKills; bosses count in
 * bossKills), capped at NPC.MAX_PER_RAID so an NPC sweep's XP stays bounded.
 */
export function npcKillCount(report: Pick<PlayerExitReport, "stats">): number {
  const n = Math.floor(Number(report.stats?.npcKills ?? 0));
  return Number.isFinite(n) ? Math.max(0, Math.min(NPC.MAX_PER_RAID, n)) : 0;
}

/**
 * Per-line dog-tag multiplier (index = position in `junk`): tags of the same victim extracted by the
 * same user inside DOG_TAG.REPEAT_WINDOW_MS are paid for the first REPEAT_FREE only; WORLD v6 (D22):
 * a tag whose killer (`by`) is not this user pays DOG_TAG.NON_KILLER_MULT. Records every
 * tag in dog_tag_payouts so later raids see it.
 */
async function dogTagMults(
  tx: Tx,
  userId: string,
  matchId: string,
  junk: SettledItem[],
  now: Date,
): Promise<number[]> {
  const out: number[] = [];
  const since = new Date(now.getTime() - DOG_TAG.REPEAT_WINDOW_MS);
  const paidHere = new Map<string, number>();
  for (let i = 0; i < junk.length; i++) {
    const s = junk[i]!;
    if (s.def !== "junk_dogtag") {
      out.push(1);
      continue;
    }
    const key = s.victim ? s.victim : `nick:${s.label ?? ""}`;
    const prior = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from dog_tag_payouts
      where extractor_id = ${userId} and victim_key = ${key} and paid and at > ${since}`);
    const already = Number(prior.rows[0]?.n ?? 0) + (paidHere.get(key) ?? 0);
    const pair = dogTagPairMult(already);
    const m = pair * (s.by !== userId ? DOG_TAG.NON_KILLER_MULT : 1);
    out.push(m);
    if (pair) paidHere.set(key, (paidHere.get(key) ?? 0) + 1);
    await tx
      .insert(dogTagPayouts)
      .values({ extractorId: userId, victimKey: key, matchId, paid: pair === 1, cr: Math.floor(dogTagCr(s.lvl ?? 0) * m), at: now });
  }
  return out;
}

// ============================================================================ guest carry-over

/** A guest's extraction this recent moves into the account they register (Vlad 11.10). */
export const GUEST_CARRY_WINDOW_MS = 24 * 3_600_000;

export interface GuestCarryResult {
  entryId: string;
  /** Uniques now in the account's stash (the guest's finds, created for the account). */
  items: number;
  /** Ammo, meds and throwables added to the stash stacks (units). */
  stackQty: number;
  /** CR credited for the junk (autosell). */
  credits: number;
  xp: number;
  /** Account level after the carry. */
  level: number;
  /** Uniques of the report that could not be carried (a loadout row destroyed at the exit, or a uid already taken). */
  skipped: string[];
}

type CarryRow = {
  entry_id: string;
  match_id: string;
  world_id: string | null;
  report: PlayerExitReport;
  at: Date | string;
  on_map_ms: number;
  free_kit: boolean;
  risk_units: number;
  mode: "live" | "demo";
};

/**
 * Guest carry-over (Vlad 11.10, FTUE audit §4): a guest keeps nothing (applyExit), so when one
 * registers, their newest EXTRACTION of the last GUEST_CARRY_WINDOW_MS is settled again for the new
 * account, the way applyExit would have settled it had they been signed in:
 * - pre-v2 alpha finds (`alphaFound`, live raids) are created in the account's stash bound, the
 *   first raid's own crate finds (`firstRaidFound`) bound too;
 * - loot v2: an extracted row that is not a find (another player's loadout item) was destroyed at the
 *   exit (reason guest) and is listed in `skipped`; finds (`finds`) get their rows now with the same
 *   class and soft-cap binding as at an exit (journal reason guest_carry);
 * - ammo and meds go to the stash stacks; junk sells at today's multiplier with the dog-tag rules
 *   (the guest's own kills count as the account's) and the free-kit multiplier: one credit_ledger
 *   row (autosell, exit:<entryId>);
 * - XP: xpForExit with the account's grind and first extract of that exit's UTC day (no PvP line:
 *   a guest's kills are never ranked; no daily tasks or pass: the account did not exist), level,
 *   matches_played + 1; boss trophies.
 * FREE kit items are never in a report's `extracted` (the game server drops them at the exit).
 * The raid_exits row moves to the account (user_id, guest = false, carried_from = the guest id,
 * carried_at) with the settled CR and XP, so the last-raid card, the boards and the daily XP cap
 * see it as the account's exit. Moved and created items are journaled with reason 'guest_carry',
 * ref = entry id; the nightly invariants hold (item journal, credits = START + Σ ledger).
 * Only into the account registered from that guest (users.guest_origin = `guestId`, set by
 * api/auth/register), so once per guest id and once per account: signing in to an older account
 * carries nothing (FTUE review: an endless loop of throwaway guests would otherwise feed one account).
 * A guest that was carried before, a death or MIA, an exit older than the window, a voided raid or a
 * registered `guestId` carry nothing (null).
 */
export async function carryGuestExtract(db: Db, guestId: string, userId: string, now = new Date()): Promise<GuestCarryResult | null> {
  if (!isUuid(guestId) || !isUuid(userId) || guestId.toLowerCase() === userId.toLowerCase()) return null;
  return db.transaction(async (tx) => {
    // One carry of a guest at a time (a sign-up and a sign-in racing with the same guest cookie would
    // otherwise each claim a different exit); then the account row, as applyExit locks it.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`guest-carry:${guestId.toLowerCase()}`}))`);
    const userRes = await tx.execute<{ id: string; xp: number; guest_origin: string | null }>(
      sql`select id, xp, guest_origin from users where id = ${userId} for update`,
    );
    const user = userRes.rows[0];
    if (!user || user.guest_origin?.toLowerCase() !== guestId.toLowerCase()) return null;
    const guest = await tx.execute(sql`
      select 1 from users where id = ${guestId}
      union all
      select 1 from raid_exits where carried_from = ${guestId}
      limit 1`);
    if (guest.rows.length > 0) return null;
    const since = new Date(now.getTime() - GUEST_CARRY_WINDOW_MS);
    const xr = await tx.execute<CarryRow>(sql`
      select x.entry_id, x.match_id, r.world_id, x.report, x.at, x.on_map_ms, e.free_kit, e.risk_units, r.mode
      from raid_exits x
        join raid_entries e on e.entry_id = x.entry_id
        join raids r on r.match_id = x.match_id
      where x.user_id = ${guestId} and x.guest and x.exit = 'extract' and x.at > ${since} and x.at <= ${now}
        and r.status <> 'voided'
      order by x.at desc limit 1
      for update of x`);
    const x = xr.rows[0];
    if (!x) return null;
    const ref = x.entry_id;
    const claim = await tx.execute(sql`
      update raid_exits set user_id = ${userId}, guest = false, carried_from = ${guestId}, carried_at = ${now}
      where entry_id = ${ref} and guest and user_id = ${guestId}`);
    if ((claim.rowCount ?? 0) !== 1) return null;

    const report = x.report;
    const live = x.mode === "live";
    const onMapMs = Number(x.on_map_ms);
    // Loot v2: the guest's finds are created now (bound by their class and the finder's daily soft
    // cap, like at an exit); a pre-v2 alpha find and a first-raid crate find bound. A loadout row the
    // guest extracted was destroyed at the exit (reason guest): it cannot be carried.
    const finds = new Map<string, ExitFind>();
    if (live) for (const f of (report.finds ?? []).slice(0, LOOT_V2.MAX_PER_EXIT)) finds.set(f.uid.toLowerCase(), f);
    const alphaFound = new Set(live ? (report.alphaFound ?? []).slice(0, LOOT_V2.MAX_PER_EXIT).map((u) => u.toLowerCase()) : []);
    const firstRaidFound = new Set(live ? (report.firstRaidFound ?? []).slice(0, LOOT_V2.MAX_PER_EXIT).map((u) => u.toLowerCase()) : []);
    const skipped: string[] = [];
    const junk: SettledItem[] = [];
    let created = 0;
    let stackQty = 0;
    await lockSoftCaps(tx, finds.values(), now);
    for (const s of report.extracted ?? []) {
      const d = itemDef(s.def);
      if (!d) continue;
      if (d.unique) {
        if (!s.uid) continue;
        const uid = s.uid.toLowerCase();
        const find = finds.get(uid);
        if ((find || alphaFound.has(uid) || firstRaidFound.has(uid)) && isUuid(s.uid)) {
          const kind: FindKind = find ? MINT_FIND : firstRaidFound.has(uid) ? FIRST_RAID_FIND : ALPHA_FIND;
          if (await createFind(tx, s, userId, x.match_id, ref, kind, find ?? null, now, "guest_carry", x.world_id)) created++;
          else skipped.push(s.uid);
        } else {
          skipped.push(s.uid);
        }
      } else if (d.cat === "junk") {
        junk.push(s.by === guestId ? { ...s, by: userId } : s);
      } else if (s.qty > 0 && Number.isSafeInteger(s.qty)) {
        await addStack(tx, userId, d.id, s.qty);
        stackQty += s.qty;
      }
    }

    // Junk at today's multiplier, as applyExit sells it for a registered extractor.
    const autosellMult = await getNumberParam(tx, PARAM.AUTOSELL_MULT);
    const mults = await dogTagMults(tx, userId, x.match_id, junk, now);
    let sale = junkSellCr(junk, autosellMult, 0, (i) => mults[i] ?? 1);
    if (live && x.free_kit) sale = freeKitSale(sale);
    let credited = 0;
    if (sale.total > 0) {
      const c = await credit(tx, userId, sale.total, "autosell", `exit:${ref}`);
      if (c.ok && c.applied) credited = sale.total;
    }

    // XP as of the exit's UTC day on the account (its grind and first extract of that day).
    const npcKills = npcKillCount(report);
    const guardKills = Math.min(npcKills, Math.max(0, Math.floor(Number(report.stats?.guardKills ?? 0)) || 0));
    const bossKills = Math.max(0, Math.min(16, Math.floor(Number(report.stats?.bossKills ?? 0)) || 0));
    const dayStart = utcDayStart(new Date(x.at));
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    const g = await tx.execute<{ grind: number; first: number }>(sql`
      select coalesce(sum(xp_grind), 0)::int as grind,
             count(*) filter (where exit = 'extract' and on_map_ms >= ${XP.MIN_ONMAP_MS})::int as first
      from raid_exits where user_id = ${userId} and at >= ${dayStart} and at < ${dayEnd} and entry_id <> ${ref}`);
    const haulCr = sale.lines.filter((l) => l.def !== "junk_dogtag").reduce((a, l) => a + l.cr, 0);
    const r = xpForExit({
      exit: "extract",
      onMapMs,
      haulCr,
      containers: Number(report.stats?.containersSearched ?? 0),
      hotContainers: Number(report.stats?.hotContainers ?? 0),
      objectives: Number(report.stats?.objectives ?? 0),
      marauders: npcKills - guardKills,
      guards: guardKills,
      bosses: bossKills,
      rankedPvp: 0,
      grindToday: Number(g.rows[0]?.grind ?? 0),
      firstExtractToday: Number(g.rows[0]?.first ?? 0) === 0,
    });
    const total = Number(user.xp) + r.total;
    const level = levelForXp(total);
    await tx.execute(sql`update users set xp = ${total}, level = ${level}, matches_played = matches_played + 1 where id = ${userId}`);
    await grantBossTrophies(tx, userId, report.bossTrophies ?? [], now);
    await tx
      .update(raidExits)
      .set({ credits: credited, sold: sale.lines, xp: r.total, xpLines: r.lines, xpGrind: r.grind, pvpRanked: 0 })
      .where(eq(raidExits.entryId, ref));
    if (skipped.length) console.warn(`[raids/carry] ${x.match_id} ${guestId} → ${userId}: not carried ${skipped.join(",")}`);
    return { entryId: ref, items: created, stackQty, credits: credited, xp: r.total, level, skipped };
  });
}

// ============================================================================ end

export interface EndResult {
  status: "applied" | "duplicate" | "voided";
  /**
   * WP-8 (HW §7.6): hops out of this room that W had committed — the room sends their frozen raiders TRANSIT
   * (with a fresh transit ticket) instead of WIPED. Absent when there are none.
   */
  transit?: EndTransit[];
  /** Loot v2: rows destroyed at the end (left on the map, expired, swept, a pre-v5 bot's). */
  destroyed: number;
  /** Items still in_raid after leftOnMap (missing from every report): swept, destroyed. */
  swept: number;
  skipped: string[];
  /** WORLD v6: active entries the report did not list (never materialized): voided, gear back. */
  voidedEntries: string[];
}

/**
 * Voids one never-materialized entry (raids/end, spec §4.4 step 2): its loadout items still in_raid
 * go back to the owner's stash (reason void, ref entryId), a lost-pool allocation it had in flight from
 * before migration 033 is destroyed (reason void; loot v2: no pool to return it to), its loadout is
 * voided (fungibles refunded), the entry → voided.
 */
export async function voidEntryTx(
  tx: Tx,
  matchId: string,
  e: { entry_id: string; user_id: string; loadout_id: string | null; leg_no?: number },
  now: Date,
): Promise<void> {
  if (e.loadout_id) {
    for (const it of await lockLoadoutItems(tx, e.loadout_id)) {
      if (it.matchId !== matchId) continue;
      await applyMove(tx, it, { state: "in_stash", matchId: null, loadoutId: null }, { reason: "void", refId: e.entry_id });
    }
  }
  const al = await tx.execute<{ item_id: string }>(sql`
    select distinct item_id from item_events
    where ref_id = ${e.entry_id} and match_id = ${matchId} and reason in ('alloc', 'alloc_boss', 'alloc_npc')`);
  await destroyInRaid(tx, matchId, al.rows.map((r) => ({ id: r.item_id, reason: "void", refId: e.entry_id })));
  // WP-8 (HW §7.6 «Правки void»): only what is in the voided room comes back; the loadout's fungibles only when the
  // session never left its first room (leg 0) — after a hop they count as spent.
  if (e.loadout_id) await releaseLoadout(tx, e.loadout_id, e.user_id, "voided", "void", { matchId, fungibles: Number(e.leg_no ?? 0) === 0 });
  await tx
    .update(raidEntries)
    .set({ status: "voided", settledAt: now })
    .where(and(eq(raidEntries.entryId, e.entry_id), eq(raidEntries.status, "active")));
}

/**
 * POST /api/raids/end (WORLD v6 wipe; running rows of pre-v6 matches settle the same way). Idempotent on raids.status:
 * 1. WORLD v6: active entries not in `report.entries` never materialized → voided first (gear back).
 * 2. Loot v2 (HW §10.12): A6 expiry — `expired` (and a pre-v2 `expiredToPool`) → destroyed (reason
 *    expire, ref matchId); leftOnMap uniques (in bodies, on the ground) → destroyed (reason expire);
 *    then a defensive sweep of anything still in_raid (logged) → destroyed (reason sweep).
 * 4. Listed entries still active (no exit report: an anomaly) → voided so the one-active index frees.
 * 5. Remaining in_raid loadouts settle, the raid becomes `settled`, the humans-only scoreboard goes
 *    to match_results (one participant row per entry).
 * Contract for the game server: post every exit report BEFORE the end report.
 */
export async function applyEnd(db: Db, report: MatchEndReport, now = new Date()): Promise<EndResult> {
  return db.transaction(async (tx) => {
    await ensureRaid(tx, report, now);
    const raid = (await lockRaid(tx, report.matchId, "update"))!;
    const empty = { destroyed: 0, swept: 0, skipped: [] as string[], voidedEntries: [] as string[] };
    if (raid.status === "voided") return { status: "voided", ...empty };
    if (raid.status === "settled") {
      // A repeat of the end (its answer was lost): the committed hops out of this room still get their tickets.
      const t = await committedTransit(tx, report.matchId);
      return { status: "duplicate", ...empty, ...(t.length > 0 ? { transit: t } : {}) };
    }

    if (report.minted.length && raid.mode === "live") {
      console.warn(`[raids/end] ${report.matchId}: live match reported ${report.minted.length} minted uniques (ignored)`);
    }

    // WP-8: every open hop of this room — committed into it, reserved or committed out of it — is locked before any entry,
    // in one statement in hop_id order (rows are locked in the ORDER BY's order). An arrive (hop → entry) racing this end
    // waits or goes first; and two rooms with crossing committed hops (A→B and B→A) ending at once lock the hops they share
    // in the same order, instead of each taking «into me» first and «out of me» after it — that order could deadlock the
    // two ends (plan §5 п. 571). settleHopsAtEnd and closeHopsInto then find their rows already held.
    await tx.execute(sql`
      select hop_id from raid_hops
      where (to_match = ${report.matchId} and state = 'committed') or (from_match = ${report.matchId} and state in ('reserved', 'committed'))
      order by hop_id for update`);
    // WP-8 (HW §7.6 «Конец комнаты с хопами в полёте»): the room never waits for its hops — W decides each one here.
    const hops = await settleHopsAtEnd(tx, report, now);

    const voidedEntries: string[] = [];
    if (report.entries) {
      const listed = new Set(report.entries);
      const act = await tx.execute<{ entry_id: string; user_id: string; loadout_id: string | null; leg_no: number }>(sql`
        select entry_id, user_id, loadout_id, leg_no from raid_entries
        where match_id = ${report.matchId} and status = 'active' order by entry_id for update`);
      for (const e of act.rows) {
        if (listed.has(e.entry_id) || hops.settled.has(e.entry_id)) continue;
        // applyEnd(B): a session committed into this room that never arrived is MIA, not void (HW §7.6 «Правки void»):
        // committing and closing the app gains nothing.
        if (await miaUnarrived(tx, report, e.entry_id, now)) continue;
        // A session W marked arrived here whose arrive answer the room lost and never asked again before this end: the
        // room never placed it — a fault of the host, not the player's: void like a host crash (gear in this room back,
        // finds lost), not MIA (plan §5 п. 563).
        const unplaced = await tx.execute<{ hop_id: string }>(sql`
          select hop_id from raid_hops where entry_id = ${e.entry_id} and to_match = ${report.matchId} and state = 'arrived'
            and coalesce(reason, '') <> 'corrupt' order by reserved_at desc limit 1`);
        if (unplaced.rows[0]) console.warn(`[raids/end] ${report.matchId}: session ${e.entry_id} arrived by hop ${unplaced.rows[0].hop_id} but the room never placed it: void`);
        await voidEntryTx(tx, report.matchId, e, now);
        voidedEntries.push(e.entry_id);
      }
      if (voidedEntries.length) console.warn(`[raids/end] ${report.matchId}: voided unlisted entries ${voidedEntries.join(", ")}`);
    }
    // Every hop committed into this room that is still committed now ends with it (plan §5 п. 563): closed `arrived`
    // without an arrival (arrived_at null), so no repeated end of A, rejoin or claim hands out a ticket into an ended room.
    await closeHopsInto(tx, report.matchId, "room_end", now);

    const uniques = (xs: readonly SettledItem[] | undefined) => (xs ?? []).filter((s) => s.uid && itemDef(s.def)?.unique);
    const gone = (xs: readonly SettledItem[] | undefined, reason: DestroyEventReason): DestroyCandidate[] =>
      uniques(xs).map((s) => ({ id: s.uid, reportedPct: fromRaidDur(s.def, s.dur), reason, refId: report.matchId }));
    // @deprecated (one release, NPC MODEL v5): only pre-v5 servers with player-bots send botLost /
    // botDestroyed (in-flight and orphan reports); loot v2 destroys both.
    const ended = await destroyInRaid(tx, report.matchId, [
      ...gone(report.expired, "expire"),
      ...gone(report.expiredToPool, "expire"),
      ...gone(report.leftOnMap, "expire"),
      ...gone(report.botLost, "break"),
      ...(report.botDestroyed ?? []).filter((s) => s.uid).map((s): DestroyCandidate => ({ id: s.uid, reportedPct: 0, reason: "armor_zero", refId: report.matchId })),
    ]);
    const rest = await lockMatchItems(tx, report.matchId);
    if (rest.length) {
      console.warn(
        `[raids/end] ${report.matchId}: sweeping ${rest.length} unreported items (destroyed: ${rest
          .slice(0, 8)
          .map((it) => `${it.defId}:${it.id}`)
          .join(", ")})`,
      );
    }
    const sweep = await destroyInRaid(tx, report.matchId, rest.map((it) => ({ id: it.id, reason: "sweep", refId: report.matchId })));
    // WP-10 (HW §9.9): every resource unit still in this room is destroyed — `expire` for what the room says expired on
    // the ground or with a body, `mia` for the rest (units carried to other rooms or stashed live on).
    await endRoomResources(tx, report.matchId, report.resExpired ?? [], now);

    const stray = await tx
      .update(raidEntries)
      .set({ status: "voided", settledAt: now })
      .where(and(eq(raidEntries.matchId, report.matchId), eq(raidEntries.status, "active")))
      .returning({ entryId: raidEntries.entryId });
    if (stray.length) {
      console.warn(`[raids/end] ${report.matchId}: listed entries without an exit report voided: ${stray.map((e) => e.entryId).join(", ")}`);
    }

    await tx
      .update(loadouts)
      .set({ status: "settled", closedAt: now })
      .where(and(eq(loadouts.matchId, report.matchId), eq(loadouts.status, "in_raid")));
    await tx.update(raids).set({ status: "settled", settledAt: now }).where(eq(raids.matchId, report.matchId));

    // One participant row per entry: a user's rows take that user's exits in time order.
    const exits = await tx.select().from(raidExits).where(eq(raidExits.matchId, report.matchId)).orderBy(asc(raidExits.at));
    const queue = new Map<string, SettledItem[][]>();
    for (const e of exits) queue.set(e.userId, [...(queue.get(e.userId) ?? []), e.report.extracted ?? []]);
    // The deprecated bot fields are settlement input only, never part of the stored scoreboard.
    const stored: MatchEndReport = { ...report };
    delete stored.botLost;
    delete stored.botDestroyed;
    const payload: MatchResultPayload = {
      ...stored,
      participants: humanParticipants(report.participants).map((p) => {
        const ex = p.userId ? queue.get(p.userId)?.shift() : undefined;
        return ex ? { ...p, extracted: ex } : p;
      }),
    };
    await tx
      .insert(matchResults)
      .values({
        matchId: report.matchId,
        mapSeed: report.matchSeed >>> 0,
        startedAt: new Date(report.startedAt),
        endedAt: new Date(report.endedAt),
        payload,
      })
      .onConflictDoNothing();
    await enqueueMatchSettled(tx, report, raid.mode, now);
    return {
      status: "applied",
      destroyed: ended.destroyed.length + sweep.destroyed.length,
      swept: rest.length,
      skipped: ended.skipped,
      voidedEntries,
      ...(hops.transit.length > 0 ? { transit: hops.transit } : {}),
    };
  });
}

/**
 * The hops of room A at its end (HW §7.6), under the end's transaction (the room's row is locked FOR UPDATE first;
 * the hops after it): every open hop out of A and every frozen session A lists in `inflight`.
 * - committed (or arrived) → the session lives in B: the end answers its transit ticket (A sends TRANSIT, not WIPED);
 * - reserved → expired (the seat claim goes); a frozen session stays in A: MIA by its attached leg — or void when
 *   commit / abort did not reach W for HOP.ABORT_AFTER_MS (the raider was stuck through no fault of theirs: the gear
 *   in A comes back, the finds are lost);
 * - aborted / expired before the end, but still frozen in A (the answer never reached it): the same MIA / void.
 * A commit after this end is refused (A is no longer running).
 */
async function settleHopsAtEnd(tx: Tx, report: MatchEndReport, now: Date): Promise<{ transit: EndTransit[]; settled: Set<string> }> {
  const transit: EndTransit[] = [];
  const settled = new Set<string>();
  const inflight = new Map<string, InflightHop>();
  for (const h of report.inflight ?? []) if (isUuid(h.hopId)) inflight.set(h.hopId.toLowerCase(), h);
  const open = await tx.execute<{ hop_id: string }>(sql`
    select hop_id from raid_hops where from_match = ${report.matchId} and state in ('reserved', 'committed')`);
  const ids = [...new Set([...open.rows.map((h) => String(h.hop_id).toLowerCase()), ...inflight.keys()])].sort();
  for (const id of ids) {
    const r = await tx.execute<{ hop_id: string; entry_id: string; user_id: string; to_match: string | null; party_id: string | null; from_match: string; state: string; response: import("@extract/shared").HopCommitted | null }>(sql`
      select hop_id, entry_id, user_id, to_match, party_id, from_match, state, response from raid_hops where hop_id = ${id} for update`);
    const h = r.rows[0] ?? null;
    if (h && h.from_match !== report.matchId) continue;
    const inf = inflight.get(id) ?? null;
    if (h && (h.state === "committed" || h.state === "arrived")) {
      settled.add(h.entry_id);
      if (h.state === "committed" && h.response) {
        const { ticket, status: _s, ...rt } = h.response;
        void _s;
        transit.push({ hopId: h.hop_id, userId: h.user_id, msg: { ...rt, ticket: refreshTicket(ticket) } });
      }
      continue;
    }
    if (h && h.state === "reserved") await expireHopTx(tx, h, "room_end", now.getTime());
    if (!inf) continue;
    const er = await tx.execute<{ entry_id: string; user_id: string; loadout_id: string | null; leg_no: number }>(sql`
      select entry_id, user_id, loadout_id, leg_no from raid_entries
      where entry_id = ${inf.entryId} and match_id = ${report.matchId} and status = 'active' for update`);
    const e = er.rows[0];
    if (!e) continue;
    settled.add(e.entry_id);
    if (inf.commitUnreachableMs >= HOP.ABORT_AFTER_MS) {
      // As a host crash for this one session: what it carried that is in A goes back to its owners, finds are lost.
      const carried = [...(inf.report.lost ?? []), ...(inf.report.extracted ?? [])].filter((x) => x.uid && isUuid(x.uid)).map((x) => x.uid);
      const rows = await lockItems(tx, carried);
      const moves: PlannedMove[] = [];
      for (const it of rows.values()) {
        if (it.state !== "in_raid" || it.matchId !== report.matchId) continue;
        moves.push(
          it.loadoutId && it.ownerId
            ? { it, patch: { state: "in_stash", matchId: null, loadoutId: null }, ev: { reason: "void", refId: e.entry_id } }
            : { it, patch: { state: "destroyed", ownerId: null, matchId: null, loadoutId: null }, ev: { reason: "void", refId: e.entry_id } },
        );
      }
      await applyMoves(tx, moves);
      await voidEntryTx(tx, report.matchId, e, now);
      console.warn(`[raids/end] ${report.matchId}: hop ${id} never reached W (${inf.commitUnreachableMs} ms): session ${e.entry_id} voided`);
      continue;
    }
    await applyExitTx(tx, { ...inf.report, exit: "mia", matchId: report.matchId, entryId: e.entry_id, userId: e.user_id, extracted: [] }, now);
  }
  return { transit, settled };
}

/** The committed (not yet arrived) hops out of room `matchId` as end transits (a repeated end's answer). */
async function committedTransit(tx: Tx, matchId: string): Promise<EndTransit[]> {
  const r = await tx.execute<{ hop_id: string; user_id: string; response: import("@extract/shared").HopCommitted | null }>(sql`
    select hop_id, user_id, response from raid_hops where from_match = ${matchId} and state = 'committed'`);
  const out: EndTransit[] = [];
  for (const h of r.rows) {
    if (!h.response) continue;
    const { ticket, status: _s, ...rt } = h.response;
    void _s;
    out.push({ hopId: h.hop_id, userId: h.user_id, msg: { ...rt, ticket: refreshTicket(ticket) } });
  }
  return out;
}

/**
 * The world feed lines of a hex session's exit (WP-8, HW §11.1; WP-14 postFeed): `boss_killed` for every boss a leg of
 * the session killed (its tile and tier: the leg's), `legendary_extracted` for every legendary unique it brought out.
 * Only after the fact: a line names nothing live.
 */
async function exitFeed(
  tx: Tx,
  x: { report: PlayerExitReport; legs: Awaited<ReturnType<typeof sessionLegs>>; legNo: number; world: string; userId: string; guildId: string | null; tileKey: string | null; layoutId: string | null },
): Promise<FeedPost[]> {
  const out: FeedPost[] = [];
  const u = await tx.execute<{ nickname: string; tag: string | null }>(sql`
    select u.nickname, g.tag from users u left join guilds g on g.id = ${x.guildId}::uuid and g.disbanded_at is null where u.id = ${x.userId}`);
  const nick = u.rows[0]?.nickname ?? "";
  const tag = u.rows[0]?.tag ?? null;
  const layout = x.layoutId ? hexLayout(x.layoutId) : null;
  const bossLine = (kinds: readonly string[], tileKey: string | null) => {
    const t = tileKey && layout ? layout.byKey.get(tileKey) : null;
    for (const kind of kinds) {
      out.push({ kind: "boss_killed", world: x.world, userId: x.userId, guildId: x.guildId, tag, fields: { nick, boss: bossName(kind), tile: t?.name ?? tileKey ?? "", tier: t ? tierName(t.tier) : "" } });
    }
  };
  for (const l of x.legs) if (l.legNo !== x.legNo && l.leg?.bossTrophies?.length) bossLine(l.leg.bossTrophies, l.tileKey);
  // The final leg: the raw report's trophies minus the closed legs' (mergeSessionReport added theirs).
  const earlier = new Set(x.legs.filter((l) => l.legNo !== x.legNo).flatMap((l) => l.leg?.bossTrophies ?? []));
  bossLine((x.report.bossTrophies ?? []).filter((k) => !earlier.has(k)), x.tileKey);
  if (x.report.exit === "extract") {
    for (const s of x.report.extracted) {
      const d = itemDef(s.def);
      if (d?.unique && s.rarity >= 3) out.push({ kind: "legendary_extracted", world: x.world, userId: x.userId, guildId: x.guildId, tag, fields: { nick, item: d.name } });
    }
  }
  return out.slice(0, 8);
}

function bossName(kind: string): string {
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

/** A transit ticket signed again (one-time by hopId; HOP.TICKET_TTL_MS from now). */
function refreshTicket(t: import("@extract/shared").JoinTicket): import("@extract/shared").JoinTicket {
  return signJoinTicket({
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
  });
}

/**
 * applyEnd(B) for an active entry the end did not list: its last hop was committed into this room and never arrived
 * → MIA by the stored snapshot (everything it carried is lost; the session's legs are summed as at any exit).
 */
async function miaUnarrived(tx: Tx, report: MatchEndReport, entryId: string, now: Date): Promise<boolean> {
  const r = await tx.execute<{ hop_id: string; snapshot: import("@extract/shared").TransitSnapshot | null }>(sql`
    select hop_id, snapshot from raid_hops where entry_id = ${entryId} and to_match = ${report.matchId} and state = 'committed'
    order by reserved_at desc limit 1 for update`);
  const s = r.rows[0]?.snapshot;
  if (!s) return false;
  const lost: SettledItem[] = s.items.filter((i) => i.uid).map((i) => ({ uid: i.uid!, def: i.def, qty: i.qty, rarity: i.rarity, dur: i.dur }));
  const atMs = Math.max(0, report.endedAt - report.startedAt);
  await applyExitTx(tx, {
    matchId: report.matchId,
    userId: s.userId,
    exit: "mia",
    atMs,
    kills: 0,
    level: s.level,
    extracted: [],
    lost,
    destroyed: [],
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0, npcKills: 0, guardKills: 0 },
    entryId: s.entryId,
    enteredAtMs: atMs,
    victims: [],
    legNo: s.legNo + 1,
  }, now);
  await closeHopTx(tx, r.rows[0]!.hop_id, entryId, "mia_unarrived", now);
  console.warn(`[raids/end] ${report.matchId}: session ${entryId} committed here by hop ${r.rows[0]!.hop_id} but never arrived: MIA`);
  return true;
}

/**
 * A committed hop whose room B ended or was voided before the session arrived (plan §5 п. 563): closed — state
 * `arrived` with `arrived_at` null (nobody arrived; `reason` says why), its seat claim gone — so a repeated raids/end of
 * A, a rejoin or the assignment's claim never hands out a transit ticket into a room that is no more. The nightly
 * transit check still reads it (its uids moved at the commit).
 */
async function closeHopTx(tx: Tx, hopId: string, entryId: string, reason: string, now: Date): Promise<void> {
  await tx.execute(sql`
    update raid_hops set state = 'arrived', closed_at = ${now}, reason = ${reason} where hop_id = ${hopId} and state = 'committed'`);
  await tx.execute(sql`delete from seat_claims where entry_id = ${entryId} and kind = 'hop'`);
}

/** Every hop still committed into room `matchId` closes with it (its end or its void): closeHopTx. */
async function closeHopsInto(tx: Tx, matchId: string, reason: string, now: Date): Promise<void> {
  const r = await tx.execute<{ hop_id: string; entry_id: string }>(sql`
    select hop_id, entry_id from raid_hops where to_match = ${matchId} and state = 'committed' order by hop_id for update`);
  for (const h of r.rows) await closeHopTx(tx, h.hop_id, h.entry_id, reason, now);
}

/**
 * The humans of an end report (NPC MODEL v5: participants are humans only). Drops entries of
 * pre-v5 servers that still listed bots (isBot, or no userId), so match_results, the outcome
 * screen and the world events feed never show an NPC or a bot.
 */
export function humanParticipants<P extends { userId: string | null; isBot: boolean }>(ps: readonly P[]): P[] {
  return ps.filter((p) => !p.isBot && !!p.userId);
}

// ============================================================================ void

/**
 * Raids that never reported their end (server crash, lost end report; GDD §13), voided
 * RAID_VOID_GRACE_MS after `ends_at` (the wipe of a world shard; start + MATCH.DURATION_MS of an
 * old pre-v6 row): items still in_raid go back to their pre-raid owner when they came from a loadout,
 * anything else (a lost-pool allocation in flight from before migration 033) is destroyed (loot v2: no
 * pool); loadouts still in_raid are voided and their fungibles
 * refunded; active entries are voided. Exits already applied stay applied ("void restores what is
 * unresolved"). Each raid is its own transaction with SKIP LOCKED, so the cron and a lazy call never
 * fight. `now` defaults to the world clock (ends_at is world time, addendum A1).
 */
export async function voidStale(db: Db, now = worldDate()): Promise<string[]> {
  const cutoff = new Date(now.getTime() - RAID_VOID_GRACE_MS);
  // Hex world (WP-7, HW §5.5): a tile room is also voided SERVER.STALE_VOID_MS after its last heartbeat
  // (its host died or lost it); a room without a heartbeat row (never sent, or the unlogged table was
  // emptied by a Postgres crash) only by the ends_at rule above — never because the row is missing.
  const hbCutoff = new Date(now.getTime() - SERVER.STALE_VOID_MS);
  const cand = await db.execute<{ match_id: string }>(sql`
    select r.match_id from raids r left join room_heartbeats h on h.match_id = r.match_id
    where r.status = 'running' and (r.ends_at < ${cutoff} or (r.kind = 'tile' and h.at < ${hbCutoff}))`);
  const voided: string[] = [];
  for (const { match_id: matchId } of cand.rows) {
    const stale = (row: RunningRaid) => new Date(row.ends_at) < cutoff || (row.hb_at !== null && new Date(row.hb_at) < hbCutoff);
    if (await voidIf(db, matchId, now, stale)) voided.push(matchId);
  }
  return voided;
}

type RunningRaid = {
  status: string;
  started_at: Date;
  ends_at: Date;
  server_id: string;
  instance_id: string | null;
  /** World shard row with a newer row of the same (cycle, shard): see SUPERSEDED_SQL. */
  superseded: boolean;
  /** Hex tile room: its last heartbeat (room_heartbeats.at), null without one or for a Steppe row. */
  hb_at: Date | null;
};

/** serverId / instanceId of a raids row (alias `r`): the v6 columns, else the legacy start request. */
const SERVER_ID_SQL = sql`coalesce(r.server_id, r.start_request->>'serverId', 'default')`;
const INSTANCE_ID_SQL = sql`coalesce(r.instance_id, r.start_request->>'instanceId')`;

/**
 * A world shard row (alias `r`) is superseded when another instance of the same serverId opened a
 * newer row of the same (cycle, shard) after it. One game server runs the world (D3; up to
 * WORLD.MAX_SHARDS shards per cycle, each shard index opened once per process), so that only happens after a restart: the older row's
 * process is gone. This holds even when the new process' void-orphans never reached the web, and for
 * the "default" serverId, whose boots never void anything. /api/world/join only hands out the newest
 * row too. Two servers with different GAME_SERVER_IDs never supersede each other.
 */
const SUPERSEDED_SQL = sql`((r.kind = 'world' and r.cycle_id is not null and exists (
  select 1 from raids n
  where n.kind = 'world' and n.cycle_id = r.cycle_id and n.shard = r.shard
    and n.match_id <> r.match_id and n.started_at > r.started_at
    and coalesce(n.server_id, 'default') = coalesce(r.server_id, 'default')
    and n.instance_id is distinct from r.instance_id))
  or (r.kind = 'tile' and exists (
    select 1 from raids n
    where n.kind = 'tile' and n.world_id = r.world_id and n.tile_key = r.tile_key and n.tile_cycle = r.tile_cycle
      and n.reopen > r.reopen)))`;
/** Hex tile room (alias `r`): its last heartbeat, null without one. */
const HB_AT_SQL = sql`(select h.at from room_heartbeats h where h.match_id = r.match_id)`;

/** Void one raid in its own transaction if it is still running and `check` holds under the lock. */
async function voidIf(db: Db, matchId: string, now: Date, check: (row: RunningRaid) => boolean): Promise<boolean> {
  return db.transaction(async (tx) => {
    const r = await tx.execute<RunningRaid>(sql`
      select r.status, r.started_at, r.ends_at,
             ${SERVER_ID_SQL} as server_id,
             ${INSTANCE_ID_SQL} as instance_id,
             ${SUPERSEDED_SQL} as superseded,
             ${HB_AT_SQL} as hb_at
      from raids r where r.match_id = ${matchId} for update of r skip locked`);
    const row = r.rows[0];
    if (!row || row.status !== "running" || !check(row)) return false;
    await voidRaidTx(tx, matchId, now);
    return true;
  });
}

/** Stored per serverId: the boot as the web saw it (bootedAt = web clock, sentAt = server clock). */
type BootRecord = GameServerBoot & { sentAt: number };

async function lastBoot(db: Db | Tx, serverId: string): Promise<BootRecord | null> {
  const r = await db.execute<{ value: unknown }>(sql`select value from economy_params where key = ${GS_BOOT_PARAM(serverId)}`);
  const v = r.rows[0]?.value as Partial<BootRecord> | undefined;
  return v && typeof v.instanceId === "string" && typeof v.bootedAt === "number"
    ? { serverId, instanceId: v.instanceId, bootedAt: v.bootedAt, sentAt: typeof v.sentAt === "number" ? v.sentAt : 0 }
    : null;
}

/**
 * serverId of a game server that did not set GAME_SERVER_ID (and of raids started before server ids
 * existed). Several processes may share it at once (regional servers, a rolling deploy), so a newer
 * boot under it does NOT prove the older process is gone: its raids are only voided by timeout.
 */
export const DEFAULT_GAME_SERVER_ID = "default";

/**
 * A raid whose game server is gone: a newer process of the same (explicit) serverId has booted
 * since it started (the raid carries another instanceId, or none — started before instance ids
 * existed). Never true for DEFAULT_GAME_SERVER_ID, whose processes are not unique.
 */
function orphanedBy(boot: GameServerBoot | null, row: RunningRaid): boolean {
  return (
    !!boot &&
    boot.serverId !== DEFAULT_GAME_SERVER_ID &&
    row.server_id === boot.serverId &&
    row.instance_id !== boot.instanceId &&
    new Date(row.started_at).getTime() <= boot.bootedAt
  );
}

/**
 * Lazy void for one user (lobby load, world join, /api/me/world): the raid holding this user's
 * loadout or active entry (free-kit entries of a crashed process too) is voided
 * RAID_USER_VOID_GRACE_MS after its `ends_at`, or at once when its game server is gone (orphanedBy
 * the last boot of that serverId, or a world shard superseded by a newer row of its cycle), so the
 * gear comes back without waiting for the global cron and the menu never offers a rejoin into a
 * room that no longer exists. The checks run without a lock first, so a live shard's row is not
 * locked on every lobby poll. Returns the voided match ids.
 */
export async function voidStaleForUser(db: Db, userId: string, now = worldDate()): Promise<string[]> {
  const cand = await db.execute<RunningRaid & { match_id: string }>(sql`
    select r.match_id, r.status, r.started_at, r.ends_at,
           ${SERVER_ID_SQL} as server_id,
           ${INSTANCE_ID_SQL} as instance_id,
           ${SUPERSEDED_SQL} as superseded,
           ${HB_AT_SQL} as hb_at
    from raids r
    where r.status = 'running' and r.match_id in (
      select l.match_id from loadouts l where l.user_id = ${userId} and l.status = 'in_raid' and l.match_id is not null
      union
      select e.match_id from raid_entries e where e.user_id = ${userId} and e.status = 'active')`);
  const cutoff = now.getTime() - RAID_USER_VOID_GRACE_MS;
  const voided: string[] = [];
  for (const c of cand.rows) {
    const matchId = c.match_id;
    const boot = await lastBoot(db, c.server_id);
    // Hex world (HW §5.5): a tile room's grace runs from its last heartbeat, not from ends_at.
    const gone = (row: RunningRaid) =>
      row.superseded || new Date(row.ends_at).getTime() < cutoff || (row.hb_at !== null && new Date(row.hb_at).getTime() < cutoff) || orphanedBy(boot, row);
    if (!gone(c)) continue;
    const done = await voidIf(db, matchId, now, gone);
    if (done) {
      console.warn(`[raids/void] ${matchId}: voided lazily for user ${userId}`);
      voided.push(matchId);
    }
  }
  return voided;
}

export interface VoidOrphansResult {
  status: "applied" | "stale";
  voided: string[];
}

/**
 * POST /api/raids/void-orphans (game server boot): records the boot of `boot.serverId` and voids
 * every running raid that serverId started under another instanceId — its process is gone, so
 * those raids can never report. Only for an explicit serverId: DEFAULT_GAME_SERVER_ID may be
 * shared by live processes, so nothing is voided for it. An announcement older than the recorded
 * one (a delayed retry of a previous boot) changes nothing. Idempotent.
 */
export async function voidOrphans(db: Db, boot: GameServerBoot, now = new Date()): Promise<VoidOrphansResult> {
  // The web's clock decides "started before this boot" (game server and web clocks may differ).
  const rec: BootRecord = { serverId: boot.serverId, instanceId: boot.instanceId, bootedAt: now.getTime(), sentAt: boot.bootedAt };
  const fresh = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${GS_BOOT_PARAM(boot.serverId)}))`);
    const prev = await lastBoot(tx, boot.serverId);
    if (prev && prev.instanceId === boot.instanceId) return prev; // retry of this boot
    if (prev && prev.sentAt > boot.bootedAt) return null; // a delayed retry of an older boot
    await setParam(tx, GS_BOOT_PARAM(boot.serverId), rec);
    return rec;
  });
  if (!fresh) return { status: "stale", voided: [] };
  if (boot.serverId === DEFAULT_GAME_SERVER_ID) {
    // Another live process may share this serverId: its raids would be voided under it (409 on
    // every later exit). Recorded only; orphans of the default id fall to voidStale / the lazy void.
    console.warn(
      `[raids/void-orphans] ${boot.serverId}/${boot.instanceId}: serverId is not unique, orphans left to the stale timeout (set GAME_SERVER_ID per game server process group)`,
    );
    return { status: "applied", voided: [] };
  }
  const cand = await db.execute<{ match_id: string }>(sql`
    select r.match_id from raids r
    where r.status = 'running' and r.started
      and ${SERVER_ID_SQL} = ${boot.serverId}
      and coalesce(${INSTANCE_ID_SQL}, '') <> ${boot.instanceId}`);
  const voided: string[] = [];
  for (const { match_id: matchId } of cand.rows) {
    if (await voidIf(db, matchId, now, (row) => orphanedBy(fresh, row))) voided.push(matchId);
  }
  if (voided.length) console.warn(`[raids/void-orphans] ${boot.serverId}/${boot.instanceId}: voided ${voided.join(", ")}`);
  return { status: "applied", voided };
}

async function voidRaidTx(tx: Tx, matchId: string, now: Date): Promise<void> {
  // WP-8: the room's open hops first, in one statement in hop_id order — the lock order of applyEnd (room → hops →
  // entries / items), so a void and an end of two rooms with crossing hops never deadlock (plan §5 п. 571).
  await tx.execute(sql`
    select hop_id from raid_hops
    where (to_match = ${matchId} and state = 'committed') or (from_match = ${matchId} and state in ('reserved', 'committed'))
    order by hop_id for update`);
  // Every item of the raid in one batch of moves (docs/DB_REVIEW.md), not two statements per item.
  const moves = (await lockMatchItems(tx, matchId)).map((it): PlannedMove =>
    it.loadoutId && it.ownerId
      ? { it, patch: { state: "in_stash", matchId: null, loadoutId: null }, ev: { reason: "void", refId: matchId } }
      : { it, patch: { state: "destroyed", ownerId: null, matchId: null, loadoutId: null }, ev: { reason: "void", refId: matchId } },
  );
  await applyMoves(tx, moves);
  // WP-8 (HW §7.6): a reserve out of this room can never commit now.
  const open = await tx.execute<{ hop_id: string; entry_id: string; user_id: string; to_match: string | null; party_id: string | null }>(sql`
    select hop_id, entry_id, user_id, to_match, party_id from raid_hops where from_match = ${matchId} and state = 'reserved' for update`);
  for (const h of open.rows) await expireHopTx(tx, h, "room_void", now.getTime());
  // A hop committed into this room that never arrived ends with it: its session is voided below (HW §7.6 «Хост B
  // упал»), and no ticket leads back into the room (plan §5 п. 563).
  await closeHopsInto(tx, matchId, "room_void", now);
  // Loadouts of the sessions in this room (HW §7.6 «Правки void»: through raid_entries), fungibles back only for a
  // session that never left its first room; a loadout still pointing here without an active entry, as before.
  const los = await tx.execute<{ id: string; user_id: string; leg_no: number | null }>(sql`
    select l.id, l.user_id, max(e.leg_no) as leg_no from loadouts l
    left join raid_entries e on e.loadout_id = l.id and e.match_id = ${matchId} and e.status = 'active'
    where l.status = 'in_raid' and (l.match_id = ${matchId} or e.entry_id is not null)
    group by l.id, l.user_id`);
  for (const lo of los.rows) {
    await releaseLoadout(tx, lo.id, lo.user_id, "voided", "void", { matchId, fungibles: Number(lo.leg_no ?? 0) === 0 });
  }
  await tx
    .update(raidEntries)
    .set({ status: "voided", settledAt: now })
    .where(and(eq(raidEntries.matchId, matchId), eq(raidEntries.status, "active")));
  await tx.update(raids).set({ status: "voided", settledAt: now }).where(eq(raids.matchId, matchId));
  // WP-10 (HW §9.9, §9.12): the room's resource units → void, its event → VOID (units elsewhere are untouched).
  await voidRoomResources(tx, matchId, now);
}
