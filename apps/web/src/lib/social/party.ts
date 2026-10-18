/**
 * Parties of 2–4 (registered users only) and party drops (@extract/shared party.ts).
 * - The leader invites friends or guildmates (an invite lives PARTY.INVITE_TTL_MS); inviting without
 *   a party creates one with the inviter as leader. Members + live invites ≤ PARTY.MAX_SIZE.
 * - "Ask to join" (docs/GUILDS.md): a friend or guildmate of a member asks; the leader admits (or
 *   denies) in one tap. A request lives PARTY.INVITE_TTL_MS (party_requests).
 * - Members accept / decline / leave; the leader kicks, cancels invites, hands over or disbands.
 *   A leader who leaves hands over to the longest member. One party per user (party_members PK).
 * - A party below PARTY.MIN_SIZE with nobody invited dissolves (lazily, on the next read or change).
 * - Drops: the first member's /api/world/join (leader or not) creates the party's drop for the open
 *   map; every other member's join follows it until it expires, on the drop's own map and shard even
 *   when that map has stopped taking entries meanwhile (partyJoinPlan / claimPartyDrop, used by
 *   lib/lobby/join.ts). One live drop per party, claimed under the party row lock.
 * Every change runs in one transaction holding the party row lock (and the actors' advisory locks).
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { PARTY, hexLayout, layoutTile, lobbyEntryOpen, tileCycleNow, worldCycleAt, type PartyDropInfo } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { fail, findUserByNickname, inRaidSql, lockUsers, ms, touchPresence, type Q, type SocialResult } from "./common";
import { SEEKER_BADGE_SQL } from "../seeker/seeker";
import { areFriends, incomingRequestCount } from "./friends";
import { guildDot, sameGuild } from "../guild/guild";
import { blockedEither } from "../chat/blocks";
import { chatBadges } from "../chat/channels";
import { chatContextChanged, partyChatChanged } from "../chat/membership";
import {
  acceptDecision,
  askDecision,
  buildPartyDrop,
  canFollowDrop,
  inviteDecision,
  inviteExpiresAt,
  partyCanDrop,
  partyShouldDissolve,
  presenceOf,
} from "./rules";
import type { PartyDropDto, PartyDto, PartyInviteDto, PartyMemberDto, PartyStateDto } from "./types";

/** A real UUID (the ids are cast with ::uuid: anything looser, e.g. 36 dashes, would throw a 500). */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const PARTY_ACTIONS = ["invite", "uninvite", "accept", "decline", "leave", "kick", "disband", "lead", "follow", "ask", "admit", "deny", "tile"] as const;
export type PartyAction = (typeof PARTY_ACTIONS)[number];

export function isPartyAction(v: unknown): v is PartyAction {
  return typeof v === "string" && (PARTY_ACTIONS as readonly string[]).includes(v);
}

interface Membership {
  partyId: string;
  leaderId: string;
  follow: boolean;
}

async function membershipOf(q: Q, userId: string): Promise<Membership | null> {
  const r = await q.execute<{ party_id: string; leader_id: string; follow: boolean }>(sql`
    select m.party_id, p.leader_id, m.follow
    from party_members m join parties p on p.id = m.party_id
    where m.user_id = ${userId}::uuid`);
  const x = r.rows[0];
  return x ? { partyId: String(x.party_id), leaderId: String(x.leader_id).toLowerCase(), follow: Boolean(x.follow) } : null;
}

async function partyCounts(q: Q, partyId: string, now: number): Promise<{ members: number; liveInvites: number; deadInvites: number }> {
  const r = await q.execute<{ members: number; live: number; dead: number }>(sql`
    select (select count(*)::int from party_members where party_id = ${partyId}::uuid) as members,
           (select count(*)::int from party_invites where party_id = ${partyId}::uuid and expires_at > ${new Date(now)}) as live,
           (select count(*)::int from party_invites where party_id = ${partyId}::uuid and expires_at <= ${new Date(now)}) as dead`);
  const x = r.rows[0];
  return { members: Number(x?.members ?? 0), liveInvites: Number(x?.live ?? 0), deadInvites: Number(x?.dead ?? 0) };
}

/** Locks the party row; false when it is gone. */
async function lockParty(tx: Tx, partyId: string): Promise<boolean> {
  const r = await tx.execute(sql`select id from parties where id = ${partyId}::uuid for update`);
  return r.rows.length > 0;
}

/**
 * Inside a transaction holding the party lock: drops expired invites, gives a leaderless party to its
 * longest member, dissolves a party below PARTY.MIN_SIZE with nobody invited. Returns the members left
 * (0 = dissolved).
 */
