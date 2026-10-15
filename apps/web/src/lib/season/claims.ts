/**
 * Prize rights (GS §5.5 M-8, §7.1 Z-1…Z-7; WP-11): who of a guild holds the prize right now, and the
 * claim written at the roster lock. The rules are the book's (prizeEligible / prizeEligibleLinked); this
 * module reads their inputs from the journal and the account tables:
 *   Z-1 pass       season_passes of the pass season; a pass bought before the season starts counts from the start;
 *   Z-2 roster     a prize holder of the guild (holders.ts) and no claim with another guild (season_claims);
 *   Z-3 activity   tenure (Σ days in the guild this season), level, sessions ≥ MIN_SESSION_MS and extracts among them;
 *   Z-5            no live no_prize / ban of this season (seasonSanctionKinds), not staff (§5.8);
 *   Z-6 payout     users.payout_dest (`sol:` — a Solana wallet, `idos:` — an iDos account) and when it was set; a
 *                  destination set by T−14 and changed (or removed) after it still counts as «by T−14» — the change
 *                  raised a Z-6 flag with the previous one (lib/integrity/payout-dest.ts) and the payout is held for
 *                  the manual check (GS §7.1 Z-6, §8.8), the share is not lost (destByLock, WP-16);
 *   Z-7            directly linked accounts (account_links.linked) and confirmed crowds: the larger P_u holds it.
 * P_u — prizeContributionMilli over the member's rows in the guild after pass_at, weighted by the guild's W / S.
 * WP-16 adds the review (season_results) and the payouts on top (lib/season/{review,final,payout}.ts): the split of a
 * guild — splitInputs — is the one the board's `Your share` shows and the one the Final's manifest pays.
 */
import { sql } from "drizzle-orm";
import {
  SEASON_RULES,
  seasonSchedule,
  prizeContributionMilli,
  prizeEligibleLinked,
  prizeSplit,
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
import { HOLDER_KEY, guildCalcs, type GuildCalc } from "./board";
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

/** Z-1 pass time of the accounts (season_passes of the pass season; a pass bought before the start counts from it). */
async function passTimes(q: Q, season: SeasonInfo, users: readonly string[]): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>(users.map((u) => [u, null] as const));
  if (users.length === 0 || season.startsAt === null) return out;
  const r = await q.execute<{ user_id: string; created_at: Date | string }>(sql`
    select user_id::text as user_id, created_at from season_passes where season_id = ${season.id} and user_id = any(${uuidArray(users)}::uuid[])`);
  for (const x of r.rows) out.set(x.user_id.toLowerCase(), Math.max(ms(x.created_at)!, season.startsAt));
  return out;
}

/**
 * P_u (GS §7.3, Z-1) of each (account, guild) pair: its counted, unheld rows in the guild after pass_at, × W / S. A row
 * belongs to the account the score holders know it by (board.ts HOLDER_KEY: a merge after the roster lock does not
 * move it).
 */
async function contributions(
  q: Q,
  season: SeasonInfo,
  pairs: ReadonlyArray<{ userId: string; guildId: string }>,
  passAt: ReadonlyMap<string, number | null>,
  calcs: Map<string, GuildCalc>,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (pairs.length === 0) return out;
  const users = [...new Set(pairs.map((c) => c.userId))];
  const gs = [...new Set(pairs.map((c) => c.guildId))];
  const rows = await q.execute<{ user_id: string; guild_id: string; at: Date | string; points: number; week: string; voids_at: Date | string | null }>(sql`
    with held as (select distinct on (point_id) point_id, kind from season_point_marks order by point_id, at desc, id desc)
    select ${HOLDER_KEY}::text as user_id, p.guild_id::text as guild_id, p.at, p.points, to_char(p.week, 'YYYY-MM-DD') as week,
      (select o.at from season_points o where o.id = p.voids_id) as voids_at
    from season_points p left join held on held.point_id = coalesce(p.voids_id, p.id)
    where p.season_id = ${season.pointsId} and ${HOLDER_KEY} = any(${uuidArray(users)}::uuid[])
      and p.guild_id = any(${uuidArray(gs)}::uuid[]) and coalesce(held.kind, 'release') <> 'hold' and p.points <> 0`);
  const rowsOf = new Map<string, ContributionRow[]>();
  for (const x of rows.rows) {
    const k = `${x.user_id.toLowerCase()}|${x.guild_id.toLowerCase()}`;
    rowsOf.set(k, [...(rowsOf.get(k) ?? []), { at: ms(x.at)!, points: Number(x.points), week: weekNoOfDate(season, x.week), voidsAt: ms(x.voids_at) }]);
  }
  for (const c of pairs) {
    const k = `${c.userId}|${c.guildId}`;
    out.set(k, prizeContributionMilli(rowsOf.get(k) ?? [], passAt.get(c.userId) ?? null, weeksByNo(season, calcs.get(c.guildId))));
  }
  return out;
}

