/**
 * Guilds, layer 1 (docs/GUILDS.md "Слой 1"): registered players only, up to GUILD.MAX_MEMBERS, one
 * guild per player (guild_members PK), roles leader / officer / member, join modes open / request /
 * invite, invites (GUILD.INVITE_TTL_MS), join requests (≤ GUILD.MAX_OPEN_REQUESTS open per player),
 * the 12 h pause after leaving or a kick, the tag of a disbanded guild held GUILD.TAG_HOLD_MS.
 * Founding costs GUILD.CREATE_USD_CENTS in SPOILS (create-pay.ts: a payment intent holds the name and
 * tag; grantGuildCreate founds the guild after the payment). Members carry the «verified» mark (this
 * season's pass, lib/season). Every change of a guild runs in one transaction holding the
 * guild row lock (and the actors' advisory locks), so the member cap and the one-leader rule hold
 * under concurrent requests. Chat lives in chat.ts.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  BASE,
  GUILD,
  PARTY,
  baseLevel,
  baseLevelLabel,
  lastMemberLabel,
  leaveGuildLabel,
  membersLabel,
  officersLabel,
  pendingActionLabel,
  recruitLabel,
  seatFor,
  seatsLabel,
  type GuildJoinMode,
  type GuildRole,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import type { GrantHandler } from "../spoils-pay/grants";
import { currentSeason } from "../season/config";
import { verifiedSql } from "../season/verified";
import { SEEKER_BADGE_SQL } from "../seeker/seeker";
import { findUserByNickname, inRaidSql, lockUsers, ms, touchPresence, type Q } from "../social/common";
import { comparePresence, presenceOf } from "../social/rules";
import { baseLevelOf, ensureBase } from "./base";
import { guildLook, guildLooks } from "./cosmetics";
import {
  addMember,
  cancelPending,
  delayFor,
  disbandGuild,
  disbandLocked,
  guildSeason,
  officerCap,
  officerCount,
  pendingOf,
  removeMember,
  runDuePending,
  schedulePending,
  seatCounts,
  seatForUser,
  systemLine,
  tagHeld,
  transferLeadership,
  voidStalePending,
} from "./members";
import {
  inviteDecision,
  inviteExpiresAt,
  isOfficer,
  joinDecision,
  kickDecision,
  rankChangeDecision,
  requestDecision,
} from "./rules";
import type {
  GuildDotDto,
  GuildDto,
  GuildErrCode,
  GuildInviteDto,
  GuildListItemDto,
  GuildMemberDto,
  GuildPendingCreateDto,
  GuildPublicDto,
  GuildRequestOutDto,
  GuildStateDto,
} from "./types";

export type GuildResult<T extends object = object> = ({ ok: true } & T) | { ok: false; code: GuildErrCode; until?: number };
// The chat's system lines live with the membership code (members.ts); chat.ts and older callers import them here.
export { systemLine, trimChat } from "./members";
const fail = (code: GuildErrCode, until?: number) => ({ ok: false, code, ...(until ? { until } : {}) }) as const;

export const GUILD_ACTIONS = [
  "create",
  "join",
  "request",
  "cancel-request",
  "accept-invite",
  "decline-invite",
  "invite",
  "uninvite",
  "accept-request",
  "decline-request",
  "leave",
  "kick",
  "promote",
  "demote",
  "transfer",
  "disband",
  "settings",
  // --- WP-12 (M-5, M-6, the top-10 delay): an officer cancels a delayed action.
  "kick-cancel",
  "transfer-cancel",
  "disband-cancel",
] as const;
export type GuildAction = (typeof GUILD_ACTIONS)[number];

export function isGuildAction(v: unknown): v is GuildAction {
  return typeof v === "string" && (GUILD_ACTIONS as readonly string[]).includes(v);
}

export interface Membership {
  guildId: string;
  tag: string;
  name: string;
  joinMode: GuildJoinMode;
  role: GuildRole;
  joinedAt: number;
}

/** The user's guild (live guilds only). */
export async function membershipOf(q: Q, userId: string): Promise<Membership | null> {
  const r = await q.execute<{ guild_id: string; tag: string; name: string; join_mode: GuildJoinMode; role: GuildRole; joined_at: Date | string }>(sql`
    select m.guild_id, g.tag, g.name, g.join_mode, m.role, m.joined_at
    from guild_members m join guilds g on g.id = m.guild_id
    where m.user_id = ${userId}::uuid and g.disbanded_at is null`);
  const x = r.rows[0];
  return x
    ? { guildId: String(x.guild_id), tag: x.tag, name: x.name, joinMode: x.join_mode, role: x.role, joinedAt: ms(x.joined_at) ?? 0 }
    : null;
}

/** The user's guild tag (raid entry, leaderboards), or null. */
export async function guildTagOf(q: Q, userId: string): Promise<string | null> {
  const r = await q.execute<{ tag: string }>(sql`
    select g.tag from guild_members m join guilds g on g.id = m.guild_id
    where m.user_id = ${userId}::uuid and g.disbanded_at is null`);
  return r.rows[0]?.tag ?? null;
}

/** The two users are in the same guild. */
export async function sameGuild(q: Q, a: string, b: string): Promise<boolean> {
  const r = await q.execute(sql`
    select 1 from guild_members x join guild_members y on y.guild_id = x.guild_id
    where x.user_id = ${a}::uuid and y.user_id = ${b}::uuid`);
  return r.rows.length > 0;
}

async function cooldownOf(q: Q, userId: string): Promise<number | null> {
  const r = await q.execute<{ until: Date | string }>(sql`select until from guild_cooldowns where user_id = ${userId}::uuid`);
  return ms(r.rows[0]?.until);
}

async function memberCount(q: Q, guildId: string): Promise<number> {
  const r = await q.execute<{ n: number }>(sql`select count(*)::int as n from guild_members where guild_id = ${guildId}::uuid`);
  return Number(r.rows[0]?.n ?? 0);
}