async function settleParty(tx: Tx, partyId: string, now: number): Promise<number> {
  await tx.execute(sql`delete from party_invites where party_id = ${partyId}::uuid and expires_at <= ${new Date(now)}`);
  await tx.execute(sql`delete from party_requests where party_id = ${partyId}::uuid and expires_at <= ${new Date(now)}`);
  const c = await partyCounts(tx, partyId, now);
  if (c.members === 0 || partyShouldDissolve(c.members, c.liveInvites)) {
    await partyChatChanged(tx, partyId);
    await tx.execute(sql`delete from parties where id = ${partyId}::uuid`);
    return 0;
  }
  // A new leader starts from Auto: the tile pick was the old leader's (HW §12.2).
  await tx.execute(sql`
    update parties p set leader_id = (
      select m.user_id from party_members m where m.party_id = p.id order by m.joined_at, m.user_id limit 1), drop_tile = null
    where p.id = ${partyId}::uuid
      and not exists (select 1 from party_members m where m.party_id = p.id and m.user_id = p.leader_id)`);
  return c.members;
}

/** settleParty in its own transaction, only when something is due (expired invites, too small). */
async function tidyParty(db: Db, partyId: string, now: number): Promise<boolean> {
  const c = await partyCounts(db, partyId, now);
  if (c.deadInvites === 0 && !partyShouldDissolve(c.members, c.liveInvites)) return false;
  await db.transaction(async (tx) => {
    if (await lockParty(tx, partyId)) await settleParty(tx, partyId, now);
  });
  return true;
}

/** The caller's membership after tidying a dissolvable party (a party of one with no live invites). */
async function currentMembership(db: Db, userId: string, now: number): Promise<Membership | null> {
  const m = await membershipOf(db, userId);
  if (!m) return null;
  return (await tidyParty(db, m.partyId, now)) ? membershipOf(db, userId) : m;
}

// ---------------------------------------------------------------------------- GET /api/party

type MemberRow = {
  user_id: string;
  nickname: string;
  level: number;
  follow: boolean;
  joined_at: Date | string;
  seen_at: Date | string | null;
  in_raid: boolean;
  seeker: boolean;
};

/** Everything the menu polls: party, invites to me, the live drop, incoming friend requests. Heartbeat too. */
export async function getPartyState(db: Db, me: string, now: number): Promise<PartyStateDto> {
  await touchPresence(db, me, now);
  const self = me.toLowerCase();
  const m = await currentMembership(db, self, now);

  let party: PartyDto | null = null;
  let drop: PartyDropDto | null = null;
  if (m) {
    const rows = await db.execute<MemberRow>(sql`
      select u.id as user_id, u.nickname, u.level, pm.follow, pm.joined_at, p.seen_at, ${inRaidSql(sql`u.id`, now)} as in_raid,
        ${SEEKER_BADGE_SQL} as seeker
      from party_members pm join users u on u.id = pm.user_id
      left join user_presence p on p.user_id = u.id
      where pm.party_id = ${m.partyId}::uuid
      order by pm.joined_at, u.id`);
    const members: PartyMemberDto[] = rows.rows.map((x) => {
      const id = String(x.user_id).toLowerCase();
      return {
        nickname: x.nickname,
        level: Number(x.level),
        leader: id === m.leaderId,
        follow: id === m.leaderId ? true : Boolean(x.follow),
        presence: presenceOf(ms(x.seen_at), Boolean(x.in_raid), now),
        you: id === self,
        seeker: Boolean(x.seeker),
      };
    });
    members.sort((a, b) => Number(b.leader) - Number(a.leader));
    const inv = await db.execute<{ nickname: string; expires_at: Date | string }>(sql`
      select u.nickname, i.expires_at from party_invites i join users u on u.id = i.to_id
      where i.party_id = ${m.partyId}::uuid and i.expires_at > ${new Date(now)}
      order by i.created_at`);
    const leader = members.find((x) => x.leader)?.nickname ?? "";
    const reqs =
      m.leaderId === self
        ? await db.execute<{ nickname: string; level: number; expires_at: Date | string }>(sql`
            select u.nickname, u.level, r.expires_at from party_requests r join users u on u.id = r.from_id
            where r.party_id = ${m.partyId}::uuid and r.expires_at > ${new Date(now)}
            order by r.created_at`)
        : null;
    party = {
      id: m.partyId,
      leader,
      isLeader: m.leaderId === self,
      follow: m.follow,
      members,
      invited: inv.rows.map((x) => ({ nickname: x.nickname, expiresAt: ms(x.expires_at) ?? 0 })),
      requests: (reqs?.rows ?? []).map((x) => ({ nickname: x.nickname, level: Number(x.level), expiresAt: ms(x.expires_at) ?? 0 })),
      maxSize: PARTY.MAX_SIZE,
      tile: await partyDropTile(db, m.partyId),
    };
    // The party's live drop, started by whichever member pressed PLAY first (`leader` = that member).
    const d = await latestDrop(db, m.partyId, now);
    // A hex drop (WP-7) follows its tile room's clock, never the Steppe's open cycle (tile cycles run on their own phases).
    const followable = async (x: PartyDropInfo) => (await hexDropFollowable(db, x, self, now)) ?? canFollowDrop(x, self, worldCycleAt(now).cycle, now);
    if (d && d.members.includes(self) && (d.leaderId === self || (await followable(d)))) {
      drop = {
        dropId: d.dropId,
        cycle: d.cycle,
        leader: (await nicknameOf(db, d.leaderId)) ?? leader,
        expiresAt: d.expiresAt,
        mine: d.leaderId === self,
      };
    }
  }

  const invRows = await db.execute<{ party_id: string; from_nick: string; expires_at: Date | string; size: number }>(sql`
    select i.party_id, u.nickname as from_nick, i.expires_at,
      (select count(*)::int from party_members m where m.party_id = i.party_id) as size
    from party_invites i join users u on u.id = i.from_id
    where i.to_id = ${self}::uuid and i.expires_at > ${new Date(now)}
    order by i.created_at desc`);
  const invites: PartyInviteDto[] = invRows.rows.map((x) => ({
    partyId: String(x.party_id),
    from: x.from_nick,
    size: Number(x.size),
    expiresAt: ms(x.expires_at) ?? 0,
  }));

  return {
    serverTime: now,
    party,
    invites,
    drop,
    requests: await incomingRequestCount(db, self),
    guild: await guildDot(db, self, now),
    chat: await chatBadges(db, self, now),
    pollMs: party ? PARTY.POLL_MS : PARTY.IDLE_POLL_MS,
  };
}