/**
 * Z-6 «a payout destination by T−14» of each account: when its current destination was set, and — when that was after
 * the wallet lock — whether it had one by the lock all the same: every set, change or removal after T−14 raises a Z-6
 * flag (`payout_dest`) that keeps the previous destination (lib/integrity/payout-dest.ts), so the earliest such flag of
 * the season with a previous destination proves one existed by the lock. That one counts as set at the lock (the share
 * and, for a `sol:` one, the NFT wallet stay); the payout itself is held until the flag is checked (WP-16 payout.ts).
 * A destination first set after the lock (the earliest flag has none before it, or a merge brought it) does not count.
 */
export async function destByLock(
  q: Q,
  season: Pick<SeasonInfo, "id" | "pointsId" | "startsAt" | "endsAt">,
  accounts: ReadonlyArray<{ id: string; payout_dest: string | null; payout_dest_at: Date | string | null }>,
): Promise<Map<string, { solAt: number | null; idosAt: number | null }>> {
  const out = new Map<string, { solAt: number | null; idosAt: number | null }>();
  if (accounts.length === 0) return out;
  const lockAt = season.startsAt === null ? null : seasonSchedule(season.startsAt, season.endsAt ?? undefined).walletLockAt;
  const ids = accounts.map((a) => a.id.toLowerCase());
  const flags = lockAt === null ? { rows: [] } : await q.execute<{ u: string; previous: string | null }>(sql`
    select distinct on (u) u::text as u, coalesce(f.evidence->'payout_dest'->>'previous', f.evidence->>'previous') as previous
    from integrity_flags f cross join lateral unnest(f.user_ids[1:1]) u
    where f.detector = 'payout_dest' and f.season_id in (${season.id}, ${season.pointsId}) and u = any(${uuidArray(ids)}::uuid[])
    order by u, f.created_at, f.id`);
  const before = new Map(flags.rows.map((x) => [x.u.toLowerCase(), x.previous] as const));
  for (const a of accounts) {
    const id = a.id.toLowerCase();
    const at = ms(a.payout_dest_at);
    const t = { solAt: null as number | null, idosAt: null as number | null };
    if (a.payout_dest?.startsWith("sol:")) t.solAt = at;
    if (a.payout_dest?.startsWith("idos:")) t.idosAt = at;
    const prev = before.get(id);
    if (lockAt !== null && prev && (at === null || at > lockAt)) {
      if (prev.startsWith("sol:")) t.solAt = Math.min(t.solAt ?? lockAt, lockAt);
      if (prev.startsWith("idos:")) t.idosAt = Math.min(t.idosAt ?? lockAt, lockAt);
    }
    out.set(id, t);
  }
  return out;
}

/**
 * Prize rights of the prize holders of `guildIds` at `at`. Z-7 (one person, one prize): without `blocking`
 * resolved over all of them at once; with `blocking` (the guilds of the top-3 prize places, GS §7.1: «вне
 * топ-3 никого не блокирует») the holders of those guilds are resolved as one batch (they are evaluated too,
 * also when not in `guildIds`), and every other candidate only against the accounts that hold the right
 * there — never against another candidate outside them. `calcs` — the guilds' weeks if the caller has them
 * (board.ts guildCalcs over the same holders).
 */