/** Locks a live guild's row; null when it is gone or disbanded. */
async function lockGuild(tx: Tx, guildId: string): Promise<{ joinMode: GuildJoinMode; tag: string; name: string } | null> {
  const r = await tx.execute<{ join_mode: GuildJoinMode; tag: string; name: string }>(sql`
    select join_mode, tag, name from guilds where id = ${guildId}::uuid and disbanded_at is null for update`);
  const x = r.rows[0];
  return x ? { joinMode: x.join_mode, tag: x.tag, name: x.name } : null;
}

async function guildByTag(q: Q, tag: string): Promise<{ id: string; tag: string; name: string; joinMode: GuildJoinMode } | null> {
  const r = await q.execute<{ id: string; tag: string; name: string; join_mode: GuildJoinMode }>(sql`
    select id, tag, name, join_mode from guilds where tag = ${tag.toUpperCase()} and disbanded_at is null`);
  const x = r.rows[0];
  return x ? { id: String(x.id), tag: x.tag, name: x.name, joinMode: x.join_mode } : null;
}

async function nicknameOf(q: Q, userId: string): Promise<string> {
  const r = await q.execute<{ nickname: string }>(sql`select nickname from users where id = ${userId}::uuid`);
  return r.rows[0]?.nickname ?? "";
}

// ---------------------------------------------------------------------------- reads

type MemberRow = {
  user_id: string;
  nickname: string;
  level: number;
  role: GuildRole;
  joined_at: Date | string;
  recruit_since: Date | string | null;
  seen_at: Date | string | null;
  in_raid: boolean;
  party_id: string | null;
  party_size: number | null;
  party_room: boolean | null;
  seeker: boolean;
  verified: boolean;
};

const ROLE_ORDER: Record<GuildRole, number> = { leader: 0, officer: 1, member: 2 };

/**
 * The caller's latest guild order that is not founded yet and still alive (being paid, or paid and
 * waiting for its grant): the Create box shows it instead of an empty form.
 */
async function pendingCreateOf(q: Q, me: string, now: number): Promise<GuildPendingCreateDto | null> {
  const r = await q.execute<{ name: string; tag: string; intent_id: string; status: "pending" | "paid"; expires_at: Date | string; grant_error: string | null }>(sql`
    select o.name, o.tag, o.intent_id, i.status, i.expires_at, i.grant_error
    from guild_create_orders o join spoils_intents i on i.id = o.intent_id
    where o.user_id = ${me}::uuid and o.guild_id is null
      and (i.status = 'paid' or (i.status = 'pending' and i.expires_at > ${new Date(now)}))
    order by o.created_at desc limit 1`);
  const x = r.rows[0];
  return x
    ? { name: x.name, tag: x.tag, intentId: String(x.intent_id), status: x.status, expiresAt: ms(x.expires_at) ?? 0, grantError: x.grant_error }
    : null;
}

