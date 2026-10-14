/**
 * Guild membership over time (WP-12; docs/GUILD_SEASON_RULES.md §5, rules book @extract/shared guild-base.ts):
 * the one place where a player joins or leaves a guild, so every path — join, leave, kick, a recruit's term,
 * a disband, an account merge (lib/account/merge.ts) — writes the same history and keeps the same rules:
 * - guild_member_history: one span per membership (MembershipSpan — the contract of lib/guild/holders.ts,
 *   WP-11's scoreHolders, WP-13's integrity adapter, WP-16's prizes); `end` left | kicked | disbanded;
 * - seats (M-1, M-2): BASE.SEATS main seats + BASE.RECRUIT_SLOTS recruit seats for players below
 *   BASE.RECRUIT_BELOW_LEVEL; a freed main seat goes to the longest-waiting recruit; after
 *   BASE.RECRUIT_TERM_DAYS without one the recruit is out as kicked (cron guild-recruit-term);
 * - delayed actions (M-5, M-6, the top-10 delay after T−21): guild_pending_actions, any officer cancels,
 *   due ones run on the next guild read or the cron;
 * - tag holds (M-7): a disbanded guild with season points keeps its tag until Final + 90 days.
 * Callers hold the guild row lock (and the users' advisory locks) for every write here.
 */
