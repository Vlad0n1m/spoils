/**
 * The guild board v1 (WP-11, GS §3, §6.1, §6.8): computed from the journal (season_points), never from a
 * counter — `S(g, w)` is the sum of the counted rows (compensations included, held rows excluded) of g's
 * score holders (holders.ts, M-8) with guild_id = g; W = guildWeek(S) (P-13), the season score the best
 * BEST_WEEKS W (P-14); the order is compareGuilds (P-15: score ↓, reached_at ↑, donation points ↓, founded ↑,
 * id). season_guild_weeks is the cache the week close writes from the same functions (week-close.ts), and
 * the nightly invariant compares the two.
 *
 * Exports for the older callers: seasonLeaderboard / guildSeasonStanding (the /api/season DTO of the lobby's
 * Season tab and /season) and boardTopGuildIds (the top-10 checks of the guild actions and account merges).
 */
import { sql } from "drizzle-orm";
import {
  SEASON_RULES,
  compareGuilds,
  fmtOrdinal,
  guildWeek,
  seasonScore,
  tieLabel,
  tieStep,
  type GuildStanding,
  type TieStep,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { verifiedSql } from "./verified";
import { weekBounds, weekDateOf, weekNoOf, weekNoOfDate, type SeasonInfo, type SeasonKeys } from "./config";
import { holdersAt, lockOf, type HolderView } from "./holders";
import type { BoardDto, BoardRowDto, SeasonGuildRowDto, SeasonMemberDto } from "./types";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const DAY_MS = 86_400_000;
/** compareGuilds' tie steps, shallow to deep (P-15). */
const TIE_DEPTH: readonly TieStep[] = ["reached_at", "donate", "founded", "guild_id"];
const uuidArray = (ids: readonly string[]) => `{${ids.join(",")}}`;

/** A board read's season: the table's SeasonInfo (older callers may pass less; the rest defaults). */
export type BoardSeason = SeasonKeys & Partial<Omit<SeasonInfo, "id" | "pointsId">>;

function full(s: BoardSeason): SeasonInfo {
  return {
    id: s.id,
    pointsId: s.pointsId,
    name: s.name ?? s.pointsId,
    startsAt: s.startsAt ?? null,
    endsAt: s.endsAt ?? null,
    preseason: s.preseason ?? false,
    rosterLockAt: s.rosterLockAt ?? (s.preseason || s.endsAt == null ? null : s.endsAt - SEASON_RULES.ROSTER_LOCK_DAYS * DAY_MS),
    status: s.status ?? (s.preseason ? "preseason" : "live"),
    rulesVersion: s.rulesVersion ?? "",
    rulesSha256: s.rulesSha256 ?? null,
  };
}

/** One guild week from the journal. */
export interface GuildWeek {
  week: string;
  /** S: counted points of the score holders (compensations included). */
  s: number;
  /** The verified part of S. */
  bonus: number;
  /** Raw points of the original rows (what they would have been). */
  raw: number;
  /** W = guildWeek(S). */
  w: number;
  /** Counted donation (+ trophy) points. */
  donate: number;
  /** Time of the latest row that moved S. */
  lastAt: number | null;
  bySource: Record<string, number>;
  /** Not counted, by reason: zero_reason codes, `rule:<N>` compensations, `held`, `left` (M-4), `joined_after_lock`, `knee`. */
  notCounted: Record<string, number>;
}

/** A guild's standing from the journal. */
export interface GuildCalc {
  guildId: string;
  weeks: Map<string, GuildWeek>;
  score: number;
  donate: number;
  reachedAt: number | null;
}

const bump = (m: Record<string, number>, k: string, v: number) => {
  if (v !== 0) m[k] = (m[k] ?? 0) + v;
};

function weekOf(m: Map<string, GuildWeek>, week: string): GuildWeek {
  let w = m.get(week);
  if (!w) {
    w = { week, s: 0, bonus: 0, raw: 0, w: 0, donate: 0, lastAt: null, bySource: {}, notCounted: {} };
    m.set(week, w);
  }
  return w;
}

/** Holder pairs as the SQL unnests them. */
function pairs(h: HolderView, only: ReadonlySet<string> | null = null): { g: string; u: string } {
  const gs: string[] = [];
  const us: string[] = [];
  for (const [g, users] of h.score) {
    if (only && !only.has(g)) continue;
    for (const u of users) {
      gs.push(g);
      us.push(u);
    }
  }
  return { g: uuidArray(gs), u: uuidArray(us) };
}

const HELD = sql`(select distinct on (point_id) point_id, kind from season_point_marks order by point_id, at desc, id desc)`;

/**
 * The account a journal row (alias `p`) is matched to the score holders by (GS §5.7, M-8): its user_id, or — when an
 * account merge re-pointed it after the season's roster lock — the account the T−21 roster names (lock_user_id,
 * kept by the journal's trigger, migration 037). A merge never moves a frozen score: before the lock the holders
 * follow the merge (membership and history move to the primary), from the lock on the roster does not.
 */
export const HOLDER_KEY = sql`coalesce(p.lock_user_id, p.user_id)`;

/**
 * Every guild's weeks from the journal (module doc). `only` narrows to some guilds. Rows of non-holders with
 * guild_id = g are not counted: written before the roster lock — `left` (M-4: «Points of members who left are not
 * counted», only leaves before the lock), from the lock on — `joined_after_lock` (a member who is not in the T−21
 * roster brings the guild no points, GS §5.5).
 */
export async function guildCalcs(q: Q, season: SeasonInfo, holders: HolderView, only: ReadonlySet<string> | null = null): Promise<Map<string, GuildCalc>> {
  const p = pairs(holders, only);
  const one = only ? sql`and p.guild_id = any(${uuidArray([...only])}::uuid[])` : sql``;
  const lockAt = season.preseason || season.rosterLockAt === null ? null : lockOf(season);
  // A compensating row goes with the row it voids (a P-11 cut at the close of a week before the lock stays `left`).
  const late = lockAt === null
    ? sql`false`
    : sql`(h.user_id is null and coalesce((select o.at from season_points o where o.id = p.voids_id), p.at) >= ${new Date(lockAt)})`;
  const r = await q.execute<{
    guild_id: string; week: string; source: string; holder: boolean; held: boolean; comp: boolean; reason: string | null; rule: string | null;
    late: boolean; points: number; raw: number; last_at: Date | string | null;
  }>(sql`
    with h as (select * from unnest(${p.g}::uuid[], ${p.u}::uuid[]) as h(guild_id, user_id)),
    held as ${HELD}
    select p.guild_id::text as guild_id, to_char(p.week, 'YYYY-MM-DD') as week, p.source,
      (h.user_id is not null) as holder, coalesce(held.kind = 'hold', false) as held, (p.voids_id is not null) as comp,
      p.zero_reason as reason, p.rule, ${late} as late,
      coalesce(sum(p.points), 0)::bigint as points,
      coalesce(sum(p.raw_points), 0)::bigint as raw,
      max(p.at) filter (where p.points <> 0) as last_at
    from season_points p
    left join h on h.guild_id = p.guild_id and h.user_id = ${HOLDER_KEY}
    left join held on held.point_id = p.id
    where p.season_id = ${season.pointsId} and p.guild_id is not null ${one}
    group by 1, 2, 3, 4, 5, 6, 7, 8, 9`);
  const out = new Map<string, GuildCalc>();
  for (const x of r.rows) {
    const g = x.guild_id.toLowerCase();
    let c = out.get(g);
    if (!c) {
      c = { guildId: g, weeks: new Map(), score: 0, donate: 0, reachedAt: null };
      out.set(g, c);
    }
    const wk = weekOf(c.weeks, x.week);
    const points = Number(x.points);
    const raw = Number(x.raw);
    if (!x.holder) {
      bump(wk.notCounted, x.late ? "joined_after_lock" : "left", points);
      continue;
    }
    if (x.held) {
      bump(wk.notCounted, "held", points);
      continue;
    }
    wk.s += points;
    if (x.source === "verified_daily") wk.bonus += points;
    if (x.source === "donate" || x.source === "trophy") wk.donate += points;
    bump(wk.bySource, x.source, points);
    if (x.comp) bump(wk.notCounted, `rule:${x.rule ?? "?"}`, -points);
    else {
      wk.raw += raw;
      if (x.reason && raw > points) bump(wk.notCounted, x.reason, raw - points);
    }
    const at = x.last_at ? new Date(x.last_at).getTime() : null;
    if (at !== null && (wk.lastAt === null || at > wk.lastAt)) wk.lastAt = at;
  }
  for (const c of out.values()) {
    for (const wk of c.weeks.values()) {
      wk.s = Math.max(0, wk.s);
      wk.w = guildWeek(wk.s);
      bump(wk.notCounted, "knee", wk.s - wk.w);
      c.donate += wk.donate;
    }
    c.score = seasonScore([...c.weeks.values()].map((w) => w.w));
    c.reachedAt = [...c.weeks.values()].reduce<number | null>((a, w) => (w.lastAt !== null && (a === null || w.lastAt > a) ? w.lastAt : a), null);
  }
  return out;
}

/**
 * P-15 reached_at, exact (for guilds tied on score): the time of the row after which the season score never
 * changed — the guild's holder rows replayed in time order through the knee and the best weeks.
 */
export async function reachedAtOf(q: Q, season: SeasonInfo, holders: HolderView, guildId: string): Promise<number | null> {
  const users = [...(holders.score.get(guildId) ?? [])];
  if (users.length === 0) return null;
  const r = await q.execute<{ week: string; points: number; at: Date | string }>(sql`
    with held as ${HELD}
    select to_char(p.week, 'YYYY-MM-DD') as week, p.points, p.at from season_points p
    left join held on held.point_id = p.id
    where p.season_id = ${season.pointsId} and p.guild_id = ${guildId}::uuid and ${HOLDER_KEY} = any(${uuidArray(users)}::uuid[])
      and coalesce(held.kind, 'release') <> 'hold' and p.points <> 0
    order by p.at, p.id`);
  const s = new Map<string, number>();
  let score = 0;
  let reached: number | null = null;
  for (const x of r.rows) {
    s.set(x.week, (s.get(x.week) ?? 0) + Number(x.points));
    const next = seasonScore([...s.values()].map((v) => guildWeek(Math.max(0, v))));
    if (next !== score) {
      score = next;
      reached = new Date(x.at).getTime();
    }
  }
  return reached;
}

interface GuildMeta {
  guildId: string;
  tag: string;
  name: string;
  foundedAt: number;
  disbanded: boolean;
  members: number;
  verified: number;
  staff: boolean;
}

async function guildMeta(q: Q, season: SeasonKeys, ids: readonly string[]): Promise<Map<string, GuildMeta>> {
  const out = new Map<string, GuildMeta>();
  if (ids.length === 0) return out;
  const r = await q.execute<{ id: string; tag: string; name: string; created_at: Date | string; disbanded: boolean; members: number; verified: number; staff: boolean }>(sql`
    with staff as (select id from users where role = 'admin' union select actor_id from analytics_exclude)
    select g.id::text as id, g.tag, g.name, g.created_at, (g.disbanded_at is not null) as disbanded,
      (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
      (select count(*)::int from guild_members m where m.guild_id = g.id and ${verifiedSql(sql`m.user_id`, season.id)}) as verified,
      exists (select 1 from guild_members m where m.guild_id = g.id and (m.user_id in (select id from staff)
        or exists (select 1 from account_links l where l.linked and ((l.user_lo = m.user_id and l.user_hi in (select id from staff))
          or (l.user_hi = m.user_id and l.user_lo in (select id from staff)))))) as staff
    from guilds g where g.id = any(${uuidArray(ids)}::uuid[])`);
  for (const x of r.rows) {
    out.set(x.id.toLowerCase(), {
      guildId: x.id.toLowerCase(),
      tag: x.tag,
      name: x.name,
      foundedAt: new Date(x.created_at).getTime(),
      disbanded: Boolean(x.disbanded),
      members: Number(x.members),
      verified: Number(x.verified),
      staff: Boolean(x.staff),
    });
  }
  return out;
}

export type BoardScope = "season" | "week";

/** One ranked guild of a board read. */
export interface RankedGuild {
  pos: number;
  calc: GuildCalc;
  meta: GuildMeta;
  standing: GuildStanding;
  tie: TieStep | null;
  /** The scope's week (week scope) or the current week (season scope). */
  week: GuildWeek | null;
}

/** The season state of GS §6.5 at `at` (the preseason runs `live`; `final` once the admin made it final). */
export function seasonState(season: Pick<SeasonInfo, "endsAt" | "preseason" | "status">, at: number): "live" | "closing" | "review" | "provisional" | "final" {
  if (season.status === "final") return "final";
  if (season.preseason || season.endsAt === null || at < season.endsAt) return "live";
  const r = SEASON_RULES;
  if (at < season.endsAt + r.DONATE_GRACE_MS) return "closing";
  const prov = season.endsAt + r.REVIEW_DAYS * DAY_MS;
  if (at < prov) return "review";
  return "provisional";
}

/**
 * The board of `season` at `at`, ranked (P-15): scope `season` by the season score, `week` by W of the week
 * (`weekDate`, default the week of `at`). Guilds with nothing counted in the scope are left out.
 */
export async function rankBoard(
  q: Q,
  seasonIn: BoardSeason,
  opts: { at: number; scope?: BoardScope; weekDate?: string; holders?: HolderView } = { at: Date.now() },
): Promise<{ season: SeasonInfo; holders: HolderView; ranked: RankedGuild[]; weekDate: string }> {
  const season = full(seasonIn);
  const scope = opts.scope ?? "season";
  const holders = opts.holders ?? (await holdersAt(q, season, opts.at));
  const calcs = await guildCalcs(q, season, holders);
  const weekDate = opts.weekDate ?? weekDateOf(season, opts.at);
  const meta = await guildMeta(q, season, [...calcs.keys()]);
  const items: Array<{ calc: GuildCalc; meta: GuildMeta; standing: GuildStanding; week: GuildWeek | null }> = [];
  for (const c of calcs.values()) {
    const m = meta.get(c.guildId);
    if (!m) continue;
    const wk = c.weeks.get(weekDate) ?? null;
    const score = scope === "season" ? c.score : (wk?.w ?? 0);
    if (score <= 0) continue;
    items.push({
      calc: c,
      meta: m,
      week: wk,
      standing: {
        guildId: c.guildId,
        score,
        reachedAt: scope === "season" ? c.reachedAt : (wk?.lastAt ?? null),
        donatePoints: scope === "season" ? c.donate : (wk?.donate ?? 0),
        foundedAt: m.foundedAt,
      },
    });
  }
  // Exact reached_at only where it decides (equal scores, season scope).
  if (scope === "season") {
    const byScore = new Map<number, typeof items>();
    for (const it of items) byScore.set(it.standing.score, [...(byScore.get(it.standing.score) ?? []), it]);
    for (const group of byScore.values()) {
      if (group.length < 2) continue;
      for (const it of group) it.standing.reachedAt = await reachedAtOf(q, season, holders, it.calc.guildId);
    }
  }
  items.sort((a, b) => compareGuilds(a.standing, b.standing));
  // The tie hint names the deepest step that placed the guild among its equal-score neighbours.
  const depth = (t: TieStep | null) => (t === null ? -1 : TIE_DEPTH.indexOf(t));
  const ranked = items.map((it, k) => {
    const prev = items[k - 1];
    const next = items[k + 1];
    const a = prev ? tieStep(prev.standing, it.standing) : null;
    const b = next ? tieStep(it.standing, next.standing) : null;
    const tie = depth(a) >= depth(b) ? a : b;
    return { pos: k + 1, ...it, tie };
  });
  return { season, holders, ranked, weekDate };
}

/** The board's first `n` guild ids (lower-case) at `at`: the top-10 checks (guild actions, account merges). */
export async function boardTopGuildIds(q: Q, season: BoardSeason, n: number, at: number = Date.now()): Promise<string[]> {
  const b = await rankBoard(q, season, { at });
  return b.ranked.slice(0, Math.max(0, n)).map((r) => r.calc.guildId);
}

/** Prize column of the board (GS §6.1): `1st` / `2nd` / `3rd` / `4–10`, or why not. */
export function prizeStatusLabel(i: { prizeRank: number | null; staff: boolean; disbanded: boolean; removedRule: string | null; recipients: number | null }): string | null {
  if (i.removedRule) return `Removed: rule ${i.removedRule}`;
  if (i.disbanded) return "Disbanded";
  if (i.staff) return "Staff guild — no prize";
  if (i.prizeRank === null || i.prizeRank > SEASON_RULES.TOP_PLACES) return null;
  if (i.recipients === 0) return "No prize recipients";
  const [from, to] = SEASON_RULES.PRIZE.COSMETIC_PLACES;
  return i.prizeRank < from ? fmtOrdinal(i.prizeRank) : `${from}–${to}`;
}

/** Guilds removed at the review (season_results, `Removed: rule N`): guild id → rule. */
async function removedRules(q: Q, season: SeasonKeys): Promise<Map<string, string>> {
  const removed = await q.execute<{ guild_id: string; rule: string | null }>(sql`
    select guild_id::text as guild_id, rule from season_results where season_id = ${season.pointsId} and status = 'removed'`);
  return new Map(removed.rows.map((x) => [x.guild_id.toLowerCase(), x.rule ?? "?"] as const));
}

/**
 * Prize places (GS §7.2) of a ranked board: guild id → place 1, 2, … in board order, skipping staff, disbanded
 * and removed guilds; none in the preseason. `removed` — removedRules, if the caller has it.
 */
export async function prizePlaces(q: Q, season: SeasonInfo, ranked: readonly RankedGuild[], removed?: Map<string, string>): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (season.preseason) return out;
  const rm = removed ?? (await removedRules(q, season));
  let n = 0;
  for (const r of ranked) if (!r.meta.staff && !r.meta.disbanded && !rm.has(r.calc.guildId)) out.set(r.calc.guildId, ++n);
  return out;
}