export async function prizeRights(
  q: Q,
  season: SeasonInfo,
  guildIds: readonly string[],
  at: number,
  given?: { holders?: HolderView; calcs?: Map<string, GuildCalc>; blocking?: Iterable<string>; sanctionsAt?: number },
): Promise<Map<string, MemberRight>> {
  const out = new Map<string, MemberRight>();
  const holders = given?.holders ?? (await holdersAt(q, season, at));
  const blocking = given?.blocking ? new Set([...given.blocking].map((g) => g.toLowerCase())) : null;
  const gs = [...new Set([...guildIds.map((g) => g.toLowerCase()), ...(blocking ?? [])])];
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
  // Z-5 at the review: a sanction issued after the season end (the review, GS §7.4) counts (`sanctionsAt`, WP-16).
  const sanctions = await seasonSanctionKinds(q as Pick<Db, "execute">, season.pointsId, users, new Date(given?.sanctionsAt ?? at));
  const destAt = await destByLock(q, season, [...acc.values()]);
  const claims = await q.execute<{ user_id: string; guild_id: string }>(sql`
    select user_id::text as user_id, guild_id::text as guild_id from season_claims
    where season_id = ${season.pointsId} and user_id = any(${uuidArray(users)}::uuid[])`);
  const claimOf = new Map(claims.rows.map((x) => [x.user_id.toLowerCase(), x.guild_id.toLowerCase()] as const));
  const passOf = new Map<string, number | null>();
  for (const [id, a] of acc) {
    const raw = ms(a.pass_at);
    passOf.set(id, raw === null ? null : Math.max(raw, season.startsAt));
  }
  const pOf = await contributions(q, season, cand, passOf, calcs);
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
    const passAt = passOf.get(c.userId) ?? null;
    const dest = destAt.get(c.userId) ?? { solAt: null, idosAt: null };
    const p = pOf.get(`${c.userId}|${c.guildId}`) ?? 0;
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
      solanaWalletAt: dest.solAt,
      idosAccountAt: dest.idosAt,
      p,
      linked: [...(linkedTo.get(c.userId) ?? [])].map((o): LinkedPrizeAccount => ({ userId: o, p: 0, passAt: null, eligible: false })),
    });
  }
  let res: Map<string, PrizeEligibility>;
  if (!blocking) res = prizeEligibleLinked(inputs);
  else {
    const top = inputs.filter((i) => blocking.has(guildOf.get(i.userId)!));
    res = prizeEligibleLinked(top);
    const topById = new Map(top.map((i) => [i.userId, i] as const));
    for (const i of inputs) {
      if (res.has(i.userId)) continue;
      // Outside the blocking places: only a linked account holding the right there can take it (Z-7).
      const linked = i.linked.map((o): LinkedPrizeAccount => {
        const t = topById.get(o.userId);
        return t ? { userId: t.userId, p: t.p, passAt: t.passAt, eligible: res.get(t.userId)?.ok === true } : { ...o, eligible: false };
      });
      res.set(i.userId, prizeEligibleLinked([{ ...i, linked }]).get(i.userId)!);
    }
  }
  for (const i of inputs) {
    const e = res.get(i.userId)!;
    out.set(i.userId, { ...e, userId: i.userId, guildId: guildOf.get(i.userId)!, p: i.p });
  }
  return out;
}

/** The split of one guild's prize (GS §7.3) as the rules book's prizeSplit takes it. */
export interface GuildSplitInputs {
  /** Rights of the guild's prize holders (Z-7 resolved against the `blocking` places). */
  rights: MemberRight[];
  /** The right and a payout destination by T−14 (`spoils`): the SPOILS split, with P_u. */
  recipients: Array<{ userId: string; p: number }>;
  /** Score holders who are not prize holders — left of their own will after the roster lock (M-4): in Σ P, not paid. */
  leftAfterLock: Array<{ userId: string; p: number }>;
  /** The right without a payout destination (Z-6): the NFT, no SPOILS. */
  nftOnly: Array<{ userId: string }>;
}