async function nicknameOf(q: Q, userId: string): Promise<string | null> {
  const r = await q.execute<{ nickname: string }>(sql`select nickname from users where id = ${userId}::uuid`);
  return r.rows[0]?.nickname ?? null;
}

type DropRow = {
  drop_id: string;
  party_id: string;
  cycle: number;
  match_id: string;
  leader_id: string;
  members: string[];
  created_at: Date | string;
  expires_at: Date | string;
};

function dropOf(x: DropRow): PartyDropInfo {
  return {
    dropId: String(x.drop_id),
    partyId: String(x.party_id),
    cycle: Number(x.cycle),
    matchId: String(x.match_id),
    leaderId: String(x.leader_id).toLowerCase(),
    members: (Array.isArray(x.members) ? x.members : []).map((s) => String(s).toLowerCase()),
    createdAt: ms(x.created_at) ?? 0,
    expiresAt: ms(x.expires_at) ?? 0,
  };
}

/**
 * Hex world (WP-7, HW §7.7): whether `self` may follow drop `d` when its room is a hex tile room — in the drop's
 * window and member list, the room running its tile's current cycle with the T1 lobby entry open (the rule
 * lib/lobby/join.ts hexDropRoom applies to a follower's PLAY). null when the drop's room is not a tile room
 * (the Steppe's canFollowDrop decides).
 */
async function hexDropFollowable(q: Q, d: PartyDropInfo, self: string, now: number): Promise<boolean | null> {
  if (!d.matchId || !UUID_RE.test(d.matchId)) return null;
  const r = await q.execute<{ kind: string; status: string; layout_id: string | null; tile_key: string | null; tile_cycle: number | null }>(sql`
    select kind, status, layout_id, tile_key, tile_cycle from raids where match_id = ${d.matchId}::uuid`);
  const x = r.rows[0];
  if (!x || x.kind !== "tile") return null;
  if (!(now >= d.createdAt - 5_000 && now < d.expiresAt && d.members.includes(self))) return false;
  if (x.status !== "running" || !x.tile_key || x.tile_cycle === null) return false;
  let t: ReturnType<typeof layoutTile> = null;
  try {
    t = layoutTile(hexLayout(x.layout_id ?? undefined), x.tile_key);
  } catch {
    t = null;
  }
  return !!t && tileCycleNow(t.phase, now).cycle === Number(x.tile_cycle) && lobbyEntryOpen(t.phase, now);
}

/**
 * The party's newest drop that is still open at `now` (any cycle: a drop started just before its map
 * stopped taking entries stays followable on that closing map; canFollowDrop decides).
 */
async function latestDrop(q: Q, partyId: string, now: number, dropId?: string): Promise<PartyDropInfo | null> {
  const r = await q.execute<DropRow>(sql`
    select drop_id, party_id, cycle, match_id, leader_id, members, created_at, expires_at
    from party_drops
    where party_id = ${partyId}::uuid and expires_at > ${new Date(now)}
      ${dropId ? sql`and drop_id = ${dropId}::uuid` : sql``}
    order by created_at desc
    limit 1`);
  const x = r.rows[0];
  return x ? dropOf(x) : null;
}

// ---------------------------------------------------------------------------- POST /api/party/<action>

export interface PartyActionInput {
  nickname?: string;
  partyId?: string;
  follow?: boolean;
  /** `tile`: a T1 key of the layout ("q,r") or "auto". */
  tile?: string;
}

