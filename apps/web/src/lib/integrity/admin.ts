import { sql } from "drizzle-orm";
import { skewedTrades, tileCoEntries, type CoEntryPair, type SkewedTrade } from "./weak";
import { INTEGRITY, guildSanctionAllowed, type GuildEvidence, type LinkSignal, type SanctionKind } from "@extract/shared";
import type { AccountLinkEvidence } from "../../db/schema";
import type { Db } from "../inventory/db";
import type { SeasonInfo } from "../season/config";
import { listFlags, type FlagDto } from "./flags";
import { crowdedFunders, lateFundingPairs } from "./roots";
import { replayDiskStatus, type DiskStatus } from "./replay-pins";
import { faucetSummary, type FaucetSummary } from "../spoils-pay/faucet";
import { sharedMarks } from "./signals";
import { sisterPairs } from "./sisters";

/**
 * Reads of /admin/integrity (GS §8.6): Flags, Links, Guild dossier, Sanctions / Appeals, Payouts. The admin
 * sees match labels and day counts, never a hash or an IP (GS §8.2). Writes live with their modules
 * (flags.ts, sanctions.ts, replay-pins.ts, session-gate.ts) behind INTEGRITY_WRITERS.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = 86_400_000;

export interface IntegrityOverview {
  openFlags: Array<{ rule: string; detector: string; n: number }>;
  linkedPairs: number;
  liveSanctions: number;
  openAppeals: number;
  roots: Array<{ status: string; n: number }>;
  marks: { accounts: number; days: number };
  disk: DiskStatus;
}

export async function integrityOverview(db: Db): Promise<IntegrityOverview> {
  const [flags, links, sanctions, appeals, roots, marks, disk] = await Promise.all([
    db.execute<{ rule: string; detector: string; n: number }>(sql`
      select rule, detector, count(*)::int as n from integrity_flags where status = 'open' group by rule, detector order by rule, detector`),
    db.execute<{ n: number }>(sql`select count(*)::int as n from account_links where linked`),
    db.execute<{ n: number }>(sql`select count(*)::int as n from user_sanctions where revoked_at is null and (until is null or until > now())`),
    db.execute<{ n: number }>(sql`select count(*)::int as n from sanction_appeals where status = 'open'`),
    db.execute<{ status: string; n: number }>(sql`select status, count(*)::int as n from wallet_roots group by status order by status`),
    db.execute<{ accounts: number; days: number }>(sql`select count(distinct user_id)::int as accounts, count(distinct day)::int as days from session_marks`),
    replayDiskStatus(db),
  ]);
  return {
    openFlags: flags.rows.map((r) => ({ rule: r.rule, detector: r.detector, n: Number(r.n) })),
    linkedPairs: Number(links.rows[0]?.n ?? 0),
    liveSanctions: Number(sanctions.rows[0]?.n ?? 0),
    openAppeals: Number(appeals.rows[0]?.n ?? 0),
    roots: roots.rows.map((r) => ({ status: r.status, n: Number(r.n) })),
    marks: { accounts: Number(marks.rows[0]?.accounts ?? 0), days: Number(marks.rows[0]?.days ?? 0) },
    disk,
  };
}

export interface LinkRowDto {
  a: { id: string; nickname: string | null };
  b: { id: string; nickname: string | null };
  weight: number;
  linked: boolean;
  signals: LinkSignal[];
  evidence: AccountLinkEvidence[];
  linkedAt: string | null;
}

/** Pairs of one account (`userId`), or the strongest pairs overall; direct pairs only. */
export async function listLinks(db: Pick<Db, "execute">, opts: { userId?: string | null; linkedOnly?: boolean; limit?: number } = {}): Promise<LinkRowDto[]> {
  const limit = Math.max(1, Math.min(300, Math.floor(opts.limit ?? 100)));
  const conds = [sql`true`];
  if (opts.userId && UUID_RE.test(opts.userId)) conds.push(sql`(l.user_lo = ${opts.userId}::uuid or l.user_hi = ${opts.userId}::uuid)`);
  if (opts.linkedOnly !== false) conds.push(sql`l.linked`);
  const r = await db.execute<{ lo: string; hi: string; lo_nick: string | null; hi_nick: string | null; weight: number; linked: boolean; evidence: AccountLinkEvidence[]; linked_at: Date | null }>(sql`
    select l.user_lo::text as lo, l.user_hi::text as hi, a.nickname as lo_nick, b.nickname as hi_nick, l.weight, l.linked, l.evidence, l.linked_at
    from account_links l left join users a on a.id = l.user_lo left join users b on b.id = l.user_hi
    where ${sql.join(conds, sql` and `)}
    order by l.weight desc, l.updated_at desc limit ${limit}`);
  return r.rows.map((x) => ({
    a: { id: x.lo, nickname: x.lo_nick },
    b: { id: x.hi, nickname: x.hi_nick },
    weight: Number(x.weight),
    linked: x.linked,
    signals: [...new Set((x.evidence ?? []).map((e) => e.signal as LinkSignal))].sort(),
    evidence: x.evidence ?? [],
    linkedAt: x.linked_at ? new Date(x.linked_at).toISOString() : null,
  }));
}

