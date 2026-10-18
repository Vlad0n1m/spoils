/**
 * The season points of one raid session (WP-11, GS §2–§3): applyExit (lib/inventory/raids.ts) calls
 * `awardSessionPoints` inside its transaction for a registered player's exit of a live raid. Rows are built by
 * points.ts from the session (session-summary.ts — the Steppe's one-leg adapter until WP-8's legs) and the
 * journal, and written whole, also with 0 (zero_reason). Order: extract, boss, each kill (judged against the
 * rows already written, so two kills of one victim in one exit count once), the verified daily bonus.
 *
 * - Season: the `seasons` row holding the exit time (config.ts); nothing after its end or before its start.
 * - P-1 / §5.8 / §8.4: points.ts p1Verdict — staff (users.role admin, analytics_exclude, or directly linked to
 *   one of those, account_links), a live no_points / ban of this season (seasonSanctionKinds).
 * - P-7: the victim's session (the entry this kill ended, victimSession), the kill's UTC day for the day limits
 *   (counted = a pvp row with points > 0), the pair limit by the guilds of the two sessions, the victim guild's
 *   legitimacy (≥ PVP.LEGIT_MIN_POINTS counted non-PvP points over PVP.LEGIT_WINDOW_DAYS before the kill).
 * - P-8: once a UTC day per member (ref `<season>:<day>:<user>`), only for the session's counted guild.
 * - P-11: season_user_weeks of the account, locked per week (the only row an exit locks — no hot row per
 *   guild); a row past ACCOUNT_WEEK_MAX keeps what fits (`account_week_max`).
 * - P-10: a row above rowCap counts 0 (`row_cap`) and alerts. §8.7: with economy_params.season_points_paused
 *   every new row gets a `hold` mark (season_point_marks).
 * - P-2: the session's raid-found uniques (scoredItemIds) get items.scored_at with the extract row that counts them.
 * Locks, always in this order: the victims' advisory locks (sorted), the guild-pair-day advisory locks of P-7
 * (sorted), the account's week rows (sorted), the guild-day advisory lock of P-8. Idempotent: season_points is
 * unique on (source, ref_id), and applyExit runs
 * once per exit (raid_exits).
 */
import { sql } from "drizzle-orm";
import { SEASON_RULES, accountWeekCredit, seasonDay, type TileTier, type ZeroReason } from "@extract/shared";
import type { Tx } from "../inventory/db";
import { seasonSanctionKinds } from "../integrity/sanctions";
import { sendAlert } from "../integrity/alert";
import { PARAM_SEASON_POINTS_PAUSED, PAUSE_HOLD_NOTE, pointsPaused } from "./marks";
import { seasonAt, seasonOpen, weekDateOf, type SeasonInfo } from "./config";
import { p1Verdict, pvpRow, bossRow, extractRow, verifiedRow, type KillContext, type P1Verdict, type PointRowDraft } from "./points";
import { steppeSummary, type SessionKill, type SessionSummary, type SteppeExit } from "./session-summary";
import { passStatus } from "./verified";
import { ensureUserWeek } from "./user-weeks";

export { PARAM_SEASON_POINTS_PAUSED };

const DAY_MS = 86_400_000;
/**
 * Advisory lock namespaces: the P-7 victim day (one counted death a victim a day), the P-8 guild day and the P-7
 * guild pair day (PAIR_DAILY). 727_103 / 727_104 are the roster lock (roster-lock.ts) and the season week (marks.ts).
 */
const VICTIM_LOCK_NS = 727_101;
const VERIFIED_LOCK_NS = 727_102;
const PAIR_LOCK_NS = 727_105;

/** Counted points of the session by source (rows actually written). */
export type ExitPoints = Partial<Record<"extract" | "boss" | "pvp" | "verified_daily", number>>;

const utcDay = (ms: number): { from: Date; to: Date } => {
  const from = Math.floor(ms / DAY_MS) * DAY_MS;
  return { from: new Date(from), to: new Date(from + DAY_MS) };
};