/** A T1 key of the season's layout (the leader's pick), else null; "auto" → "auto". */
export function parsePartyTile(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const k = v.trim();
  if (k === "auto") return k;
  return /^-?\d{1,2},-?\d{1,2}$/.test(k) && hexLayout().byKey.get(k)?.tier === 1 ? k : null;
}

/** The leader's T1 pick of a party (null = Auto). */
export async function partyDropTile(q: Q, partyId: string): Promise<string | null> {
  const r = await q.execute<{ drop_tile: string | null }>(sql`select drop_tile from parties where id = ${partyId}::uuid`);
  return r.rows[0]?.drop_tile ?? null;
}

/** One party action of `me`. Text for the toast comes from the route (SOCIAL_ERR / partyOkText). */
export async function partyAction(
  db: Db,
  me: string,
  action: PartyAction,
  input: PartyActionInput,
  now: number,
): Promise<SocialResult<{ nickname?: string; partyId?: string }>> {
  const self = me.toLowerCase();
  switch (action) {
    case "invite":
      return invite(db, self, input.nickname ?? "", now);
    case "accept":
      return acceptInvite(db, self, input.partyId ?? "", now);
    case "decline":
      return declineInvite(db, self, input.partyId ?? "", now);
    case "tile": {
      // HW §8.3, §12.2: in a party the leader picks the T1 of its drops, whoever of it presses PLAY first.
      const m = await membershipOf(db, self);
      if (!m) return fail("not_in_party");
      if (m.leaderId !== self) return fail("not_leader");
      const k = parsePartyTile(input.tile);
      if (!k) return fail("bad_body");
      await db.execute(sql`update parties set drop_tile = ${k === "auto" ? null : k} where id = ${m.partyId}::uuid and leader_id = ${self}::uuid`);
      return { ok: true, partyId: m.partyId };
    }
    case "follow": {
      const m = await membershipOf(db, self);
      if (!m) return fail("not_in_party");
      await db.execute(sql`update party_members set follow = ${Boolean(input.follow)} where user_id = ${self}::uuid`);
      return { ok: true, partyId: m.partyId };
    }
    case "leave":
      return leave(db, self, now);
    case "disband": {
      const m = await membershipOf(db, self);
      if (!m) return fail("not_in_party");
      if (m.leaderId !== self) return fail("not_leader");
      await db.transaction(async (tx) => {
        if (!(await lockParty(tx, m.partyId))) return;
        await partyChatChanged(tx, m.partyId);
        await tx.execute(sql`delete from parties where id = ${m.partyId}::uuid`);
      });
      return { ok: true, partyId: m.partyId };
    }
    case "kick":
    case "lead":
    case "uninvite":
      return leaderOnTarget(db, self, action, input.nickname ?? "", now);
    case "ask":
      return ask(db, self, input.nickname ?? "", now);
    case "admit":
    case "deny":
      return answerAsk(db, self, action, input.nickname ?? "", now);
  }
}

async function invite(db: Db, me: string, nickname: string, now: number): Promise<SocialResult<{ nickname?: string; partyId?: string }>> {
  const target = await findUserByNickname(db, nickname);
  if (!target) return fail("not_found");
  const them = target.id.toLowerCase();
  if (them === me) return fail("self");
  if (await blockedEither(db, me, them)) return fail("blocked");
  // Tidy both sides first: a party of one with nobody invited does not count as a party.
  const mine0 = await currentMembership(db, me, now);
  await currentMembership(db, them, now);

  return db.transaction(async (tx) => {
    await lockUsers(tx, [me, them]);
    if (mine0) await lockParty(tx, mine0.partyId);
    const mine = await membershipOf(tx, me);
    const counts = mine ? await partyCounts(tx, mine.partyId, now) : null;
    const theirs = await membershipOf(tx, them);
    let targetInParty: "mine" | "other" | null = null;
    if (theirs) {
      if (mine && theirs.partyId === mine.partyId) targetInParty = "mine";
      else if ((await partyCounts(tx, theirs.partyId, now)).members > 1) targetInParty = "other";
    }
    let alreadyInvited = false;
    if (mine) {
      const r = await tx.execute(sql`
        select 1 from party_invites where party_id = ${mine.partyId}::uuid and to_id = ${them}::uuid and expires_at > ${new Date(now)}`);
      alreadyInvited = r.rows.length > 0;
    }
    const err = inviteDecision({
      party: mine && counts ? { isLeader: mine.leaderId === me, members: counts.members, liveInvites: counts.liveInvites } : null,
      targetIsMe: false,
      friends: (await areFriends(tx, me, them)) || (await sameGuild(tx, me, them)),
      targetInParty,
      alreadyInvited,
    });
    if (err) return fail(err);

    let partyId = mine?.partyId;
    if (!partyId) {
      partyId = randomUUID();
      await tx.execute(sql`insert into parties (id, leader_id, created_at) values (${partyId}::uuid, ${me}::uuid, ${new Date(now)})`);
      await tx.execute(sql`insert into party_members (user_id, party_id, joined_at) values (${me}::uuid, ${partyId}::uuid, ${new Date(now)})`);
      await chatContextChanged(tx, me);
    }
    await tx.execute(sql`
      insert into party_invites (party_id, to_id, from_id, created_at, expires_at)
      values (${partyId}::uuid, ${them}::uuid, ${me}::uuid, ${new Date(now)}, ${new Date(inviteExpiresAt(now))})
      on conflict (party_id, to_id) do update
        set from_id = excluded.from_id, created_at = excluded.created_at, expires_at = excluded.expires_at`);
    return { ok: true, nickname: target.nickname, partyId };
  });
}