export { crowdedFunders };

export interface DossierMember {
  userId: string;
  nickname: string;
  role: string;
  joinedAt: string;
  level: number;
  wallet: boolean;
  payoutDest: "sol" | "idos" | null;
  openFlags: number;
  sanctions: SanctionKind[];
  links: Array<{ userId: string; nickname: string | null; weight: number; signals: LinkSignal[]; guildTag: string | null; sameGuild: boolean }>;
}

export interface SisterDto {
  guildId: string;
  tag: string;
  handoffPairs: number;
  sharedWalletRoots: number;
  linkedPairs: number;
  /** Share of sessions in squads mixed with the other guild: null until WP-8's raid_entries.party_id. */
  mixedSquadShare: number | null;
  /** sisterGuilds (Z-9) on what is known now. */
  sister: boolean;
}

/** A-14 for this guild (guildSanctionAllowed): what the review has for a sanction against the guild itself. */
export interface GuildSanctionDto {
  leaderOrOfficer: boolean;
  confirmedMembers: number;
  /** Evidence from the guild's side found in the data; `replay_routes` is the reviewer's own attestation. */
  evidence: GuildEvidence[];
  ok: boolean;
  missing: Array<"involvement" | "evidence">;
}

export interface GuildDossier {
  guild: { id: string; tag: string; name: string; createdAt: string; disbandedAt: string | null };
  members: DossierMember[];
  flags: FlagDto[];
  sisters: SisterDto[];
  /** Whose members the Z-9 inputs counted: the T−21 roster, the holders now, or current members (no history). */
  sisterRoster: "t21" | "holders" | "current";
  /** A-14: a sanction against the guild itself needs this to be ok (WP-16 review). */
  guildSanction: GuildSanctionDto;
  pvp: { kills: number; byVictimGuild: Array<{ tag: string | null; kills: number }>; passiveVictimKills: number };
  /** Weak hint (GS §8.2): member pairs on one network prefix ≥ WEAK.IP_H_MIN_DAYS days — never a rule. */
  weakIp: Array<{ a: string; b: string; days: number }>;
  /** Weak hint (GS §8.2): members' P2P trades far below or above the template's median (weak.ts). */
  weakTrades: SkewedTrade[];
  /** Weak hint (GS §8.2): a member and another account entering the same tile within a minute, often (weak.ts). */
  weakTiles: CoEntryPair[];
  /** Weak hint (GS §8.2): wallets that meet only through a first SOL received after the link (roots.ts) — no edge. */
  weakLateFunding: Array<{ a: string; b: string; detail: string }>;
}

/** A guild by id or tag. */
export async function findGuild(db: Pick<Db, "execute">, key: string): Promise<{ id: string; tag: string } | null> {
  const k = key.trim();
  const r = UUID_RE.test(k)
    ? await db.execute<{ id: string; tag: string }>(sql`select id::text as id, tag from guilds where id = ${k}::uuid`)
    : await db.execute<{ id: string; tag: string }>(sql`select id::text as id, tag from guilds where tag = ${k.toUpperCase()}`);
  return r.rows[0] ?? null;
}