/** GET /api/guild: the caller's guild (members with presence and party), invites to them, their requests. */
export async function getGuildState(db: Db, me: string, now: number): Promise<GuildStateDto> {
  const self = me.toLowerCase();
  const season = currentSeason();
  const seasonId = season.id;
  await touchPresence(db, self, now);
  let m = await membershipOf(db, self);
  // Delayed kicks, transfers and disbands that are due run on the next look at the guild (and the cron).
  if (m && (await runDuePending(db, now, m.guildId, season)) > 0) m = await membershipOf(db, self);
  let guild: GuildDto | null = null;
  if (m) {
    const myParty = await db.execute<{ party_id: string }>(sql`select party_id from party_members where user_id = ${self}::uuid`);
    const myPartyId = myParty.rows[0]?.party_id ? String(myParty.rows[0].party_id) : null;
    const rows = await db.execute<MemberRow>(sql`
      select u.id as user_id, u.nickname, u.level, gm.role, gm.joined_at, gm.recruit_since, p.seen_at, ${inRaidSql(sql`u.id`, now)} as in_raid,
        pm.party_id,
        (select count(*)::int from party_members x where x.party_id = pm.party_id) as party_size,
        ((select count(*) from party_members x where x.party_id = pm.party_id)
          + (select count(*) from party_invites i where i.party_id = pm.party_id and i.expires_at > ${new Date(now)})) < ${PARTY.MAX_SIZE} as party_room,
        ${SEEKER_BADGE_SQL} as seeker, ${verifiedSql(sql`u.id`, seasonId)} as verified
      from guild_members gm join users u on u.id = gm.user_id
      left join user_presence p on p.user_id = u.id
      left join party_members pm on pm.user_id = u.id
      where gm.guild_id = ${m.guildId}::uuid`);
    const members: GuildMemberDto[] = rows.rows.map((x) => {
      const id = String(x.user_id).toLowerCase();
      const pid = x.party_id ? String(x.party_id) : null;
      const party = pid && myPartyId && pid === myPartyId ? "mine" : pid && Number(x.party_size ?? 0) > 1 ? "other" : null;
      return {
        nickname: x.nickname,
        level: Number(x.level),
        role: x.role,
        presence: presenceOf(ms(x.seen_at), Boolean(x.in_raid), now),
        party,
        partyRoom: party === "other" && Boolean(x.party_room),
        you: id === self,
        joinedAt: ms(x.joined_at) ?? 0,
        seeker: Boolean(x.seeker),
        verified: Boolean(x.verified),
        recruit: x.recruit_since ? recruitLabel(ms(x.recruit_since) ?? now, now) : null,
      };
    });
    members.sort((a, b) => {
      const p = comparePresence(a, b);
      if (a.presence !== b.presence) return p;
      return ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || p;
    });
    const g = await db.execute<{ description: string; created_at: Date | string; unread: number | null }>(sql`
      select g.description, g.created_at,
        (select count(*)::int from guild_chat c join guild_members me on me.user_id = ${self}::uuid
          where c.guild_id = g.id and c.id > me.chat_seen_id and c.kind = 'msg' and c.user_id is distinct from me.user_id) as unread
      from guilds g where g.id = ${m.guildId}::uuid`);
    const officer = isOfficer(m.role);
    const invited = officer
      ? (
          await db.execute<{ nickname: string; level: number; expires_at: Date | string; verified: boolean }>(sql`
            select u.nickname, u.level, i.expires_at, ${verifiedSql(sql`u.id`, seasonId)} as verified from guild_invites i join users u on u.id = i.to_id
            where i.guild_id = ${m.guildId}::uuid and i.expires_at > ${new Date(now)} order by i.created_at desc`)
        ).rows.map((x) => ({ nickname: x.nickname, level: Number(x.level), expiresAt: ms(x.expires_at) ?? 0, verified: Boolean(x.verified) }))
      : [];
    const requests = officer
      ? (
          await db.execute<{ nickname: string; level: number; created_at: Date | string; verified: boolean }>(sql`
            select u.nickname, u.level, r.created_at, ${verifiedSql(sql`u.id`, seasonId)} as verified from guild_requests r join users u on u.id = r.user_id
            where r.guild_id = ${m.guildId}::uuid order by r.created_at`)
        ).rows.map((x) => ({ nickname: x.nickname, level: Number(x.level), at: ms(x.created_at) ?? 0, verified: Boolean(x.verified) }))
      : [];
    const seats = await seatCounts(db, m.guildId);
    const level = await baseLevelOf(db, m.guildId);
    // The top-10 place matters to the leader's disband button and to the last member's leave (M-6): the poll reads
    // only the guild's top-10 marks (the guild-pending cron records the board's top places every few minutes);
    // the disband and the leave themselves read the board now.
    const gs = await guildSeason(db, m.guildId, now, season, { board: "marks" });
    const myPoints = gs.pointsOf.get(self) ?? 0;
    const pending = await pendingOf(db, m.guildId);
    const officers = members.filter((x) => x.role === "officer").length;
    const lastBlock = members.length === 1 && gs.points > 0 ? (disbandLocked(gs) ? "disband_locked" : "last_member") : null;
    guild = {
      name: m.name,
      tag: m.tag,
      look: await guildLook(db, m.guildId),
      description: g.rows[0]?.description ?? "",
      joinMode: m.joinMode,
      createdAt: ms(g.rows[0]?.created_at) ?? 0,
      myRole: m.role,
      members,
      maxMembers: GUILD.MAX_MEMBERS,
      invited,
      requests,
      unread: Number(g.rows[0]?.unread ?? 0),
      seats: { ...seats, label: seatsLabel(seats.main, seats.recruits) },
      baseLevel: level,
      baseLabel: baseLevelLabel(level),
      officersLabel: officersLabel(officers, level),
      officerRoom: officers < baseLevel(level).officers,
      pending: pending.map((p) => ({
        kind: p.kind,
        nickname: p.targetNick,
        by: p.actorNick,
        runAt: p.runAt,
        label: pendingActionLabel(p.kind, p.targetNick ?? ""),
      })),
      season: {
        myPoints,
        hasPoints: gs.points > 0,
        rosterLocked: gs.rosterLocked,
        // M-4: before the lock the leaver's points leave the score (the board counts score holders,
        // lib/season/points.ts totalsCte); after it they stay, and the prize share goes.
        leaveLabel: leaveGuildLabel({ tag: m.tag, points: myPoints, rosterLocked: gs.rosterLocked }),
        disbandLocked: disbandLocked(gs),
        leaveBlocked: lastBlock ? lastMemberLabel(lastBlock === "disband_locked") : null,
      },
    };
  }

  const inv = await db.execute<{ tag: string; name: string; from_nick: string; members: number; expires_at: Date | string }>(sql`
    select g.tag, g.name, u.nickname as from_nick, i.expires_at,
      (select count(*)::int from guild_members x where x.guild_id = g.id) as members
    from guild_invites i join guilds g on g.id = i.guild_id join users u on u.id = i.from_id
    where i.to_id = ${self}::uuid and i.expires_at > ${new Date(now)} and g.disbanded_at is null
    order by i.created_at desc`);
  const invites: GuildInviteDto[] = inv.rows.map((x) => ({
    tag: x.tag,
    name: x.name,
    from: x.from_nick,
    members: Number(x.members),
    expiresAt: ms(x.expires_at) ?? 0,
  }));
  const req = await db.execute<{ tag: string; name: string; created_at: Date | string }>(sql`
    select g.tag, g.name, r.created_at from guild_requests r join guilds g on g.id = r.guild_id
    where r.user_id = ${self}::uuid and g.disbanded_at is null order by r.created_at desc`);
  const requests: GuildRequestOutDto[] = req.rows.map((x) => ({ tag: x.tag, name: x.name, at: ms(x.created_at) ?? 0 }));
  const cd = await cooldownOf(db, self);
  const order = await pendingCreateOf(db, self, now);
  return {
    serverTime: now,
    guild,
    invites,
    requests,
    cooldownUntil: cd !== null && cd > now ? cd : null,
    pendingCreate: order,
    verified: (await db.execute(sql`select 1 from season_passes where season_id = ${seasonId} and user_id = ${self}::uuid`)).rows.length > 0,
    limits: {
      maxMembers: GUILD.MAX_MEMBERS,
      maxRequests: GUILD.MAX_OPEN_REQUESTS,
      createUsdCents: GUILD.CREATE_USD_CENTS,
      nameMax: GUILD.NAME_MAX,
      tagMax: GUILD.TAG_MAX,
      descriptionMax: GUILD.DESCRIPTION_MAX,
    },
  };
}