/**
 * "Ask to join" the party of `nickname` (a friend or guildmate): a request to that party's leader,
 * alive PARTY.INVITE_TTL_MS. Returns the leader's nickname.
 */
async function ask(db: Db, me: string, nickname: string, now: number): Promise<SocialResult<{ nickname?: string; partyId?: string }>> {
  const target = await findUserByNickname(db, nickname);
  if (!target) return fail("not_found");
  const them = target.id.toLowerCase();
  if (them === me) return fail("self");
  if (await blockedEither(db, me, them)) return fail("blocked");
  const theirs0 = await currentMembership(db, them, now);
  if (!theirs0) return fail("not_in_party");
  const mine0 = await currentMembership(db, me, now);
  return db.transaction(async (tx) => {
    await lockUsers(tx, [me, them]);
    if (!(await lockParty(tx, theirs0.partyId))) return fail("not_in_party");
    const theirs = await membershipOf(tx, them);
    if (!theirs || theirs.partyId !== theirs0.partyId) return fail("not_in_party");
    const counts = await partyCounts(tx, theirs.partyId, now);
    const mine = mine0 ? await membershipOf(tx, me) : null;
    const myCount = mine && mine.partyId !== theirs.partyId ? (await partyCounts(tx, mine.partyId, now)).members : 0;
    const asked = await tx.execute(sql`
      select 1 from party_requests where party_id = ${theirs.partyId}::uuid and from_id = ${me}::uuid and expires_at > ${new Date(now)}`);
    const err = askDecision({
      related: (await sameGuild(tx, me, them)) || (await areFriends(tx, me, them)),
      myParty: mine ? { same: mine.partyId === theirs.partyId, members: mine.partyId === theirs.partyId ? counts.members : myCount } : null,
      members: counts.members,
      liveInvites: counts.liveInvites,
      alreadyAsked: asked.rows.length > 0,
    });
    if (err) return fail(err);
    await tx.execute(sql`
      insert into party_requests (party_id, from_id, created_at, expires_at)
      values (${theirs.partyId}::uuid, ${me}::uuid, ${new Date(now)}, ${new Date(inviteExpiresAt(now))})
      on conflict (party_id, from_id) do update set created_at = excluded.created_at, expires_at = excluded.expires_at`);
    const leader = await tx.execute<{ nickname: string }>(sql`select nickname from users where id = ${theirs.leaderId}::uuid`);
    return { ok: true, nickname: leader.rows[0]?.nickname ?? target.nickname, partyId: theirs.partyId };
  });
}

/** The leader admits (joins them to the party at once) or denies an "Ask to join" from `nickname`. */
async function answerAsk(
  db: Db,
  me: string,
  action: "admit" | "deny",
  nickname: string,
  now: number,
): Promise<SocialResult<{ nickname?: string; partyId?: string }>> {
  const m = await membershipOf(db, me);
  if (!m) return fail("not_in_party");
  if (m.leaderId !== me) return fail("not_leader");
  const target = await findUserByNickname(db, nickname);
  if (!target) return fail("not_found");
  const them = target.id.toLowerCase();
  if (them === me) return fail("self");
  const theirs0 = await currentMembership(db, them, now);
  return db.transaction(async (tx) => {
    await lockUsers(tx, [me, them]);
    const ids = [m.partyId, ...(theirs0 && theirs0.partyId !== m.partyId ? [theirs0.partyId] : [])].sort();
    for (const id of ids) await lockParty(tx, id);
    const lead = await tx.execute<{ leader_id: string }>(sql`select leader_id from parties where id = ${m.partyId}::uuid`);
    if (String(lead.rows[0]?.leader_id ?? "").toLowerCase() !== me) return fail("not_leader");
    const req = await tx.execute<{ expires_at: Date | string }>(sql`
      delete from party_requests where party_id = ${m.partyId}::uuid and from_id = ${them}::uuid returning expires_at`);
    const exp = ms(req.rows[0]?.expires_at);
    if (exp === null || now >= exp) return fail("no_request");
    if (action === "deny") return { ok: true, nickname: target.nickname, partyId: m.partyId };
    const theirs = await membershipOf(tx, them);
    if (theirs?.partyId === m.partyId) return fail("already_member");
    if (theirs && (await partyCounts(tx, theirs.partyId, now)).members > 1) return fail("target_in_party");
    const counts = await partyCounts(tx, m.partyId, now);
    if (counts.members + counts.liveInvites >= PARTY.MAX_SIZE) return fail("party_full");
    // Their party of one (only invites out) is dissolved, like accepting an invite.
    if (theirs) await tx.execute(sql`delete from parties where id = ${theirs.partyId}::uuid`);
    await tx.execute(sql`delete from party_invites where party_id = ${m.partyId}::uuid and to_id = ${them}::uuid`);
    await tx.execute(sql`delete from party_requests where from_id = ${them}::uuid`);
    await tx.execute(sql`insert into party_members (user_id, party_id, joined_at) values (${them}::uuid, ${m.partyId}::uuid, ${new Date(now)})`);
    await chatContextChanged(tx, them);
    return { ok: true, nickname: target.nickname, partyId: m.partyId };
  });
}

