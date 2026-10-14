/**
 * Guild membership over time (WP-12; docs/GUILD_SEASON_RULES.md §5, rules book @extract/shared guild-base.ts):
 * the one place where a player joins or leaves a guild, so every path — join, leave, kick, a recruit's term,
 * a disband, an account merge (lib/account/merge.ts) — writes the same history and keeps the same rules:
 * - guild_member_history: one span per membership (MembershipSpan — the contract of lib/guild/holders.ts,
 *   WP-11's scoreHolders, WP-13's integrity adapter, WP-16's prizes); `end` left | kicked | disbanded;
 * - seats (M-1, M-2): BASE.SEATS main seats + BASE.RECRUIT_SLOTS recruit seats for players below
 *   BASE.RECRUIT_BELOW_LEVEL; a freed main seat goes to the longest-waiting recruit; after
 *   BASE.RECRUIT_TERM_DAYS without one the recruit is out as kicked (cron guild-recruit-term);
 * - officers (GS §4.2): no more than the base level allows — a promotion and a leader's hand-over both
 *   respect the cap;
 * - delayed actions (M-5, M-6, the top-10 delay after T−21): guild_pending_actions, any officer cancels;
 *   re-checked after every role change and when due (pendingAllowed), run at their own time (run_at) by
 *   the next guild read or the guild-pending cron (every few minutes);
 * - the last member out (M-6): leaving disbands the guild, so a guild with season points keeps the
 *   disband rules — the last member disbands it (72 h) instead, and not at all once disbanding is locked;
 * - tag holds (M-7): a disbanded guild with season points keeps its tag until Final + 90 days.
 * Callers hold the guild row lock (and the users' advisory locks) for every write here.
 */
