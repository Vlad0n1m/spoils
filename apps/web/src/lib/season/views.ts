/**
 * The v1 season API views (GS §6.8, WP-11): GET /api/season/board (public, memo BOARD.API_MEMO_MS per
 * process and `s-maxage`; the header's live prize pool), /board/daily (a day's snapshot, GS §6.6 «Daily
 * standings»), /board/me (the caller's `You` block, no-store), /rules (the rules book, its hash and the public
 * changelog) and /digests (the closed weeks' digests).
 *
 * /board/me is polled by every player's Season tab, so its season-wide part is shared: the ranked board and the
 * NFT places (one per season) and each guild's row and prize split (one per guild) are memoized for
 * BOARD.API_MEMO_MS per process, as the public board is; only the caller's own journal rows and weekly limit are
 * read fresh on every call.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  SEASON,
  SEASON_RULES,
  SEASON_RULES_V,
  prizeCheckLabel,
  prizePoolLabel,
  prizeShareLabel,
  rulesCanonicalJson,
  weeklyAccountLimitLabel,
  zeroReasonLabel,
} from "@extract/shared";
import type { Db } from "../inventory/db";
import { seasonNow, weekBounds, weekDateOf, weekNoOf, weekNoOfDate, type SeasonInfo } from "./config";
import { boardDto, nftPlaceGuilds, prizePlaces, rankBoard, type BoardScope } from "./board";
import { guildPrizeShares, prizeEligibleCounts } from "./claims";
import { voidedLines } from "./digest";
import { heldSql } from "./marks";
import { poolTotal } from "./pool-balance";
import { passStatus } from "./verified";
import { payWallets } from "../spoils-pay/config";
import { seasonPool } from "../spoils-pay/ledger";
import type { BoardDto, BoardMeDto, BoardPoolDto, BoardRowDto, DailyStandingsDto, DigestDto, MyPointRowDto, RulesDto } from "./types";

const memo = new Map<string, { at: number; dto: BoardDto }>();

type Ranked = Awaited<ReturnType<typeof rankBoard>>;
type Split = Awaited<ReturnType<typeof guildPrizeShares>>;
/** /board/me's shared parts (module doc): per season the board and the NFT places, per guild its row and split. */
const coreMemo = new Map<string, { at: number; v: Promise<{ b: Ranked; blocking: string[] }> }>();
const guildMemo = new Map<string, { at: number; v: Promise<{ row: BoardRowDto | null; split: Split | null }> }>();
/** A guild memo larger than this drops its expired entries on the next write. */
const GUILD_MEMO_SWEEP = 512;

/** Drop the board memos (tests). */
export function resetBoardMemo(): void {
  memo.clear();
  coreMemo.clear();
  guildMemo.clear();
}

const fresh = (at: number, now: number) => now - at >= 0 && now - at < SEASON_RULES.BOARD.API_MEMO_MS;

/** A memoized promise: a failed read is not remembered. */
function remember<T>(m: Map<string, { at: number; v: Promise<T> }>, key: string, now: number, make: () => Promise<T>): Promise<T> {
  const hit = m.get(key);
  if (hit && fresh(hit.at, now)) return hit.v;
  if (m.size > GUILD_MEMO_SWEEP) for (const [k, e] of m) if (!fresh(e.at, now)) m.delete(k);
  const v = make();
  const entry = { at: now, v };
  m.set(key, entry);
  v.catch(() => {
    if (m.get(key) === entry) m.delete(key);
  });
  return v;
}

/** The season board and its NFT places, memoized per season for BOARD.API_MEMO_MS per process (module doc). */
function seasonCore(db: Db, season: SeasonInfo, now: number): Promise<{ b: Ranked; blocking: string[] }> {
  return remember(coreMemo, season.pointsId, now, async () => {
    const b = await rankBoard(db, season, { at: now, scope: "season" });
    return { b, blocking: nftPlaceGuilds(await prizePlaces(db, b.season, b.ranked)) };
  });
}

/**
 * The season board of the lobby's polled reads (GET /api/season, /api/season/me — every open Season tab, every
 * 20–30 s): the same memoized rankBoard as /board/me, so a poll never recomputes the board from the whole journal.
 */
export async function sharedSeasonBoard(db: Db, season: SeasonInfo, now: number): Promise<Ranked> {
  return (await seasonCore(db, season, now)).b;
}

/** The board header's live prize pool (GS §6.1): the pool wallet on chain + what iDos spends still owe it. */
export async function boardPool(db: Db, season: Pick<SeasonInfo, "id">): Promise<BoardPoolDto> {
  const wallet = payWallets()?.pool ?? null;
  const ledger = await seasonPool(db, season.id);
  return {
    total: await poolTotal(ledger, wallet),
    wallet,
    label: prizePoolLabel(),
    places: SEASON_RULES.PRIZE.POOL_BPS.map((bps, k) => ({ place: k + 1, bps, nft: SEASON_RULES.PRIZE.NFT[k] ?? "" })),
  };
}