async function acceptInvite(db: Db, me: string, partyId: string, now: number): Promise<SocialResult<{ partyId?: string }>> {
  if (!UUID_RE.test(partyId)) return fail("no_invite");
  const mine0 = await currentMembership(db, me, now);
  return db.transaction(async (tx) => {
    await lockUsers(tx, [me]);
    // Lock order: parties by id, so two accepts across the same two parties never deadlock.
    const ids = [partyId.toLowerCase(), ...(mine0 && mine0.partyId !== partyId ? [mine0.partyId] : [])].sort();
    for (const id of ids) await lockParty(tx, id);
    const inv = await tx.execute<{ expires_at: Date | string }>(sql`
      select expires_at from party_invites where party_id = ${partyId}::uuid and to_id = ${me}::uuid`);
    const invite = inv.rows[0] ? { expiresAt: ms(inv.rows[0].expires_at) ?? 0 } : null;
    const target = await tx.execute(sql`select 1 from parties where id = ${partyId}::uuid`);
    const mine = await membershipOf(tx, me);
    const myCounts = mine ? await partyCounts(tx, mine.partyId, now) : null;
    const err = acceptDecision({
      invite: target.rows.length ? invite : null,
      now,
      members: (await partyCounts(tx, partyId, now)).members,
      myParty: mine && myCounts ? { id: mine.partyId, members: myCounts.members } : null,
      partyId,
    });
    if (err) {
      if (err === "invite_expired") await tx.execute(sql`delete from party_invites where party_id = ${partyId}::uuid and to_id = ${me}::uuid`);
      return fail(err);
    }
    // A party of one (only invites out) is dissolved; its invites go with it.
    if (mine) await tx.execute(sql`delete from parties where id = ${mine.partyId}::uuid`);
    await tx.execute(sql`delete from party_invites where party_id = ${partyId}::uuid and to_id = ${me}::uuid`);
    await tx.execute(sql`delete from party_requests where from_id = ${me}::uuid`);
    await tx.execute(sql`insert into party_members (user_id, party_id, joined_at) values (${me}::uuid, ${partyId}::uuid, ${new Date(now)})`);
    await chatContextChanged(tx, me);
    return { ok: true, partyId };
  });
}

async function declineInvite(db: Db, me: string, partyId: string, now: number): Promise<SocialResult<{ partyId?: string }>> {
  if (!UUID_RE.test(partyId)) return fail("no_invite");
  return db.transaction(async (tx) => {
    if (!(await lockParty(tx, partyId))) return fail("no_invite");
    const r = await tx.execute(sql`delete from party_invites where party_id = ${partyId}::uuid and to_id = ${me}::uuid returning party_id`);
    if (r.rows.length === 0) return fail("no_invite");
    await settleParty(tx, partyId, now);
    return { ok: true, partyId };
  });
}

async function leave(db: Db, me: string, now: number): Promise<SocialResult<{ partyId?: string }>> {
  const m = await membershipOf(db, me);
  if (!m) return fail("not_in_party");
  return db.transaction(async (tx) => {
    await lockUsers(tx, [me]);
    if (!(await lockParty(tx, m.partyId))) return fail("not_in_party");
    const r = await tx.execute(sql`delete from party_members where user_id = ${me}::uuid and party_id = ${m.partyId}::uuid returning user_id`);
    if (r.rows.length === 0) return fail("not_in_party");
    await chatContextChanged(tx, me);
    // A leader who leaves takes their invites back; settleParty hands the party to the longest member.
    if (m.leaderId === me) await tx.execute(sql`delete from party_invites where party_id = ${m.partyId}::uuid`);
    await settleParty(tx, m.partyId, now);
    return { ok: true, partyId: m.partyId };
  });
}