/** §5.8: staff — an admin, an analytics-excluded account, or an account directly linked to one of them. */
export async function isStaff(tx: Pick<Tx, "execute">, userId: string): Promise<boolean> {
  const r = await tx.execute<{ staff: boolean }>(sql`
    with staff as (
      select id from users where role = 'admin' union select actor_id from analytics_exclude
    )
    select (
      ${userId}::uuid in (select id from staff)
      or exists (select 1 from account_links l where l.linked
        and ((l.user_lo = ${userId}::uuid and l.user_hi in (select id from staff))
          or (l.user_hi = ${userId}::uuid and l.user_lo in (select id from staff))))
    ) as staff`);
  return Boolean(r.rows[0]?.staff);
}

/**
 * The victim's session (the entry this kill ended) and the kill's time (GS P-7, WP-1's rule): the victim's
 * death in this shard during the killer's session whose report names this killer; else the victim's active
 * entry; else a death in the killer's session; else the latest entry before the exit. WP-8: a kill whose pvp_kills
 * row names the victim's session (victim_entry_id, from the killer's report — every hex leg) and its time (killed_at)
 * is read from that entry and nothing is guessed: the guild snapshot of THAT session, the kill time, the victim's time
 * on the map before the kill = killed_at − the session's lobby entry (W's clock, across its hops). The guess stays
 * only for reports without the field (an older server). The victim's time on the map before the kill
 * (P-7 ≥ VICTIM_MIN_SESSION_MS): its settled death's on_map_ms, else the shard clock — the killer's exit (its
 * entry's at_ms + its time on the map) less the victim's admission (at_ms).
 */
async function victimSession(
  tx: Tx,
  victimId: string,
  matchId: string,
  killer: { nickname: string | null; enteredAt: Date },
  now: Date,
  killId?: number,
): Promise<{ guildId: string | null; guildCreatedAt: number | null; killedAt: number; atMs: number | null; diedOnMapMs: number | null; freeKit: boolean }> {
  if (killId !== undefined) {
    const k = await tx.execute<{ guild_id: string | null; created_at: Date | string | null; entered_at: Date | string; killed_at: Date | string; at_ms: number; free_kit: boolean }>(sql`
      select e.guild_id::text as guild_id, g.created_at, e.created_at as entered_at, k.killed_at, e.at_ms, e.free_kit
      from pvp_kills k
      join raid_entries e on e.entry_id = k.victim_entry_id
      left join guilds g on g.id = e.guild_id and g.disbanded_at is null
      where k.id = ${killId} and k.victim_entry_id is not null and k.killed_at is not null`);
    const x = k.rows[0];
    if (x) {
      const killedAt = Math.min(new Date(x.killed_at).getTime(), now.getTime());
      return {
        guildId: x.guild_id ? String(x.guild_id).toLowerCase() : null,
        guildCreatedAt: x.created_at ? new Date(x.created_at).getTime() : null,
        killedAt,
        atMs: Number(x.at_ms),
        diedOnMapMs: Math.max(0, killedAt - new Date(x.entered_at).getTime()),
        freeKit: Boolean(x.free_kit),
      };
    }
  }
  const inKillerSession = sql`x.exit = 'dead' and x.at >= ${killer.enteredAt} and x.at <= ${now}`;
  const r = await tx.execute<{ guild_id: string | null; created_at: Date | string | null; pick: number; died_at: Date | string | null; at_ms: number; on_map_ms: number | null; free_kit: boolean }>(sql`
    select e.guild_id::text as guild_id, g.created_at, x.at as died_at, e.at_ms, x.on_map_ms, e.free_kit,
      case
        when ${inKillerSession} and x.report->>'killedBy' = ${killer.nickname ?? ""}
          and coalesce(x.report->>'killedByRole', '0') = '0' then 0
        when e.status = 'active' then 1
        when ${inKillerSession} then 2
        else 3
      end as pick
    from raid_entries e
    left join raid_exits x on x.entry_id = e.entry_id
    left join guilds g on g.id = e.guild_id and g.disbanded_at is null
    where e.user_id = ${victimId}::uuid and e.match_id = ${matchId}::uuid and e.created_at <= ${now}
    order by pick, e.created_at desc
    limit 1`);
  const x = r.rows[0];
  const pick = Number(x?.pick ?? 3);
  const died = (pick === 0 || pick === 2) && x?.died_at ? new Date(x.died_at).getTime() : null;
  const nowMs = now.getTime();
  return {
    guildId: x?.guild_id ? String(x.guild_id).toLowerCase() : null,
    guildCreatedAt: x?.created_at ? new Date(x.created_at).getTime() : null,
    killedAt: died !== null && died <= nowMs ? died : nowMs,
    atMs: x ? Number(x.at_ms) : null,
    diedOnMapMs: died !== null && x?.on_map_ms !== null && x?.on_map_ms !== undefined ? Number(x.on_map_ms) : null,
    freeKit: x ? Boolean(x.free_kit) : true,
  };
}

