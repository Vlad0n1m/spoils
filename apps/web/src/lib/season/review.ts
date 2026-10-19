/**
 * The season's review (GS §7.2, §7.4; WP-16): T+24 h the draft results (season_results), T+1…T+5 the checklist of every
 * guild of the top TOP_PLACES — prize places all of REVIEW_CHECKS, places 4–10 the cosmetic ones (reviewChecksFor) —
 * with what the data says next to each item (infoOf: 1 open flags by side, the victim side by A-2 apart; 2 the right;
 * 3 direct links, shared wallet roots and dev_h among the recipients; 4 the score mix against the median of the
 * season's top and of each week's top (reviewWeekTop), week spikes, the uncontested share and late donation spikes; 5
 * the top victims and the passive deaths; 6 the donation rows, their zero reasons, A-8 and the per-unit P-4 check of
 * RESOURCE_UNIT_CHECKS; 7 the sessions to watch — the most profitable and random ones that still have a replay, each
 * with its link and whether it is pinned (reviewSessions; the cron pins them, pinReviewSessions); 8 telemetry; 9
 * membership; 10 the payout) and the reviewer's mark (an admin_audit row: GS §7.4 «Отметки — в admin_audit»), and the removals: Z-9 sister guilds (a CONFIRMED sister pair — sisterRemoved over the board order,
 * WP-13 confirmedSisterPairs) or a guild-wide sanction under its rule, which needs A-14 (guildSanctionAllowed: the
 * guild's own involvement and evidence, as a void of the whole guild in marks.ts). A removed guild gives up its prize
 * place (`Removed: rule N`, the places below move up, GS §7.2); a restore undoes it until the Final.
 * Writes only for INTEGRITY_WRITERS (the routes check), each an admin_audit row.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  INTEGRITY,
  REVIEW_CHECKS,
  SEASON_RULES,
  guildSanctionAllowed,
  reviewChecksFor,
  sisterRemoved,
  zeroReasonLabel,
  type GuildEvidence,
  type ReviewCheckKey,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { guildSanctionOf } from "../integrity/admin";
import { writeAudit, type AuditActor } from "../integrity/audit";
import { lateSpikeDrafts } from "../integrity/detectors/events";
import { sharedRoots } from "../integrity/roots";
import { sharedMarks } from "../integrity/signals";
import { confirmedSisterPairs } from "../integrity/sisters";
import { guildCalcs, rankBoard, reviewWeekTop, type GuildCalc, type RankedGuild } from "./board";
import { flagPinUntil, pinReplay } from "../integrity/replay-pins";
import { prizeRights, type MemberRight } from "./claims";
import type { SeasonInfo } from "./config";
import { finalPlaces, removedGuilds } from "./payout";
import { RESOURCE_UNIT_CHECKS } from "./review-hints";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const DAY = 86_400_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RULE_RE = /^[A-Z]-\d{1,2}[a-z]?$/;
const uuidArray = (ids: readonly string[]) => `{${ids.join(",")}}`;

export const REVIEW_CHECK_ACTION = "season_review_check";

/** The season's end timeline (GS §1): T, the draft at T+24 h, Provisional at T+5 d, Final at T+8 d. */
export interface EndTimeline {
  endsAt: number;
  draftAt: number;
  provisionalAt: number;
  finalAt: number;
}

export function endTimeline(season: Pick<SeasonInfo, "endsAt">): EndTimeline | null {
  if (season.endsAt === null) return null;
  const T = season.endsAt;
  return {
    endsAt: T,
    draftAt: T + SEASON_RULES.DONATE_GRACE_MS,
    provisionalAt: T + SEASON_RULES.REVIEW_DAYS * DAY,
    finalAt: T + SEASON_RULES.FINAL_DAYS * DAY,
  };
}

/** Where the season's end stands: `live` until T, `grace` (donations) to T+24 h, then `review`, `provisional`, `final`. */
export type EndPhase = "live" | "grace" | "review" | "provisional" | "final";

export async function resultsStatus(q: Q, season: Pick<SeasonInfo, "pointsId">): Promise<"none" | "draft" | "provisional" | "final"> {
  const r = await q.execute<{ status: string }>(sql`
    select status from season_results where season_id = ${season.pointsId} and status <> 'removed' order by
      case status when 'final' then 0 when 'provisional' then 1 else 2 end limit 1`);
  const s = r.rows[0]?.status;
  return s === "final" || s === "provisional" || s === "draft" ? s : "none";
}

export async function endPhase(q: Q, season: SeasonInfo, now: number): Promise<EndPhase> {
  const t = endTimeline(season);
  if (season.preseason || !t || now < t.endsAt) return "live";
  const st = await resultsStatus(q, season);
  if (st === "final" || season.status === "final") return "final";
  if (st === "provisional") return "provisional";
  return now < t.draftAt ? "grace" : "review";
}

// ---------------------------------------------------------------- draft results

/**
 * One writer at a time for a season's end (the draft, a removal or restore, the Provisional, the Final): a transaction
 * advisory lock per season, so a cron run and an admin's click cannot interleave their reads and writes of
 * season_results and season_manifests (e.g. a draft rewrite reading `draft` while the Provisional commits).
 */