async function leaderOnTarget(
  db: Db,
  me: string,
  action: "kick" | "lead" | "uninvite",
  nickname: string,
  now: number,
): Promise<SocialResult<{ nickname?: string; partyId?: string }>> {
  const m = await membershipOf(db, me);
  if (!m) return fail("not_in_party");
  if (m.leaderId !== me) return fail("not_leader");
  const target = await findUserByNickname(db, nickname);
  if (!target) return fail("not_found");
  const them = target.id.toLowerCase();
  if (them === me) return fail("self");
  return db.transaction(async (tx) => {
    if (!(await lockParty(tx, m.partyId))) return fail("not_in_party");
    const lead = await tx.execute<{ leader_id: string }>(sql`select leader_id from parties where id = ${m.partyId}::uuid`);
    if (String(lead.rows[0]?.leader_id ?? "").toLowerCase() !== me) return fail("not_leader");
    if (action === "uninvite") {
      const r = await tx.execute(sql`delete from party_invites where party_id = ${m.partyId}::uuid and to_id = ${them}::uuid returning to_id`);
      if (r.rows.length === 0) return fail("no_invite");
      await settleParty(tx, m.partyId, now);
      return { ok: true, nickname: target.nickname, partyId: m.partyId };
    }
    const member = await tx.execute(sql`select 1 from party_members where party_id = ${m.partyId}::uuid and user_id = ${them}::uuid`);
    if (member.rows.length === 0) return fail("not_member");
    if (action === "lead") {
      await tx.execute(sql`update parties set leader_id = ${them}::uuid, drop_tile = null where id = ${m.partyId}::uuid`);
      await tx.execute(sql`update party_members set follow = false where user_id = ${them}::uuid`);
    } else {
      await tx.execute(sql`delete from party_members where user_id = ${them}::uuid and party_id = ${m.partyId}::uuid`);
      await chatContextChanged(tx, them);
      await settleParty(tx, m.partyId, now);
    }
    return { ok: true, nickname: target.nickname, partyId: m.partyId };
  });
}

// ---------------------------------------------------------------------------- party drops (world join)

/** What /api/world/join signs for a party member (null = solo: no party of ≥ PARTY.MIN_SIZE). */
export interface PartyJoinPlan {
  partyId: string;
  /** The caller leads the party. */
  leader: boolean;
  /** The drop this join starts (`isNew`) or follows; null = drop on your own. */
  drop: PartyDropInfo | null;
  /**
   * The caller's PLAY starts the party's drop (no live one, or its map is gone): pick its shard, set
   * `drop.matchId`, then claimPartyDrop before the ticket is signed. `drop.matchId` is "" until then.
   */
  isNew: boolean;
  /** The live drop a new one replaces (its map is gone). */
  replaces?: string;
}

/**
 * The party side of a world join while `cycle` takes entries. The first party member to press PLAY,
 * leader or not, starts the party's drop; everyone else follows it:
 * - no live drop: a new one of the caller's for `cycle`, listing the current members (`isNew`);
 * - a live drop (`dropId`, else the party's newest) listing the caller, whose map still runs
 *   (canFollowDrop, and `runs`: the caller's check of the drop's shard row): follow it, on its own
 *   cycle and shard even when that map has stopped taking entries meanwhile — unless the caller
 *   already entered that closing map (the game server lets only new members of a drop in there);
 * - a live drop whose map is gone: a new drop replacing it;
 * - a live drop not listing the caller (joined the party after it started): drop on your own.
 * Not in a party of ≥ PARTY.MIN_SIZE: null.
 */
export async function partyJoinPlan(
  db: Db,
  userId: string,
  p: { cycle: number; now: number; dropId?: string; runs: (d: PartyDropInfo) => Promise<boolean> },
): Promise<PartyJoinPlan | null> {
  const self = userId.toLowerCase();
  const m = await membershipOf(db, self);
  if (!m) return null;
  const members = await db.execute<{ user_id: string }>(sql`
    select user_id from party_members where party_id = ${m.partyId}::uuid order by joined_at, user_id`);
  const ids = members.rows.map((x) => String(x.user_id).toLowerCase());
  if (!partyCanDrop(ids.length)) return null;

  const base = { partyId: m.partyId, leader: m.leaderId === self };
  const fresh = () =>
    buildPartyDrop({ dropId: randomUUID(), partyId: m.partyId, leaderId: self, members: ids, cycle: p.cycle, matchId: "", now: p.now });
  const want = p.dropId && UUID_RE.test(p.dropId) ? p.dropId.toLowerCase() : undefined;
  const d = (want ? await latestDrop(db, m.partyId, p.now, want) : null) ?? (await latestDrop(db, m.partyId, p.now));
  if (!d) return { ...base, drop: fresh(), isNew: true };
  if (!d.members.includes(self)) return { ...base, drop: null, isNew: false };
  if (!canFollowDrop(d, self, p.cycle, p.now) || !(await p.runs(d))) return { ...base, drop: fresh(), isNew: true, replaces: d.dropId };
  if (d.cycle !== p.cycle) {
    const been = await db.execute(sql`select 1 from raid_entries where match_id = ${d.matchId}::uuid and user_id = ${self}::uuid limit 1`);
    if (been.rows.length > 0) return { ...base, drop: null, isNew: false };
  }
  return { ...base, drop: d, isNew: false };
}