/** Counted kills (pvp rows with points > 0) in `day`: of one victim (any killer), of one killer, of one guild pair. */
async function countedKills(
  tx: Tx,
  who: { victimId: string } | { killerId: string } | { killerGuildId: string; victimGuildId: string },
  day: { from: Date; to: Date },
  /** The season and week of the kill: the killer and pair counts read through season_points_user_week_idx / _guild_idx. */
  at: { seasonId: string; week: string },
): Promise<number> {
  if ("victimId" in who) {
    const r = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from pvp_kills k
      join season_points p on p.source = 'pvp' and p.ref_id = 'kill:' || k.id::text and p.points > 0
      where k.victim_id = ${who.victimId}::uuid and k.at >= ${day.from} and p.at >= ${day.from} and p.at < ${day.to}`);
    return Number(r.rows[0]?.n ?? 0);
  }
  const r = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from season_points p
    where p.season_id = ${at.seasonId} and p.source = 'pvp' and p.points > 0 and p.voids_id is null and p.at >= ${day.from} and p.at < ${day.to}
      and ${"killerId" in who
        ? sql`p.user_id = ${who.killerId}::uuid and p.week = ${at.week}::date`
        : sql`p.guild_id = ${who.killerGuildId}::uuid and p.victim_guild_id = ${who.victimGuildId}::uuid`}`);
  return Number(r.rows[0]?.n ?? 0);
}

/** Counted non-PvP points of guild g in the window before `at`, any season (P-7 legitimacy; season_points_guild_at_idx). */
async function guildNonPvp(tx: Tx, guildId: string, at: number): Promise<number> {
  const from = new Date(at - SEASON_RULES.PVP.LEGIT_WINDOW_DAYS * DAY_MS);
  const r = await tx.execute<{ s: number }>(sql`
    select coalesce(sum(points), 0)::int as s from season_points
    where guild_id = ${guildId}::uuid and source <> 'pvp' and at >= ${from} and at < ${new Date(at)}`);
  return Number(r.rows[0]?.s ?? 0);
}

interface UserWeek {
  counted: number;
  raw: number;
}

/** P-11: the account's week rows, created and locked in week order. */
async function lockUserWeeks(tx: Tx, seasonId: string, userId: string, weeks: readonly string[]): Promise<Map<string, UserWeek>> {
  const out = new Map<string, UserWeek>();
  for (const w of [...new Set(weeks)].sort()) {
    await ensureUserWeek(tx, seasonId, userId, w);
    const r = await tx.execute<{ counted: number; raw: number }>(sql`
      select counted, raw from season_user_weeks where season_id = ${seasonId} and user_id = ${userId}::uuid and week = ${w}::date for update`);
    out.set(w, { counted: Number(r.rows[0]?.counted ?? 0), raw: Number(r.rows[0]?.raw ?? 0) });
  }
  return out;
}

interface WriteCtx {
  season: SeasonInfo;
  userId: string;
  weeks: Map<string, UserWeek>;
  paused: boolean;
  now: Date;
}

