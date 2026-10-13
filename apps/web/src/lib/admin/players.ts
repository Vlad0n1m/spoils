import { sql, type SQL } from "drizzle-orm";
import { ALPHA_SURVEY, passTierOf, questDef } from "@extract/shared";
import type { Db } from "../inventory/db";
import { shortWallet } from "./buckets";
import { countedActor, countedActorUnless } from "./exclude";
import { DAY_MS, dayKeyOf, utcDayStartMs } from "./period";

/**
 * /admin/players: the player list and the player card. READ-ONLY (Vlad 13.10: no bans, grants or
 * resets from the admin). An actor is a registered account (users) or a guest session id (raid_entries
 * with guest = true; guests have no users row and their nickname lives only in the session cookie, so
 * the admin shows them by id). Never returns e-mails or IPs; wallets only shortened.
 * Index use:
 * - list: users scan (search: lower(nickname) — exact match on users_nickname_lower_idx, substring is a
 *   scan of the small users table) with a LATERAL per account on raid_entries_user_day_idx; guests are
 *   one pass over raid_entries guest rows (no guest index; see the admin report);
 * - card: everything keyed by the actor id: raid_entries_user_day_idx, raid_exits primary key / user
 *   index, credit_ledger_user_at_idx, items_owner_state_idx, spoils_grants_user_idx, pass_ap_log_once_idx,
 *   quest_log_user_day_slot_idx, bug_reports_user_idx, friendships pk / friendships_user_hi_idx,
 *   pvp_kills_pair_idx. "Registered from this guest" scans users.guest_origin (no index, small table).
 */

export const PLAYER_SORTS = ["last", "level", "raids", "created"] as const;
export type PlayerSort = (typeof PLAYER_SORTS)[number];
export const PLAYER_KINDS = ["all", "registered", "guests"] as const;
export type PlayerKind = (typeof PLAYER_KINDS)[number];
export const PLAYERS_PAGE = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PlayerListQuery {
  q: string;
  kind: PlayerKind;
  sort: PlayerSort;
  page: number;
  internal: boolean;
}

type Params = Record<string, string | string[] | undefined> | URLSearchParams;