/** The menu's guild dot (carried by GET /api/party): requests for officers, unread chat, invites. */
export async function guildDot(q: Q, me: string, now: number): Promise<GuildDotDto> {
  const r = await q.execute<{ tag: string | null; role: GuildRole | null; requests: number; unread: number; invites: number }>(sql`
    select g.tag, m.role,
      (select count(*)::int from guild_requests r where r.guild_id = m.guild_id) as requests,
      (select count(*)::int from guild_chat c where c.guild_id = m.guild_id and c.id > m.chat_seen_id and c.kind = 'msg'
         and c.user_id is distinct from m.user_id) as unread,
      (select count(*)::int from guild_invites i join guilds ig on ig.id = i.guild_id
         where i.to_id = ${me}::uuid and i.expires_at > ${new Date(now)} and ig.disbanded_at is null) as invites
    from (select ${me}::uuid as uid) x
    left join guild_members m on m.user_id = x.uid
    left join guilds g on g.id = m.guild_id and g.disbanded_at is null`);
  const x = r.rows[0];
  const inGuild = Boolean(x?.tag);
  return {
    tag: x?.tag ?? null,
    requests: inGuild && isOfficer(x?.role) ? Number(x?.requests ?? 0) : 0,
    unread: inGuild ? Number(x?.unread ?? 0) : 0,
    invites: inGuild ? 0 : Number(x?.invites ?? 0),
  };
}

/**
 * Search by tag or name (case-insensitive), joinable guilds first; empty query = the biggest open / request
 * guilds. `forLevel` (WP-12, GS M-2: the Join list of a caller): guilds with a seat for that level — a free
 * main seat or, below BASE.RECRUIT_BELOW_LEVEL, a free recruit seat — come before full ones. `recruitFirst`
 * (the caller made their first extraction, M-2 "after the first extraction the list shows guilds with free
 * recruit seats first"): below that level, guilds where they would take a recruit seat (main seats full)
 * come before guilds with a main seat — the recruit seats exist to bring newcomers into full guilds.
 */
export async function searchGuilds(
  db: Db,
  query: string,
  limit = 20,
  forLevel: number | null = null,
  opts: { recruitFirst?: boolean } = {},
): Promise<GuildListItemDto[]> {
  const q = query.trim().slice(0, 24);
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const seasonId = currentSeason().id;
  const young = forLevel !== null && forLevel < BASE.RECRUIT_BELOW_LEVEL;
  const mainFree = sql`(select count(*) from guild_members m where m.guild_id = g.id and m.recruit_since is null) < ${BASE.SEATS}`;
  const recruitFree = sql`(select count(*) from guild_members m where m.guild_id = g.id and m.recruit_since is not null) < ${BASE.RECRUIT_SLOTS}`;
  const r = await db.execute<{ id: string; tag: string; name: string; description: string; join_mode: GuildJoinMode; members: number; recruits: number; verified: number }>(sql`
    select g.id::text as id, g.tag, g.name, g.description, g.join_mode,
      (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
      (select count(*)::int from guild_members m where m.guild_id = g.id and m.recruit_since is not null) as recruits,
      (select count(*)::int from guild_members m where m.guild_id = g.id and ${verifiedSql(sql`m.user_id`, seasonId)}) as verified
    from guilds g
    where g.disbanded_at is null
      ${q ? sql`and (g.tag = ${q.toUpperCase()} or g.name ilike ${like} or g.tag ilike ${like})` : sql`and g.join_mode <> 'invite'`}
    order by (g.tag = ${q.toUpperCase()}) desc, (g.join_mode = 'invite') asc,
      ${forLevel === null ? sql`` : sql`(${mainFree} or (${young} and ${recruitFree})) desc,`}
      ${young && opts.recruitFirst ? sql`(not ${mainFree} and ${recruitFree}) desc,` : sql``}
      members desc, g.created_at asc
    limit ${limit}`);
  const looks = await guildLooks(db, r.rows.map((x) => x.id));
  return r.rows.map((x) => {
    const recruits = Number(x.recruits);
    const main = Number(x.members) - recruits;
    const seat = forLevel === null ? null : seatFor({ main, recruits, level: forLevel });
    return {
      tag: x.tag,
      name: x.name,
      description: x.description,
      joinMode: x.join_mode,
      members: Number(x.members),
      maxMembers: GUILD.MAX_MEMBERS,
      verified: Number(x.verified),
      membersLabel: membersLabel(main, Number(x.verified)),
      look: looks.get(x.id.toLowerCase())!,
      ...(forLevel === null ? {} : { seat: seat !== null, asRecruit: seat === "recruit" }),
    };
  });
}

/**
 * GET /api/guild/search for `userId` (M-2): searchGuilds with their level, recruit seats first once they made
 * their first extraction.
 */
export async function joinListFor(db: Db, userId: string, query: string, limit = 20): Promise<GuildListItemDto[]> {
  const me = await db.execute<{ level: number; extracted: boolean }>(sql`
    select level, exists (select 1 from raid_exits x where x.user_id = u.id and x.exit = 'extract') as extracted
    from users u where u.id = ${userId}::uuid`);
  return searchGuilds(db, query, limit, Number(me.rows[0]?.level ?? 1), { recruitFirst: Boolean(me.rows[0]?.extracted) });
}

