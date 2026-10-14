/**
 * Prize rights (GS §5.5 M-8, §7.1 Z-1…Z-7; WP-11): who of a guild holds the prize right now, and the
 * claim written at the roster lock. The rules are the book's (prizeEligible / prizeEligibleLinked); this
 * module reads their inputs from the journal and the account tables:
 *   Z-1 pass       season_passes of the pass season; a pass bought before the season starts counts from the start;
 *   Z-2 roster     a prize holder of the guild (holders.ts) and no claim with another guild (season_claims);
 *   Z-3 activity   tenure (Σ days in the guild this season), level, sessions ≥ MIN_SESSION_MS and extracts among them;
 *   Z-5            no live no_prize / ban of this season (seasonSanctionKinds), not staff (§5.8);
 *   Z-6 payout     users.payout_dest (`sol:` — a Solana wallet, `idos:` — an iDos account) and when it was set;
 *   Z-7            directly linked accounts (account_links.linked) and confirmed crowds: the larger P_u holds it.
 * P_u — prizeContributionMilli over the member's rows in the guild after pass_at, weighted by the guild's W / S.
 * WP-16 adds the review (season_results) and the payouts on top.
 */
import { sql } from "drizzle-orm";
import {
  SEASON_RULES,
  prizeContributionMilli,
  prizeEligibleLinked,
  type ContributionRow,
  type LinkedPrizeAccount,
  type PrizeEligibility,
  type PrizeEligibilityInput,
  type SanctionKind,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { seasonSanctionKinds } from "../integrity/sanctions";
import { confirmedCrowds } from "../integrity/crowds";
import { weekNoOfDate, type SeasonInfo } from "./config";
import { guildCalcs, type GuildCalc } from "./board";
import { holdersAt, tenureDays, type HolderView } from "./holders";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const uuidArray = (ids: readonly string[]) => `{${ids.join(",")}}`;
const ms = (d: Date | string | null | undefined): number | null => (d === null || d === undefined ? null : new Date(d).getTime());

export interface MemberRight extends PrizeEligibility {
  userId: string;
  guildId: string;
  /** P_u in milli-points (Z-1 filtered). */
  p: number;
}

/** The guild's weeks by season week number, as prizeContributionMilli reads them. */
function weeksByNo(season: SeasonInfo, c: GuildCalc | undefined): Record<number, { s: number; w: number }> {
  const out: Record<number, { s: number; w: number }> = {};
  if (!c) return out;
  for (const w of c.weeks.values()) out[weekNoOfDate(season, w.week)] = { s: w.s, w: w.w };
  return out;
}

/**
 * Prize rights of the prize holders of `guildIds` at `at` (Z-7 resolved over all of them at once). `calcs` —
 * the guilds' weeks if the caller has them (board.ts guildCalcs over the same holders).
 */
export async function prizeRights(
  q: Q,
  season: SeasonInfo,
  guildIds: readonly string[],
  at: number,
  given?: { holders?: HolderView; calcs?: Map<string, GuildCalc> },
): Promise<Map<string, MemberRight>> {
  const out = new Map<string, MemberRight>();
  const holders = given?.holders ?? (await holdersAt(q, season, at));
  const gs = guildIds.map((g) => g.toLowerCase());
  const cand: Array<{ userId: string; guildId: string }> = [];
  for (const g of gs) for (const u of holders.prize.get(g) ?? []) cand.push({ userId: u, guildId: g });
  if (cand.length === 0 || season.startsAt === null) return out;
  const calcs = given?.calcs ?? (await guildCalcs(q, season, holders, new Set(gs)));
  const users = [...new Set(cand.map((c) => c.userId))];
  const from = new Date(season.startsAt);
  const to = new Date(at);

  const u = await q.execute<{ id: string; level: number; payout_dest: string | null; payout_dest_at: Date | string | null; pass_at: Date | string | null; staff: boolean }>(sql`
    with staff as (select id from users where role = 'admin' union select actor_id from analytics_exclude)
    select u.id::text as id, u.level, u.payout_dest, u.payout_dest_at,
      (select sp.created_at from season_passes sp where sp.user_id = u.id and sp.season_id = ${season.id}) as pass_at,
      (u.id in (select id from staff) or exists (select 1 from account_links l where l.linked
        and ((l.user_lo = u.id and l.user_hi in (select id from staff)) or (l.user_hi = u.id and l.user_lo in (select id from staff))))) as staff
    from users u where u.id = any(${uuidArray(users)}::uuid[])`);
  const acc = new Map(u.rows.map((x) => [x.id.toLowerCase(), x] as const));
  const act = await q.execute<{ user_id: string; sessions: number; extracts: number }>(sql`
    select user_id::text as user_id, count(*)::int as sessions, count(*) filter (where exit = 'extract')::int as extracts
    from raid_exits where user_id = any(${uuidArray(users)}::uuid[]) and at >= ${from} and at < ${to}
      and on_map_ms >= ${SEASON_RULES.MIN_SESSION_MS}
    group by user_id`);
  const activity = new Map(act.rows.map((x) => [x.user_id.toLowerCase(), x] as const));
  const sanctions = await seasonSanctionKinds(q as Pick<Db, "execute">, season.pointsId, users, to);
  const claims = await q.execute<{ user_id: string; guild_id: string }>(sql`
    select user_id::text as user_id, guild_id::text as guild_id from season_claims
    where season_id = ${season.pointsId} and user_id = any(${uuidArray(users)}::uuid[])`);
  const claimOf = new Map(claims.rows.map((x) => [x.user_id.toLowerCase(), x.guild_id.toLowerCase()] as const));
  const rows = await q.execute<{ user_id: string; guild_id: string; at: Date | string; points: number; week: string; voids_at: Date | string | null }>(sql`
    with held as (select distinct on (point_id) point_id, kind from season_point_marks order by point_id, at desc, id desc)
    select p.user_id::text as user_id, p.guild_id::text as guild_id, p.at, p.points, to_char(p.week, 'YYYY-MM-DD') as week,
      (select o.at from season_points o where o.id = p.voids_id) as voids_at
    from season_points p left join held on held.point_id = p.id
    where p.season_id = ${season.pointsId} and p.user_id = any(${uuidArray(users)}::uuid[])
      and p.guild_id = any(${uuidArray(gs)}::uuid[]) and coalesce(held.kind, 'release') <> 'hold' and p.points <> 0`);
  const rowsOf = new Map<string, ContributionRow[]>();
  for (const x of rows.rows) {
    const k = `${x.user_id.toLowerCase()}|${x.guild_id.toLowerCase()}`;
    rowsOf.set(k, [...(rowsOf.get(k) ?? []), { at: ms(x.at)!, points: Number(x.points), week: weekNoOfDate(season, x.week), voidsAt: ms(x.voids_at) }]);
  }
  const links = await q.execute<{ lo: string; hi: string }>(sql`
    select user_lo::text as lo, user_hi::text as hi from account_links
    where linked and (user_lo = any(${uuidArray(users)}::uuid[]) or user_hi = any(${uuidArray(users)}::uuid[]))`);
  const linkedTo = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (a === b) return;
    linkedTo.set(a, new Set([...(linkedTo.get(a) ?? []), b]));
    linkedTo.set(b, new Set([...(linkedTo.get(b) ?? []), a]));
  };
  for (const l of links.rows) link(l.lo.toLowerCase(), l.hi.toLowerCase());
  for (const group of await confirmedCrowds(q as Pick<Db, "execute">, season.pointsId)) {
    const g = group.map((x) => x.toLowerCase());
    for (const a of g) for (const b of g) link(a, b);
  }

  const inputs: PrizeEligibilityInput[] = [];
  const guildOf = new Map<string, string>();
  for (const c of cand) {
    const a = acc.get(c.userId);
    if (!a) continue;
    const passAtRaw = ms(a.pass_at);
    const passAt = passAtRaw === null ? null : Math.max(passAtRaw, season.startsAt);
    const dest = a.payout_dest ?? "";
    const destAt = ms(a.payout_dest_at);
    const p = prizeContributionMilli(rowsOf.get(`${c.userId}|${c.guildId}`) ?? [], passAt, weeksByNo(season, calcs.get(c.guildId)));
    const act1 = activity.get(c.userId);
    const claim = claimOf.get(c.userId) ?? null;
    guildOf.set(c.userId, c.guildId);
    inputs.push({
      userId: c.userId,
      seasonStartsAt: season.startsAt,
      passAt,
      prizeHolder: true,
      claimElsewhere: claim !== null && claim !== c.guildId,
      tenureDays: tenureDays(holders.spans, c.userId, c.guildId, season.startsAt, at),
      level: Number(a.level),
      sessions: Number(act1?.sessions ?? 0),
      extracts: Number(act1?.extracts ?? 0),
      sanctions: (sanctions.get(c.userId) ?? []) as SanctionKind[],
      staff: Boolean(a.staff),
      solanaWalletAt: dest.startsWith("sol:") ? destAt : null,
      idosAccountAt: dest.startsWith("idos:") ? destAt : null,
      p,
      linked: [...(linkedTo.get(c.userId) ?? [])].map((o): LinkedPrizeAccount => ({ userId: o, p: 0, passAt: null, eligible: false })),
    });
  }
  const res = prizeEligibleLinked(inputs);
  for (const i of inputs) {
    const e = res.get(i.userId)!;
    out.set(i.userId, { ...e, userId: i.userId, guildId: guildOf.get(i.userId)!, p: i.p });
  }
  return out;
}

/** Prize-eligible members per guild (the board's `Prize-eligible N`). */
export async function prizeEligibleCounts(q: Q, season: SeasonInfo, guildIds: readonly string[], at: number, given?: { holders?: HolderView; calcs?: Map<string, GuildCalc> }): Promise<Map<string, number>> {
  const out = new Map<string, number>(guildIds.map((g) => [g.toLowerCase(), 0] as const));
  if (season.preseason) return out;
  for (const r of (await prizeRights(q, season, guildIds, at, given)).values()) if (r.ok) out.set(r.guildId, (out.get(r.guildId) ?? 0) + 1);
  return out;
}

/** GS M-8: the claims of the T−21 roster — one per account (unique), never moved. Returns the rows written. */
export async function writeClaims(tx: Pick<Tx, "execute">, seasonId: string, roster: ReadonlyArray<{ userId: string; guildId: string }>, at: Date): Promise<number> {
  let n = 0;
  for (const r of roster) {
    const ins = await tx.execute(sql`
      insert into season_claims (season_id, user_id, guild_id, at) values (${seasonId}, ${r.userId}::uuid, ${r.guildId}::uuid, ${at})
      on conflict do nothing returning user_id`);
    n += ins.rows.length;
  }
  return n;
}
