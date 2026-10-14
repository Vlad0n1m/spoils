/**
 * The v1 season API views (GS §6.8, WP-11): GET /api/season/board (public, memo BOARD.API_MEMO_MS per
 * process and `s-maxage`), /board/me (the caller's `You` block, no-store), /rules (the rules book, its hash and
 * the public changelog) and /digests (the closed weeks' digests).
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  SEASON_RULES,
  SEASON_RULES_V,
  prizeCheckLabel,
  prizeShareLabel,
  rulesCanonicalJson,
  weeklyAccountLimitLabel,
  zeroReasonLabel,
} from "@extract/shared";
import type { Db } from "../inventory/db";
import { seasonNow, weekDateOf, weekNoOf, weekNoOfDate, type SeasonInfo } from "./config";
import { boardDto, nftPlaceGuilds, prizePlaces, rankBoard, type BoardScope } from "./board";
import { guildPrizeShares, prizeEligibleCounts } from "./claims";
import { voidedLines } from "./digest";
import { heldSql } from "./marks";
import type { BoardDto, BoardMeDto, DigestDto, MyPointRowDto, RulesDto } from "./types";

const memo = new Map<string, { at: number; dto: BoardDto }>();

/** Drop the board memo (tests). */
export function resetBoardMemo(): void {
  memo.clear();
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
    // The guild's own row wherever it stands (GS §6.1: the top and the player's row at the bottom); null when the
    // guild has nothing counted this season (no place).
    const b = await rankBoard(db, season, { at: now, scope: "season" });
    const dto = await boardDto(db, season, { at: now, scope: "season", week: "current", limit: 0, include: [gid], honor: false, board: b });
    const row = dto.rows.find((x) => x.guildId === gid) ?? null;
    // GS §7.3 through the rules book's prizeSplit (cap, leavers after the lock); Z-7 against the NFT places' holders.
    const blocking = nftPlaceGuilds(await prizePlaces(db, b.season, b.ranked));
    const split = season.preseason ? null : await guildPrizeShares(db, season, gid, now, { holders: b.holders, blocking });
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
    account: { weekCounted, weekLimit: SEASON_RULES.ACCOUNT_WEEK_MAX, label: weeklyAccountLimitLabel(weekCounted) },
    guild,
    rows,
  };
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