export async function guildDossier(db: Db, guildId: string, now: Date = new Date(), rosterLockAt: number | null = null): Promise<GuildDossier | null> {
  const g = await db.execute<{ id: string; tag: string; name: string; created_at: Date; disbanded_at: Date | null }>(sql`
    select id::text as id, tag, name, created_at, disbanded_at from guilds where id = ${guildId}::uuid`);
  const guild = g.rows[0];
  if (!guild) return null;
  const m = await db.execute<{
    user_id: string;
    nickname: string;
    role: string;
    joined_at: Date;
    level: number;
    wallet: boolean;
    payout_dest: string | null;
    open_flags: number;
    sanctions: SanctionKind[] | null;
  }>(sql`
    select m.user_id::text as user_id, u.nickname, m.role, m.joined_at, u.level, u.wallet_pubkey is not null as wallet, u.payout_dest,
      (select count(*)::int from integrity_flags f where f.status = 'open' and m.user_id = any(f.user_ids)) as open_flags,
      (select array_agg(distinct s.kind) from user_sanctions s where s.user_id = m.user_id and s.revoked_at is null and (s.until is null or s.until > ${now})) as sanctions
    from guild_members m join users u on u.id = m.user_id where m.guild_id = ${guildId}::uuid order by m.joined_at, m.user_id`);
  const ids = m.rows.map((x) => x.user_id);
  const idArr = `{${ids.join(",")}}`;
  const links = ids.length
    ? await db.execute<{ me: string; other: string; nick: string | null; weight: number; evidence: AccountLinkEvidence[]; tag: string | null; other_guild: string | null }>(sql`
        select x.me::text as me, x.other::text as other, u.nickname as nick, x.weight, x.evidence, g.tag, gm.guild_id::text as other_guild from (
          select user_lo as me, user_hi as other, weight, evidence from account_links where linked and user_lo = any(${idArr}::uuid[])
          union all
          select user_hi, user_lo, weight, evidence from account_links where linked and user_hi = any(${idArr}::uuid[])
        ) x left join users u on u.id = x.other left join guild_members gm on gm.user_id = x.other left join guilds g on g.id = gm.guild_id`)
    : { rows: [] };
  const linksOf = new Map<string, DossierMember["links"]>();
  for (const l of links.rows) {
    const signals = [...new Set((l.evidence ?? []).map((e) => e.signal as LinkSignal))].sort();
    const list = linksOf.get(l.me) ?? [];
    list.push({ userId: l.other, nickname: l.nick, weight: Number(l.weight), signals, guildTag: l.tag, sameGuild: l.other_guild === guildId });
    linksOf.set(l.me, list);
  }
  // Z-9 on the season's roster (the T−21 snapshot from the lock on), not on today's members (sisters.ts).
  const sis = await sisterPairs(db, { now, rosterLockAt, guildId });
  const since = new Date(now.getTime() - INTEGRITY.A2.WINDOW_DAYS * DAY);
  const pvp = await db.execute<{ tag: string | null; kills: number; passive: number }>(sql`
    select vg.tag, count(*)::int as kills,
      count(*) filter (where (vx.report->'stats'->>'shotsFired')::numeric = 0 and (vx.report->'stats'->>'dmgDealt')::numeric = 0)::int as passive
    from pvp_kills k
    join raid_entries ke on ke.entry_id = k.entry_id and ke.guild_id = ${guildId}::uuid
    left join lateral (select e.entry_id, e.guild_id from raid_entries e where e.match_id = k.match_id and e.user_id = k.victim_id and e.created_at <= k.at order by e.created_at desc limit 1) ve on true
    left join raid_exits vx on vx.entry_id = ve.entry_id
    left join guilds vg on vg.id = ve.guild_id
    where k.ranked and k.at >= ${since}
    group by vg.tag order by kills desc`);
  const weakSince = new Date(now.getTime() - INTEGRITY.MARKS.RETENTION_DAYS * DAY);
  const guildSanction = await guildSanctionOf(db, guildId, m.rows, since);
  return {
    guild: { id: guild.id, tag: guild.tag, name: guild.name, createdAt: new Date(guild.created_at).toISOString(), disbandedAt: guild.disbanded_at ? new Date(guild.disbanded_at).toISOString() : null },
    members: m.rows.map((x) => ({
      userId: x.user_id,
      nickname: x.nickname,
      role: x.role,
      joinedAt: new Date(x.joined_at).toISOString(),
      level: Number(x.level),
      wallet: x.wallet,
      payoutDest: x.payout_dest?.startsWith("sol:") ? "sol" : x.payout_dest?.startsWith("idos:") ? "idos" : null,
      openFlags: Number(x.open_flags),
      sanctions: (x.sanctions ?? []).filter(Boolean).sort(),
      links: linksOf.get(x.user_id) ?? [],
    })),
    flags: [...(await listFlags(db, { status: "all", guildId, limit: 100 })), ...(ids.length ? await flagsOfUsers(db, ids) : [])]
      .filter((f, i, all) => all.findIndex((x) => x.id === f.id) === i)
      .sort((a, b) => b.id - a.id),
    sisters: sis.pairs.map((p) => {
      const mine = p.a === guildId.toLowerCase();
      return {
        guildId: mine ? p.b : p.a,
        tag: mine ? p.tagB : p.tagA,
        handoffPairs: p.handoffPairs,
        sharedWalletRoots: p.sharedWalletRoots,
        linkedPairs: p.linkedPairs,
        mixedSquadShare: p.mixedSquadShare,
        sister: p.sister,
      };
    }),
    sisterRoster: sis.roster,
    guildSanction,
    pvp: {
      kills: pvp.rows.reduce((n, r) => n + Number(r.kills), 0),
      byVictimGuild: pvp.rows.map((r) => ({ tag: r.tag, kills: Number(r.kills) })),
      passiveVictimKills: pvp.rows.reduce((n, r) => n + Number(r.passive), 0),
    },
    weakIp: await sharedMarks(db, "ip", INTEGRITY.WEAK.IP_H_MIN_DAYS, weakSince, ids),
    weakTrades: await skewedTrades(db, ids, now),
    weakTiles: await tileCoEntries(db, ids, now),
    weakLateFunding: await lateFundingPairs(db, ids),
  };
}