/** GET /api/season/board (memoized per scope and week). */
export async function publicBoard(db: Db, opts: { scope: BoardScope; week: "current" | "prev"; now: number; season?: SeasonInfo }): Promise<BoardDto> {
  const season = opts.season ?? (await seasonNow(db, opts.now));
  const key = `${season.pointsId}:${opts.scope}:${opts.week}`;
  const hit = memo.get(key);
  if (hit && opts.now - hit.at >= 0 && opts.now - hit.at < SEASON_RULES.BOARD.API_MEMO_MS) return hit.dto;
  const dto = await boardDto(db, season, {
    at: opts.now,
    scope: opts.scope,
    week: opts.week,
    pool: await boardPool(db, season),
    eligible: async (ids, b, places) =>
      season.preseason
        ? new Map()
        : prizeEligibleCounts(db, season, ids.filter((g) => (places.get(g) ?? Infinity) <= SEASON_RULES.TOP_PLACES), opts.now, { holders: b.holders, blocking: nftPlaceGuilds(places) }),
  });
  memo.set(key, { at: opts.now, dto });
  return dto;
}

/** GET /api/season/board/me (module doc). */
export async function boardMe(db: Db, userId: string, now: number, seasonIn?: SeasonInfo): Promise<BoardMeDto> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const me = userId.toLowerCase();
  const week = weekDateOf(season, now);
  const uw = await db.execute<{ counted: number }>(sql`
    select counted from season_user_weeks where season_id = ${season.pointsId} and user_id = ${me}::uuid and week = ${week}::date`);
  const weekCounted = Number(uw.rows[0]?.counted ?? 0);
  // GS §6.3 (WP-15): this week's rows by source, raw and counted, and the season's counted total.
  const ws = await db.execute<{ source: string; raw: number; counted: number }>(sql`
    select p.source, sum(case when p.voids_id is null then p.raw_points else 0 end)::bigint as raw,
      sum(case when ${heldSql("p")} then 0 else p.points end)::bigint as counted
    from season_points p where p.season_id = ${season.pointsId} and p.user_id = ${me}::uuid and p.week = ${week}::date
    group by p.source order by p.source`);
  const tot = await db.execute<{ counted: number | null }>(sql`
    select sum(case when ${heldSql("p")} then 0 else p.points end)::bigint as counted
    from season_points p where p.season_id = ${season.pointsId} and p.user_id = ${me}::uuid`);
  const bounds = weekBounds(season, weekNoOf(season, now));
  const pass = await passStatus(db, me, season.id);
  const r = await db.execute<{
    id: number; source: string; at: Date | string; raw_points: number; points: number; zero_reason: string | null; rule: string | null; held: boolean; tag: string | null;
  }>(sql`
    select p.id, p.source, p.at, p.raw_points, p.points, p.zero_reason, p.rule, ${heldSql("p")} as held, g.tag
    from season_points p left join guilds g on g.id = p.guild_id
    where p.season_id = ${season.pointsId} and p.user_id = ${me}::uuid
    order by p.at desc, p.id desc limit 100`);
  const rows: MyPointRowDto[] = r.rows.map((x) => ({
    id: Number(x.id),
    source: x.source,
    at: new Date(x.at).getTime(),
    raw: Number(x.raw_points),
    points: Number(x.points),
    reason: x.zero_reason,
    reasonLabel: x.zero_reason ? zeroReasonLabel(x.zero_reason) : null,
    rule: x.rule,
    held: Boolean(x.held),
    guildTag: x.tag,
  }));
  let guild: BoardMeDto["guild"] = null;
  const m = await db.execute<{ guild_id: string; tag: string }>(sql`
    select g.id::text as guild_id, g.tag from guild_members gm join guilds g on g.id = gm.guild_id and g.disbanded_at is null
    where gm.user_id = ${me}::uuid`);
  const mg = m.rows[0];
  if (mg) {
    const gid = mg.guild_id.toLowerCase();
    const { row, split } = await remember(guildMemo, `${season.pointsId}:${gid}`, now, async () => {
      const { b, blocking } = await seasonCore(db, season, now);
      // The guild's own row wherever it stands (GS §6.1: the top and the player's row at the bottom); null when the
      // guild has nothing counted this season (no place).
      const dto = await boardDto(db, season, { at: now, scope: "season", week: "current", limit: 0, include: [gid], honor: false, board: b });
      // GS §7.3 through the rules book's prizeSplit (cap, leavers after the lock); Z-7 against the NFT places' holders.
      const split = season.preseason ? null : await guildPrizeShares(db, season, gid, now, { holders: b.holders, blocking });
      return { row: dto.rows.find((x) => x.guildId === gid) ?? null, split };
    });
    const right = split?.rights.get(me) ?? null;
    const mine = right && right.guildId === gid ? right : null;
    const p = mine?.p ?? 0;
    const share = split?.share.get(me) ?? 0;
    guild = {
      guildId: gid,
      tag: mg.tag,
      row,
      contributionMilli: p,
      share,
      shareLabel: prizeShareLabel(share),
      eligible: mine?.ok ?? false,
      spoils: mine?.spoils ?? false,
      checks: mine?.checks ?? [],
      checkLabels: (mine?.checks ?? []).map(prizeCheckLabel),
    };
  }
  return {
    season: { id: season.pointsId, name: season.name, preseason: season.preseason },
    weekNo: weekNoOf(season, now),
    week: {
      start: bounds.start,
      end: bounds.end,
      bySource: ws.rows.map((x) => ({ source: x.source, raw: Number(x.raw), counted: Number(x.counted) })),
    },
    seasonCounted: Number(tot.rows[0]?.counted ?? 0),
    pass: { has: pass.has, since: pass.since, usdCents: SEASON.PASS_USD_CENTS },
    account: { weekCounted, weekLimit: SEASON_RULES.ACCOUNT_WEEK_MAX, label: weeklyAccountLimitLabel(weekCounted) },
    guild,
    rows,
  };
}