/** The guilds of the SPOILS / NFT places (1…PRIZE.POOL_BPS.length): the only ones whose holders block by Z-7. */
export function nftPlaceGuilds(places: ReadonlyMap<string, number>): string[] {
  return [...places].filter(([, p]) => p <= SEASON_RULES.PRIZE.POOL_BPS.length).map(([g]) => g);
}

/**
 * The public board DTO (GS §6.8). `eligible` — prize-eligible members per guild (claims.ts), computed by the
 * caller for the rows it shows (null where not computed); it gets the prize places too (Z-7 blocking). `limit`
 * rows from the top, plus the rows of `include` guilds below it (GS §6.1: the player's own row at the bottom).
 * `board` — the same rankBoard read if the caller has it; `honor: false` skips last week's honour read.
 */
export async function boardDto(
  q: Q,
  seasonIn: BoardSeason,
  opts: {
    at: number;
    scope: BoardScope;
    week: "current" | "prev";
    limit?: number;
    include?: readonly string[];
    honor?: boolean;
    board?: Awaited<ReturnType<typeof rankBoard>>;
    eligible?: (guildIds: string[], b: Awaited<ReturnType<typeof rankBoard>>, places: Map<string, number>) => Promise<Map<string, number>>;
  },
): Promise<BoardDto> {
  const season = full(seasonIn);
  const curNo = weekNoOf(season, opts.at);
  const weekNo = opts.scope === "week" && opts.week === "prev" ? Math.max(1, curNo - 1) : curNo;
  const weekStart = weekBounds(season, weekNo).start;
  const weekDate = weekDateOf(season, weekStart);
  const b = opts.board && opts.board.weekDate === weekDate ? opts.board : await rankBoard(q, season, { at: opts.at, scope: opts.scope, weekDate });
  const limit = Math.max(0, opts.limit ?? SEASON_RULES.BOARD.TOP);
  const include = new Set((opts.include ?? []).map((g) => g.toLowerCase()));
  const shown = [...b.ranked.slice(0, limit), ...b.ranked.slice(limit).filter((r) => include.has(r.calc.guildId))];
  const removedRule = await removedRules(q, season);
  const places = await prizePlaces(q, season, b.ranked, removedRule);
  // GS §2.8: PvP stays provisional until its week is closed (P-12 cuts at the close; the digest row is the mark).
  const closedRows = await q.execute<{ week: string }>(sql`
    select to_char(week, 'YYYY-MM-DD') as week from season_week_digests where season_id = ${season.pointsId}`);
  const closedWeeks = new Set(closedRows.rows.map((x) => x.week));
  const eligible = opts.eligible ? await opts.eligible(shown.map((r) => r.calc.guildId), b, places) : new Map<string, number>();
  const yesterday = new Date(Math.floor(opts.at / DAY_MS) * DAY_MS - DAY_MS).toISOString().slice(0, 10);
  const prev = await q.execute<{ guild_id: string; pos: number }>(sql`
    select guild_id::text as guild_id, pos from season_board_daily where season_id = ${season.pointsId} and day = ${yesterday}::date`);
  const prevPos = new Map(prev.rows.map((x) => [x.guild_id.toLowerCase(), Number(x.pos)] as const));
  const rows: BoardRowDto[] = shown.map((r) => {
    const g = r.calc.guildId;
    const rule = removedRule.get(g) ?? null;
    const rank = places.get(g) ?? null;
    const wk = r.week;
    const seasonNot: Record<string, number> = {};
    const seasonBy: Record<string, number> = {};
    let rawS = 0;
    let pvpOpen = 0;
    for (const w of r.calc.weeks.values()) {
      for (const [k, v] of Object.entries(w.notCounted)) bump(seasonNot, k, v);
      for (const [k, v] of Object.entries(w.bySource)) bump(seasonBy, k, v);
      rawS += w.s;
      if (!closedWeeks.has(w.week)) pvpOpen += w.bySource.pvp ?? 0;
    }
    if (opts.scope === "season") {
      const counted = r.calc.score;
      const weeksSum = [...r.calc.weeks.values()].reduce((n, w) => n + w.w, 0);
      bump(seasonNot, "best_weeks", weeksSum - counted);
    }
    const eligibleN = eligible.get(g);
    return {
      pos: r.pos,
      guildId: g,
      tag: r.meta.tag,
      name: r.meta.name,
      disbanded: r.meta.disbanded,
      staff: r.meta.staff,
      baseLevel: null,
      members: r.meta.members,
      verified: r.meta.verified,
      homeServer: null,
      prizeEligible: eligibleN ?? null,
      prizeRank: rank !== null && rank <= SEASON_RULES.TOP_PLACES ? rank : null,
      prizeStatus: season.preseason
        ? null
        : prizeStatusLabel({ prizeRank: rank, staff: r.meta.staff, disbanded: r.meta.disbanded, removedRule: rule, recipients: eligibleN ?? null }),
      counted: opts.scope === "season" ? r.calc.score : (wk?.w ?? 0),
      raw: opts.scope === "season" ? rawS : (wk?.s ?? 0),
      w: wk?.w ?? 0,
      s: wk?.s ?? 0,
      bySource: opts.scope === "season" ? seasonBy : { ...(wk?.bySource ?? {}) },
      pvpProvisional: Math.max(0, opts.scope === "season" ? pvpOpen : closedWeeks.has(weekDate) ? 0 : (wk?.bySource.pvp ?? 0)),
      notCounted: opts.scope === "season" ? seasonNot : { ...(wk?.notCounted ?? {}) },
      trend: prevPos.has(g) ? prevPos.get(g)! - r.pos : null,
      tie: r.tie,
      tieLabel: r.tie ? tieLabel(r.tie) : null,
    };
  });
  // Honour of the week (GS §6.1): the top HONOR_PLACES of last week wear `Week N · #k` for HONOR_DAYS (no SPOILS).
  const honor: BoardDto["honor"] = [];
  if (curNo > 1 && opts.honor !== false) {
    const prevNo = curNo - 1;
    const prevEnd = weekBounds(season, prevNo).end;
    if (opts.at < prevEnd + SEASON_RULES.BOARD.HONOR_DAYS * DAY_MS) {
      const last = await rankBoard(q, season, { at: opts.at, scope: "week", weekDate: weekDateOf(season, weekBounds(season, prevNo).start), holders: b.holders });
      for (const r of last.ranked.slice(0, SEASON_RULES.BOARD.HONOR_PLACES)) {
        honor.push({ guildId: r.calc.guildId, tag: r.meta.tag, place: r.pos, weekNo: prevNo, label: `Week ${prevNo} · #${r.pos}` });
      }
    }
  }
  return {
    season: { id: season.pointsId, name: season.name, startsAt: season.startsAt, endsAt: season.endsAt, preseason: season.preseason },
    honor,
    rulesVersion: season.rulesVersion,
    scope: opts.scope,
    weekNo,
    weekStart,
    weekClosed: closedWeeks.has(weekDate),
    state: seasonState(season, opts.at),
    rosterLocked: !season.preseason && season.rosterLockAt !== null && opts.at >= season.rosterLockAt,
    updatedAt: opts.at,
    rows,
  };
}