import { sql } from "drizzle-orm";
import {
  BASE,
  GUILD,
  SEASON_RULES,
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
import { currentSeason, type SeasonInfo } from "../season/config";
import { seasonLeaderboard } from "../season/points";
import { lockUsers, ms, type Q } from "../social/common";
import { cooldownUntil, successorOf } from "./rules";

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

// ---------------------------------------------------------------------------- leaving and disbanding

export interface RemoveResult {
  removed: boolean;
  role: GuildRole | null;
  disbanded: boolean;
  successor: string | null;
}

/**
 * Inside the guild lock (and the user's lock): `userId` leaves `guildId` — `left` (own will, a merge, a
 * deleted account) or `kicked` (a kick, a recruit's term). The span closes, the 12 h pause starts, a delayed
 * action about them is void, a leader hands over to the successor (successorOf), the last one out disbands
 * the guild, a freed main seat goes to a recruit. `line` — the chat line (null = none).
 */
export async function removeMember(
  tx: Tx,
  guildId: string,
  userId: string,
  end: Exclude<MemberEnd, "disbanded">,
  now: number,
  opts: { reason?: string | null; line?: string | null; cooldown?: boolean } = {},
): Promise<RemoveResult> {
  const r = await tx.execute<{ role: GuildRole; joined_at: Date | string }>(sql`
    delete from guild_members where user_id = ${userId}::uuid and guild_id = ${guildId}::uuid returning role, joined_at`);
  const row = r.rows[0];
  if (!row) return { removed: false, role: null, disbanded: false, successor: null };
  await closeSpan(tx, userId, guildId, ms(row.joined_at) ?? now, now, end, opts.reason ?? null);
  if (opts.cooldown !== false) await setCooldown(tx, userId, now);
  await tx.execute(sql`
    update guild_pending_actions set status = 'void', closed_at = ${new Date(now)}
    where guild_id = ${guildId}::uuid and status = 'pending' and (target_id = ${userId}::uuid or (actor_id = ${userId}::uuid and kind = 'disband'))`);
  const rest = await tx.execute<{ user_id: string; role: GuildRole; joined_at: Date | string; nickname: string }>(sql`
    select m.user_id, m.role, m.joined_at, u.nickname from guild_members m join users u on u.id = m.user_id
    where m.guild_id = ${guildId}::uuid`);
  if (rest.rows.length === 0) {
    await disbandGuild(tx, guildId, now);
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
 * void, members, invites, requests and chat go; the row stays (disbanded_at) with its tag held
 * GUILD.TAG_HOLD_MS — and, for a guild with season points, until Final + 90 days (M-7, guild_tag_holds).
 * `season_points` keep the guild id: the board's archive shows `[TAG] (disbanded)`.
 */
export async function disbandGuild(tx: Tx, guildId: string, now: number, season: SeasonInfo = currentSeason()): Promise<void> {
  const members = await tx.execute<{ user_id: string; joined_at: Date | string }>(sql`
    select user_id, joined_at from guild_members where guild_id = ${guildId}::uuid`);
  for (const m of members.rows) await closeSpan(tx, String(m.user_id), guildId, ms(m.joined_at) ?? now, now, "disbanded");
  await tx.execute(sql`
    update guild_pending_actions set status = case when kind = 'disband' then 'done' else 'void' end, closed_at = ${new Date(now)}
    where guild_id = ${guildId}::uuid and status = 'pending'`);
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

// ---------------------------------------------------------------------------- the guild's season (M-4…M-6)

export interface GuildSeason {
  season: SeasonInfo;
  locks: SeasonLocks | null;
  /** From the roster lock (T−21) on. */
  rosterLocked: boolean;
  /** The guild's season points (the rows under season.pointsId with its id) and each member's. */
  points: number;
  pointsOf: Map<string, number>;
  /** On the board's top-10 places now (SEASON_RULES.TOP_PLACES). */
  top10: boolean;
}

/** Σ season points of a guild under the season's points id. */
export async function guildSeasonPoints(q: Q, guildId: string, season: SeasonInfo = currentSeason()): Promise<number> {
  const r = await q.execute<{ n: string | number | null }>(sql`
    select coalesce(sum(points), 0) as n from season_points where season_id = ${season.pointsId} and guild_id = ${guildId}::uuid`);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * What the guild's season says about leaving, kicking and disbanding: the points (per member — the big
 * kick, M-5; the leave label, M-4), the roster lock and the top-10 place. WP-11 keeps season_points and the
 * board; a guild ever placed in the top 10 (its daily snapshots) joins `top10` there.
 */
export async function guildSeason(
  q: Q,
  guildId: string,
  now: number,
  season: SeasonInfo = currentSeason(),
  opts: { board?: boolean } = {},
): Promise<GuildSeason> {
  const locks = seasonLocks(season);
  const rows = await q.execute<{ user_id: string; n: string | number }>(sql`
    select user_id::text as user_id, sum(points) as n from season_points
    where season_id = ${season.pointsId} and guild_id = ${guildId}::uuid group by user_id`);
  const pointsOf = new Map(rows.rows.map((x) => [x.user_id.toLowerCase(), Number(x.n)]));
  const points = [...pointsOf.values()].reduce((s, v) => s + v, 0);
  let top10 = false;
  // The preseason (no end, no prizes) has no top-10 consequences; `board: false` skips the board read
  // (a member's guild poll — only the leader's disband button needs it).
  if (points > 0 && locks && opts.board !== false) {
    const board = await seasonLeaderboard(q as Db, season, null, SEASON_RULES.TOP_PLACES);
    const tag = await q.execute<{ tag: string }>(sql`select tag from guilds where id = ${guildId}::uuid`);
    top10 = board.rows.some((x) => x.tag === tag.rows[0]?.tag && x.points > 0);
  }
  return { season, locks, rosterLocked: !!locks && now >= locks.rosterLockAt, points, pointsOf, top10 };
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

/**
 * Runs the due pending actions (of one guild, or all): each in its own transaction under the guild lock,
 * re-checked — a kick whose target already left, a transfer to someone no longer a member, a disband of a
 * guild that cannot disband any more (the roster lock came) are void. Returns how many ran.
 */
export async function runDuePending(db: Db, now: number, guildId: string | null = null, season: SeasonInfo = currentSeason()): Promise<number> {
  const due = await db.execute<{ id: number; guild_id: string }>(sql`
    select id, guild_id::text as guild_id from guild_pending_actions
    where status = 'pending' and run_at <= ${new Date(now)} ${guildId ? sql`and guild_id = ${guildId}::uuid` : sql``}
    order by run_at, id limit 200`);
  let ran = 0;
  for (const d of due.rows) {
    const ok = await db.transaction(async (tx) => {
      // Lock order as every guild action: the users first (advisory), then the guild row.
      const pre = await tx.execute<{ target_id: string | null }>(sql`
        select target_id::text as target_id from guild_pending_actions where id = ${d.id}`);
      if (pre.rows[0]?.target_id) await lockUsers(tx, [pre.rows[0].target_id]);
      const g = await tx.execute(sql`select 1 from guilds where id = ${d.guild_id}::uuid and disbanded_at is null for update`);
      const r = await tx.execute<{ kind: PendingKind; target_id: string | null; actor_id: string; status: string }>(sql`
        select kind, target_id::text as target_id, actor_id::text as actor_id, status from guild_pending_actions where id = ${d.id} for update`);
      const p = r.rows[0];
      if (!p || p.status !== "pending") return false;
      const close = (status: "done" | "void") =>
        tx.execute(sql`update guild_pending_actions set status = ${status}, closed_at = ${new Date(now)} where id = ${d.id}`);
      if (g.rows.length === 0) {
        await close("void");
        return false;
      }
      const target = p.target_id ? await tx.execute<{ role: GuildRole }>(sql`
        select role from guild_members where user_id = ${p.target_id}::uuid and guild_id = ${d.guild_id}::uuid`) : null;
      if (p.kind === "kick") {
        if (!p.target_id || !target?.rows[0]) {
          await close("void");
          return false;
        }
        const nick = await nicknameOf(tx, p.target_id);
        await close("done");
        await removeMember(tx, d.guild_id, p.target_id, "kicked", now, { line: `${nick} was kicked by ${await nicknameOf(tx, p.actor_id)}` });
        return true;
      }
      if (p.kind === "transfer") {
        const leader = await tx.execute<{ user_id: string }>(sql`
          select user_id::text as user_id from guild_members where guild_id = ${d.guild_id}::uuid and role = 'leader'`);
        if (!p.target_id || !target?.rows[0] || leader.rows[0]?.user_id !== p.actor_id) {
          await close("void");
          return false;
        }
        await tx.execute(sql`update guild_members set role = 'officer' where user_id = ${p.actor_id}::uuid and guild_id = ${d.guild_id}::uuid`);
        await tx.execute(sql`update guild_members set role = 'leader', recruit_since = null where user_id = ${p.target_id}::uuid and guild_id = ${d.guild_id}::uuid`);
        await close("done");
        await systemLine(tx, d.guild_id, `${await nicknameOf(tx, p.target_id)} is now the leader`, now);
        return true;
      }
      // disband: refused once the roster lock came (or the guild placed in the top 10) for a guild with season points (M-6).
      const gs = await guildSeason(tx, d.guild_id, now, season);
      if (disbandLocked(gs)) {
        await close("void");
        await systemLine(tx, d.guild_id, BASE.DISBAND_LOCKED_LABEL, now);
        return false;
      }
      await disbandGuild(tx, d.guild_id, now, season);
      return true;
    });
    if (ok) ran++;
  }
  return ran;
}

/**
 * M-6: a guild with season points cannot disband from the roster lock until Final, nor once it placed in
 * the top 10 (SEASON_RULES.TOP_PLACES; WP-11's daily board snapshots extend `top10` to "ever").
 */
export function disbandLocked(gs: GuildSeason): boolean {
  return gs.points > 0 && (gs.rosterLocked || gs.top10);
}

/** How long `kind` waits in this guild's season (BASE delays): 0 = at once. */
export function delayFor(kind: PendingKind, gs: GuildSeason, targetPoints = 0): number {
  return pendingDelayMs({
    kind,
    bigKick: kind === "kick" && gs.points > 0 && targetPoints / gs.points >= BASE.BIG_KICK_SHARE,
    top10Locked: gs.rosterLocked && gs.top10,
    seasonPoints: gs.points > 0,
  });
}

// ---------------------------------------------------------------------------- recruit term (cron guild-recruit-term)

/**
 * M-2: recruits who sat BASE.RECRUIT_TERM_DAYS without a main seat leave as kicked ("Recruit term ended";
 * their points and prize right stay, M-5). Each in its own transaction under the guild lock. Returns how many.
 */
export async function recruitTermSweep(db: Db, now: number): Promise<number> {
  const cutoff = new Date(now - BASE.RECRUIT_TERM_DAYS * 86_400_000);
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