/** Writes one row (P-11 applied here); returns the counted points written (0 when the ref was already on record). */
async function writeRow(tx: Tx, c: WriteCtx, d: PointRowDraft): Promise<{ written: boolean; points: number }> {
  const week = weekDateOf(c.season, d.at);
  const uw = c.weeks.get(week) ?? (await lockUserWeeks(tx, c.season.pointsId, c.userId, [week])).get(week)!;
  c.weeks.set(week, uw);
  let points = Math.max(0, Math.floor(d.points));
  let reason: ZeroReason | null = d.reason;
  if (points > 0) {
    const credit = accountWeekCredit(points, uw.counted);
    if (credit.points < points) {
      points = credit.points;
      reason = "account_week_max";
    }
  }
  const raw = Math.max(points, Math.floor(d.raw));
  const ins = await tx.execute<{ id: number }>(sql`
    insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at, tier, leg_no, zero_reason, victim_guild_id)
    values (${c.season.pointsId}, ${d.guildId}::uuid, ${c.userId}::uuid, ${d.source}, ${d.ref}, ${raw}, ${points}, ${week}::date,
      ${new Date(d.at)}, ${d.tier}, ${d.legNo}, ${reason}, ${d.victimGuildId ?? null}::uuid)
    on conflict (source, ref_id) do nothing returning id`);
  const id = ins.rows[0]?.id;
  if (id === undefined) return { written: false, points: 0 };
  uw.counted += points;
  uw.raw += raw;
  await tx.execute(sql`
    update season_user_weeks set counted = ${uw.counted}, raw = ${uw.raw}, updated_at = ${c.now}
    where season_id = ${c.season.pointsId} and user_id = ${c.userId}::uuid and week = ${week}::date`);
  if (c.paused) {
    await tx.execute(sql`
      insert into season_point_marks (point_id, kind, rule, note, at) values (${Number(id)}, 'hold', '§8.7', ${PAUSE_HOLD_NOTE}, ${c.now})`);
  }
  if (reason === "row_cap") {
    void sendAlert(`season: row over its ceiling (P-10) — ${d.source} ${d.ref} raw ${d.raw}, user ${c.userId}`);
  }
  return { written: true, points };
}

/**
 * All season points of one Steppe exit (module doc). `x` — the exit as applyExit settles it. Returns the counted
 * points written by source (empty outside a season).
 */
export async function awardSessionPoints(tx: Tx, x: SteppeExit): Promise<ExitPoints> {
  const nowMs = x.now.getTime();
  const season = await seasonAt(tx, nowMs);
  if (!seasonOpen(season, nowMs)) return {};
  // Every kill of this exit (recordPvpKills wrote them just before, ranked or not), plus any ranked kill the
  // caller names that is not a pvp_kills row of this entry (none in practice).
  const k = await tx.execute<{ id: number; victim_id: string; ranked: boolean; tier: number | null; leg_no: number | null }>(sql`
    select id, victim_id::text as victim_id, ranked, tier, leg_no from pvp_kills where entry_id = ${x.entryId}::uuid and killer_id = ${x.userId}::uuid order by id`);
  // WP-8: the tier of the tile and the killer's leg of each kill (a hex session's kills happen on its legs' tiles;
  // pvp_kills.leg_no is raid_kills.leg_no, the season rows count legs from 1).
  const killTier = new Map<number, TileTier>();
  const killLeg = new Map<number, number>();
  for (const r of k.rows) {
    if (r.tier && r.tier >= 1 && r.tier <= 4) killTier.set(Number(r.id), Number(r.tier) as TileTier);
    if (r.leg_no !== null && r.leg_no !== undefined && Number.isFinite(Number(r.leg_no))) killLeg.set(Number(r.id), Number(r.leg_no) + 1);
  }
  const seen = new Set(k.rows.map((r) => Number(r.id)));
  const ranked = [...k.rows.filter((r) => r.ranked).map((r) => ({ killId: Number(r.id), victimId: r.victim_id })), ...x.rankedKills.filter((r) => !seen.has(r.killId))];
  const unranked = k.rows.filter((r) => !r.ranked).map((r) => ({ killId: Number(r.id), victimId: r.victim_id }));
  return awardSummary(tx, steppeSummary({ ...x, rankedKills: ranked }, unranked, killTier, killLeg), season);
}