// ---------------------------------------------------------------------------- the /api/season DTO (lobby, /season)

/** The top of the board (legacy DTO) and the caller's guild row. */
export async function seasonLeaderboard(
  q: Q,
  season: BoardSeason,
  me: string | null,
  limit: number = SEASON_RULES.BOARD.TOP,
  at: number = Date.now(),
): Promise<{ rows: SeasonGuildRowDto[]; mine: SeasonGuildRowDto | null }> {
  const b = await rankBoard(q, season, { at });
  const toRow = (r: RankedGuild): SeasonGuildRowDto => ({
    rank: r.pos,
    tag: r.meta.tag,
    name: r.meta.name,
    points: r.calc.score,
    members: r.meta.members,
    verified: r.meta.verified,
    tie: r.tie,
    tieLabel: r.tie ? tieLabel(r.tie) : null,
  });
  const live = b.ranked.filter((r) => !r.meta.disbanded);
  const rows = live.slice(0, limit).map(toRow);
  let mine: SeasonGuildRowDto | null = null;
  if (me) {
    const g = await q.execute<{ guild_id: string; tag: string; name: string; members: number; verified: number }>(sql`
      select g.id::text as guild_id, g.tag, g.name,
        (select count(*)::int from guild_members m where m.guild_id = g.id) as members,
        (select count(*)::int from guild_members m where m.guild_id = g.id and ${verifiedSql(sql`m.user_id`, season.id)}) as verified
      from guild_members gm join guilds g on g.id = gm.guild_id and g.disbanded_at is null where gm.user_id = ${me}::uuid`);
    const x = g.rows[0];
    if (x) {
      const r = live.find((y) => y.calc.guildId === x.guild_id.toLowerCase());
      mine = r ? toRow(r) : { rank: null, tag: x.tag, name: x.name, points: 0, members: Number(x.members), verified: Number(x.verified), tie: null, tieLabel: null };
    }
  }
  return { rows, mine };
}