/** The public guild page (/g/<TAG>, GET /api/guild/by-tag/<TAG>): null when no live guild has the tag. */
export async function publicGuild(q: Q, tag: string): Promise<GuildPublicDto | null> {
  const seasonId = currentSeason().id;
  const r = await q.execute<{
    id: string;
    tag: string;
    name: string;
    description: string;
    join_mode: GuildJoinMode;
    created_at: Date | string;
    members: number;
    recruits: number;
    leader: string | null;
    level: number | null;
  }>(sql`
    select g.id, g.tag, g.name, g.description, g.join_mode, g.created_at,
      (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
      (select count(*)::int from guild_members m where m.guild_id = g.id and m.recruit_since is not null) as recruits,
      (select u.nickname from guild_members m join users u on u.id = m.user_id where m.guild_id = g.id and m.role = 'leader') as leader,
      (select b.level from guild_bases b where b.guild_id = g.id) as level
    from guilds g where g.tag = ${tag.toUpperCase()} and g.disbanded_at is null`);
  const x = r.rows[0];
  if (!x) return null;
  // GS §4.1: the base is the guild's status on its page; M-1/M-2: main and recruit seats.
  const level = baseLevel(Number(x.level ?? 1)).level;
  const recruits = Number(x.recruits);
  const main = Number(x.members) - recruits;
  const roster = await q.execute<{ nickname: string; level: number; role: GuildRole; verified: boolean; recruit: boolean }>(sql`
    select u.nickname, u.level, m.role, ${verifiedSql(sql`u.id`, seasonId)} as verified, m.recruit_since is not null as recruit
    from guild_members m join users u on u.id = m.user_id where m.guild_id = ${x.id}::uuid
    order by (m.role = 'leader') desc, (m.role = 'officer') desc, (m.recruit_since is not null) asc, m.joined_at, u.nickname`);
  const roll = roster.rows.map((m) => ({ nickname: m.nickname, level: Number(m.level), role: m.role, verified: Boolean(m.verified), recruit: Boolean(m.recruit) }));
  const verified = roll.filter((m) => m.verified).length;
  return {
    roster: roll,
    verified,
    membersLabel: membersLabel(main, verified),
    look: await guildLook(q, String(x.id)),
    tag: x.tag,
    name: x.name,
    description: x.description,
    joinMode: x.join_mode,
    members: Number(x.members),
    maxMembers: GUILD.MAX_MEMBERS,
    createdAt: ms(x.created_at) ?? 0,
    leader: x.leader ?? "",
    baseLevel: level,
    baseLabel: baseLevelLabel(level),
    seats: {
      main,
      recruits,
      label: seatsLabel(main, recruits),
      full: main >= BASE.SEATS && recruits >= BASE.RECRUIT_SLOTS,
      recruitOnly: main >= BASE.SEATS && recruits < BASE.RECRUIT_SLOTS,
    },
  };
}

// ---------------------------------------------------------------------------- POST /api/guild/<action>

export interface GuildActionInput {
  name?: string;
  tag?: string;
  nickname?: string;
  joinMode?: GuildJoinMode;
  description?: string;
  /** disband of a guild with season points: the guild's tag typed to confirm (M-6). */
  confirmTag?: string;
}

/** `runAt`: the action waits for an officer's veto until then (M-5, M-6, top-10 after T−21). */
/**
 * `runAt`: the action is delayed (M-5, M-6, the top-10 delay) and runs then unless an officer cancels; `why` —
 * the rule that delayed a kick or a hand-over (the route's answer names it with its rule-book label).
 */
export type GuildActionResult = GuildResult<{ tag?: string; nickname?: string; name?: string; runAt?: number; why?: "big_kick" | "top10" }>;

/** One guild action of `me` (inputs already parsed by the route). */
export async function guildAction(db: Db, me: string, action: GuildAction, input: GuildActionInput, now: number): Promise<GuildActionResult> {
  const self = me.toLowerCase();
  switch (action) {
    case "create":
      // Founding is paid in SPOILS: POST /api/guild/create → create-pay.ts startGuildCreate.
      return fail("bad_body");
    case "join":
    case "request":
    case "cancel-request":
    case "accept-invite":
    case "decline-invite":
      return byTag(db, self, action, input.tag ?? "", now);
    case "invite":
    case "uninvite":
    case "accept-request":
    case "decline-request":
    case "kick":
    case "promote":
    case "demote":
    case "transfer":
    case "kick-cancel":
    case "transfer-cancel":
      return onMember(db, self, action, input.nickname ?? "", now);
    case "leave":
      return leave(db, self, now);
    case "disband":
      return disband(db, self, input.confirmTag ?? null, now);
    case "disband-cancel":
      return disbandCancel(db, self, now);
    case "settings":
      return settings(db, self, input, now);
  }
}

/**
 * The founding itself, run by the grant of a paid `guild_create` intent (create-pay.ts holds the name and
 * tag for the intent's lifetime; grants.ts → grantGuildCreate). Throws when it cannot happen (the payer
 * joined another guild meanwhile, or the name / tag was taken despite the hold): the intent then stays
 * `paid` with the error, and a retry (GET /api/guild, retryGrants) founds it once that is fixed.
 * The 12 h leave pause is not checked here: it was checked when the order was placed.
 * WP-12: the guild gets its L1 base, the founder's history span opens, and a tag held by M-7 (a disbanded
 * guild with season points, a prize winner) stays taken.
 */
export async function foundGuild(tx: Tx, me: string, name: string, tag: string, now: number): Promise<{ id: string }> {
  await lockUsers(tx, [me]);
  if ((await membershipOf(tx, me)) !== null) throw new Error("in_guild");
  // The tag of a disbanded guild is held GUILD.TAG_HOLD_MS (and by guild_tag_holds, M-7); after that its row lets go of it.
  if (!(await tagHeld(tx, tag, now))) {
    await tx.execute(sql`
      delete from guilds where tag = ${tag} and disbanded_at is not null and disbanded_at <= ${new Date(now - GUILD.TAG_HOLD_MS)}`);
  }
  const taken = await tx.execute<{ tag_taken: boolean; name_taken: boolean }>(sql`
    select exists (select 1 from guilds where tag = ${tag}) or exists (
             select 1 from guild_tag_holds where tag = ${tag} and (until is null or until > ${new Date(now)})) as tag_taken,
           exists (select 1 from guilds where lower(name) = lower(${name}) and disbanded_at is null) as name_taken`);
  if (taken.rows[0]?.tag_taken) throw new Error("tag_taken");
  if (taken.rows[0]?.name_taken) throw new Error("name_taken");
  const id = randomUUID();
  await tx.execute(sql`
    insert into guilds (id, name, tag, description, join_mode, created_by, created_at)
    values (${id}::uuid, ${name}, ${tag}, '', 'request', ${me}::uuid, ${new Date(now)})`);
  await ensureBase(tx, id);
  const nick = await nicknameOf(tx, me);
  await addMember(tx, id, me, "leader", nick, now);
  await systemLine(tx, id, `${nick} founded [${tag}] ${name}`, now);
  return { id };
}