function param(p: Params, key: string): string {
  if (p instanceof URLSearchParams) return p.get(key) ?? "";
  const v = p[key];
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

/** Pure: the list query of a request (unknown values fall back to the defaults). */
export function parsePlayerQuery(p: Params): PlayerListQuery {
  const kind = param(p, "kind") as PlayerKind;
  const sort = param(p, "sort") as PlayerSort;
  const page = Math.floor(Number(param(p, "page")));
  return {
    q: param(p, "q").trim().slice(0, 64),
    kind: PLAYER_KINDS.includes(kind) ? kind : "all",
    sort: PLAYER_SORTS.includes(sort) ? sort : "last",
    page: Number.isFinite(page) && page >= 1 ? Math.min(page, 10_000) : 1,
    internal: param(p, "internal") === "1",
  };
}

export interface PlayerListRow {
  id: string;
  /** null for a guest. */
  nickname: string | null;
  guest: boolean;
  level: number;
  xp: number;
  raids: number;
  /** First seen: users.created_at, or a guest's first entry. */
  createdAt: number;
  lastRaidAt: number | null;
  mergedInto: string | null;
  admin: boolean;
}

export interface PlayerList {
  query: PlayerListQuery;
  rows: PlayerListRow[];
  total: number;
  pageSize: number;
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const ms = (v: Date | string | null | undefined): number | null => (v ? new Date(v).getTime() : null);

export async function listPlayers(db: Db, q: PlayerListQuery): Promise<PlayerList> {
  const ex = (col: SQL) => countedActorUnless(q.internal, col);
  const needle = q.q.toLowerCase();
  const byId = UUID_RE.test(q.q);
  const regFilter = !q.q
    ? sql`true`
    : byId
      ? sql`u.id = ${q.q}`
      : sql`(lower(u.nickname) = ${needle} or lower(u.nickname) like ${`%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`})`;
  // Guests have no nickname: a text search finds none of them, an id search finds that guest.
  const guestFilter = !q.q ? sql`true` : byId ? sql`e.user_id = ${q.q}` : sql`false`;
  const order =
    q.sort === "level"
      ? sql`level desc, xp desc, id`
      : q.sort === "raids"
        ? sql`raids desc, last_at desc nulls last, id`
        : q.sort === "created"
          ? sql`created_at desc, id`
          : sql`last_at desc nulls last, created_at desc, id`;
  const offset = (q.page - 1) * PLAYERS_PAGE;

  const reg = sql`
    select u.id, u.nickname, false as guest, u.level, u.xp, u.created_at, s.last_at, coalesce(s.raids, 0) as raids,
      u.merged_into, (u.role is not null) as admin
    from users u
    left join lateral (
      select max(e.created_at) as last_at, count(*) filter (where e.status <> 'voided')::int as raids
      from raid_entries e where e.user_id = u.id
    ) s on true
    where ${regFilter} and ${ex(sql`u.id`)}`;
  const gst = sql`
    select e.user_id as id, null::text as nickname, true as guest, 0 as level, 0 as xp, min(e.created_at) as created_at,
      max(e.created_at) as last_at, count(*) filter (where e.status <> 'voided')::int as raids,
      null::uuid as merged_into, false as admin
    from raid_entries e
    where e.guest and ${guestFilter} and ${ex(sql`e.user_id`)}
    group by e.user_id`;
  const all = q.kind === "registered" ? reg : q.kind === "guests" ? gst : sql`${reg} union all ${gst}`;

  const r = await db.execute<{
    id: string;
    nickname: string | null;
    guest: boolean;
    level: number;
    xp: number;
    created_at: Date | string;
    last_at: Date | string | null;
    raids: number;
    merged_into: string | null;
    admin: boolean;
    total: number;
  }>(sql`
    select a.*, count(*) over ()::int as total
    from (${all}) a
    order by ${order}
    limit ${PLAYERS_PAGE} offset ${offset}`);
  let total = num(r.rows[0]?.total);
  if (!r.rows.length && offset > 0) {
    const c = await db.execute<{ n: number }>(sql`select count(*)::int as n from (${all}) a`);
    total = num(c.rows[0]?.n);
  }
  return {
    query: q,
    total,
    pageSize: PLAYERS_PAGE,
    rows: r.rows.map((x) => ({
      id: x.id,
      nickname: x.nickname,
      guest: Boolean(x.guest),
      level: num(x.level),
      xp: num(x.xp),
      raids: num(x.raids),
      createdAt: ms(x.created_at) ?? 0,
      lastRaidAt: ms(x.last_at),
      mergedInto: x.merged_into,
      admin: Boolean(x.admin),
    })),
  };
}

// ------------------------------------------------------------------------------------- card

/** Days of the activity calendar (UTC, today included). */
export const CARD_CALENDAR_DAYS = 120;
export const CARD_RAIDS = 50;

export interface PlayerRaidRow {
  entryId: string;
  matchId: string;
  cycleId: number;
  status: string;
  freeKit: boolean;
  enteredAt: number;
  exit: string | null;
  exitAt: number | null;
  onMapMs: number | null;
  kills: number | null;
  npcKills: number | null;
  bossKills: number | null;
  credits: number | null;
  xp: number | null;
  killedBy: string | null;
  killedByRole: number | null;
  hasReplay: boolean;
}

export interface PlayerCard {
  id: string;
  guest: boolean;
  /** Admin account or an analytics_exclude id: left out of the metrics. */
  internal: boolean;
  profile: {
    nickname: string | null;
    level: number;
    xp: number;
    credits: number | null;
    matchesPlayed: number | null;
    createdAt: number | null;
    admin: boolean;
    idosUserId: string | null;
    wallet: string | null;
    walletLinkedAt: number | null;
    seeker: { sgt: boolean; skr: boolean } | null;
    mergedInto: { id: string; nickname: string } | null;
    mergedFrom: Array<{ id: string; nickname: string }>;
    guestOrigin: string | null;
    /** Guest card: the account this guest registered (users.guest_origin). */
    registeredAs: { id: string; nickname: string } | null;
    title: string | null;
    skin: string | null;
  };
  activity: { firstDay: string; lastDay: string; days: Array<{ day: string; n: number }> };
  raids: {
    total: number;
    byExit: Array<{ exit: string; n: number }>;
    carried: number;
    pvpKills: number;
    pvpRanked: number;
    recent: PlayerRaidRow[];
  };
  credits: Array<{ at: number; delta: number; reason: string; refId: string; balanceAfter: number }>;
  spoils: {
    balance: string | null;
    balanceAt: number | null;
    byStatus: Array<{ status: string; n: number }>;
    recent: Array<{ grantId: string; day: string; questSlot: number; status: string; amountHint: number | null }>;
  };
  items: Array<{ state: string; n: number }>;
  stash: number;
  quests: {
    done: number;
    done7d: number;
    slots: Array<{ slot: number; questId: string; label: string; progress: number; need: number; done: boolean }>;
  };
  pass: {
    ap: number;
    tier: number;
    bySource: Array<{ source: string; ap: number; awards: number }>;
    unlocks: Array<{ rewardId: string; source: string; at: number }>;
  };
  bugs: Array<{ id: number; text: string; status: string; createdAt: number }>;
  survey: { at: number; answers: Array<{ q: string; a: string }> } | null;
  social: { friends: number; pending: number; partySize: number | null; partyLeader: boolean };
}

/** The read-only card of one actor (account or guest id), or null when the id is unknown. */
export async function playerCard(db: Db, id: string, nowMs = Date.now()): Promise<PlayerCard | null> {
  if (!UUID_RE.test(id)) return null;
  const u = (
    await db.execute<{
      id: string;
      nickname: string;
      level: number;
      xp: number;
      credits: number;
      matches_played: number;
      created_at: Date | string;
      role: string | null;
      idos_user_id: string | null;
      wallet_pubkey: string | null;
      wallet_linked_at: Date | string | null;
      merged_into: string | null;
      merged_nick: string | null;
      guest_origin: string | null;
      spoils_balance: string | null;
      spoils_balance_at: Date | string | null;
      title: string | null;
      skin: string | null;
      sgt: boolean | null;
      skr: string | null;
    }>(sql`
      select u.id, u.nickname, u.level, u.xp, u.credits, u.matches_played, u.created_at, u.role, u.idos_user_id,
        u.wallet_pubkey, u.wallet_linked_at, u.merged_into, m.nickname as merged_nick, u.guest_origin,
        u.spoils_balance::text as spoils_balance, u.spoils_balance_at, u.title, u.skin,
        (sc.sgt_mint is not null) as sgt, sc.skr_amount as skr
      from users u
      left join users m on m.id = u.merged_into
      left join seeker_checks sc on sc.wallet = u.wallet_pubkey
      where u.id = ${id}`)
  ).rows[0];

  let guestLevel = 0;
  if (!u) {
    const g = await db.execute<{ n: number }>(sql`select count(*)::int as n from raid_entries where user_id = ${id} and guest`);
    if (!num(g.rows[0]?.n)) return null;
  }
  const guest = !u;

  const todayMs = utcDayStartMs(nowMs);
  const calSince = new Date(todayMs - (CARD_CALENDAR_DAYS - 1) * DAY_MS);

  const [
    internal,
    mergedFrom,
    registeredAs,
    calendar,
    recent,
    exitKinds,
    entriesTotal,
    carried,
    pvp,
    credits,
    grants,
    grantStatus,
    items,
    stash,
    questDone,
    questSlots,
    ap,
    unlocks,
    bugs,
    survey,
    friends,
    party,
  ] = await Promise.all([
    db.execute<{ counted: boolean }>(sql`select ${countedActor(sql`${id}::uuid`)} as counted`),
    db.execute<{ id: string; nickname: string }>(sql`select id, nickname from users where merged_into = ${id} order by created_at`),
    guest
      ? db.execute<{ id: string; nickname: string }>(sql`select id, nickname from users where guest_origin = ${id} limit 1`)
      : Promise.resolve({ rows: [] as Array<{ id: string; nickname: string }> }),
    db.execute<{ day: string; n: number }>(sql`
      select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day, count(*)::int as n
      from raid_entries where user_id = ${id} and created_at >= ${calSince}
      group by 1`),
    db.execute<{
      entry_id: string;
      match_id: string;
      cycle_id: number;
      status: string;
      free_kit: boolean;
      guest: boolean;
      created_at: Date | string;
      exit: string | null;
      at: Date | string | null;
      on_map_ms: number | null;
      kills: number | null;
      npc_kills: number | null;
      boss_kills: number | null;
      credits: number | null;
      xp: number | null;
      killed_by: string | null;
      killed_role: number | null;
      level: number | null;
      has_replay: boolean;
    }>(sql`
      select e.entry_id, e.match_id, e.cycle_id, e.status, e.free_kit, e.guest, e.created_at,
        x.exit, x.at, x.on_map_ms, (x.report->>'kills')::int as kills, x.npc_kills, x.boss_kills, x.credits, x.xp,
        x.report->>'killedBy' as killed_by, (x.report->>'killedByRole')::int as killed_role,
        (x.report->>'level')::int as level,
        exists (select 1 from replays r where r.match_id = e.match_id) as has_replay
      from raid_entries e
      left join raid_exits x on x.entry_id = e.entry_id
      where e.user_id = ${id}
      order by e.created_at desc
      limit ${CARD_RAIDS}`),
    db.execute<{ exit: string; n: number }>(sql`
      select exit, count(*)::int as n from raid_exits where user_id = ${id} and carried_from is null group by 1 order by 2 desc`),
    db.execute<{ n: number }>(sql`select count(*)::int as n from raid_entries where user_id = ${id} and status <> 'voided'`),
    db.execute<{ n: number }>(sql`select count(*)::int as n from raid_exits where user_id = ${id} and carried_from is not null`),
    db.execute<{ n: number; ranked: number }>(sql`
      select count(*)::int as n, count(*) filter (where ranked)::int as ranked from pvp_kills where killer_id = ${id}`),
    db.execute<{ at: Date | string; delta: number; reason: string; ref_id: string; balance_after: number }>(sql`
      select at, delta, reason, ref_id, balance_after from credit_ledger where user_id = ${id} order by at desc, id desc limit 20`),
    db.execute<{ grant_id: string; day: string; quest_slot: number; status: string; amount_hint: number | null }>(sql`
      select grant_id, to_char(day, 'YYYY-MM-DD') as day, quest_slot, status, amount_hint
      from spoils_grants where user_id = ${id} order by day desc, quest_slot limit 20`),
    db.execute<{ status: string; n: number }>(sql`
      select status, count(*)::int as n from spoils_grants where user_id = ${id} group by 1 order by 2 desc`),
    db.execute<{ state: string; n: number }>(sql`
      select state::text as state, count(*)::int as n from items where owner_id = ${id} group by 1 order by 2 desc`),
    db.execute<{ n: number }>(sql`select coalesce(sum(qty), 0)::int as n from stash_stacks where user_id = ${id}`),
    db.execute<{ n: number; d7: number }>(sql`
      select count(*)::int as n, count(*) filter (where day >= ${dayKeyOf(todayMs - 6 * DAY_MS)}::date)::int as d7
      from quest_log where user_id = ${id}`),
    db.execute<{ slot: number; quest_id: string; progress: number; need: number; done_day: string | null }>(sql`
      select slot, quest_id, progress, need, done_day::text as done_day from quest_slots where user_id = ${id} order by slot`),
    db.execute<{ source: string; ap: number; awards: number }>(sql`
      select source, sum(ap)::int as ap, count(*)::int as awards from pass_ap_log where user_id = ${id} group by 1 order by 2 desc`),
    db.execute<{ reward_id: string; source: string; at: Date | string }>(sql`
      select reward_id, source, at from pass_unlocks where user_id = ${id} order by at desc`),
    db.execute<{ id: number; text: string; status: string; created_at: Date | string }>(sql`
      select id, text, status, created_at from bug_reports where user_id = ${id} order by created_at desc limit 50`),
    db.execute<{ answers: Record<string, string>; at: Date | string }>(sql`select answers, at from alpha_survey where user_id = ${id}`),
    db.execute<{ friends: number; pending: number }>(sql`
      select count(*) filter (where status = 'accepted')::int as friends, count(*) filter (where status = 'pending')::int as pending
      from friendships where user_lo = ${id} or user_hi = ${id}`),
    db.execute<{ size: number; leader: boolean }>(sql`
      select (select count(*) from party_members x where x.party_id = m.party_id)::int as size, (p.leader_id = m.user_id) as leader
      from party_members m join parties p on p.id = m.party_id where m.user_id = ${id}`),
  ]);

  // A guest's level comes from its newest exit report (always 0 for guests today, kept for safety).
  if (guest) guestLevel = num(recent.rows.find((r) => r.level !== null)?.level);

  const calCounts = calendar.rows.map((r) => ({ day: r.day, n: num(r.n) }));
  const apTotal = ap.rows.reduce((s, r) => s + num(r.ap), 0);
  const surveyRow = survey.rows[0];
  const partyRow = party.rows[0];
  const reg = registeredAs.rows[0];

  return {
    id,
    guest,
    internal: !internal.rows[0]?.counted,
    profile: {
      nickname: u?.nickname ?? null,
      level: u ? num(u.level) : guestLevel,
      xp: u ? num(u.xp) : 0,
      credits: u ? num(u.credits) : null,
      matchesPlayed: u ? num(u.matches_played) : null,
      createdAt: u ? ms(u.created_at) : ms(recent.rows.at(-1)?.created_at ?? null),
      admin: u?.role === "admin",
      idosUserId: u?.idos_user_id ?? null,
      wallet: shortWallet(u?.wallet_pubkey),
      walletLinkedAt: ms(u?.wallet_linked_at ?? null),
      seeker: u?.wallet_pubkey ? { sgt: Boolean(u.sgt), skr: Boolean(u.skr && u.skr !== "0") } : null,
      mergedInto: u?.merged_into ? { id: u.merged_into, nickname: u.merged_nick ?? "?" } : null,
      mergedFrom: mergedFrom.rows.map((r) => ({ id: r.id, nickname: r.nickname })),
      guestOrigin: u?.guest_origin ?? null,
      registeredAs: reg ? { id: reg.id, nickname: reg.nickname } : null,
      title: u?.title ?? null,
      skin: u?.skin ?? null,
    },
    activity: { firstDay: dayKeyOf(calSince.getTime()), lastDay: dayKeyOf(todayMs), days: calCounts },
    raids: {
      total: num(entriesTotal.rows[0]?.n),
      byExit: exitKinds.rows.map((r) => ({ exit: r.exit, n: num(r.n) })),
      carried: num(carried.rows[0]?.n),
      pvpKills: num(pvp.rows[0]?.n),
      pvpRanked: num(pvp.rows[0]?.ranked),
      recent: recent.rows.map((r) => ({
        entryId: r.entry_id,
        matchId: r.match_id,
        cycleId: num(r.cycle_id),
        status: r.status,
        freeKit: Boolean(r.free_kit),
        enteredAt: ms(r.created_at) ?? 0,
        exit: r.exit,
        exitAt: ms(r.at),
        onMapMs: r.on_map_ms === null ? null : num(r.on_map_ms),
        kills: r.kills === null ? null : num(r.kills),
        npcKills: r.npc_kills === null ? null : num(r.npc_kills),
        bossKills: r.boss_kills === null ? null : num(r.boss_kills),
        credits: r.credits === null ? null : num(r.credits),
        xp: r.xp === null ? null : num(r.xp),
        killedBy: r.killed_by,
        killedByRole: r.killed_role === null ? null : num(r.killed_role),
        hasReplay: Boolean(r.has_replay),
      })),
    },
    credits: credits.rows.map((r) => ({
      at: ms(r.at) ?? 0,
      delta: num(r.delta),
      reason: r.reason,
      refId: r.ref_id,
      balanceAfter: num(r.balance_after),
    })),
    spoils: {
      balance: u?.spoils_balance ?? null,
      balanceAt: ms(u?.spoils_balance_at ?? null),
      byStatus: grantStatus.rows.map((r) => ({ status: r.status, n: num(r.n) })),
      recent: grants.rows.map((r) => ({
        grantId: r.grant_id,
        day: r.day,
        questSlot: num(r.quest_slot),
        status: r.status,
        amountHint: r.amount_hint === null ? null : num(r.amount_hint),
      })),
    },
    items: items.rows.map((r) => ({ state: r.state, n: num(r.n) })),
    stash: num(stash.rows[0]?.n),
    quests: {
      done: num(questDone.rows[0]?.n),
      done7d: num(questDone.rows[0]?.d7),
      slots: questSlots.rows.map((r) => ({
        slot: num(r.slot),
        questId: r.quest_id,
        label: questDef(r.quest_id)?.label ?? r.quest_id,
        progress: num(r.progress),
        need: num(r.need),
        done: Boolean(r.done_day),
      })),
    },
    pass: {
      ap: apTotal,
      tier: passTierOf(apTotal),
      bySource: ap.rows.map((r) => ({ source: r.source, ap: num(r.ap), awards: num(r.awards) })),
      unlocks: unlocks.rows.map((r) => ({ rewardId: r.reward_id, source: r.source, at: ms(r.at) ?? 0 })),
    },
    bugs: bugs.rows.map((r) => ({ id: num(r.id), text: r.text, status: r.status, createdAt: ms(r.created_at) ?? 0 })),
    survey: surveyRow
      ? {
          at: ms(surveyRow.at) ?? 0,
          answers: ALPHA_SURVEY.filter((q) => surveyRow.answers?.[q.id]).map((q) => ({ q: q.text, a: surveyRow.answers[q.id]! })),
        }
      : null,
    social: {
      friends: num(friends.rows[0]?.friends),
      pending: num(friends.rows[0]?.pending),
      partySize: partyRow ? num(partyRow.size) : null,
      partyLeader: Boolean(partyRow?.leader),
    },
  };
}