/** Days of season_board_daily a /board/daily answer lists (a year covers a season and the preseason before it). */
const DAILY_DAYS_LISTED = 366;

/**
 * GET /api/season/board/daily (GS §6.6 «Daily standings»): the snapshot of `day` (YYYY-MM-DD; default — the latest)
 * with the guilds' tags and names, and the days that have one.
 */
export async function dailyStandings(db: Db, now: number, day: string | null, seasonIn?: SeasonInfo): Promise<DailyStandingsDto> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const d = await db.execute<{ day: string }>(sql`
    select distinct to_char(day, 'YYYY-MM-DD') as day from season_board_daily where season_id = ${season.pointsId}
    order by 1 desc limit ${DAILY_DAYS_LISTED}`);
  const days = d.rows.map((x) => x.day);
  const pick = day && days.includes(day) ? day : (days[0] ?? null);
  const rows: DailyStandingsDto["rows"] = [];
  if (pick) {
    const r = await db.execute<{ pos: number; guild_id: string; tag: string | null; name: string | null; score: number; week_counted: number; week_pos: number | null }>(sql`
      select b.pos, b.guild_id::text as guild_id, g.tag, g.name, b.score, b.week_counted, b.week_pos
      from season_board_daily b left join guilds g on g.id = b.guild_id
      where b.season_id = ${season.pointsId} and b.day = ${pick}::date order by b.pos`);
    for (const x of r.rows) {
      rows.push({
        pos: Number(x.pos),
        guildId: x.guild_id.toLowerCase(),
        tag: x.tag ?? "",
        name: x.name ?? "",
        score: Number(x.score),
        weekCounted: Number(x.week_counted),
        weekPos: x.week_pos === null ? null : Number(x.week_pos),
      });
    }
  }
  return { season: { id: season.pointsId, name: season.name }, day: pick, days, rows };
}

/** sha256 of the running code's season rules (canonical JSON of the rules book's season part). */
export function codeRulesSha256(): string {
  return createHash("sha256").update(rulesCanonicalJson("season"), "utf8").digest("hex");
}

/** GET /api/season/rules (module doc). */
export async function rulesView(db: Db, now: number, seasonIn?: SeasonInfo): Promise<RulesDto> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const c = await db.execute<{ at: Date | string; version: string; effective_week: number | null; param: string; old_value: unknown; new_value: unknown; reason: string }>(sql`
    select at, version, effective_week, param, old_value, new_value, reason from season_rules_changelog
    where season_id = ${season.pointsId} order by at desc, id desc limit 200`);
  const sha = codeRulesSha256();
  return {
    season: { id: season.pointsId, name: season.name, startsAt: season.startsAt, endsAt: season.endsAt, rulesVersion: season.rulesVersion, rulesSha256: season.rulesSha256 },
    code: { version: SEASON_RULES_V, sha256: sha },
    frozenMatches: season.rulesSha256 ? season.rulesSha256 === sha : null,
    rules: SEASON_RULES as unknown as Record<string, unknown>,
    changelog: c.rows.map((x) => ({
      at: new Date(x.at).getTime(),
      version: x.version,
      effectiveWeek: x.effective_week === null ? null : Number(x.effective_week),
      param: x.param,
      was: x.old_value,
      now: x.new_value,
      reason: x.reason,
    })),
  };
}

/** GET /api/season/digests (module doc). */
export async function digestsView(db: Db, now: number, seasonIn?: SeasonInfo): Promise<DigestDto> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const r = await db.execute<{ week: string; week_no: number; sha256: string; row_count: number; closed_at: Date | string; totals: Record<string, unknown> }>(sql`
    select to_char(week, 'YYYY-MM-DD') as week, week_no, sha256, row_count, closed_at, totals from season_week_digests
    where season_id = ${season.pointsId} order by week`);
  return {
    season: season.pointsId,
    weeks: r.rows.map((x) => ({
      week: x.week,
      weekNo: Number(x.week_no) || weekNoOfDate(season, x.week),
      sha256: x.sha256,
      rows: Number(x.row_count),
      closedAt: new Date(x.closed_at).getTime(),
      totals: x.totals,
      voided: voidedLines(x.totals ?? {}),
    })),
  };
}