/**
 * Grant of reason `guild_create` (lib/spoils-pay/grants.ts): founds the guild of the paid order, once
 * (the order row is locked and remembers the guild).
 */
export const grantGuildCreate: GrantHandler = async (tx, it) => {
  const r = await tx.execute<{ user_id: string; name: string; tag: string; guild_id: string | null; created_at: Date | string }>(sql`
    select user_id, name, tag, guild_id, created_at from guild_create_orders where intent_id = ${it.id}::uuid for update`);
  const o = r.rows[0];
  if (!o) throw new Error("no_order");
  if (o.guild_id) return { tag: o.tag, name: o.name };
  // Founded now (never before the order was placed, whatever the clocks say).
  const at = Math.max(Date.now(), new Date(o.created_at).getTime());
  const g = await foundGuild(tx, String(o.user_id).toLowerCase(), o.name, o.tag, at);
  await tx.execute(sql`update guild_create_orders set guild_id = ${g.id}::uuid where intent_id = ${it.id}::uuid`);
  return { tag: o.tag, name: o.name };
};

async function byTag(
  db: Db,
  me: string,
  action: "join" | "request" | "cancel-request" | "accept-invite" | "decline-invite",
  tag: string,
  now: number,
): Promise<GuildActionResult> {
  const g = await guildByTag(db, tag);
  if (!g) return action === "accept-invite" || action === "decline-invite" ? fail("no_invite") : fail("not_found");
  return db.transaction(async (tx) => {
    await lockUsers(tx, [me]);
    const locked = await lockGuild(tx, g.id);
    if (!locked) return fail("not_found");
    if (action === "cancel-request") {
      const r = await tx.execute(sql`delete from guild_requests where guild_id = ${g.id}::uuid and user_id = ${me}::uuid returning user_id`);
      return r.rows.length ? ({ ok: true, tag: g.tag, name: g.name } as const) : fail("no_request");
    }
    if (action === "decline-invite") {
      const r = await tx.execute(sql`delete from guild_invites where guild_id = ${g.id}::uuid and to_id = ${me}::uuid returning to_id`);
      return r.rows.length ? ({ ok: true, tag: g.tag, name: g.name } as const) : fail("no_invite");
    }
    const inGuild = (await membershipOf(tx, me)) !== null;
    const cd = await cooldownOf(tx, me);
    const members = await memberCount(tx, g.id);
    // M-1/M-2: a main seat, or a recruit seat for a player below level 10.
    const seat = await seatForUser(tx, g.id, me);
    if (action === "request") {
      const open = await tx.execute<{ n: number; mine: boolean }>(sql`
        select count(*)::int as n, bool_or(guild_id = ${g.id}::uuid) as mine from guild_requests r
        where r.user_id = ${me}::uuid and exists (select 1 from guilds x where x.id = r.guild_id and x.disbanded_at is null)`);
      const err = requestDecision({
        mode: locked.joinMode,
        inGuild,
        cooldownUntil: cd,
        now,
        openRequests: Number(open.rows[0]?.n ?? 0),
        already: Boolean(open.rows[0]?.mine),
        members,
        full: seat === null,
      });
      if (err) return fail(err, err === "cooldown" ? (cd ?? undefined) : undefined);
      await tx.execute(sql`
        insert into guild_requests (guild_id, user_id, created_at) values (${g.id}::uuid, ${me}::uuid, ${new Date(now)})
        on conflict do nothing`);
      return { ok: true, tag: g.tag, name: g.name } as const;
    }
    if (action === "join" && locked.joinMode !== "open") return fail(locked.joinMode === "invite" ? "invite_only" : "request_only");
    if (action === "accept-invite") {
      const inv = await tx.execute<{ expires_at: Date | string }>(sql`
        select expires_at from guild_invites where guild_id = ${g.id}::uuid and to_id = ${me}::uuid`);
      const exp = ms(inv.rows[0]?.expires_at);
      if (exp === null) return fail("no_invite");
      if (now >= exp) {
        await tx.execute(sql`delete from guild_invites where guild_id = ${g.id}::uuid and to_id = ${me}::uuid`);
        return fail("invite_expired");
      }
    }
    const err = joinDecision({ inGuild, cooldownUntil: cd, now, members, full: seat === null });
    if (err) return fail(err, err === "cooldown" ? (cd ?? undefined) : undefined);
    if (!(await addMember(tx, g.id, me, "member", await nicknameOf(tx, me), now, seat ?? "main"))) return fail("in_guild");
    return { ok: true, tag: g.tag, name: g.name } as const;
  });
}