/**
 * The inputs of a guild's prize split (GS §7.3): recipients — the guild's members with the right and a payout
 * destination (`spoils`), Z-7 resolved against the `blocking` places; the leavers after the roster lock (score holders
 * who are not prize holders, M-4) stay in the denominator with their P_u (Z-1, as a recipient's); NFT-only members
 * (Z-6). The board's `Your share` (guildPrizeShares) and the Final's manifest (payout.ts) both split these.
 */
export async function splitInputs(
  q: Q,
  season: SeasonInfo,
  guildId: string,
  at: number,
  given?: { holders?: HolderView; calcs?: Map<string, GuildCalc>; blocking?: Iterable<string>; sanctionsAt?: number; rights?: Map<string, MemberRight> },
): Promise<GuildSplitInputs> {
  const g = guildId.toLowerCase();
  const holders = given?.holders ?? (await holdersAt(q, season, at));
  const blocking = given?.blocking ? [...given.blocking].map((x) => x.toLowerCase()) : undefined;
  const calcs = given?.calcs ?? (await guildCalcs(q, season, holders, new Set([g, ...(blocking ?? [])])));
  const all = given?.rights ?? (await prizeRights(q, season, [g], at, { holders, calcs, blocking, sanctionsAt: given?.sanctionsAt }));
  const rights = [...all.values()].filter((r) => r.guildId === g).sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
  const prize = holders.prize.get(g) ?? new Set<string>();
  const leavers = [...(holders.score.get(g) ?? [])].filter((u) => !prize.has(u)).sort().map((u) => ({ userId: u, guildId: g }));
  const leaverP = await contributions(q, season, leavers, await passTimes(q, season, leavers.map((l) => l.userId)), calcs);
  return {
    rights,
    recipients: rights.filter((r) => r.ok && r.spoils).map((r) => ({ userId: r.userId, p: r.p })),
    leftAfterLock: leavers.map((l) => ({ userId: l.userId, p: leaverP.get(`${l.userId}|${g}`) ?? 0 })),
    nftOnly: rights.filter((r) => r.ok && !r.spoils).map((r) => ({ userId: r.userId })),
  };
}

/** A nominal fund for shares as fractions (base units; prizeSplit rounds down, so 10^15 keeps 1e-9 of S_g). */
const NOMINAL_FUND = 10n ** 15n;

/**
 * GS §6.3 «Your share … of the guild prize (if the season ended now)» — the rules book's prizeSplit (§7.3) on a
 * nominal fund over splitInputs, as a fraction of S_g; the per-person cap max(CAP_SHARE, 1/n). NFT-only members (Z-6)
 * and everyone else — 0.
 */
export async function guildPrizeShares(
  q: Q,
  season: SeasonInfo,
  guildId: string,
  at: number,
  given?: { holders?: HolderView; calcs?: Map<string, GuildCalc>; blocking?: Iterable<string> },
): Promise<{ rights: Map<string, MemberRight>; share: Map<string, number> }> {
  const inp = await splitInputs(q, season, guildId, at, given);
  const split = prizeSplit({ fund: NOMINAL_FUND, place: 1, recipients: inp.recipients, leftAfterLock: inp.leftAfterLock, nftOnly: inp.nftOnly });
  const share = new Map<string, number>();
  for (const x of split.shares) share.set(x.userId, split.sg > 0n ? Number((x.amount * 1_000_000_000n) / split.sg) / 1e9 : 0);
  return { rights: new Map(inp.rights.map((r) => [r.userId, r] as const)), share };
}

/** Prize-eligible members per guild (the board's `Prize-eligible N`); `blocking` — see prizeRights (Z-7). */
export async function prizeEligibleCounts(q: Q, season: SeasonInfo, guildIds: readonly string[], at: number, given?: { holders?: HolderView; calcs?: Map<string, GuildCalc>; blocking?: Iterable<string> }): Promise<Map<string, number>> {
  const out = new Map<string, number>(guildIds.map((g) => [g.toLowerCase(), 0] as const));
  if (season.preseason) return out;
  for (const r of (await prizeRights(q, season, guildIds, at, given)).values()) if (r.ok && out.has(r.guildId)) out.set(r.guildId, (out.get(r.guildId) ?? 0) + 1);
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