/**
 * A-14 inputs from the data: members (leader / officer or not) with a CONFIRMED flag; a direct link between
 * a member and an account the guild killed in PvP (victim_link); the guild in a pvp_matrix mutual-kills flag
 * (reciprocity). Agreed routes in a replay are the reviewer's own call (not computed).
 */
export async function guildSanctionOf(
  db: Pick<Db, "execute">,
  guildId: string,
  members: ReadonlyArray<{ user_id: string; role: string }>,
  since: Date,
): Promise<GuildSanctionDto> {
  const ids = members.map((m) => m.user_id);
  const arr = `{${ids.join(",")}}`;
  const confirmed = ids.length
    ? await db.execute<{ u: string }>(sql`
        select distinct u::text as u from integrity_flags f cross join lateral unnest(f.user_ids) u
        where f.status = 'confirmed' and u = any(${arr}::uuid[])`)
    : { rows: [] };
  const hit = new Set(confirmed.rows.map((r) => r.u));
  const leaderOrOfficer = members.some((m) => (m.role === "leader" || m.role === "officer") && hit.has(m.user_id));
  const evidence: GuildEvidence[] = [];
  if (ids.length) {
    const v = await db.execute(sql`
      select 1 from pvp_kills k join account_links l
        on l.linked and ((l.user_lo = any(${arr}::uuid[]) and l.user_hi = k.victim_id) or (l.user_hi = any(${arr}::uuid[]) and l.user_lo = k.victim_id))
      where k.killer_id = any(${arr}::uuid[]) and k.at >= ${since} limit 1`);
    if (v.rows.length > 0) evidence.push("victim_link");
  }
  const r = await db.execute(sql`
    select 1 from integrity_flags where detector = 'pvp_matrix' and status <> 'dismissed' and evidence->'pvp_matrix'->>'kind' = 'mutual'
      and (guild_id = ${guildId}::uuid or subject_id like ${`%${guildId.toLowerCase()}%`}) limit 1`);
  if (r.rows.length > 0) evidence.push("reciprocity");
  const a = guildSanctionAllowed({ leaderOrOfficer, confirmedMembers: hit.size, evidence });
  return { leaderOrOfficer, confirmedMembers: hit.size, evidence, ok: a.ok, missing: a.missing };
}

async function flagsOfUsers(db: Pick<Db, "execute">, ids: readonly string[]): Promise<FlagDto[]> {
  const out: FlagDto[] = [];
  for (const id of ids.slice(0, 40)) out.push(...(await listFlags(db as Db, { status: "all", userId: id, limit: 20 })));
  return out;
}

export interface PayoutsDto {
  faucet: FaucetSummary;
  /** Z-6 flags: payout addresses set or changed after T−14 (payout held). */
  held: FlagDto[];
  destinations: { sol: number; idos: number; none: number };
}

export async function payoutsView(db: Db, season: Pick<SeasonInfo, "id">): Promise<PayoutsDto> {
  const [faucet, held, d] = await Promise.all([
    faucetSummary(db, season.id),
    listFlags(db, { status: "all", rule: "Z-6", limit: 200 }),
    db.execute<{ sol: number; idos: number; none: number }>(sql`
      select count(*) filter (where payout_dest like 'sol:%')::int as sol, count(*) filter (where payout_dest like 'idos:%')::int as idos,
        count(*) filter (where payout_dest is null and merged_into is null)::int as none
      from users`),
  ]);
  return { faucet, held, destinations: { sol: Number(d.rows[0]?.sol ?? 0), idos: Number(d.rows[0]?.idos ?? 0), none: Number(d.rows[0]?.none ?? 0) } };
}