async function onMember(
  db: Db,
  me: string,
  action:
    | "invite"
    | "uninvite"
    | "accept-request"
    | "decline-request"
    | "kick"
    | "promote"
    | "demote"
    | "transfer"
    | "kick-cancel"
    | "transfer-cancel",
  nickname: string,
  now: number,
): Promise<GuildActionResult> {
  const m = await membershipOf(db, me);
  if (!m) return fail("no_guild");
  const target = await findUserByNickname(db, nickname);
  if (!target) return fail("not_found");
  const them = target.id.toLowerCase();
  if (them === me) return fail("self");
  return db.transaction(async (tx) => {
    await lockUsers(tx, [me, them]);
    if (!(await lockGuild(tx, m.guildId))) return fail("no_guild");
    const mine = await membershipOf(tx, me);
    if (!mine || mine.guildId !== m.guildId) return fail("no_guild");
    const theirs = await membershipOf(tx, them);
    const theirsHere = theirs && theirs.guildId === m.guildId ? theirs : null;
    const done = { ok: true, tag: m.tag, nickname: target.nickname } as const;
    switch (action) {
      case "invite": {
        const live = await tx.execute(sql`
          select 1 from guild_invites where guild_id = ${m.guildId}::uuid and to_id = ${them}::uuid and expires_at > ${new Date(now)}`);
        const err = inviteDecision({
          actor: mine.role,
          self: false,
          targetInGuild: theirsHere ? "mine" : theirs ? "other" : null,
          alreadyInvited: live.rows.length > 0,
          members: await memberCount(tx, m.guildId),
          full: (await seatForUser(tx, m.guildId, them)) === null,
        });
        if (err) return fail(err);
        await tx.execute(sql`delete from guild_invites where guild_id = ${m.guildId}::uuid and expires_at <= ${new Date(now)}`);
        await tx.execute(sql`
          insert into guild_invites (guild_id, to_id, from_id, created_at, expires_at)
          values (${m.guildId}::uuid, ${them}::uuid, ${me}::uuid, ${new Date(now)}, ${new Date(inviteExpiresAt(now))})
          on conflict (guild_id, to_id) do update set from_id = excluded.from_id, created_at = excluded.created_at, expires_at = excluded.expires_at`);
        return done;
      }
      case "uninvite": {
        if (!isOfficer(mine.role)) return fail("not_officer");
        const r = await tx.execute(sql`delete from guild_invites where guild_id = ${m.guildId}::uuid and to_id = ${them}::uuid returning to_id`);
        return r.rows.length ? done : fail("no_invite");
      }
      case "decline-request": {
        if (!isOfficer(mine.role)) return fail("not_officer");
        const r = await tx.execute(sql`delete from guild_requests where guild_id = ${m.guildId}::uuid and user_id = ${them}::uuid returning user_id`);
        return r.rows.length ? done : fail("no_request");
      }
      case "accept-request": {
        if (!isOfficer(mine.role)) return fail("not_officer");
        const r = await tx.execute(sql`select 1 from guild_requests where guild_id = ${m.guildId}::uuid and user_id = ${them}::uuid`);
        if (r.rows.length === 0) return fail("no_request");
        if (theirs) {
          await tx.execute(sql`delete from guild_requests where guild_id = ${m.guildId}::uuid and user_id = ${them}::uuid`);
          return fail(theirsHere ? "already_member" : "target_in_guild");
        }
        const cd = await cooldownOf(tx, them);
        const seat = await seatForUser(tx, m.guildId, them);
        const err = joinDecision({ inGuild: false, cooldownUntil: cd, now, members: await memberCount(tx, m.guildId), full: seat === null });
        if (err) return fail(err === "cooldown" ? "cooldown" : err, err === "cooldown" ? (cd ?? undefined) : undefined);
        if (!(await addMember(tx, m.guildId, them, "member", target.nickname, now, seat ?? "main"))) return fail("target_in_guild");
        return done;
      }
      case "kick": {
        if (!theirsHere) return fail("not_member");
        const err = kickDecision(mine.role, theirsHere.role, false);
        if (err) return fail(err);
        // M-5: a member with ≥ 2 % of the guild's season points — the leader only, 24 h late, any officer
        // cancels; after T−21 a top-10 guild's kick waits 24 h too.
        const gs = await guildSeason(tx, m.guildId, now);
        const delay = delayFor("kick", gs, gs.pointsOf.get(them) ?? 0);
        const big = gs.points > 0 && (gs.pointsOf.get(them) ?? 0) / gs.points >= BASE.BIG_KICK_SHARE;
        if (big && mine.role !== "leader") return fail("not_leader");
        if (delay > 0) {
          const runAt = await schedulePending(tx, { guildId: m.guildId, kind: "kick", targetId: them, actorId: me, now, delayMs: delay });
          await systemLine(tx, m.guildId, `Kick of ${target.nickname} pending`, now);
          return { ...done, runAt, why: big ? "big_kick" : "top10" } as const;
        }
        await removeMember(tx, m.guildId, them, "kicked", now, { line: `${target.nickname} was removed from the guild` });
        return done;
      }
      case "promote":
      case "demote": {
        if (!theirsHere) return fail("not_member");
        const err = rankChangeDecision(mine.role, theirsHere.role, false, action);
        if (err) return fail(err);
        // A recruit (M-2) has no main seat: no officer rank until one frees.
        if (action === "promote" && (await isRecruit(tx, them, m.guildId))) return fail("rank");
        // The base level caps the officers (GS §4.2, BASE.LEVELS officers).
        if (action === "promote" && (await officerCount(tx, m.guildId)) >= (await officerCap(tx, m.guildId))) return fail("officer_cap");
        const role: GuildRole = action === "promote" ? "officer" : "member";
        await tx.execute(sql`update guild_members set role = ${role} where user_id = ${them}::uuid and guild_id = ${m.guildId}::uuid`);
        await systemLine(tx, m.guildId, action === "promote" ? `${target.nickname} is now Officer` : `${target.nickname} is now Member`, now);
        // A demoted officer's pending kicks no longer stand (GS §5.9: re-checked after every role change).
        if (action === "demote") await voidStalePending(tx, m.guildId, now);
        return done;
      }
      case "transfer": {
        if (!theirsHere) return fail("not_member");
        if (mine.role !== "leader") return fail("not_leader");
        if (await isRecruit(tx, them, m.guildId)) return fail("rank");
        const gs = await guildSeason(tx, m.guildId, now);
        const delay = delayFor("transfer", gs);
        if (delay > 0) {
          const runAt = await schedulePending(tx, { guildId: m.guildId, kind: "transfer", targetId: them, actorId: me, now, delayMs: delay });
          await systemLine(tx, m.guildId, `Leadership to ${target.nickname} pending`, now);
          return { ...done, runAt, why: "top10" } as const;
        }
        // The old leader steps down to officer — or to member when the base level's officer seats are full.
        await transferLeadership(tx, m.guildId, me, them, now);
        return done;
      }
      case "kick-cancel":
      case "transfer-cancel": {
        if (!isOfficer(mine.role)) return fail("not_officer");
        const kind = action === "kick-cancel" ? "kick" : "transfer";
        if (!(await cancelPending(tx, m.guildId, kind, them, me, now))) return fail("no_pending");
        const by = await nicknameOf(tx, me);
        await systemLine(tx, m.guildId, kind === "kick" ? `${by} cancelled the kick of ${target.nickname}` : `${by} cancelled the leadership change`, now);
        return done;
      }
    }
  });
}