import { sql } from "drizzle-orm";
import {
  BASE,
  GUILD,
  SEASON_RULES,
  baseLevel,
  bigKick,
  pendingDelayMs,
  seasonTagHoldUntil,
  seatFor,
  type GuildRole,
  type MemberEnd,
  type PendingKind,
  type SeatKind,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { seasonLocks, type SeasonLocks } from "../integrity/season-clock";
import { seasonNow, type SeasonInfo } from "../season/config";
import { boardTopGuildIds } from "../season/points";
import { lockUsers, ms, type Q } from "../social/common";
import { closeOrdersOnDisband, returnStorageOnDisband } from "./disband";
import { cooldownUntil, pendingAllowed, successorOf } from "./rules";

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------- the guild chat's system lines

/** A system line in the guild chat ("X joined"); the history is trimmed to GUILD.CHAT_KEEP. */
export async function systemLine(tx: Tx, guildId: string, body: string, now: number): Promise<void> {
  await tx.execute(sql`
    insert into guild_chat (guild_id, user_id, nickname, kind, body, created_at)
    values (${guildId}::uuid, null, '', 'system', ${body.slice(0, GUILD.CHAT_MAX_CHARS)}, ${new Date(now)})`);
  await trimChat(tx, guildId);
}

/** Keeps the newest GUILD.CHAT_KEEP lines of a guild. */
export async function trimChat(q: Q, guildId: string): Promise<void> {
  await q.execute(sql`
    delete from guild_chat where guild_id = ${guildId}::uuid and id < (
      select min(id) from (select id from guild_chat where guild_id = ${guildId}::uuid order by id desc limit ${GUILD.CHAT_KEEP}) k)`);
}

async function nicknameOf(q: Q, userId: string): Promise<string> {
  const r = await q.execute<{ nickname: string }>(sql`select nickname from users where id = ${userId}::uuid`);
  return r.rows[0]?.nickname ?? "";
}

// ---------------------------------------------------------------------------- history (MembershipSpan rows)

/** Opens `userId`'s span in `guildId` at `at` (one open span per user: a stray one is closed as left first). */
export async function openSpan(tx: Tx, userId: string, guildId: string, at: number): Promise<void> {
  await tx.execute(sql`
    update guild_member_history set ended_at = greatest(joined_at, ${new Date(at)}), "end" = 'left', reason = 'repair'
    where user_id = ${userId}::uuid and ended_at is null`);
  await tx.execute(sql`
    insert into guild_member_history (user_id, guild_id, joined_at) values (${userId}::uuid, ${guildId}::uuid, ${new Date(at)})`);
}

/**
 * Closes `userId`'s open span in `guildId` at `at` with `end`. A member without an open span (joined before
 * migration 038 and missed by its backfill) gets the closed span written from `joinedAt`.
 */
export async function closeSpan(tx: Tx, userId: string, guildId: string, joinedAt: number, at: number, end: MemberEnd, reason: string | null = null): Promise<void> {
  const r = await tx.execute(sql`
    update guild_member_history set ended_at = greatest(joined_at, ${new Date(at)}), "end" = ${end}, reason = ${reason}
    where user_id = ${userId}::uuid and guild_id = ${guildId}::uuid and ended_at is null`);
  if ((r.rowCount ?? 0) > 0) return;
  await tx.execute(sql`
    insert into guild_member_history (user_id, guild_id, joined_at, ended_at, "end", reason)
    values (${userId}::uuid, ${guildId}::uuid, ${new Date(Math.min(joinedAt, at))}, ${new Date(at)}, ${end}, ${reason})`);
}

// ---------------------------------------------------------------------------- seats

/** Main seats taken (recruit_since NULL) and recruit seats taken. */
export async function seatCounts(q: Q, guildId: string): Promise<{ main: number; recruits: number }> {
  const r = await q.execute<{ main: number; recruits: number }>(sql`
    select count(*) filter (where recruit_since is null)::int as main, count(*) filter (where recruit_since is not null)::int as recruits
    from guild_members where guild_id = ${guildId}::uuid`);
  return { main: Number(r.rows[0]?.main ?? 0), recruits: Number(r.rows[0]?.recruits ?? 0) };
}

/** Where `userId` would sit in `guildId` now (M-1, M-2), or null when the guild is full for them. */
export async function seatForUser(q: Q, guildId: string, userId: string): Promise<SeatKind | null> {
  const u = await q.execute<{ level: number }>(sql`select level from users where id = ${userId}::uuid`);
  return seatFor({ ...(await seatCounts(q, guildId)), level: Number(u.rows[0]?.level ?? 1) });
}

/**
 * Inside the guild lock: `userId` becomes a member (`role`) on `seat`. Their other invites and open requests
 * are dropped (one guild per player), the history opens a span, and the chat says "X joined".
 */
export async function addMember(tx: Tx, guildId: string, userId: string, role: GuildRole, nickname: string, now: number, seat: SeatKind = "main"): Promise<boolean> {
  const recruit = seat === "recruit" && role !== "leader";
  const r = await tx.execute(sql`
    insert into guild_members (user_id, guild_id, role, joined_at, chat_seen_id, recruit_since)
    values (${userId}::uuid, ${guildId}::uuid, ${role}, ${new Date(now)},
            coalesce((select max(id) from guild_chat where guild_id = ${guildId}::uuid), 0), ${recruit ? new Date(now) : null})
    on conflict (user_id) do nothing
    returning user_id`);
  if (r.rows.length === 0) return false;
  await openSpan(tx, userId, guildId, now);
  await tx.execute(sql`delete from guild_invites where to_id = ${userId}::uuid`);
  await tx.execute(sql`delete from guild_requests where user_id = ${userId}::uuid`);
  if (role !== "leader") await systemLine(tx, guildId, recruit ? `${nickname} joined as a recruit` : `${nickname} joined`, now);
  return true;
}

/** Inside the guild lock: free main seats go to the longest-waiting recruits (M-2). Returns their nicknames. */
export async function promoteRecruits(tx: Tx, guildId: string, now: number): Promise<string[]> {
  const { main } = await seatCounts(tx, guildId);
  const free = BASE.SEATS - main;
  if (free <= 0) return [];
  const r = await tx.execute<{ user_id: string; nickname: string }>(sql`
    update guild_members m set recruit_since = null from users u
    where u.id = m.user_id and m.user_id in (
      select user_id from guild_members where guild_id = ${guildId}::uuid and recruit_since is not null
      order by recruit_since, user_id limit ${free})
    returning m.user_id, u.nickname`);
  for (const x of r.rows) await systemLine(tx, guildId, `${x.nickname} takes a main seat`, now);
  return r.rows.map((x) => x.nickname);
}

async function setCooldown(tx: Tx, userId: string, now: number): Promise<void> {
  await tx.execute(sql`
    insert into guild_cooldowns (user_id, until) values (${userId}::uuid, ${new Date(cooldownUntil(now))})
    on conflict (user_id) do update set until = excluded.until`);
}

// ---------------------------------------------------------------------------- officers (GS §4.2)

/** The officer cap of the guild's base level (BASE.LEVELS officers; no base row reads as L1). */
export async function officerCap(q: Q, guildId: string): Promise<number> {
  const r = await q.execute<{ level: number }>(sql`select level from guild_bases where guild_id = ${guildId}::uuid`);
  return baseLevel(Number(r.rows[0]?.level ?? 1)).officers;
}

/** Officers of the guild now; `except` (a member about to change rank) is not counted. */
export async function officerCount(q: Q, guildId: string, except: string | null = null): Promise<number> {
  const r = await q.execute<{ n: number }>(sql`
    select count(*)::int as n from guild_members where guild_id = ${guildId}::uuid and role = 'officer'
      ${except ? sql`and user_id <> ${except}::uuid` : sql``}`);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Inside the guild lock (both users' locks held): `toId` leads and the old leader `fromId` steps down —
 * to officer while the base level's cap has room (GS §4.2; `toId` leaves the officers), else to member.
 * The old leader's pending actions that need the lead are void (voidStalePending). Returns their new role.
 */
export async function transferLeadership(tx: Tx, guildId: string, fromId: string, toId: string, at: number, seasonIn?: SeasonInfo): Promise<GuildRole> {
  const season = seasonIn ?? (await seasonNow(tx, at));
  const role: GuildRole = (await officerCount(tx, guildId, toId)) < (await officerCap(tx, guildId)) ? "officer" : "member";
  // The old leader steps down first: one leader per guild (unique index).
  await tx.execute(sql`update guild_members set role = ${role} where user_id = ${fromId}::uuid and guild_id = ${guildId}::uuid`);
  await tx.execute(sql`update guild_members set role = 'leader', recruit_since = null where user_id = ${toId}::uuid and guild_id = ${guildId}::uuid`);
  await systemLine(tx, guildId, `${await nicknameOf(tx, toId)} is now the leader`, at);
  if (role === "member") await systemLine(tx, guildId, `${await nicknameOf(tx, fromId)} is now Member (the base has no officer seat free)`, at);
  await voidStalePending(tx, guildId, at, season);
  return role;
}

// ---------------------------------------------------------------------------- leaving and disbanding

/** Why the last member cannot leave (M-6): a guild with season points disbands only by the disband rules. */
export type LeaveBlock = "last_member" | "disband_locked";

export interface RemoveResult {
  removed: boolean;
  role: GuildRole | null;
  disbanded: boolean;
  successor: string | null;
  /** Not removed: `userId` is the last member of a guild with season points (M-6). */
  blocked?: LeaveBlock;
}

/**
 * M-6 for the last member out: their leave would disband the guild. A guild without season points goes
 * at once (as before); one with season points must be disbanded by its leader (72 h, any officer cancels)
 * — `last_member` — and cannot go at all once disbanding is locked (the roster lock, a top-10 place) —
 * `disband_locked`. Otherwise "leave last" would skip the 72 h, the officers' veto and the lock, and
 * take the prize from members kicked after the lock (M-5). null = the leave may go on.
 */
export async function lastMemberBlock(q: Q, guildId: string, userId: string, at: number, seasonIn?: SeasonInfo): Promise<LeaveBlock | null> {
  const season = seasonIn ?? (await seasonNow(q, at));
  const r = await q.execute<{ n: number; me: boolean | null }>(sql`
    select count(*)::int as n, bool_or(user_id = ${userId}::uuid) as me from guild_members where guild_id = ${guildId}::uuid`);
  if (Number(r.rows[0]?.n ?? 0) !== 1 || !r.rows[0]?.me) return null;
  const gs = await guildSeason(q, guildId, at, season);
  if (gs.points <= 0) return null;
  return disbandLocked(gs) ? "disband_locked" : "last_member";
}

/**
 * Inside the guild lock (and the user's lock): `userId` leaves `guildId` — `left` (own will, a merge, a
 * deleted account) or `kicked` (a kick, a recruit's term). The span closes, the 12 h pause starts, the
 * delayed actions about them or by them are void, a leader hands over to the successor (successorOf), the
 * last one out disbands the guild — unless it has season points (lastMemberBlock: nothing happens, `blocked`
 * says why; `force` — an account deletion — disbands it anyway) — and a freed main seat goes to a recruit.
 * `line` — the chat line (null = none).
 */
export async function removeMember(
  tx: Tx,
  guildId: string,
  userId: string,
  end: Exclude<MemberEnd, "disbanded">,
  now: number,
  opts: { reason?: string | null; line?: string | null; cooldown?: boolean; season?: SeasonInfo; force?: boolean } = {},
): Promise<RemoveResult> {
  const season = opts.season ?? (await seasonNow(tx, now));
  // `force` (an account deletion, GS §5.2): never refused — the last member's guild is disbanded.
  const blocked = opts.force ? null : await lastMemberBlock(tx, guildId, userId, now, season);
  if (blocked) return { removed: false, role: null, disbanded: false, successor: null, blocked };
  const r = await tx.execute<{ role: GuildRole; joined_at: Date | string }>(sql`
    delete from guild_members where user_id = ${userId}::uuid and guild_id = ${guildId}::uuid returning role, joined_at`);
  const row = r.rows[0];
  if (!row) return { removed: false, role: null, disbanded: false, successor: null };
  await closeSpan(tx, userId, guildId, ms(row.joined_at) ?? now, now, end, opts.reason ?? null);
  if (opts.cooldown !== false) await setCooldown(tx, userId, now);
  await tx.execute(sql`
    update guild_pending_actions set status = 'void', closed_at = ${new Date(now)}
    where guild_id = ${guildId}::uuid and status = 'pending' and (target_id = ${userId}::uuid or actor_id = ${userId}::uuid)`);
  const rest = await tx.execute<{ user_id: string; role: GuildRole; joined_at: Date | string; nickname: string }>(sql`
    select m.user_id, m.role, m.joined_at, u.nickname from guild_members m join users u on u.id = m.user_id
    where m.guild_id = ${guildId}::uuid`);
  if (rest.rows.length === 0) {
    await disbandGuild(tx, guildId, now, season);
    return { removed: true, role: row.role, disbanded: true, successor: null };
  }
  if (opts.line) await systemLine(tx, guildId, opts.line, now);
  // A freed main seat goes to a recruit first, so the successor is picked among seated members.
  await promoteRecruits(tx, guildId, now);
  let successor: string | null = null;
  if (row.role === "leader") {
    const next = successorOf(rest.rows.map((x) => ({ userId: String(x.user_id), role: x.role, joinedAt: ms(x.joined_at) ?? 0, nickname: x.nickname })));
    if (next) {
      await tx.execute(sql`update guild_members set role = 'leader', recruit_since = null where user_id = ${next.userId}::uuid and guild_id = ${guildId}::uuid`);
      await systemLine(tx, guildId, `${next.nickname} is now the leader`, now);
      successor = next.nickname;
    }
  }
  return { removed: true, role: row.role, disbanded: false, successor };
}

/**
 * Inside the guild lock: disbands the guild. Every member's span closes as `disbanded`, delayed actions are
 * void, the shared storage goes back to its depositors and unpaid design / print orders close (disband.ts),
 * members, invites, requests and chat go; the row stays (disbanded_at) with its tag held
 * GUILD.TAG_HOLD_MS — and, for a guild with season points, until Final + 90 days (M-7, guild_tag_holds).
 * `season_points` keep the guild id: the board's archive shows `[TAG] (disbanded)`.
 */
export async function disbandGuild(tx: Tx, guildId: string, now: number, seasonIn?: SeasonInfo): Promise<void> {
  const season = seasonIn ?? (await seasonNow(tx, now));
  const members = await tx.execute<{ user_id: string; joined_at: Date | string }>(sql`
    select user_id, joined_at from guild_members where guild_id = ${guildId}::uuid`);
  for (const m of members.rows) await closeSpan(tx, String(m.user_id), guildId, ms(m.joined_at) ?? now, now, "disbanded");
  await tx.execute(sql`
    update guild_pending_actions set status = case when kind = 'disband' then 'done' else 'void' end, closed_at = ${new Date(now)}
    where guild_id = ${guildId}::uuid and status = 'pending'`);
  // Nobody can open a disbanded guild's storage or pay its orders: the items go back to their depositors, the
  // unpaid design / print orders close (disband.ts).
  await returnStorageOnDisband(tx, guildId, now);
  await closeOrdersOnDisband(tx, guildId, now);
  const locks = seasonLocks(season);
  if (locks && (await guildSeasonPoints(tx, guildId, season)) > 0) {
    const g = await tx.execute<{ tag: string }>(sql`select tag from guilds where id = ${guildId}::uuid`);
    if (g.rows[0]) await holdTag(tx, g.rows[0].tag, guildId, "season", seasonTagHoldUntil(locks.endsAt));
  }
  await tx.execute(sql`delete from guild_members where guild_id = ${guildId}::uuid`);
  await tx.execute(sql`delete from guild_invites where guild_id = ${guildId}::uuid`);
  await tx.execute(sql`delete from guild_requests where guild_id = ${guildId}::uuid`);
  await tx.execute(sql`delete from guild_chat where guild_id = ${guildId}::uuid`);
  await tx.execute(sql`update guilds set disbanded_at = ${new Date(now)} where id = ${guildId}::uuid`);
}

// ---------------------------------------------------------------------------- tag holds (M-7)

/** Holds `tag` for `guildId` until `until` (null = forever); a longer hold (or a prize's) wins. */
export async function holdTag(tx: Tx, tag: string, guildId: string, reason: "season" | "prize", until: number | null): Promise<void> {
  await tx.execute(sql`
    insert into guild_tag_holds (tag, guild_id, reason, until) values (${tag}, ${guildId}::uuid, ${reason}, ${until === null ? null : new Date(until)})
    on conflict (tag) do update set
      guild_id = excluded.guild_id,
      reason = case when guild_tag_holds.reason = 'prize' then 'prize' else excluded.reason end,
      until = case when guild_tag_holds.until is null or excluded.until is null then null else greatest(guild_tag_holds.until, excluded.until) end`);
}

/** The tag is held at `now` (M-7): a new guild cannot take it, the old row is not purged. */
export async function tagHeld(q: Q, tag: string, now: number): Promise<boolean> {
  const r = await q.execute(sql`select 1 from guild_tag_holds where tag = ${tag} and (until is null or until > ${new Date(now)})`);
  return r.rows.length > 0;
}

/**
 * Whether a new guild may take `name` and `tag` at `now` — one answer for the SPOILS order (create-pay.ts
 * startGuildCreate, before anyone pays) and the founding (guild.ts foundGuild, the grant). The tag is taken
 * by a live guild, by a guild disbanded less than GUILD.TAG_HOLD_MS ago, and by a guild_tag_holds row (M-7:
 * a guild with season points until Final + 90 days, a prize winner's forever); the name only by a live guild.
 */
export async function nameTagTaken(q: Q, name: string, tag: string, now: number): Promise<{ tag: boolean; name: boolean }> {
  const r = await q.execute<{ tag_taken: boolean; name_taken: boolean }>(sql`
    select exists (select 1 from guilds where tag = ${tag}
                     and (disbanded_at is null or disbanded_at > ${new Date(now - GUILD.TAG_HOLD_MS)}))
           or exists (select 1 from guild_tag_holds where tag = ${tag} and (until is null or until > ${new Date(now)})) as tag_taken,
           exists (select 1 from guilds where lower(name) = lower(${name}) and disbanded_at is null) as name_taken`);
  return { tag: Boolean(r.rows[0]?.tag_taken), name: Boolean(r.rows[0]?.name_taken) };
}

// ---------------------------------------------------------------------------- the guild's season (M-4…M-6)

export interface GuildSeason {
  season: SeasonInfo;
  locks: SeasonLocks | null;
  /** From the roster lock (T−21) on (after it the leaver's points stay in the score, M-4 — after Final too). */
  rosterLocked: boolean;
  /**
   * The season is final (T + SEASON_RULES.FINAL_DAYS, the payout): the M-6 disband lock and the top-10 delay
   * end here (GS §1 «График», M-6 «до Final»), like WP-13's merge lock (inMergeLock). Until the next season
   * starts, the season read (seasonNow) still points at this one and the guild keeps its points; nothing is locked by them.
   */
  final: boolean;
  /** The guild's season points (the rows under season.pointsId with its id) and each member's. */
  points: number;
  pointsOf: Map<string, number>;
  /** On the board's top-10 places now (SEASON_RULES.TOP_PLACES); read only with `board: true`, never after Final. */
  top10: boolean;
  /** Placed in the top 10 at some point this season (guild_top10_marks, M-6); read unless `board: false`, never after Final. */
  everTop10: boolean;
}

/** Final of a season with an end (T + SEASON_RULES.FINAL_DAYS); null in the preseason or without an end. */
export function seasonFinalAt(locks: SeasonLocks | null): number | null {
  return locks ? locks.endsAt + SEASON_RULES.FINAL_DAYS * DAY_MS : null;
}

/** Σ season points of a guild under the season's points id. */
export async function guildSeasonPoints(q: Q, guildId: string, seasonIn?: SeasonInfo): Promise<number> {
  const season = seasonIn ?? (await seasonNow(q));
  const r = await q.execute<{ n: string | number | null }>(sql`
    select coalesce(sum(points), 0) as n from season_points where season_id = ${season.pointsId} and guild_id = ${guildId}::uuid`);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * M-6 "ever in the top 10": the guild's place `place` (1-based, ≤ SEASON_RULES.TOP_PLACES) at `at` goes on
 * record — the first time, the latest time and the best place. Written by every fresh board read here and by
 * the guild-pending cron (topPlacesSweep), so a guild that placed between two reads is caught within minutes.
 */
export async function markTop10(q: Q, seasonId: string, guildId: string, place: number, at: number): Promise<void> {
  await q.execute(sql`
    insert into guild_top10_marks (season_id, guild_id, first_at, last_at, best_place)
    values (${seasonId}, ${guildId}::uuid, ${new Date(at)}, ${new Date(at)}, ${place})
    on conflict (season_id, guild_id) do update set
      last_at = greatest(guild_top10_marks.last_at, excluded.last_at),
      first_at = least(guild_top10_marks.first_at, excluded.first_at),
      best_place = least(guild_top10_marks.best_place, excluded.best_place)`);
}

/** The guild placed in the top 10 this season (a guild_top10_marks row). */
export async function wasTop10(q: Q, seasonId: string, guildId: string): Promise<boolean> {
  const r = await q.execute(sql`select 1 from guild_top10_marks where season_id = ${seasonId} and guild_id = ${guildId}::uuid`);
  return r.rows.length > 0;
}

/**
 * The guild-pending cron (every 5 minutes): the board's top-10 places at `now` go on record (markTop10). Only
 * in a season with an end (the preseason has no top-10 consequences) and before it ends. Returns how many.
 */
export async function topPlacesSweep(db: Db, now: number, seasonIn?: SeasonInfo): Promise<number> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const locks = seasonLocks(season);
  if (!locks || now >= locks.endsAt) return 0;
  const top = await boardTopGuildIds(db, season, SEASON_RULES.TOP_PLACES, now);
  for (const [i, g] of top.entries()) await markTop10(db, season.pointsId, g, i + 1, now);
  return top.length;
}

/**
 * What the guild's season says about leaving, kicking and disbanding: the points (per member — the big
 * kick, M-5; the leave label, M-4), the roster lock, the top-10 place now and ever (M-6). `board`: true (the
 * default) reads the place now from the board (boardTopGuildIds — no member counts) and records a top-10 place;
 * "marks" reads only whether the guild ever placed (the guild tab's poll: the cron records places every few
 * minutes); false reads neither (role re-checks need neither).
 */
export async function guildSeason(
  q: Q,
  guildId: string,
  now: number,
  seasonIn?: SeasonInfo,
  opts: { board?: boolean | "marks" } = {},
): Promise<GuildSeason> {
  const season = seasonIn ?? (await seasonNow(q, now));
  const locks = seasonLocks(season);
  const rows = await q.execute<{ user_id: string; n: string | number }>(sql`
    select user_id::text as user_id, sum(points) as n from season_points
    where season_id = ${season.pointsId} and guild_id = ${guildId}::uuid group by user_id`);
  const pointsOf = new Map(rows.rows.map((x) => [x.user_id.toLowerCase(), Number(x.n)]));
  const points = [...pointsOf.values()].reduce((s, v) => s + v, 0);
  let top10 = false;
  let everTop10 = false;
  const finalAt = seasonFinalAt(locks);
  const final = finalAt !== null && now >= finalAt;
  // The preseason (no end, no prizes) has no top-10 consequences; after Final neither (nothing is read).
  const board = opts.board ?? true;
  if (points > 0 && locks && !final && board !== false) {
    if (board === true) {
      const place = (await boardTopGuildIds(q, season, SEASON_RULES.TOP_PLACES, now)).indexOf(guildId.toLowerCase()) + 1;
      top10 = place > 0;
      if (top10) await markTop10(q, season.pointsId, guildId, place, now);
    }
    everTop10 = top10 || (await wasTop10(q, season.pointsId, guildId));
  }
  return { season, locks, rosterLocked: !!locks && now >= locks.rosterLockAt, final, points, pointsOf, top10, everTop10 };
}

// ---------------------------------------------------------------------------- delayed actions

export interface PendingRow {
  id: number;
  kind: PendingKind;
  targetId: string | null;
  targetNick: string | null;
  actorNick: string;
  runAt: number;
}

/** The guild's pending actions, oldest first. */
export async function pendingOf(q: Q, guildId: string): Promise<PendingRow[]> {
  const r = await q.execute<{ id: number; kind: PendingKind; target_id: string | null; target_nick: string | null; actor_nick: string | null; run_at: Date | string }>(sql`
    select p.id, p.kind, p.target_id::text as target_id, t.nickname as target_nick, a.nickname as actor_nick, p.run_at
    from guild_pending_actions p left join users t on t.id = p.target_id left join users a on a.id = p.actor_id
    where p.guild_id = ${guildId}::uuid and p.status = 'pending' order by p.run_at, p.id`);
  return r.rows.map((x) => ({
    id: Number(x.id),
    kind: x.kind,
    targetId: x.target_id,
    targetNick: x.target_nick,
    actorNick: x.actor_nick ?? "",
    runAt: ms(x.run_at) ?? 0,
  }));
}

/** Inside the guild lock: schedules `kind` (about `targetId`) after `delayMs`; an equal pending one is kept. */
export async function schedulePending(tx: Tx, i: { guildId: string; kind: PendingKind; targetId: string | null; actorId: string; now: number; delayMs: number }): Promise<number> {
  const same = await tx.execute<{ run_at: Date | string }>(sql`
    select run_at from guild_pending_actions where guild_id = ${i.guildId}::uuid and kind = ${i.kind} and status = 'pending'
      and target_id is not distinct from ${i.targetId}::uuid`);
  if (same.rows[0]) return ms(same.rows[0].run_at) ?? i.now + i.delayMs;
  const runAt = i.now + i.delayMs;
  await tx.execute(sql`
    insert into guild_pending_actions (guild_id, kind, target_id, actor_id, created_at, run_at)
    values (${i.guildId}::uuid, ${i.kind}, ${i.targetId}::uuid, ${i.actorId}::uuid, ${new Date(i.now)}, ${new Date(runAt)})`);
  return runAt;
}

/** Inside the guild lock: an officer (or the leader) cancels a pending `kind` (about `targetId`). */
export async function cancelPending(tx: Tx, guildId: string, kind: PendingKind, targetId: string | null, by: string, now: number): Promise<boolean> {
  const r = await tx.execute(sql`
    update guild_pending_actions set status = 'cancelled', closed_at = ${new Date(now)}, closed_by = ${by}::uuid
    where guild_id = ${guildId}::uuid and kind = ${kind} and status = 'pending' and target_id is not distinct from ${targetId}::uuid
    returning id`);
  return r.rows.length > 0;
}

type PendingAction = {
  id: number;
  kind: PendingKind;
  target_id: string | null;
  actor_id: string;
};

/**
 * Whether `p` still stands in the guild as it is at `at` (pendingAllowed: the actor's and the target's
 * roles now, the big-kick share now). `gs` — the guild's season, read once by the caller (board not needed).
 */
async function pendingStands(q: Q, guildId: string, p: PendingAction, gs: GuildSeason): Promise<boolean> {
  const ids = [p.actor_id, ...(p.target_id ? [p.target_id] : [])];
  const r = await q.execute<{ user_id: string; role: GuildRole; recruit: boolean }>(sql`
    select user_id::text as user_id, role, recruit_since is not null as recruit from guild_members
    where guild_id = ${guildId}::uuid and user_id in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`);
  const of = (id: string | null) => (id ? r.rows.find((x) => x.user_id.toLowerCase() === id.toLowerCase()) : undefined);
  const actor = of(p.actor_id);
  const target = of(p.target_id);
  return pendingAllowed({
    kind: p.kind,
    actor: actor?.role ?? null,
    target: target?.role ?? null,
    targetRecruit: Boolean(target?.recruit),
    bigKick: p.kind === "kick" && bigKick(gs.pointsOf.get((p.target_id ?? "").toLowerCase()) ?? 0, gs.points),
  });
}

/** The chat line of a pending action that no longer stands. */
async function voidLine(q: Q, p: PendingAction): Promise<string> {
  const nick = p.target_id ? await nicknameOf(q, p.target_id) : "";
  switch (p.kind) {
    case "kick":
      return `The pending kick of ${nick} is void`;
    case "transfer":
      return `The pending leadership change to ${nick} is void`;
    case "disband":
      return "The pending disband is void";
  }
}

/**
 * Inside the guild lock, after a role change (a demotion, a hand-over): the guild's pending actions whose
 * actor may no longer do them (pendingAllowed) are void at once, with a chat line. Returns how many.
 */
export async function voidStalePending(tx: Tx, guildId: string, at: number, seasonIn?: SeasonInfo): Promise<number> {
  const season = seasonIn ?? (await seasonNow(tx, at));
  const r = await tx.execute<PendingAction>(sql`
    select id, kind, target_id::text as target_id, actor_id::text as actor_id from guild_pending_actions
    where guild_id = ${guildId}::uuid and status = 'pending' order by id for update`);
  if (r.rows.length === 0) return 0;
  const gs = await guildSeason(tx, guildId, at, season, { board: false });
  let n = 0;
  for (const p of r.rows) {
    if (await pendingStands(tx, guildId, p, gs)) continue;
    await tx.execute(sql`update guild_pending_actions set status = 'void', closed_at = ${new Date(at)} where id = ${p.id}`);
    await systemLine(tx, guildId, await voidLine(tx, p), at);
    n++;
  }
  return n;
}

/**
 * Runs the due pending actions (of one guild, or all): each in its own transaction under the users' and
 * the guild's locks, at its own time `run_at` (the history span, the leave pause and the M-6 lock read that
 * moment, so a sweep that comes late changes nothing), re-checked as the actor would be asked again
 * (pendingStands: the actor still in the guild with the rank for it, the target still a member; a disband
 * of a guild that can no longer disband — the roster lock, a top-10 place — is void). Returns how many ran.
 */
export async function runDuePending(db: Db, now: number, guildId: string | null = null, seasonIn?: SeasonInfo): Promise<number> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const due = await db.execute<{ id: number; guild_id: string }>(sql`
    select id, guild_id::text as guild_id from guild_pending_actions
    where status = 'pending' and run_at <= ${new Date(now)} ${guildId ? sql`and guild_id = ${guildId}::uuid` : sql``}
    order by run_at, id limit 200`);
  let ran = 0;
  for (const d of due.rows) {
    const ok = await db.transaction(async (tx) => {
      // Lock order as every guild action: the users first (advisory), then the guild row.
      const pre = await tx.execute<{ target_id: string | null; actor_id: string }>(sql`
        select target_id::text as target_id, actor_id::text as actor_id from guild_pending_actions where id = ${d.id}`);
      if (!pre.rows[0]) return false;
      await lockUsers(tx, [pre.rows[0].actor_id, ...(pre.rows[0].target_id ? [pre.rows[0].target_id] : [])]);
      const g = await tx.execute(sql`select 1 from guilds where id = ${d.guild_id}::uuid and disbanded_at is null for update`);
      const r = await tx.execute<PendingAction & { status: string; run_at: Date | string }>(sql`
        select id, kind, target_id::text as target_id, actor_id::text as actor_id, status, run_at
        from guild_pending_actions where id = ${d.id} for update`);
      const p = r.rows[0];
      if (!p || p.status !== "pending") return false;
      // The action's own time: never later than now, never before it was due.
      const at = Math.min(now, ms(p.run_at) ?? now);
      const close = (status: "done" | "void") =>
        tx.execute(sql`update guild_pending_actions set status = ${status}, closed_at = ${new Date(at)} where id = ${d.id}`);
      if (g.rows.length === 0) {
        await close("void");
        return false;
      }
      const gs = await guildSeason(tx, d.guild_id, at, season, { board: p.kind === "disband" });
      if (!(await pendingStands(tx, d.guild_id, p, gs))) {
        await close("void");
        await systemLine(tx, d.guild_id, await voidLine(tx, p), at);
        return false;
      }
      if (p.kind === "kick") {
        const nick = await nicknameOf(tx, p.target_id!);
        await close("done");
        const out = await removeMember(tx, d.guild_id, p.target_id!, "kicked", at, {
          line: `${nick} was kicked by ${await nicknameOf(tx, p.actor_id)}`,
          season,
        });
        return out.removed;
      }
      if (p.kind === "transfer") {
        await close("done");
        await transferLeadership(tx, d.guild_id, p.actor_id, p.target_id!, at, season);
        return true;
      }
      // disband: refused once the roster lock came (or the guild placed in the top 10) for a guild with season points (M-6).
      if (disbandLocked(gs)) {
        await close("void");
        await systemLine(tx, d.guild_id, BASE.DISBAND_LOCKED_LABEL, at);
        return false;
      }
      await disbandGuild(tx, d.guild_id, at, season);
      return true;
    });
    if (ok) ran++;
  }
  return ran;
}

/**
 * M-6: a guild with season points cannot disband from the roster lock until Final, nor once it ever placed in
 * the top 10 this season (SEASON_RULES.TOP_PLACES: the place now or a guild_top10_marks row) — until Final
 * too: from Final on it disbands by the M-6 rules (tag typed, 72 h), and its last member can disband it.
 */
export function disbandLocked(gs: GuildSeason): boolean {
  return gs.points > 0 && !gs.final && (gs.rosterLocked || gs.top10 || gs.everTop10);
}

/** How long `kind` waits in this guild's season (BASE delays): 0 = at once. */
export function delayFor(kind: PendingKind, gs: GuildSeason, targetPoints = 0): number {
  return pendingDelayMs({
    kind,
    bigKick: kind === "kick" && gs.points > 0 && targetPoints / gs.points >= BASE.BIG_KICK_SHARE,
    // After T−21 for a top-10 guild, until Final (GS §5.3).
    top10Locked: gs.rosterLocked && !gs.final && gs.top10,
    seasonPoints: gs.points > 0,
  });
}

// ---------------------------------------------------------------------------- recruit term (cron guild-recruit-term)

/**
 * M-2: recruits who sat BASE.RECRUIT_TERM_DAYS without a main seat leave as kicked ("Recruit term ended";
 * their points and prize right stay, M-5). Each in its own transaction under the guild lock. Returns how many.
 */
export async function recruitTermSweep(db: Db, now: number): Promise<number> {
  const cutoff = new Date(now - BASE.RECRUIT_TERM_DAYS * DAY_MS);
  const due = await db.execute<{ user_id: string; guild_id: string }>(sql`
    select user_id::text as user_id, guild_id::text as guild_id from guild_members
    where recruit_since is not null and recruit_since <= ${cutoff} order by recruit_since limit 500`);
  let n = 0;
  for (const x of due.rows) {
    const done = await db.transaction(async (tx) => {
      await lockUsers(tx, [x.user_id]);
      const g = await tx.execute(sql`select 1 from guilds where id = ${x.guild_id}::uuid and disbanded_at is null for update`);
      if (g.rows.length === 0) return false;
      const still = await tx.execute(sql`
        select 1 from guild_members where user_id = ${x.user_id}::uuid and guild_id = ${x.guild_id}::uuid
          and recruit_since is not null and recruit_since <= ${cutoff}`);
      if (still.rows.length === 0) return false;
      const nick = await nicknameOf(tx, x.user_id);
      const r = await removeMember(tx, x.guild_id, x.user_id, "kicked", now, {
        reason: "recruit_term",
        line: `${nick}: ${BASE.RECRUIT_TERM_ENDED_LABEL}`,
      });
      return r.removed;
    });
    if (done) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------- officer cap (GS §4.2)

/**
 * GS §4.2 for guilds over their officer cap: before migration 038 a guild had no cap, and 038 starts every
 * base at L1 (3 officers). The officers past the cap step down to Member — the longest-standing ones (by join
 * time) keep the rank — each with a chat line, and their pending actions that no longer stand are void. Levels
 * never fall and promotions and hand-overs respect the cap, so only a guild from before the cap is ever over
 * it. Run by the guild-pending cron (the first run after the deploy reconciles them); each guild in its own
 * transaction under its lock. Returns how many stepped down.
 */
export async function officerCapSweep(db: Db, now: number, seasonIn?: SeasonInfo): Promise<number> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const over = await db.execute<{ guild_id: string; level: number | null; n: number }>(sql`
    select m.guild_id::text as guild_id, max(b.level) as level, count(*)::int as n from guild_members m
    join guilds g on g.id = m.guild_id and g.disbanded_at is null
    left join guild_bases b on b.guild_id = m.guild_id
    where m.role = 'officer' group by m.guild_id`);
  let n = 0;
  for (const x of over.rows) {
    if (Number(x.n) <= baseLevel(Number(x.level ?? 1)).officers) continue;
    n += await db.transaction(async (tx) => {
      if (!(await lockLiveGuild(tx, x.guild_id))) return 0;
      const extra = await tx.execute<{ user_id: string; nickname: string }>(sql`
        select m.user_id::text as user_id, u.nickname from guild_members m join users u on u.id = m.user_id
        where m.guild_id = ${x.guild_id}::uuid and m.role = 'officer'
        order by m.joined_at, m.user_id offset ${await officerCap(tx, x.guild_id)}`);
      for (const e of extra.rows) {
        await tx.execute(sql`update guild_members set role = 'member' where user_id = ${e.user_id}::uuid and guild_id = ${x.guild_id}::uuid`);
        await systemLine(tx, x.guild_id, `${e.nickname} is now Member (the base has no officer seat free)`, now);
      }
      if (extra.rows.length > 0) await voidStalePending(tx, x.guild_id, now, season);
      return extra.rows.length;
    });
  }
  return n;
}

// ---------------------------------------------------------------------------- account deletion (GS §5.2)

/**
 * GS §5.2: deleting an account during the season counts as leaving. The deletion runbook (docs/OPERATIONS.md,
 * POST /api/admin/players/<id>/guild-exit) runs this before the personal data goes: the member leaves as `left`
 * with the reason `account_deleted` (the span closes, so M-4 takes their points out of the score before the
 * roster lock; pending actions about or by them are void; a leader hands over), their invites and requests go,
 * no leave pause. A deletion is never refused: the last member's guild is disbanded (archived, its tag held by
 * M-7) even with season points. The chat line names nobody (the nickname is about to be anonymized).
 */
export async function exitForAccountDeletion(
  db: Db,
  userId: string,
  now: number,
  seasonIn?: SeasonInfo,
): Promise<{ guildId: string | null; disbanded: boolean }> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const self = userId.toLowerCase();
  return db.transaction(async (tx) => {
    await lockUsers(tx, [self]);
    await tx.execute(sql`delete from guild_invites where to_id = ${self}::uuid or from_id = ${self}::uuid`);
    await tx.execute(sql`delete from guild_requests where user_id = ${self}::uuid`);
    const m = await memberRow(tx, self);
    if (!m || !(await lockLiveGuild(tx, m.guildId))) return { guildId: null, disbanded: false };
    const r = await removeMember(tx, m.guildId, self, "left", now, {
      reason: "account_deleted",
      line: "A member left: the account was deleted",
      cooldown: false,
      season,
      force: true,
    });
    return { guildId: r.removed ? m.guildId : null, disbanded: r.disbanded };
  });
}

// ---------------------------------------------------------------------------- the caller's membership

export interface MemberRow {
  guildId: string;
  tag: string;
  name: string;
  role: GuildRole;
  joinedAt: number;
  recruitSince: number | null;
}

/** The user's live guild membership (`forUpdate` locks the guild row first: call inside a transaction). */
export async function memberRow(q: Q, userId: string): Promise<MemberRow | null> {
  const r = await q.execute<{ guild_id: string; tag: string; name: string; role: GuildRole; joined_at: Date | string; recruit_since: Date | string | null }>(sql`
    select m.guild_id::text as guild_id, g.tag, g.name, m.role, m.joined_at, m.recruit_since
    from guild_members m join guilds g on g.id = m.guild_id
    where m.user_id = ${userId}::uuid and g.disbanded_at is null`);
  const x = r.rows[0];
  return x
    ? { guildId: x.guild_id, tag: x.tag, name: x.name, role: x.role, joinedAt: ms(x.joined_at) ?? 0, recruitSince: ms(x.recruit_since) }
    : null;
}

/** Locks a live guild's row; false when it is gone or disbanded. */
export async function lockLiveGuild(tx: Tx, guildId: string): Promise<boolean> {
  const r = await tx.execute(sql`select 1 from guilds where id = ${guildId}::uuid and disbanded_at is null for update`);
  return r.rows.length > 0;
}