export async function lockSeasonEnd(tx: Pick<Tx, "execute">, season: Pick<SeasonInfo, "pointsId">): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`season_end:${season.pointsId}`}))`);
}

/**
 * The draft results (GS §1: T+24 h, the end of the donation window): one season_results row per guild on the final
 * board (P-15 order, holders — the T−21 roster), its prize place (staff, disbanded and removed guilds skipped —
 * board.ts prizePlaces), status `draft`. A removed row keeps its status and rule. Written only while there are no
 * results or a draft: once Provisional (or Final) it throws — a rewrite would silently undo them (a removal or restore
 * during the appeals first returns the results to a draft itself, writeDraftAfterChange). Returns the rows written.
 */
export async function writeDraftResults(tx: Pick<Tx, "execute">, season: SeasonInfo, now: Date): Promise<number> {
  const st = await resultsStatus(tx, season);
  if (st === "provisional" || st === "final") throw new Error(`season ${season.pointsId}: the results are ${st}, a draft rewrite would undo them`);
  const { board, removed, byPlace } = await finalPlaces(tx, season);
  const place = new Map([...byPlace].map(([p, r]) => [r.calc.guildId, p] as const));
  let n = 0;
  for (const r of board.ranked.slice(0, SEASON_RULES.BOARD.TOP)) {
    const g = r.calc.guildId;
    const status = removed.has(g) ? "removed" : "draft";
    await tx.execute(sql`
      insert into season_results (season_id, guild_id, pos, prize_rank, score, status, data, updated_at)
      values (${season.pointsId}, ${g}::uuid, ${r.pos}, ${place.get(g) ?? null}, ${r.standing.score}, ${status},
        ${JSON.stringify({ tag: r.meta.tag, staff: r.meta.staff, disbanded: r.meta.disbanded })}::jsonb, ${now})
      on conflict (season_id, guild_id) do update set pos = excluded.pos, prize_rank = excluded.prize_rank, score = excluded.score,
        data = excluded.data, updated_at = excluded.updated_at,
        status = case when season_results.status = 'removed' then 'removed' else excluded.status end`);
    n++;
  }
  return n;
}

// ---------------------------------------------------------------- the checklist

export interface ReviewMark {
  ok: boolean;
  note: string | null;
  by: string;
  at: string;
}

export interface ReviewCheckRow {
  key: ReviewCheckKey;
  /** The item's number in GS §7.4 (1…10). */
  n: number;
  mark: ReviewMark | null;
  /** What the data says (Russian, for the reviewer); null where only a person can tell. */
  info: string | null;
}

export interface ReviewGuildRow {
  place: number;
  guildId: string;
  tag: string;
  name: string;
  pos: number;
  score: number;
  checks: ReviewCheckRow[];
  /** GS §7.4 p. 7 (prize places): the sessions to watch, with the replay's state (the admin page links each). */
  sessions: ReviewSession[];
  /** Every item of its list marked ok. */
  complete: boolean;
}

/** One session of checklist item 7: a match with the guild's counted points (extract, boss, PvP) this season. */
export interface ReviewSession {
  matchId: string;
  points: number;
  /** `top` — the most profitable with a replay; `random` — a deterministic random pick among the rest with a replay. */
  pick: "top" | "random";
  /** The replay is pinned now (kept past the 60-day retention), or only kept until its retention ends. */
  pinned: boolean;
}

export interface ReviewState {
  seasonId: string;
  phase: EndPhase;
  results: "none" | "draft" | "provisional" | "final";
  timeline: { endsAt: string; draftAt: string; provisionalAt: string; finalAt: string } | null;
  guilds: ReviewGuildRow[];
  removed: Array<{ guildId: string; tag: string; rule: string; note: string | null }>;
  /** Confirmed Z-9 pairs and the guild each removes (the lower of the two on the board), null when neither is placed. */
  sisters: Array<{ a: string; b: string; tagA: string; tagB: string; removes: string | null }>;
  /** Every placed guild's list complete. */
  complete: boolean;
}

/** The latest mark of every (guild, check) of the season (admin_audit). */
async function marksOf(q: Q, season: Pick<SeasonInfo, "pointsId">): Promise<Map<string, ReviewMark>> {
  const r = await q.execute<{ target: string; check: string; ok: boolean; note: string | null; by: string; at: Date | string }>(sql`
    select distinct on (target, new_value->>'check') target, new_value->>'check' as check, (new_value->>'ok')::boolean as ok, note,
      admin_nickname as by, at
    from admin_audit where action = ${REVIEW_CHECK_ACTION} and target like ${`season:${season.pointsId}:guild:%`}
    order by target, new_value->>'check', at desc, id desc`);
  const out = new Map<string, ReviewMark>();
  for (const x of r.rows) {
    const g = x.target.split(":guild:")[1]?.toLowerCase();
    if (g) out.set(`${g}|${x.check}`, { ok: Boolean(x.ok), note: x.note, by: x.by, at: new Date(x.at).toISOString() });
  }
  return out;
}

const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;

/** Median of the values (0 for none). */
function median(vs: readonly number[]): number {
  if (vs.length === 0) return 0;
  const s = [...vs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** A deterministic pick of `n` of `ids` (the review's «3 random sessions»: the same list on every read of the season). */
function pick<T extends { id: string }>(xs: readonly T[], n: number, seed: string): T[] {
  return [...xs]
    .map((x) => ({ x, k: createHash("sha256").update(`${seed}:${x.id}`).digest("hex") }))
    .sort((a, b) => (a.k < b.k ? -1 : a.k > b.k ? 1 : 0))
    .slice(0, n)
    .map((v) => v.x);
}

/** GS §7.4 p. 7 «3 случайные и 3 самые доходные сессии»: how many of each the review shows. */
export const REVIEW_SESSIONS = 3;

/** One session of a guild this season with its replay's state (guildSessions). */
export interface GuildSessionRow {
  matchId: string;
  points: number;
  /** The replay is still on record (replays). */
  kept: boolean;
  /** A pin holds it now (replay_pins with no end or an end ahead). */
  pinned: boolean;
}

/**
 * The guild's sessions this season: matches with its counted points (extract and boss by entry, PvP by the killer's
 * entry — the same mapping as the weekly pins, replay-pins.ts), each with whether its replay is kept and pinned.
 */
export async function guildSessions(q: Q, season: Pick<SeasonInfo, "pointsId">, guildId: string, now: number): Promise<GuildSessionRow[]> {
  const r = await q.execute<{ id: string; points: number; kept: boolean; pinned: boolean }>(sql`
    select e.match_id::text as id, sum(p.points)::int as points,
      exists (select 1 from replays x where x.match_id = e.match_id) as kept,
      exists (select 1 from replay_pins x where x.match_id = e.match_id and (x.until is null or x.until > ${new Date(now)})) as pinned
    from season_points p
    left join pvp_kills k on p.source = 'pvp' and p.ref_id = 'kill:' || k.id::text
    join raid_entries e on e.entry_id::text = case when p.source = 'pvp' then k.entry_id::text else p.ref_id end
    where p.season_id = ${season.pointsId} and p.guild_id = ${guildId}::uuid and p.source in ('extract', 'boss', 'pvp')
    group by e.match_id having sum(p.points) > 0`);
  return r.rows.map((x) => ({ matchId: x.id.toLowerCase(), points: Number(x.points), kept: Boolean(x.kept), pinned: Boolean(x.pinned) }));
}

/**
 * GS §7.4 p. 7 over a guild's sessions (guildSessions): among those whose replay is still kept, the REVIEW_SESSIONS most
 * profitable (points, then match id) and REVIEW_SESSIONS random others (a deterministic pick per season and guild — the
 * same list on every read; once the cron pins them, the retention deleting other replays does not change it).
 * `goneAbove` — sessions without a replay more profitable than the last top pick (or all of them when nothing is kept):
 * replays of weeks the guild was outside the weekly top 10 are gone after REPLAY.RETENTION_DAYS.
 */
export function reviewSessionPicks(rows: readonly GuildSessionRow[], seed: string): { picks: ReviewSession[]; total: number; kept: number; goneAbove: number } {
  const order = (a: GuildSessionRow, b: GuildSessionRow) => b.points - a.points || (a.matchId < b.matchId ? -1 : a.matchId > b.matchId ? 1 : 0);
  const kept = rows.filter((x) => x.kept);
  const top = [...kept].sort(order).slice(0, REVIEW_SESSIONS);
  const random = pick(
    kept.filter((x) => !top.includes(x)).map((x) => ({ ...x, id: x.matchId })),
    REVIEW_SESSIONS,
    seed,
  );
  const last = top.at(-1);
  const gone = rows.filter((x) => !x.kept);
  const goneAbove = last ? gone.filter((x) => order(x, last) < 0).length : gone.length;
  return {
    picks: [
      ...top.map((x) => ({ matchId: x.matchId, points: x.points, pick: "top" as const, pinned: x.pinned })),
      ...random.map((x) => ({ matchId: x.matchId, points: x.points, pick: "random" as const, pinned: x.pinned })),
    ],
    total: rows.length,
    kept: kept.length,
    goneAbove,
  };
}

/** The pin reference of the review's sessions (reason `admin`: an admin's unpin of the replay takes it off too). */
export const reviewPinRef = (season: Pick<SeasonInfo, "pointsId">) => `review:${season.pointsId}`;

/**
 * Cron `season-final` in the review and the appeals (final.ts runSeasonFinal): the sessions item 7 picks for every prize
 * place are pinned as review evidence — reason `admin`, ref reviewPinRef, to the season end + FLAG_PIN_DAYS like any
 * evidence pin — so a replay the reviewer is to watch is not deleted by the 60-day retention during T+1…T+8. A guild
 * that enters the prize places after a removal gets its own on the next run. Idempotent; returns the pins written.
 */
export async function pinReviewSessions(db: Db, season: SeasonInfo, now: Date = new Date()): Promise<number> {
  if (season.preseason || season.startsAt === null || season.endsAt === null) return 0;
  const { byPlace } = await finalPlaces(db, season);
  const until = flagPinUntil(season.endsAt, now.getTime());
  let n = 0;
  for (const [place, r] of byPlace) {
    if (!reviewChecksFor(place).includes("replays")) continue;
    const g = r.calc.guildId;
    const { picks } = reviewSessionPicks(await guildSessions(db, season, g, now.getTime()), `${season.pointsId}:${g}`);
    for (const x of picks) {
      await pinReplay(db, { matchId: x.matchId, reason: "admin", ref: reviewPinRef(season), until, by: null }, now);
      n++;
    }
  }
  return n;
}

/** Shares of the counted points by source (positive parts; 0…1). */
function mixOf(bySource: Readonly<Record<string, number>>): Record<string, number> {
  const total = Object.values(bySource).reduce((a, b) => a + Math.max(0, b), 0);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(bySource)) out[k] = total > 0 ? Math.max(0, v) / total : 0;
  return out;
}

/** What the data says for each item of a guild's list (module doc; GS §7.4). */
async function infoOf(
  q: Q,
  season: SeasonInfo,
  r: RankedGuild,
  members: readonly string[],
  rights: readonly MemberRight[],
  mix: { shares: Map<string, Record<string, number>>; median: Record<string, number>; before: ReadonlyMap<string, GuildCalc>; weekMedian: ReadonlyMap<string, Record<string, number>> },
  signals: { roots: ReadonlyArray<{ a: string; b: string }>; now: number },
  sessions: ReturnType<typeof reviewSessionPicks> | null,
): Promise<Record<ReviewCheckKey, string | null>> {
  const g = r.calc.guildId;
  const T = season.endsAt!;
  const lockAt = T - SEASON_RULES.WALLET_LOCK_DAYS * DAY;
  const ids = uuidArray(members);
  const okIds = rights.filter((x) => x.ok).map((x) => x.userId);
  // 1. Open flags by side: a victim-side flag (A-2 passive_victim and the like) is a signal, not a failure (GS §8.3).
  const flags = await q.execute<{ side: string; n: number }>(sql`
    select f.side, count(*)::int as n from integrity_flags f where f.status = 'open'
      and (f.guild_id = ${g}::uuid or f.user_ids && ${ids}::uuid[]) group by f.side`);
  const flagsBy = new Map(flags.rows.map((x) => [x.side, Number(x.n)] as const));
  const flagsOpen = [...flagsBy.values()].reduce((a, b) => a + b, 0);
  const failing = new Map<string, number>();
  for (const x of rights) if (!x.ok) for (const c of x.checks) if (!c.ok && c.key !== "wallet") failing.set(c.rule, (failing.get(c.rule) ?? 0) + 1);
  const links = okIds.length < 2 ? { rows: [{ n: 0 }] } : await q.execute<{ n: number }>(sql`
    select count(*)::int as n from account_links where linked and user_lo = any(${uuidArray(okIds)}::uuid[]) and user_hi = any(${uuidArray(okIds)}::uuid[])`);
  // 3. The raw signals among the recipients, linked or not: a shared wallet funding root (before the link, §8.2) and a
  // shared device hash (dev_h ≥ DEV_H_MIN_DAYS days within the marks' retention), and recipients whose root is unknown.
  const okSet = new Set(okIds);
  const rootPairs = signals.roots.filter((p) => okSet.has(p.a.toLowerCase()) && okSet.has(p.b.toLowerCase())).length;
  const devPairs = okIds.length < 2 ? 0 : (await sharedMarks(q, "dev", INTEGRITY.DEV_H_MIN_DAYS, new Date(signals.now - INTEGRITY.MARKS.RETENTION_DAYS * DAY), okIds)).length;
  const roots = okIds.length === 0 ? { rows: [{ wallets: 0, resolved: 0 }] } : await q.execute<{ wallets: number; resolved: number }>(sql`
    select count(u.wallet_pubkey)::int as wallets, count(*) filter (where r.status in ('resolved', 'whitelisted'))::int as resolved
    from users u left join wallet_roots r on r.wallet = u.wallet_pubkey where u.id = any(${uuidArray(okIds)}::uuid[])`);
  const mine = mix.shares.get(g) ?? {};
  const sources = [...new Set([...Object.keys(mine), ...Object.keys(mix.median)])].sort();
  // 4. Week spikes (a week above A12.MEDIAN_MULT × the guild's median week), the uncontested share (A-6: points of
  // uncontested events, ×UNCONTESTED_MULT rows, against all counted points — the season and the weeks over A6.SHARE)
  // and late donation spikes (A-12 over the guild's donation rows).
  const weekS = [...r.calc.weeks.values()].map((w) => w.s).filter((v) => v > 0);
  const medWeek = median(weekS);
  const spikes = medWeek > 0 ? [...r.calc.weeks.values()].filter((w) => w.s > INTEGRITY.A12.MEDIAN_MULT * medWeek).map((w) => w.week).sort() : [];
  // … and each week's mix against the median of that week's top REVIEW_MEDIAN_TOP (reviewWeekTop, before admin holds
  // and voids): the weeks where one source runs furthest above its median.
  const weekDev: Array<{ week: string; source: string; share: number; median: number }> = [];
  for (const wk of mix.before.get(g)?.weeks.values() ?? []) {
    const med = mix.weekMedian.get(wk.week);
    if (!med || wk.w <= 0) continue;
    const own = mixOf(wk.bySource);
    let best: { source: string; share: number; median: number } | null = null;
    for (const [k, v] of Object.entries(own)) if (!best || v - (med[k] ?? 0) > best.share - best.median) best = { source: k, share: v, median: med[k] ?? 0 };
    if (best && best.share > best.median) weekDev.push({ week: wk.week, ...best });
  }
  weekDev.sort((a, b) => b.share - b.median - (a.share - a.median) || (a.week < b.week ? -1 : 1));
  const unc = await q.execute<{ week: string; pts: number; unc: number }>(sql`
    select to_char(week, 'YYYY-MM-DD') as week, coalesce(sum(points) filter (where points > 0), 0)::int as pts,
      coalesce(sum(points) filter (where points > 0 and zero_reason = 'uncontested'), 0)::int as unc
    from season_points where season_id = ${season.pointsId} and guild_id = ${g}::uuid group by week`);
  const uncAll = unc.rows.reduce((a, x) => a + Number(x.unc), 0);
  const ptsAll = unc.rows.reduce((a, x) => a + Number(x.pts), 0);
  const uncWeeks = unc.rows.filter((x) => Number(x.pts) > 0 && Number(x.unc) / Number(x.pts) > INTEGRITY.A6.SHARE).length;
  const donations = await q.execute<{ user_id: string; raw: number; at: Date | string }>(sql`
    select user_id::text as user_id, raw_points as raw, at from season_points
    where season_id = ${season.pointsId} and guild_id = ${g}::uuid and source = 'donate' and raw_points > 0 and voids_id is null`);
  // A-12 compares a donation with the guild's median donation: raw points are BP × DONATE_PTS_PER_BP, the ratio is the same.
  const late = lateSpikeDrafts(donations.rows.map((x) => ({ guildId: g, userId: x.user_id, bp: Number(x.raw), at: new Date(x.at).getTime() })), T, season.pointsId);
  const lateSpikes = late.reduce((a, f) => a + ((f.evidence.spikes as unknown[] | undefined)?.length ?? 0), 0);
  const victims = await q.execute<{ tag: string | null; points: number }>(sql`
    select g.tag, sum(p.points)::int as points from season_points p left join guilds g on g.id = p.victim_guild_id
    where p.season_id = ${season.pointsId} and p.guild_id = ${g}::uuid and p.source = 'pvp' and p.points > 0
    group by g.tag order by 2 desc limit 5`);
  // 5. Passive deaths (A-2 passive_victim's test: the victim's exit report shows no shot and no damage) among the ranked
  // kills by the guild's sessions this season — a signal, not a failure.
  const kills = await q.execute<{ n: number; reported: number; passive: number }>(sql`
    select count(*)::int as n,
      count(*) filter (where vx.report->'stats' is not null)::int as reported,
      count(*) filter (where vx.report->'stats' is not null and coalesce((vx.report->'stats'->>'shotsFired')::numeric, 0) = 0
        and coalesce((vx.report->'stats'->>'dmgDealt')::numeric, 0) = 0)::int as passive
    from pvp_kills k
    join raid_entries ke on ke.entry_id = k.entry_id
    left join lateral (
      select e.entry_id from raid_entries e
      where e.match_id = k.match_id and e.user_id = k.victim_id and e.created_at <= k.at
      order by e.created_at desc limit 1) ve on true
    left join raid_exits vx on vx.entry_id = ve.entry_id
    where k.ranked and ke.guild_id = ${g}::uuid and k.at >= ${new Date(season.startsAt!)} and k.at < ${new Date(T)}`);
  const kill = kills.rows[0] ?? { n: 0, reported: 0, passive: 0 };
  // 6. Donation and trophy rows with their zero reasons (P-4 points 1–4 and 5 as the journal recorded them), the open
  // A-8 (ground pickup) flags of the members, and the per-unit checks of RESOURCE_UNIT_CHECKS (WP-10: resourceUnitReview).
  const donate = await q.execute<{ n: number; points: number }>(sql`
    select count(*)::int as n, coalesce(sum(points), 0)::int as points from season_points
    where season_id = ${season.pointsId} and guild_id = ${g}::uuid and source in ('donate', 'trophy')`);
  const zero = await q.execute<{ reason: string; n: number }>(sql`
    select zero_reason as reason, count(*)::int as n from season_points
    where season_id = ${season.pointsId} and guild_id = ${g}::uuid and source in ('donate', 'trophy') and zero_reason is not null
    group by zero_reason order by 2 desc, 1`);
  const ground = await q.execute<{ n: number }>(sql`
    select count(*)::int as n from integrity_flags where detector = 'ground_pickup' and status = 'open' and user_ids && ${ids}::uuid[]`);
  const unitChecks = await Promise.all(RESOURCE_UNIT_CHECKS.map(async (c) => `${c.by}: ${await c.run(q, season, g)}`));
  const tele = okIds.length === 0 ? { rows: [{ n: 0, with: 0 }] } : await q.execute<{ n: number; with: number }>(sql`
    select count(*)::int as n, count(*) filter (where telemetry is not null)::int as with from raid_exits
    where user_id = any(${uuidArray(okIds)}::uuid[]) and at >= ${new Date(season.startsAt!)} and at < ${new Date(T)}`);
  const hist = await q.execute<{ ended: string | null; n: number }>(sql`
    select "end" as ended, count(*)::int as n from guild_member_history
    where guild_id = ${g}::uuid and coalesce(ended_at, joined_at) >= ${new Date(T - 30 * DAY)} and coalesce(ended_at, joined_at) < ${new Date(T)}
    group by 1`);
  const merges = await q.execute<{ n: number }>(sql`
    select count(*)::int as n from users where merged_into = any(${ids}::uuid[])`);
  const spoils = rights.filter((x) => x.ok && x.spoils).map((x) => x.userId);
  const dests = spoils.length === 0 ? { rows: [{ by_lock: 0, flagged: 0 }] } : await q.execute<{ by_lock: number; flagged: number }>(sql`
    select count(*) filter (where payout_dest_at <= ${new Date(lockAt)})::int as by_lock,
      count(*) filter (where exists (select 1 from integrity_flags f where f.detector = 'payout_dest' and f.status = 'open' and users.id = any(f.user_ids)))::int as flagged
    from users where id = any(${uuidArray(spoils)}::uuid[])`);
  const histBy = new Map(hist.rows.map((x) => [x.ended ?? "joined", Number(x.n)] as const));
  return {
    flags: `открытых флагов гильдии и участников: ${flagsOpen} — сторона убийцы и своя: ${(flagsBy.get("killer") ?? 0) + (flagsBy.get("self") ?? 0)}; сторона жертвы (A-2: сигнал, не провал): ${flagsBy.get("victim") ?? 0}`,
    eligibility: `с правом: ${okIds.length}, с долей: ${spoils.length}, только NFT: ${okIds.length - spoils.length}; без права: ${rights.length - okIds.length}${
      failing.size ? ` (${[...failing].map(([k, v]) => `${k} ×${v}`).join(", ")})` : ""
    }`,
    links: `прямых связей между получателями: ${Number(links.rows[0]?.n ?? 0)}; пар с общим корнем кошелька: ${rootPairs}; пар с общим dev_h: ${devPairs}; корень найден у ${Number(roots.rows[0]?.resolved ?? 0)} из ${Number(roots.rows[0]?.wallets ?? 0)} кошельков получателей`,
    score_mix: `${sources.length === 0 ? "строк нет" : sources.map((s) => `${s} ${pct(mine[s] ?? 0)} (медиана топ-${SEASON_RULES.REVIEW_MEDIAN_TOP} ${pct(mix.median[s] ?? 0)})`).join(", ")}; по неделям против медианы топ-${SEASON_RULES.REVIEW_MEDIAN_TOP} недели: ${
      weekDev.length ? weekDev.slice(0, 3).map((d) => `${d.week} ${d.source} ${pct(d.share)} (медиана ${pct(d.median)})`).join(", ") : "превышений нет"
    }; всплески (неделя > ${INTEGRITY.A12.MEDIAN_MULT}× медианы недель гильдии): ${spikes.length ? spikes.join(", ") : "нет"}; неоспоренное: ${pct(ptsAll > 0 ? uncAll / ptsAll : 0)} очков, недель > ${pct(INTEGRITY.A6.SHARE)} (A-6): ${uncWeeks}; донат-всплески последних ${INTEGRITY.A12.LAST_HOURS} ч (A-12): ${lateSpikes}`,
    pvp: `${victims.rows.length === 0 ? "PvP нет" : `жертвы: ${victims.rows.map((v) => `[${v.tag ?? "—"}] ${Number(v.points)}`).join(", ")}`}; пассивные смерти жертв (без выстрела и урона): ${Number(kill.passive)} из ${Number(kill.reported)} убийств с отчётом жертвы (${pct(Number(kill.reported) > 0 ? Number(kill.passive) / Number(kill.reported) : 0)}; всего убийств ${Number(kill.n)}) — сигнал, не провал`,
    resources: `донат и трофеи: ${Number(donate.rows[0]?.n ?? 0)} строк, ${Number(donate.rows[0]?.points ?? 0)} очков; с причиной (не засчитано или ×): ${
      zero.rows.length ? zero.rows.map((x) => `${x.reason} «${zeroReasonLabel(x.reason)}» ×${Number(x.n)}`).join(", ") : "нет"
    }; открытых флагов A-8 (подбор с земли): ${Number(ground.rows[0]?.n ?? 0)}; ${unitChecks.length ? unitChecks.join("; ") : "проверка P-4 по каждой единице — после WP-10 (таблиц единиц ресурса ещё нет), реестр review-hints.ts"}`,
    replays: !sessions
      ? null
      : sessions.total === 0
        ? "сессий с очками нет"
        : `сессий с очками: ${sessions.total}, с реплеем: ${sessions.kept}; к просмотру: ${sessions.picks.filter((x) => x.pick === "top").length} доходных и ${
            sessions.picks.filter((x) => x.pick === "random").length
          } случайных (ссылки ниже), закреплено ${sessions.picks.filter((x) => x.pinned).length} из ${sessions.picks.length}${
            sessions.goneAbove ? `; более доходных без реплея: ${sessions.goneAbove} (их недели гильдия была вне топ-${SEASON_RULES.TOP_PLACES} недели — реплеи удалены сроком хранения)` : ""
          }${sessions.picks.length === 0 ? "; смотреть нечего — ✓ только с заметкой" : ""}`,
    bot_telemetry: `выходы получателей с телеметрией: ${Number(tele.rows[0]?.with ?? 0)} из ${Number(tele.rows[0]?.n ?? 0)}`,
    membership: `за 30 дней до конца: вступлений ${histBy.get("joined") ?? 0}, уходов ${histBy.get("left") ?? 0}, киков ${histBy.get("kicked") ?? 0}, роспусков ${histBy.get("disbanded") ?? 0}; слитых аккаунтов участников: ${Number(merges.rows[0]?.n ?? 0)}`,
    payout: `адрес к T−14: ${Number(dests.rows[0]?.by_lock ?? 0)} из ${spoils.length} получателей доли; открытых флагов Z-6: ${Number(dests.rows[0]?.flagged ?? 0)}; хэш манифеста дважды и сумма ≤ фонда — при Final`,
  };
}

/** The review's state: the placed guilds' lists with marks and data, the removals, the confirmed sister pairs. */
export async function reviewState(q: Q, season: SeasonInfo, now: number): Promise<ReviewState> {
  const t = endTimeline(season);
  const phase = await endPhase(q, season, now);
  const results = await resultsStatus(q, season);
  const base: ReviewState = {
    seasonId: season.pointsId,
    phase,
    results,
    timeline: t ? { endsAt: iso(t.endsAt), draftAt: iso(t.draftAt), provisionalAt: iso(t.provisionalAt), finalAt: iso(t.finalAt) } : null,
    guilds: [],
    removed: [],
    sisters: [],
    complete: false,
  };
  if (season.preseason || !t || season.startsAt === null) return base;
  const { board, removed, byPlace } = await finalPlaces(q, season);
  const marks = await marksOf(q, season);
  const top3 = [...byPlace].filter(([p]) => p <= SEASON_RULES.PRIZE.POOL_BPS.length).map(([, r]) => r.calc.guildId);
  const calcs = new Map(board.ranked.map((r) => [r.calc.guildId, r.calc] as const));
  const rights = await prizeRights(q, season, [...byPlace.values()].map((r) => r.calc.guildId), t.endsAt, { holders: board.holders, calcs, blocking: top3, sanctionsAt: now });
  // GS §7.4 p. 4: the season's score mix against the median of the top REVIEW_MEDIAN_TOP before any admin hold or void.
  const before = await guildCalcs(q, season, board.holders, null, { beforeAdmin: true });
  const shareOf = (c: GuildCalc) => {
    const sum: Record<string, number> = {};
    for (const w of c.weeks.values()) for (const [k, v] of Object.entries(w.bySource)) sum[k] = (sum[k] ?? 0) + v;
    return mixOf(sum);
  };
  const refTop = [...before.values()].sort((a, b) => b.score - a.score || (a.guildId < b.guildId ? -1 : 1)).slice(0, SEASON_RULES.REVIEW_MEDIAN_TOP);
  const shares = new Map([...before.values()].map((c) => [c.guildId, shareOf(c)] as const));
  const allSources = new Set(refTop.flatMap((c) => Object.keys(shares.get(c.guildId) ?? {})));
  const med: Record<string, number> = {};
  for (const s of allSources) med[s] = median(refTop.map((c) => shares.get(c.guildId)?.[s] ?? 0));
  // … and per week: the median mix of the week's top REVIEW_MEDIAN_TOP (WP-11 reviewWeekTop over the same calcs).
  const weekMedian = new Map<string, Record<string, number>>();
  if (byPlace.size) {
    for (const w of [...new Set([...before.values()].flatMap((c) => [...c.weeks.keys()]))].sort()) {
      const top = await reviewWeekTop(q, season, w, t.endsAt, SEASON_RULES.REVIEW_MEDIAN_TOP, { calcs: before });
      const mixes = top.map((x) => mixOf(x.bySource));
      const wm: Record<string, number> = {};
      for (const k of new Set(mixes.flatMap((m) => Object.keys(m)))) wm[k] = median(mixes.map((m) => m[k] ?? 0));
      weekMedian.set(w, wm);
    }
  }
  const roots = byPlace.size ? await sharedRoots(q as Pick<Db, "execute">) : [];
  const guilds: ReviewGuildRow[] = [];
  for (const [place, r] of [...byPlace].sort((a, b) => a[0] - b[0])) {
    const g = r.calc.guildId;
    const keys = reviewChecksFor(place);
    const mine = [...rights.values()].filter((x) => x.guildId === g);
    const members = [...new Set([...(board.holders.score.get(g) ?? [])])];
    const sessions = keys.includes("replays") ? reviewSessionPicks(await guildSessions(q, season, g, now), `${season.pointsId}:${g}`) : null;
    const info = await infoOf(q, season, r, members, mine, { shares, median: med, before, weekMedian }, { roots, now }, sessions);
    const checks = keys.map((key) => ({ key, n: REVIEW_CHECKS.findIndex((c) => c.key === key) + 1, mark: marks.get(`${g}|${key}`) ?? null, info: info[key] }));
    guilds.push({
      place,
      guildId: g,
      tag: r.meta.tag,
      name: r.meta.name,
      pos: r.pos,
      score: r.standing.score,
      checks,
      sessions: sessions?.picks ?? [],
      complete: checks.every((c) => c.mark?.ok === true),
    });
  }
  const removedRows = await q.execute<{ guild_id: string; tag: string | null; rule: string | null; note: string | null }>(sql`
    select r.guild_id::text as guild_id, g.tag, r.rule, r.note from season_results r left join guilds g on g.id = r.guild_id
    where r.season_id = ${season.pointsId} and r.status = 'removed' order by r.pos`);
  const pairs = await confirmedSisterPairs(q as Pick<Db, "execute">, season.pointsId);
  const order = board.ranked.map((r) => r.calc.guildId);
  const tags = new Map(board.ranked.map((r) => [r.calc.guildId, r.meta.tag] as const));
  const sisters = pairs.map(([a, b]) => {
    const rm = sisterRemoved(order, [[a.toLowerCase(), b.toLowerCase()]]);
    return { a: a.toLowerCase(), b: b.toLowerCase(), tagA: tags.get(a.toLowerCase()) ?? "?", tagB: tags.get(b.toLowerCase()) ?? "?", removes: [...rm][0] ?? null };
  });
  return {
    ...base,
    guilds,
    removed: removedRows.rows.map((x) => ({ guildId: x.guild_id.toLowerCase(), tag: x.tag ?? "?", rule: x.rule ?? "?", note: x.note })),
    sisters,
    complete: guilds.length > 0 && guilds.every((g) => g.complete) && !sisters.some((s) => s.removes !== null && !removed.has(s.removes)),
  };
}

const iso = (ms: number) => new Date(ms).toISOString();

export type ReviewError =
  | "not_in_review"
  | "not_draft"
  | "bad_guild"
  | "bad_check"
  | "not_placed"
  | "bad_rule"
  | "needs_flag"
  | "flag_not_theirs"
  | "flag_not_confirmed"
  | "guild_sanction"
  | "not_sister"
  | "not_removed"
  | "no_replays"
  | "final";

/**
 * «Пересчитать черновик» (the admin's draft rewrite, /api/admin/season/review `draft`): from T, and only while the
 * results are none or a draft — a Provisional or a Final is never rewritten (`not_draft`; a removal or a restore is the
 * way to change a Provisional, and it returns the results to a draft itself). One admin_audit row.
 */
export async function redraftResults(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  now: Date = new Date(),
): Promise<{ ok: true; rows: number } | { ok: false; error: ReviewError }> {
  if (season.preseason || season.endsAt === null || season.startsAt === null || now.getTime() < season.endsAt) return { ok: false, error: "not_in_review" };
  return db.transaction(async (tx) => {
    await lockSeasonEnd(tx, season);
    const st = await resultsStatus(tx, season);
    if (st === "provisional" || st === "final" || season.status === "final") return { ok: false as const, error: "not_draft" as const };
    const rows = await writeDraftResults(tx, season, now);
    await writeAudit(tx, actor, { action: "season_review_draft", target: `season:${season.pointsId}`, newValue: { rows } }, now);
    return { ok: true as const, rows };
  });
}

/** The review accepts writes from T (the season over) until the Final. */
async function reviewOpen(q: Q, season: SeasonInfo, now: number): Promise<boolean> {
  const phase = await endPhase(q, season, now);
  return phase === "grace" || phase === "review" || phase === "provisional";
}

/** A reviewer's mark on one item of a placed guild's list (GS §7.4): one admin_audit row; the latest mark wins. */
export async function markReviewCheck(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  i: { guildId: string; check: string; ok: boolean; note?: string | null },
  now: Date = new Date(),
): Promise<{ ok: true } | { ok: false; error: ReviewError }> {
  if (!UUID_RE.test(i.guildId)) return { ok: false, error: "bad_guild" };
  if (!(await reviewOpen(db, season, now.getTime()))) return { ok: false, error: "not_in_review" };
  const { byPlace } = await finalPlaces(db, season);
  const g = i.guildId.toLowerCase();
  const place = [...byPlace].find(([, r]) => r.calc.guildId === g)?.[0];
  if (place === undefined) return { ok: false, error: "not_placed" };
  if (!reviewChecksFor(place).includes(i.check as ReviewCheckKey)) return { ok: false, error: "bad_check" };
  // GS §7.4 p. 7: ✓ means the replays were watched — with no session left to watch it needs a note saying why.
  if (i.check === "replays" && i.ok && !i.note?.trim()) {
    const { picks } = reviewSessionPicks(await guildSessions(db, season, g, now.getTime()), `${season.pointsId}:${g}`);
    if (picks.length === 0) return { ok: false, error: "no_replays" };
  }
  // Under the season-end lock (as the Final takes it): a mark is either seen by the Final's re-check or written after
  // the Final — never between the Final's check and its commit (reviewOpen is read again under the lock).
  return db.transaction(async (tx) => {
    await lockSeasonEnd(tx, season);
    if (!(await reviewOpen(tx, season, now.getTime()))) return { ok: false as const, error: "not_in_review" as const };
    await writeAudit(tx, actor, {
      action: REVIEW_CHECK_ACTION,
      target: `season:${season.pointsId}:guild:${g}`,
      newValue: { check: i.check, ok: i.ok, place },
      note: i.note ?? null,
    }, now);
    return { ok: true as const };
  });
}

/**
 * The newest checklist mark of the season (admin_audit id; 0 — none): the Final reads the checklist before its
 * transaction and compares this under the season-end lock — a mark written meanwhile makes it read the checklist again.
 */
export async function reviewMarksVersion(q: Q, season: Pick<SeasonInfo, "pointsId">): Promise<number> {
  const r = await q.execute<{ id: string | null }>(sql`
    select max(id)::text as id from admin_audit where action = ${REVIEW_CHECK_ACTION} and target like ${`season:${season.pointsId}:guild:%`}`);
  return Number(r.rows[0]?.id ?? 0);
}

/** A-14 for a guild-wide removal (GS §7.2, §8.6): the guild's own involvement and evidence (as a void of the whole guild). */
async function a14(q: Q, guildId: string, attested: readonly GuildEvidence[], now: Date): Promise<{ ok: boolean; missing: Array<"involvement" | "evidence"> }> {
  const m = await q.execute<{ user_id: string; role: string }>(sql`select user_id::text as user_id, role from guild_members where guild_id = ${guildId}::uuid`);
  const data = await guildSanctionOf(q as Pick<Db, "execute">, guildId, m.rows, new Date(now.getTime() - INTEGRITY.A2.WINDOW_DAYS * DAY));
  const evidence = [...new Set([...data.evidence, ...attested.filter((e) => e === "replay_routes")])];
  const a = guildSanctionAllowed({ leaderOrOfficer: data.leaderOrOfficer, confirmedMembers: data.confirmedMembers, evidence });
  return { ok: a.ok, missing: a.missing };
}

/**
 * Removes a guild from the prizes (`Removed: rule N`, GS §7.2): rule `Z-9` — a confirmed sister pair puts it below its
 * sister on the board (sisterRemoved); any other rule — a CONFIRMED integrity flag of this guild and A-14
 * (guildSanctionAllowed; `replayRoutes` — the reviewer saw agreed routes in a replay). Upserts its season_results row
 * (`removed`, the rule, the note); one admin_audit row.
 */
export async function removeGuild(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  i: { guildId: string; rule: string; flagId?: number | null; note?: string | null; replayRoutes?: boolean },
  now: Date = new Date(),
): Promise<{ ok: true } | { ok: false; error: ReviewError; missing?: Array<"involvement" | "evidence"> }> {
  if (!UUID_RE.test(i.guildId)) return { ok: false, error: "bad_guild" };
  if (!RULE_RE.test(i.rule)) return { ok: false, error: "bad_rule" };
  const g = i.guildId.toLowerCase();
  return db.transaction(async (tx) => {
    await lockSeasonEnd(tx, season);
    if (!(await reviewOpen(tx, season, now.getTime()))) return { ok: false as const, error: "not_in_review" as const };
    const board = await rankBoard(tx, season, { at: season.endsAt!, scope: "season" });
    const row = board.ranked.find((r) => r.calc.guildId === g);
    if (!row) return { ok: false as const, error: "bad_guild" as const };
    if (i.rule === "Z-9") {
      const pairs = (await confirmedSisterPairs(tx as Pick<Db, "execute">, season.pointsId)).map(([a, b]) => [a.toLowerCase(), b.toLowerCase()] as [string, string]);
      if (!sisterRemoved(board.ranked.map((r) => r.calc.guildId), pairs).has(g)) return { ok: false as const, error: "not_sister" as const };
    } else {
      if (i.flagId === undefined || i.flagId === null || !Number.isSafeInteger(i.flagId)) return { ok: false as const, error: "needs_flag" as const };
      const f = await tx.execute<{ guild_id: string | null; status: string }>(sql`select guild_id::text as guild_id, status from integrity_flags where id = ${i.flagId}`);
      const flag = f.rows[0];
      if (!flag || flag.guild_id?.toLowerCase() !== g) return { ok: false as const, error: "flag_not_theirs" as const };
      if (flag.status !== "confirmed") return { ok: false as const, error: "flag_not_confirmed" as const };
      const a = await a14(tx, g, i.replayRoutes ? ["replay_routes"] : [], now);
      if (!a.ok) return { ok: false as const, error: "guild_sanction" as const, missing: a.missing };
    }
    await tx.execute(sql`
      insert into season_results (season_id, guild_id, pos, prize_rank, score, status, rule, note, updated_at)
      values (${season.pointsId}, ${g}::uuid, ${row.pos}, null, ${row.standing.score}, 'removed', ${i.rule}, ${i.note ?? null}, ${now})
      on conflict (season_id, guild_id) do update set status = 'removed', rule = excluded.rule, note = excluded.note, prize_rank = null, updated_at = excluded.updated_at`);
    await writeDraftAfterChange(tx, season, now);
    await writeAudit(tx, actor, {
      action: "season_review_remove",
      target: `season:${season.pointsId}:guild:${g}`,
      newValue: { rule: i.rule, flagId: i.flagId ?? null, pos: row.pos },
      note: i.note ?? null,
    }, now);
    return { ok: true as const };
  });
}

/** Undoes a removal before the Final (one admin_audit row). */
export async function restoreGuild(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  i: { guildId: string; note?: string | null },
  now: Date = new Date(),
): Promise<{ ok: true } | { ok: false; error: ReviewError }> {
  if (!UUID_RE.test(i.guildId)) return { ok: false, error: "bad_guild" };
  const g = i.guildId.toLowerCase();
  return db.transaction(async (tx) => {
    await lockSeasonEnd(tx, season);
    if (!(await reviewOpen(tx, season, now.getTime()))) return { ok: false as const, error: "not_in_review" as const };
    const r = await tx.execute<{ rule: string | null }>(sql`
      update season_results set status = 'draft', rule = null, note = ${i.note ?? null}, updated_at = ${now}
      where season_id = ${season.pointsId} and guild_id = ${g}::uuid and status = 'removed' returning rule`);
    if (r.rows.length === 0) return { ok: false as const, error: "not_removed" as const };
    await writeDraftAfterChange(tx, season, now);
    await writeAudit(tx, actor, { action: "season_review_restore", target: `season:${season.pointsId}:guild:${g}`, oldValue: { rule: r.rows[0]!.rule }, note: i.note ?? null }, now);
    return { ok: true as const };
  });
}

/** Z-9 at the review in one action: every placed guild a confirmed sister pair puts below its sister is removed. */
export async function applySisterRule(db: Db, actor: AuditActor, season: SeasonInfo, now: Date = new Date()): Promise<{ ok: true; removed: string[] } | { ok: false; error: ReviewError }> {
  if (!(await reviewOpen(db, season, now.getTime()))) return { ok: false, error: "not_in_review" };
  const board = await rankBoard(db, season, { at: season.endsAt!, scope: "season" });
  const pairs = (await confirmedSisterPairs(db, season.pointsId)).map(([a, b]) => [a.toLowerCase(), b.toLowerCase()] as [string, string]);
  const already = await removedGuilds(db, season);
  const out: string[] = [];
  for (const g of sisterRemoved(board.ranked.map((r) => r.calc.guildId), pairs)) {
    if (already.has(g)) continue;
    const r = await removeGuild(db, actor, season, { guildId: g, rule: "Z-9", note: "Z-9: confirmed sister pair" }, now);
    if (r.ok) out.push(g);
  }
  return { ok: true, removed: out.sort() };
}

/**
 * The results follow a removal or a restore (places move up). During the appeals of a Provisional it goes back to a
 * draft: its manifest is withdrawn, a guild that moved into the top 10 gets its checklist, and the Provisional is set
 * again (the cron, once the checklist is complete) — with a new manifest and a new APPEAL_MS window (final.ts).
 */
async function writeDraftAfterChange(tx: Pick<Tx, "execute">, season: SeasonInfo, now: Date): Promise<void> {
  if ((await resultsStatus(tx, season)) === "provisional") {
    await tx.execute(sql`update season_results set status = 'draft', updated_at = ${now} where season_id = ${season.pointsId} and status = 'provisional'`);
    await tx.execute(sql`delete from season_manifests where season_id = ${season.pointsId} and kind = 'provisional'`);
  }
  await writeDraftResults(tx, season, now);
}