/**
 * A guild's standing for its members (legacy DTO): the season score, this week's raid points, the verified
 * bonus and W, each member's contribution — their share of each counted week, Σ c × W / S (rounded down; GS
 * «Вклад участника» without the Z-1 pass filter of the prize split). Former members whose rows still count
 * (kicked, or after the roster lock) are listed too.
 */
export async function guildSeasonStanding(
  q: Q,
  seasonIn: BoardSeason,
  guildId: string,
  me: string,
  now: number,
): Promise<{ points: number; weekPoints: number; weekBonus: number; weekCounted: number; weekStart: number; weekEnd: number; members: SeasonMemberDto[]; mine: number }> {
  const season = full(seasonIn);
  const g = guildId.toLowerCase();
  const holders = await holdersAt(q, season, now);
  const calc = (await guildCalcs(q, season, holders, new Set([g]))).get(g) ?? null;
  const weekDate = weekDateOf(season, now);
  const wk = calc?.weeks.get(weekDate) ?? null;
  const holderIds = [...(holders.score.get(g) ?? [])];
  const m = await q.execute<{ user_id: string; nickname: string; week: string | null; c: number | null; verified: boolean; member: boolean }>(sql`
    with people as (
      select user_id from guild_members where guild_id = ${g}::uuid
      union select unnest(${uuidArray(holderIds)}::uuid[])
    ), held as ${HELD}, mine as (
      select ${HOLDER_KEY} as user_id, to_char(p.week, 'YYYY-MM-DD') as week, sum(p.points)::bigint as c from season_points p
      left join held on held.point_id = p.id
      where p.season_id = ${season.pointsId} and p.guild_id = ${g}::uuid and coalesce(held.kind, 'release') <> 'hold'
        and ${HOLDER_KEY} = any(${uuidArray(holderIds)}::uuid[])
      group by 1, 2
    )
    select u.id::text as user_id, u.nickname, mine.week, mine.c, ${verifiedSql(sql`u.id`, season.id)} as verified,
      exists (select 1 from guild_members gm where gm.user_id = u.id and gm.guild_id = ${g}::uuid) as member
    from people p join users u on u.id = p.user_id left join mine on mine.user_id = p.user_id`);
  const per = new Map<string, { nickname: string; points: number; verified: boolean; member: boolean }>();
  for (const x of m.rows) {
    const u = x.user_id.toLowerCase();
    const cur = per.get(u) ?? { nickname: x.nickname, points: 0, verified: Boolean(x.verified), member: Boolean(x.member) };
    if (x.week && x.c !== null) {
      const w = calc?.weeks.get(x.week);
      const c = Number(x.c);
      cur.points += w && w.s > 0 && w.w < w.s ? Math.floor((c * w.w) / w.s) : c;
    }
    per.set(u, cur);
  }
  const self = me.toLowerCase();
  const members: SeasonMemberDto[] = [...per.entries()]
    .map(([u, v]) => ({ nickname: v.nickname, points: v.points, verified: v.verified, member: v.member, you: u === self }))
    .sort((a, b) => b.points - a.points || (a.nickname < b.nickname ? -1 : a.nickname > b.nickname ? 1 : 0));
  const bounds = weekBounds(season, weekNoOfDate(season, weekDate));
  return {
    points: calc?.score ?? 0,
    weekPoints: wk ? wk.s - wk.bonus : 0,
    weekBonus: wk?.bonus ?? 0,
    weekCounted: wk?.w ?? 0,
    weekStart: bounds.start,
    weekEnd: bounds.end,
    members,
    mine: members.find((x) => x.you)?.points ?? 0,
  };
}