/** The rows of one session summary in `season` (the engine; WP-8's leg summaries call this directly). */
export async function awardSummary(tx: Tx, s: SessionSummary, season: SeasonInfo): Promise<ExitPoints> {
  const now = new Date(s.exitAt);
  const userId = s.userId.toLowerCase();
  const staff = await isStaff(tx, userId);
  const sanctions = await seasonSanctionKinds(tx, season.pointsId, [userId], now);
  const member = await tx.execute<{ guild_id: string; joined_at: Date | string }>(sql`
    select m.guild_id::text as guild_id, m.joined_at from guild_members m join guilds g on g.id = m.guild_id
    where m.user_id = ${userId}::uuid and g.disbanded_at is null`);
  const mem = member.rows[0] ? { guildId: String(member.rows[0].guild_id).toLowerCase(), joinedAt: new Date(member.rows[0].joined_at).getTime() } : null;
  const kinds = sanctions.get(userId) ?? [];
  const p1: P1Verdict = p1Verdict({
    entryGuildId: s.entryGuildId,
    member: mem,
    enteredAt: s.enteredAt,
    level: s.level,
    staff,
    sanctioned: kinds.includes("no_points") || kinds.includes("ban"),
  });

  // P-7: one counted death a victim a day — two killers of one victim settling at once take turns here.
  const kills: SessionKill[] = s.kills;
  for (const v of [...new Set(kills.map((kk) => kk.victimId.toLowerCase()))].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(${VICTIM_LOCK_NS}, hashtext(${v}))`);
  }
  const judged: Array<{ kill: SessionKill; v: Awaited<ReturnType<typeof victimSession>> }> = [];
  let killerExitClock = 0;
  if (kills.length > 0) {
    const ke = await tx.execute<{ at_ms: number }>(sql`select at_ms from raid_entries where entry_id = ${s.entryId}::uuid`);
    killerExitClock = Number(ke.rows[0]?.at_ms ?? 0) + s.onMapMs;
    const nick = await tx.execute<{ nickname: string }>(sql`select nickname from users where id = ${userId}::uuid`);
    const killer = { nickname: nick.rows[0]?.nickname ?? null, enteredAt: new Date(s.enteredAt) };
    for (const kill of kills) judged.push({ kill, v: await victimSession(tx, kill.victimId, s.matchId, killer, now, kill.killId) });
  }
  // P-7 pair limit: two killers of one guild settling kills of one victim guild at once (different killers, different
  // victims — no lock above is shared) take turns here; otherwise both read the pair's count below PAIR_DAILY and
  // both count. Sorted, after the victims' locks and before the account's week rows (the module's lock order).
  const pairGuild = (p1.guildId ?? s.entryGuildId)?.toLowerCase() ?? null;
  if (pairGuild) {
    const keys = [...new Set(judged.filter((j) => j.v.guildId).map((j) => `${season.pointsId}:${pairGuild}:${j.v.guildId}:${Math.floor(j.v.killedAt / DAY_MS)}`))].sort();
    for (const key of keys) await tx.execute(sql`select pg_advisory_xact_lock(${PAIR_LOCK_NS}, hashtext(${key}))`);
  }

  // P-11: the account's week rows this session may write, locked in week order.
  const weekDates = [weekDateOf(season, s.exitAt), ...judged.map((j) => weekDateOf(season, j.v.killedAt))];
  const weeks = await lockUserWeeks(tx, season.pointsId, userId, weekDates);
  const c: WriteCtx = { season, userId, weeks, paused: await pointsPaused(tx), now };
  const out: ExitPoints = {};
  const add = (src: keyof ExitPoints, n: number) => {
    if (n > 0) out[src] = (out[src] ?? 0) + n;
  };

  const ext = extractRow(s, p1);
  if (ext) {
    const w = await writeRow(tx, c, ext);
    add("extract", w.points);
    // GS P-2: the uniques in V score once — scored_at goes with the extract row that used them (§8.10: every uid
    // with scored_at is in exactly one extract row); outside a season, or on a replay, nothing is marked.
    const ids = (s.scoredItemIds ?? []).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    if (w.written && ids.length > 0) {
      await tx.execute(sql`update items set scored_at = ${now} where id = any(${`{${ids.join(",")}}`}::uuid[]) and scored_at is null`);
    }
  }
  const boss = bossRow(s, p1);
  if (boss) add("boss", (await writeRow(tx, c, boss)).points);

  for (const { kill, v } of judged) {
    const day = utcDay(v.killedAt);
    const victim = await tx.execute<{ level: number; created_at: Date | string }>(sql`select level, created_at from users where id = ${kill.victimId}::uuid`);
    const killerGuild = p1.guildId ?? s.entryGuildId;
    // A UTC day lies in one season week only when weeks start at 00:00 UTC — they do (seasons start at 00:00 UTC).
    const kat = { seasonId: season.pointsId, week: weekDateOf(season, v.killedAt) };
    const ctx: KillContext = {
      killedAt: v.killedAt,
      victimGuildId: v.guildId,
      victimGuildAgeMs: v.guildCreatedAt === null ? 0 : v.killedAt - v.guildCreatedAt,
      victimGuildNonPvp7d: v.guildId ? await guildNonPvp(tx, v.guildId, v.killedAt) : 0,
      victimLevel: Number(victim.rows[0]?.level ?? 0),
      victimAccountAgeMs: victim.rows[0] ? v.killedAt - new Date(victim.rows[0].created_at).getTime() : 0,
      victimFreeKit: v.freeKit,
      victimOnMapMs: v.diedOnMapMs ?? (v.atMs === null ? 0 : Math.max(0, killerExitClock - v.atMs)),
      victimCountedToday: await countedKills(tx, { victimId: kill.victimId }, day, kat),
      killerCountedToday: await countedKills(tx, { killerId: userId }, day, kat),
      pairGuildCountedToday: killerGuild && v.guildId ? await countedKills(tx, { killerGuildId: killerGuild, victimGuildId: v.guildId }, day, kat) : 0,
    };
    add("pvp", (await writeRow(tx, c, pvpRow(s, kill, ctx, p1))).points);
  }

  // P-8: the verified daily bonus — a verified member of the session's counted guild, once a UTC day.
  if (p1.guildId && mem) {
    const pass = await passStatus(tx, userId, season.id);
    if (pass.has) {
      const ref = `${season.pointsId}:${seasonDay(s.exitAt)}:${userId}`;
      // One bonus a member a day: on the WP-1 release day the old web may have paid today's under the pass
      // season's id (refs never move between ids), so the preseason looks for that ref too.
      const legacy = season.pointsId !== season.id ? `${season.id}:${seasonDay(s.exitAt)}:${userId}` : ref;
      const paid = await tx.execute(sql`select 1 from season_points where source = 'verified_daily' and ref_id in (${ref}, ${legacy}) limit 1`);
      if (paid.rows.length === 0) {
        const day = utcDay(s.exitAt);
        await tx.execute(sql`select pg_advisory_xact_lock(${VERIFIED_LOCK_NS}, hashtext(${`${season.pointsId}:${p1.guildId}:${seasonDay(s.exitAt)}`}))`);
        const today = await tx.execute<{ n: number }>(sql`
          select count(*)::int as n from season_points
          where season_id = ${season.pointsId} and guild_id = ${p1.guildId}::uuid and source = 'verified_daily' and points > 0
            and at >= ${day.from} and at < ${day.to}`);
        const row = verifiedRow(
          s,
          {
            passAtEntry: pass.since !== null && pass.since <= s.enteredAt,
            tenureMsAtEntry: s.enteredAt - mem.joinedAt,
            guildVerifiedToday: Number(today.rows[0]?.n ?? 0),
            ref,
          },
          p1,
        );
        add("verified_daily", (await writeRow(tx, c, row)).points);
      }
    }
  }
  return out;
}

/**
 * WP-10 (GS P-4, P-5): rows that are not a session's — a donation's `donate` / `trophy` rows — written like a
 * session's (P-11 against the account's week rows locked in week order, §8.7 hold marks, P-10 alerts); a staff
 * account (§5.8) and a sanctioned one (§8.4) get 0. `drafts` carry their own refs, weeks (`at`) and reasons.
 * Returns the counted points written per draft (0 for a ref already on record).
 */
export async function awardRows(tx: Tx, season: SeasonInfo, userIdIn: string, drafts: readonly PointRowDraft[], now: Date): Promise<number[]> {
  if (drafts.length === 0) return [];
  const userId = userIdIn.toLowerCase();
  const staff = await isStaff(tx, userId);
  const kinds = (await seasonSanctionKinds(tx, season.pointsId, [userId], now)).get(userId) ?? [];
  const sanctioned = kinds.includes("no_points") || kinds.includes("ban");
  const weeks = await lockUserWeeks(tx, season.pointsId, userId, drafts.map((d) => weekDateOf(season, d.at)));
  const c: WriteCtx = { season, userId, weeks, paused: await pointsPaused(tx), now };
  const out: number[] = [];
  for (const d0 of drafts) {
    const d: PointRowDraft = staff
      ? { ...d0, points: 0, reason: "staff", guildId: null }
      : sanctioned
        ? { ...d0, points: 0, reason: "sanctioned", guildId: null }
        : d0;
    out.push((await writeRow(tx, c, d)).points);
  }
  return out;
}