/**
 * Hex world (WP-7, HW §7.7, §8.3): the party side of a hex join. Same drop model as partyJoinPlan, but a
 * drop is pinned to a tile room (its matchId; `cycle` = that tile's cycle) instead of the Steppe's open
 * cycle: follow the party's live drop (`dropId`, else the newest) while it lists the caller, its window
 * runs and `runs` says its room still takes lobby entries; a drop whose room is gone gives way to a fresh
 * one (`replaces`); a caller who already entered that room drops on their own. Not in a party of ≥
 * PARTY.MIN_SIZE: null. The new drop's matchId and cycle are filled by the caller after it picks the tile.
 */
export async function hexPartyJoinPlan(
  db: Db,
  userId: string,
  p: { now: number; dropId?: string; runs: (d: PartyDropInfo) => Promise<boolean> },
): Promise<PartyJoinPlan | null> {
  const self = userId.toLowerCase();
  const m = await membershipOf(db, self);
  if (!m) return null;
  const members = await db.execute<{ user_id: string }>(sql`
    select user_id from party_members where party_id = ${m.partyId}::uuid order by joined_at, user_id`);
  const ids = members.rows.map((x) => String(x.user_id).toLowerCase());
  if (!partyCanDrop(ids.length)) return null;
  const base = { partyId: m.partyId, leader: m.leaderId === self };
  const fresh = () =>
    buildPartyDrop({ dropId: randomUUID(), partyId: m.partyId, leaderId: self, members: ids, cycle: 0, matchId: "", now: p.now });
  const want = p.dropId && UUID_RE.test(p.dropId) ? p.dropId.toLowerCase() : undefined;
  const d = (want ? await latestDrop(db, m.partyId, p.now, want) : null) ?? (await latestDrop(db, m.partyId, p.now));
  if (!d) return { ...base, drop: fresh(), isNew: true };
  if (!d.members.includes(self)) return { ...base, drop: null, isNew: false };
  if (!(p.now >= d.createdAt - 5_000 && p.now < d.expiresAt) || !d.matchId || !(await p.runs(d))) {
    return { ...base, drop: fresh(), isNew: true, replaces: d.dropId };
  }
  const been = await db.execute(sql`select 1 from raid_entries where match_id = ${d.matchId}::uuid and user_id = ${self}::uuid limit 1`);
  if (been.rows.length > 0) return { ...base, drop: null, isNew: false };
  return { ...base, drop: d, isNew: false };
}

/**
 * Claims the party's one live drop for a new drop `d` (its shard picked), under the party row lock:
 * when another member's PLAY started a live drop meanwhile, that one comes back (`isNew` false: the
 * caller follows it); else `replaces` (a drop whose map is gone) is closed and `d` is stored.
 * Idempotent per dropId. null: the party or the starter's membership is gone, or the store failed
 * (drop on your own).
 */
export async function claimPartyDrop(db: Db, d: PartyDropInfo, replaces?: string): Promise<{ drop: PartyDropInfo; isNew: boolean } | null> {
  try {
    return await db.transaction(async (tx) => {
      if (!(await lockParty(tx, d.partyId))) return null;
      const mem = await tx.execute(sql`
        select 1 from party_members where party_id = ${d.partyId}::uuid and user_id = ${d.leaderId}::uuid`);
      if (mem.rows.length === 0) return null;
      const live = await latestDrop(tx, d.partyId, d.createdAt);
      if (live && live.dropId === d.dropId) return { drop: live, isNew: true };
      if (live && live.dropId !== replaces) return { drop: live, isNew: false };
      if (live) await tx.execute(sql`update party_drops set expires_at = ${new Date(d.createdAt)} where drop_id = ${live.dropId}::uuid`);
      await tx.execute(sql`
        insert into party_drops (drop_id, party_id, cycle, match_id, leader_id, members, created_at, expires_at)
        values (${d.dropId}::uuid, ${d.partyId}::uuid, ${d.cycle}, ${d.matchId}::uuid, ${d.leaderId}::uuid,
                ${JSON.stringify(d.members)}::jsonb, ${new Date(d.createdAt)}, ${new Date(d.expiresAt)})
        on conflict (drop_id) do nothing`);
      // Old drops of the party are never read again (latestDrop only sees open ones).
      await tx.execute(sql`delete from party_drops where party_id = ${d.partyId}::uuid and expires_at < ${new Date(d.createdAt - 60 * 60_000)}`);
      return { drop: d, isNew: true };
    });
  } catch (e) {
    console.error("[party] drop not claimed", e);
    return null;
  }
}