async function isRecruit(q: Q, userId: string, guildId: string): Promise<boolean> {
  const r = await q.execute(sql`
    select 1 from guild_members where user_id = ${userId}::uuid and guild_id = ${guildId}::uuid and recruit_since is not null`);
  return r.rows.length > 0;
}

async function leave(db: Db, me: string, now: number): Promise<GuildActionResult> {
  const m = await membershipOf(db, me);
  if (!m) return fail("no_guild");
  return db.transaction(async (tx) => {
    await lockUsers(tx, [me]);
    if (!(await lockGuild(tx, m.guildId))) return fail("no_guild");
    const nick = await nicknameOf(tx, me);
    // M-4: before the roster lock the leaver's points leave the guild's score (holders.ts reads the span).
    // M-6: the last member of a guild with season points disbands it instead (or cannot, once locked).
    const r = await removeMember(tx, m.guildId, me, "left", now, { line: `${nick} left` });
    if (r.blocked) return fail(r.blocked);
    if (!r.removed) return fail("no_guild");
    return { ok: true, tag: m.tag, name: m.name, ...(r.successor ? { nickname: r.successor } : {}) } as const;
  });
}

/**
 * M-6: the leader disbands. A guild without season points goes at once (as before); one with season points
 * needs the tag typed, waits BASE.DISBAND_DELAY_MS (any officer cancels) and is refused from the roster
 * lock — and once it placed in the top 10 — until the season is final.
 */
async function disband(db: Db, me: string, confirmTag: string | null, now: number): Promise<GuildActionResult> {
  const m = await membershipOf(db, me);
  if (!m) return fail("no_guild");
  if (m.role !== "leader") return fail("not_leader");
  return db.transaction(async (tx) => {
    if (!(await lockGuild(tx, m.guildId))) return fail("no_guild");
    const r = await tx.execute<{ role: GuildRole }>(sql`select role from guild_members where user_id = ${me}::uuid and guild_id = ${m.guildId}::uuid`);
    if (r.rows[0]?.role !== "leader") return fail("not_leader");
    const gs = await guildSeason(tx, m.guildId, now);
    if (disbandLocked(gs)) return fail("disband_locked");
    const delay = delayFor("disband", gs);
    if (delay > 0) {
      if ((confirmTag ?? "").trim().replace(/^\[|\]$/g, "").toUpperCase() !== m.tag) return fail("confirm_tag");
      const runAt = await schedulePending(tx, { guildId: m.guildId, kind: "disband", targetId: null, actorId: me, now, delayMs: delay });
      await systemLine(tx, m.guildId, "Disband pending", now);
      return { ok: true, tag: m.tag, name: m.name, runAt } as const;
    }
    await disbandGuild(tx, m.guildId, now);
    return { ok: true, tag: m.tag, name: m.name } as const;
  });
}

async function disbandCancel(db: Db, me: string, now: number): Promise<GuildActionResult> {
  const m = await membershipOf(db, me);
  if (!m) return fail("no_guild");
  if (!isOfficer(m.role)) return fail("not_officer");
  return db.transaction(async (tx) => {
    if (!(await lockGuild(tx, m.guildId))) return fail("no_guild");
    if (!(await cancelPending(tx, m.guildId, "disband", null, me, now))) return fail("no_pending");
    await systemLine(tx, m.guildId, `${await nicknameOf(tx, me)} cancelled the disband`, now);
    return { ok: true, tag: m.tag, name: m.name } as const;
  });
}

async function settings(db: Db, me: string, input: GuildActionInput, now: number): Promise<GuildActionResult> {
  const m = await membershipOf(db, me);
  if (!m) return fail("no_guild");
  if (m.role !== "leader") return fail("not_leader");
  return db.transaction(async (tx) => {
    if (!(await lockGuild(tx, m.guildId))) return fail("no_guild");
    if (input.joinMode !== undefined) {
      await tx.execute(sql`update guilds set join_mode = ${input.joinMode} where id = ${m.guildId}::uuid`);
      // Open: every waiting request could just join now; keep them for the officers to accept.
      if (input.joinMode !== m.joinMode) {
        const label = input.joinMode === "open" ? "open to everyone" : input.joinMode === "request" ? "open to requests" : "invite only";
        await systemLine(tx, m.guildId, `The guild is now ${label}`, now);
      }
    }
    if (input.description !== undefined) {
      await tx.execute(sql`update guilds set description = ${input.description} where id = ${m.guildId}::uuid`);
    }
    return { ok: true, tag: m.tag, name: m.name } as const;
  });
}

// ---------------------------------------------------------------------------- world join

/**
 * Guildmates of `userId` with an active entry on each of these shards (match ids), for the soft
 * shard preference of a solo join (pickWorldShard). Empty when the user has no guild.
 */
export async function guildmatesOnShards(q: Q, userId: string, matchIds: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (matchIds.length === 0) return out;
  const r = await q.execute<{ match_id: string; n: number }>(sql`
    select e.match_id, count(distinct e.user_id)::int as n
    from guild_members me join guild_members gm on gm.guild_id = me.guild_id and gm.user_id <> me.user_id
    join raid_entries e on e.user_id = gm.user_id and e.status = 'active'
    where me.user_id = ${userId}::uuid and e.match_id in (${sql.join(matchIds.map((id) => sql`${id}::uuid`), sql`, `)})
    group by e.match_id`);
  for (const x of r.rows) out.set(String(x.match_id), Number(x.n));
  return out;
}
