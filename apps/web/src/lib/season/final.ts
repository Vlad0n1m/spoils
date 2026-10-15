/**
 * The season's end (GS §1 «График конца сезона», §7.4–§7.5; WP-16):
 *   T+24 h   the draft results (review.ts writeDraftResults) — cron `season-final`, hourly;
 *   T+1…T+5 the review (review.ts): the checklist, Z-9 and A-14 removals;
 *   T+5 d    Provisional: every placed guild's checklist complete → season_results `provisional` and the provisional
 *            manifest (season_manifests, public hash) — the cron does it once the checklist is complete, Vlad may
 *            do it by hand; 72 h for the appeals (APPEAL_MS); a removal or restore during them returns the results
 *            to a draft (review.ts) and the Provisional is set again, with a new manifest and a new window;
 *   T+8 d    Final (Vlad, never the cron): no open appeal of a placed guild's member, the manifest built twice with the
 *            same hash and the sum ≤ the fund → season_manifests `final` (written once), the payout rows
 *            (payout.ts writePayouts), season_results `final`, the season row `final` with a public changelog line,
 *            the prize places' tags held for good (M-7, guild/members.ts holdTag `prize`), and the weekly replay pins
 *            of guilds outside the final top 10 released (GS §8.5; the removed guilds' stay — evidence).
 * After the Final the cron keeps the payouts: automatic holds re-read (payout.ts recheckHolds); a prize that waits for
 * the PLAYER — an NFT without a wallet after NFT_WALLET_WAIT_DAYS, a share without a valid address after
 * UNCLAIMED_DAYS — goes `returned` (the next season's pool). A hold that waits for Vlad (his manual hold, a wallet
 * linked after T−14, an open Z-6 flag) never expires: «held до ручной проверки» (GS Z-6); he releases it or returns it
 * (payout.ts setPayoutHold, returnPayout).
 *
 * The fund (GS §1: «снимок фонда = Σ долей с paid_at < ends_at»): the pool splits of the pass and pool season paid
 * before T (spoils_pay_splits `pool`), plus what earlier seasons left unpaid (GS §7.3: every unallocated line of their
 * final manifest and every share `returned` after it — «в фонд следующего сезона», each carried exactly once: the
 * Final that takes it marks it `carried_to`), plus what Vlad adds at the Final (a seed or a sponsor; a public changelog
 * line). The Provisional splits the same fund without the addition.
 */
import { sql } from "drizzle-orm";
import { SEASON_RULES, type PayoutKind } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { writeAudit, SYSTEM_ACTOR, type AuditActor } from "../integrity/audit";
import { holdTag } from "../guild/members";
import { formatBase } from "../spoils-pay/rules";
import { MAIN_SITE_URL } from "../edition";
import { explorerCluster, type ExplorerCluster } from "./payout-route";
import { SITE_URL } from "../site-url";
import { listSeasons, resetSeasonCache, weekBounds, weekDateOf, weekNoOf, type SeasonInfo } from "./config";
import { releaseWeeklyPins } from "../integrity/replay-pins";
import {
  ManifestError,
  buildManifest,
  buildManifestTwice,
  manifestSha256,
  nftName,
  nftTier,
  nftWalletsByLock,
  recheckHolds,
  writePayouts,
  type FundSources,
  type Manifest,
  type NftTier,
} from "./payout";
import { endPhase, endTimeline, lockSeasonEnd, pinReviewSessions, resultsStatus, reviewMarksVersion, reviewState, writeDraftResults, type EndPhase } from "./review";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const DAY = 86_400_000;
const uuidArray = (ids: readonly string[]) => `{${ids.join(",")}}`;

/** GS §1: the fund snapshot — Σ pool splits of the season (`season.id`, the pass and pool season) paid before T. */
export async function fundSnapshot(q: Q, season: Pick<SeasonInfo, "id" | "endsAt">): Promise<bigint> {
  if (season.endsAt === null) return 0n;
  const r = await q.execute<{ base: string | null }>(sql`
    select coalesce(sum(s.amount_base), 0)::text as base from spoils_pay_splits s join spoils_intents i on i.id = s.intent_id
    where s.kind = 'pool' and s.season_id = ${season.id} and i.paid_at is not null and i.paid_at < ${new Date(season.endsAt)}`);
  return BigInt(r.rows[0]?.base ?? "0");
}

/** One earlier season's leftovers in this season's fund: its final manifest's unallocated total and its returned shares. */
export interface CarryPart {
  seasonId: string;
  /** Its final manifest's `totals.unallocated` (0 when already carried or none). */
  unallocated: bigint;
  /** Its `returned` SPOILS shares not carried yet (Σ base units, and the rows). */
  returned: bigint;
  returnedIds: number[];
  /** The final manifest is carried with this (marked `carried_to` by the Final). */
  manifest: boolean;
}

/**
 * GS §7.3 «всё, что раздать нельзя … уходит в фонд следующего сезона»: what earlier seasons (started before this one)
 * left unpaid and no Final has carried yet — the unallocated total of each final manifest without `carried_to`, and every
 * `returned` SPOILS share without `carried_to`. A share returned after the next season's Final (a late Final) is carried
 * by the one after it: nothing is lost and nothing is counted twice.
 */
export async function fundCarry(q: Q, season: Pick<SeasonInfo, "pointsId" | "startsAt">): Promise<{ total: bigint; parts: CarryPart[] }> {
  if (season.startsAt === null) return { total: 0n, parts: [] };
  const starts = new Date(season.startsAt);
  const m = await q.execute<{ season_id: string; unallocated: string | null }>(sql`
    select m.season_id, m.body->'totals'->>'unallocated' as unallocated from season_manifests m join seasons s on s.id = m.season_id
    where m.kind = 'final' and m.carried_to is null and m.season_id <> ${season.pointsId} and s.starts_at < ${starts}
    order by s.starts_at, m.season_id`);
  const r = await q.execute<{ id: string; season_id: string; amount_base: string }>(sql`
    select p.id::text as id, p.season_id, p.amount_base::text as amount_base from season_payouts p join seasons s on s.id = p.season_id
    where p.kind = 'spoils' and p.status = 'returned' and p.carried_to is null and p.season_id <> ${season.pointsId} and s.starts_at < ${starts}
    order by p.id`);
  const parts = new Map<string, CarryPart>();
  const part = (id: string) => {
    let x = parts.get(id);
    if (!x) parts.set(id, (x = { seasonId: id, unallocated: 0n, returned: 0n, returnedIds: [], manifest: false }));
    return x;
  };
  for (const x of m.rows) {
    const p = part(x.season_id);
    p.manifest = true;
    p.unallocated = /^\d{1,30}$/.test(x.unallocated ?? "") ? BigInt(x.unallocated!) : 0n;
  }
  for (const x of r.rows) {
    const p = part(x.season_id);
    p.returned += BigInt(x.amount_base);
    p.returnedIds.push(Number(x.id));
  }
  const out = [...parts.values()];
  return { total: out.reduce((a, p) => a + p.unallocated + p.returned, 0n), parts: out };
}

/** The fund of a season and its parts (GS §1, §7.3): the pool snapshot, the carry from earlier seasons, Vlad's addition. */
export async function fundParts(q: Q, season: SeasonInfo, extra: bigint = 0n): Promise<{ fund: bigint; pool: bigint; carry: CarryPart[]; sources: FundSources }> {
  const pool = await fundSnapshot(q, season);
  const carry = await fundCarry(q, season);
  return {
    fund: pool + carry.total + extra,
    pool,
    carry: carry.parts,
    sources: {
      pool: pool.toString(),
      carry: carry.parts.map((p) => ({ seasonId: p.seasonId, unallocated: p.unallocated.toString(), returned: p.returned.toString() })),
      extra: extra.toString(),
    },
  };
}

/** Marks the carry a Final took (in its transaction): it must be exactly what fundCarry read, or the Final aborts. */
async function markCarried(tx: Pick<Tx, "execute">, season: SeasonInfo, carry: readonly CarryPart[]): Promise<void> {
  const seasons = carry.filter((p) => p.manifest).map((p) => p.seasonId);
  const ids = carry.flatMap((p) => p.returnedIds);
  const a = seasons.length
    ? await tx.execute(sql`update season_manifests set carried_to = ${season.pointsId}
        where kind = 'final' and carried_to is null and season_id = any(${`{${seasons.join(",")}}`}::text[]) returning season_id`)
    : { rows: [] };
  const b = ids.length
    ? await tx.execute(sql`update season_payouts set carried_to = ${season.pointsId}
        where id = any(${`{${ids.join(",")}}`}::bigint[]) and carried_to is null and status = 'returned' and kind = 'spoils' returning id`)
    : { rows: [] };
  if (a.rows.length !== seasons.length || b.rows.length !== ids.length) throw new ManifestError("mismatch", "the carry from earlier seasons changed during the Final");
}

export interface StoredManifest {
  kind: "provisional" | "final";
  sha256: string;
  fundBase: bigint;
  body: Manifest;
  createdAt: number;
}

export async function storedManifest(q: Q, season: Pick<SeasonInfo, "pointsId">, kind: "provisional" | "final"): Promise<StoredManifest | null> {
  const r = await q.execute<{ sha256: string; fund_base: string; body: Manifest; created_at: Date | string }>(sql`
    select sha256, fund_base::text as fund_base, body, created_at from season_manifests where season_id = ${season.pointsId} and kind = ${kind}`);
  const x = r.rows[0];
  return x ? { kind, sha256: x.sha256, fundBase: BigInt(x.fund_base), body: x.body, createdAt: new Date(x.created_at).getTime() } : null;
}

export type FinalError =
  | "no_season"
  | "too_early"
  | "review_incomplete"
  | "not_provisional"
  | "appeal_window"
  | "open_appeals"
  | "already_final"
  | "mismatch"
  | "over_fund"
  | "bad_fund";

/**
 * Provisional (GS §1, T+5 d): from provisionalAt, with every placed guild's checklist complete (review.ts), the
 * results go `provisional` and the provisional manifest is written (a later call — a removal during the appeals —
 * rewrites it). `actor` — Vlad, or the cron as `system`.
 */
export async function goProvisional(db: Db, actor: AuditActor, season: SeasonInfo, now: Date = new Date()): Promise<{ ok: true; sha256: string } | { ok: false; error: FinalError }> {
  const t = endTimeline(season);
  if (season.preseason || !t || season.startsAt === null) return { ok: false, error: "no_season" };
  if (now.getTime() < t.provisionalAt) return { ok: false, error: "too_early" };
  const phase = await endPhase(db, season, now.getTime());
  if (phase === "final") return { ok: false, error: "already_final" };
  const review = await reviewState(db, season, now.getTime());
  if (!review.complete) return { ok: false, error: "review_incomplete" };
  return db.transaction(async (tx) => {
    await lockSeasonEnd(tx, season);
    const st = await resultsStatus(tx, season);
    if (st === "final" || (await storedManifest(tx, season, "final"))) return { ok: false as const, error: "already_final" as const };
    if (st === "none") await writeDraftResults(tx, season, now);
    const { fund, sources } = await fundParts(tx, season);
    const m = await buildManifest(tx, season, { fundBase: fund, now: now.getTime(), sources });
    const sha = manifestSha256(m);
    await tx.execute(sql`
      insert into season_manifests (season_id, kind, sha256, fund_base, body, by, created_at)
      values (${season.pointsId}, 'provisional', ${sha}, ${fund.toString()}::bigint, ${JSON.stringify(m)}::jsonb, ${actor.id}::uuid, ${now})
      on conflict (season_id, kind) do update set sha256 = excluded.sha256, fund_base = excluded.fund_base, body = excluded.body, by = excluded.by,
        created_at = case when season_manifests.sha256 = excluded.sha256 then season_manifests.created_at else excluded.created_at end`);
    await tx.execute(sql`update season_results set status = 'provisional', updated_at = ${now} where season_id = ${season.pointsId} and status = 'draft'`);
    await writeAudit(tx, actor, { action: "season_provisional", target: `season:${season.pointsId}`, newValue: { sha256: sha, fund: fund.toString() } }, now);
    return { ok: true as const, sha256: sha };
  });
}

/** Open appeals (WP-13 sanction_appeals) of the accounts of the placed guilds: the Final waits for their decision. */
async function openAppeals(q: Q, season: SeasonInfo, m: Manifest): Promise<number> {
  const users = [...new Set(m.lines.map((l) => l.userId))];
  const guilds = [...m.places.map((p) => p.guildId), ...m.cosmetic.map((c) => c.guildId)].filter((g): g is string => g !== null);
  if (users.length === 0 && guilds.length === 0) return 0;
  const r = await q.execute<{ n: number }>(sql`
    select count(*)::int as n from sanction_appeals a
    where a.status = 'open' and (a.user_id = any(${uuidArray(users)}::uuid[])
      or a.user_id in (select user_id from season_rosters where season_id = ${season.pointsId} and guild_id = any(${uuidArray(guilds)}::uuid[])))`);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * The Final (GS §7.5; Vlad only — the route checks INTEGRITY_WRITERS): from finalAt and the end of the appeal window
 * after the Provisional, with no open appeal of a placed guild's account; the manifest twice (the same hash) over the
 * fund snapshot plus `fundExtraBase` (with a public `reason`); then, in one transaction, the final manifest, the payout
 * rows, the final results, the season row `final` (+ a changelog line) and the prize places' tags held for good (M-7).
 * A second call returns the stored Final and writes nothing.
 */
export async function finalizeSeason(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  i: { fundExtraBase?: bigint; reason?: string | null } = {},
  now: Date = new Date(),
): Promise<{ ok: true; sha256: string; payouts: number; fund: string; existed: boolean } | { ok: false; error: FinalError; detail?: string }> {
  const t = endTimeline(season);
  if (season.preseason || !t || season.startsAt === null) return { ok: false, error: "no_season" };
  const existing = await storedManifest(db, season, "final");
  if (existing) return { ok: true, sha256: existing.sha256, payouts: 0, fund: existing.fundBase.toString(), existed: true };
  if (now.getTime() < t.finalAt) return { ok: false, error: "too_early" };
  const prov = await storedManifest(db, season, "provisional");
  if (!prov || (await resultsStatus(db, season)) !== "provisional") return { ok: false, error: "not_provisional" };
  if (now.getTime() < prov.createdAt + SEASON_RULES.APPEAL_MS) return { ok: false, error: "appeal_window" };
  const extra = i.fundExtraBase ?? 0n;
  if (extra < 0n || (extra > 0n && !i.reason?.trim())) return { ok: false, error: "bad_fund" };
  // GS §7.4: the checklist is re-read at the Final — a mark turned ✗ during the appeals (or a guild that moved into the
  // top 10 without its list) stops it until the item is ✓ again or the guild is removed. The marks' version is read
  // first: a mark written while the manifest is built makes finalTx read the checklist again under the lock.
  const marks = await reviewMarksVersion(db, season);
  const review = await reviewState(db, season, now.getTime());
  if (!review.complete) return { ok: false, error: "review_incomplete" };
  const { fund, carry, sources } = await fundParts(db, season, extra);
  let built: { manifest: Manifest; sha256: string };
  try {
    built = await buildManifestTwice(db, season, { fundBase: fund, now: now.getTime(), sources });
  } catch (e) {
    if (e instanceof ManifestError && (e.code === "mismatch" || e.code === "over_fund")) return { ok: false, error: e.code, detail: e.message };
    throw e;
  }
  const appeals = await openAppeals(db, season, built.manifest);
  if (appeals > 0) return { ok: false, error: "open_appeals", detail: String(appeals) };
  const m = built.manifest;
  const nftUsers = m.lines.filter((l) => l.kind === "nft").map((l) => l.userId);
  try {
    return await finalTx(db, actor, season, { built, fund, extra, carry, reason: i.reason ?? null, provSha: prov.sha256, nftUsers, marks }, now);
  } catch (e) {
    if (e instanceof ManifestError && e.code === "mismatch") return { ok: false, error: "mismatch", detail: e.message };
    throw e;
  }
}

/** The Final's writes in one transaction (finalizeSeason), under the season-end lock with its gates read again. */
async function finalTx(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  o: { built: { manifest: Manifest; sha256: string }; fund: bigint; extra: bigint; carry: readonly CarryPart[]; reason: string | null; provSha: string; nftUsers: string[]; marks: number },
  now: Date,
): Promise<{ ok: true; sha256: string; payouts: number; fund: string; existed: boolean } | { ok: false; error: FinalError; detail?: string }> {
  const { built, fund, extra, nftUsers } = o;
  const m = built.manifest;
  const i = { reason: o.reason };
  return db.transaction(async (tx) => {
    await lockSeasonEnd(tx, season);
    // A removal, a restore or a new Provisional between the checks above and this lock: the Final starts over.
    const provNow = await storedManifest(tx, season, "provisional");
    if ((await resultsStatus(tx, season)) !== "provisional" || provNow?.sha256 !== o.provSha) {
      if (await storedManifest(tx, season, "final")) {
        const again = (await storedManifest(tx, season, "final"))!;
        return { ok: true as const, sha256: again.sha256, payouts: 0, fund: again.fundBase.toString(), existed: true };
      }
      return { ok: false as const, error: "not_provisional" as const };
    }
    // The gates read before the manifest was built (seconds ago), read again under the lock: a checklist mark written
    // meanwhile (markReviewCheck takes this lock too) and an appeal opened meanwhile stop the Final.
    if ((await reviewMarksVersion(tx, season)) !== o.marks && !(await reviewState(tx, season, now.getTime())).complete) {
      return { ok: false as const, error: "review_incomplete" as const };
    }
    const appeals = await openAppeals(tx, season, m);
    if (appeals > 0) return { ok: false as const, error: "open_appeals" as const, detail: String(appeals) };
    const ins = await tx.execute(sql`
      insert into season_manifests (season_id, kind, sha256, fund_base, body, by, created_at)
      values (${season.pointsId}, 'final', ${built.sha256}, ${fund.toString()}::bigint, ${JSON.stringify(m)}::jsonb, ${actor.id}::uuid, ${now})
      on conflict (season_id, kind) do nothing returning sha256`);
    if (ins.rows.length === 0) {
      const again = (await storedManifest(tx, season, "final"))!;
      return { ok: true as const, sha256: again.sha256, payouts: 0, fund: again.fundBase.toString(), existed: true };
    }
    await markCarried(tx, season, o.carry);
    const byLock = await nftWalletsByLock(tx, season, nftUsers);
    const payouts = await writePayouts(tx, season, m, built.sha256, byLock);
    const placeOf = new Map<string, number>();
    for (const p of m.places) if (p.guildId) placeOf.set(p.guildId, p.place);
    for (const c of m.cosmetic) placeOf.set(c.guildId, c.place);
    await tx.execute(sql`
      update season_results set status = 'final', updated_at = ${now} where season_id = ${season.pointsId} and status <> 'removed'`);
    for (const [g, p] of placeOf) {
      await tx.execute(sql`update season_results set prize_rank = ${p} where season_id = ${season.pointsId} and guild_id = ${g}::uuid`);
    }
    // M-7: the tags of the prize places are held for good (a disband can never free them).
    const prize = m.places.map((p) => p.guildId).filter((g): g is string => g !== null);
    if (prize.length) {
      const tags = await tx.execute<{ id: string; tag: string }>(sql`select id::text as id, tag from guilds where id = any(${uuidArray(prize)}::uuid[])`);
      for (const g of tags.rows) await holdTag(tx as Tx, g.tag, g.id, "prize", null);
    }
    // GS §8.5: the weekly pins of guilds outside the final top 10 go (the review removed guilds' stay: evidence).
    const keep = [...placeOf.keys(), ...m.removed.map((r) => r.guildId)];
    const released = await releaseWeeklyPins(tx, seasonWeekDates(season), keep);
    const old = await tx.execute<{ status: string }>(sql`select status from seasons where id = ${season.pointsId}`);
    await tx.execute(sql`update seasons set status = 'final' where id = ${season.pointsId}`);
    await tx.execute(sql`
      insert into season_rules_changelog (season_id, version, param, old_value, new_value, reason, by, at)
      values (${season.pointsId}, ${season.rulesVersion || SEASON_RULES_FALLBACK_V}, 'status', ${JSON.stringify(old.rows[0]?.status ?? null)}::jsonb, '"final"'::jsonb,
        ${`Final: manifest ${built.sha256}`}, ${actor.id}::uuid, ${now})`);
    const carried = o.carry.reduce((a, p) => a + p.unallocated + p.returned, 0n);
    if (carried > 0n) {
      // GS §7.3: the leftovers of earlier seasons in this fund — a public changelog line (English: shown on /season/rules).
      const from = o.carry.filter((p) => p.unallocated + p.returned > 0n).map((p) => `${p.seasonId} ${formatBase(p.unallocated + p.returned)}`).join(", ");
      await tx.execute(sql`
        insert into season_rules_changelog (season_id, version, param, old_value, new_value, reason, by, at)
        values (${season.pointsId}, ${season.rulesVersion || SEASON_RULES_FALLBACK_V}, 'prize_fund_carry', ${JSON.stringify(formatBase(fund - extra - carried))}::jsonb,
          ${JSON.stringify(formatBase(fund - extra))}::jsonb, ${`Carry-over of unpaid prizes: ${from}`.slice(0, 500)}, ${actor.id}::uuid, ${now})`);
    }
    if (extra > 0n) {
      await tx.execute(sql`
        insert into season_rules_changelog (season_id, version, param, old_value, new_value, reason, by, at)
        values (${season.pointsId}, ${season.rulesVersion || SEASON_RULES_FALLBACK_V}, 'prize_fund', ${JSON.stringify(formatBase(fund - extra))}::jsonb,
          ${JSON.stringify(formatBase(fund))}::jsonb, ${i.reason!.trim().slice(0, 500)}, ${actor.id}::uuid, ${now})`);
    }
    await writeAudit(tx, actor, {
      action: "season_final",
      target: `season:${season.pointsId}`,
      newValue: { sha256: built.sha256, fund: fund.toString(), extra: extra.toString(), carried: carried.toString(), payouts, paid: m.totals.paid, unallocated: m.totals.unallocated, pinsReleased: released },
      note: i.reason ?? null,
    }, now);
    resetSeasonCache();
    return { ok: true as const, sha256: built.sha256, payouts, fund: fund.toString(), existed: false };
  });
}

/** The `week` dates of every week of an ended season (weekDateOf: from starts_at, the last week ends with the season). */
export function seasonWeekDates(season: Pick<SeasonInfo, "startsAt" | "endsAt">): string[] {
  if (season.startsAt === null || season.endsAt === null || season.endsAt <= season.startsAt) return [];
  const last = weekNoOf(season, season.endsAt - 1);
  return Array.from({ length: last }, (_, k) => weekDateOf(season, weekBounds(season, k + 1).start));
}

/** The changelog's version when the season row has none (a test season): the rules book's own. */
const SEASON_RULES_FALLBACK_V = "1.0-draft";

/** Holds that wait for the player (the only ones that expire): no address, an address off its link, no NFT wallet. */
export const PLAYER_HOLDS = ["no_dest", "dest_not_current", "no_wallet"] as const;

/**
 * After the Final (GS §7.3, §7.5): an NFT still waiting for a wallet NFT_WALLET_WAIT_DAYS after it, and a share still
 * waiting for a valid address UNCLAIMED_DAYS after it, go `returned` (to the next season's pool). Only holds that wait
 * for the player (PLAYER_HOLDS): a manual hold, `late_wallet`, an open Z-6 flag (`payout_dest_flag`) or `dest_changed`
 * wait for Vlad's check and never expire — the player does not lose a prize because the check was late (GS Z-6
 * «held до ручной проверки»). Returns the rows returned.
 */
export async function expirePayouts(db: Db, season: SeasonInfo, now: Date = new Date()): Promise<number> {
  const fin = await storedManifest(db, season, "final");
  if (!fin) return 0;
  const nftBy = new Date(fin.createdAt + SEASON_RULES.PRIZE.NFT_WALLET_WAIT_DAYS * DAY);
  const spoilsBy = new Date(fin.createdAt + SEASON_RULES.PRIZE.UNCLAIMED_DAYS * DAY);
  return db.transaction(async (tx) => {
    const r = await tx.execute<{ id: string; kind: PayoutKind }>(sql`
      update season_payouts set status = 'returned', updated_at = ${now}
      where season_id = ${season.pointsId} and status = 'held' and hold_reason = any(${`{${PLAYER_HOLDS.join(",")}}`}::text[])
        and ((kind = 'nft' and ${now} >= ${nftBy}) or (kind = 'spoils' and ${now} >= ${spoilsBy}))
      returning id, kind`);
    const nft = r.rows.filter((x) => x.kind === "nft").map((x) => x.id);
    if (nft.length) await tx.execute(sql`update season_nft_mints set status = 'returned', updated_at = ${now} where payout_id = any(${`{${nft.join(",")}}`}::bigint[])`);
    if (r.rows.length) await writeAudit(tx, SYSTEM_ACTOR, { action: "season_payout_returned", target: `season:${season.pointsId}`, newValue: { ids: r.rows.map((x) => Number(x.id)) } }, now);
    return r.rows.length;
  });
}

export interface SeasonFinalRun {
  seasonId: string;
  phase: EndPhase;
  draft?: number;
  /** GS §7.4 p. 7: the checklist's sessions of the prize places pinned (review.ts pinReviewSessions). */
  pinned?: number;
  provisional?: string | FinalError;
  holds?: { released: number; held: number };
  returned?: number;
}

/**
 * Cron `season-final` (hourly): for every season whose end has passed — the draft results from T+24 h (rewritten while
 * a draft), the sessions of checklist item 7 pinned (review and appeals), the Provisional once due and the checklist is
 * complete, and after the Final the payouts' holds and returns. The Final itself is Vlad's (finalizeSeason). Idempotent.
 */
export async function runSeasonFinal(db: Db, now: Date = new Date()): Promise<SeasonFinalRun[]> {
  const out: SeasonFinalRun[] = [];
  for (const season of await listSeasons(db)) {
    const t = endTimeline(season);
    if (season.preseason || !t || now.getTime() < t.draftAt) continue;
    const phase = await endPhase(db, season, now.getTime());
    const run: SeasonFinalRun = { seasonId: season.pointsId, phase };
    if (phase === "review") {
      run.draft = await db.transaction(async (tx) => {
        await lockSeasonEnd(tx, season);
        const st = await resultsStatus(tx, season);
        return st === "none" || st === "draft" ? writeDraftResults(tx, season, now) : 0;
      });
      run.pinned = await pinReviewSessions(db, season, now);
      if (now.getTime() >= t.provisionalAt) {
        const p = await goProvisional(db, SYSTEM_ACTOR, season, now);
        run.provisional = p.ok ? p.sha256 : p.error;
      }
    } else if (phase === "provisional") {
      // A removal during the appeals may bring a new guild into the prize places: its sessions are pinned too.
      run.pinned = await pinReviewSessions(db, season, now);
    } else if (phase === "final") {
      // Long after the payouts nothing is left to keep.
      const fin = await storedManifest(db, season, "final");
      const horizon = (fin?.createdAt ?? t.finalAt) + (Math.max(SEASON_RULES.PRIZE.UNCLAIMED_DAYS, SEASON_RULES.PRIZE.NFT_WALLET_WAIT_DAYS) + 1) * DAY;
      if (now.getTime() <= horizon) {
        run.holds = await recheckHolds(db, season, now);
        run.returned = await expirePayouts(db, season, now);
      }
    }
    out.push(run);
  }
  return out;
}

// ---------------------------------------------------------------- the public results (GS §7.5)

export interface SeasonResultsDto {
  seasonId: string;
  seasonName: string;
  /** `none` until the Provisional. */
  state: "none" | "provisional" | "final";
  manifestSha256: string | null;
  /** The fund split (whole SPOILS, decimal string). */
  fund: string | null;
  /** Where the fund came from (whole SPOILS): the season's pool, the leftovers of earlier seasons, Vlad's addition. */
  fundSources: { pool: string; carry: Array<{ season: string; amount: string }>; extra: string } | null;
  places: Array<{ place: number; tag: string | null; name: string | null; score: number; recipients: number; prize: string | null }>;
  cosmetic: Array<{ place: number; tag: string; score: number; recipients: number }>;
  removed: Array<{ tag: string; rule: string }>;
  /** GS §7.5: tag, nick, % of the guild prize, amount — never the wallet. */
  recipients: Array<{ place: number; tag: string; nickname: string; sharePct: number; amount: string; nft: NftTier | null }>;
  /** Every amount not paid, to the next season's pool (whole SPOILS). */
  unallocated: Array<{ place: number; reason: string; amount: string }>;
  /** Shares returned after the Final (unclaimed) and NFTs without a wallet (counts / whole SPOILS). */
  returned: { spoils: string; nft: number };
  /** Signatures of the payout transactions, sorted, not tied to anyone (GS §7.5). */
  signatures: string[];
  /** The cluster of the payout transactions (explorer links: a devnet dry run is not mainnet). */
  cluster: ExplorerCluster;
}

/** The public results of a season (GS §7.5): the Final's manifest, else the Provisional's; nothing before. */
export async function seasonResultsView(q: Q, season: SeasonInfo, cluster: ExplorerCluster = explorerCluster()): Promise<SeasonResultsDto> {
  const fin = await storedManifest(q, season, "final");
  const m = fin ?? (await storedManifest(q, season, "provisional"));
  const out: SeasonResultsDto = {
    seasonId: season.pointsId,
    seasonName: season.name,
    state: fin ? "final" : m ? "provisional" : "none",
    manifestSha256: m?.sha256 ?? null,
    fund: m ? formatBase(m.fundBase) : null,
    fundSources: null,
    places: [],
    cosmetic: [],
    removed: [],
    recipients: [],
    unallocated: [],
    returned: { spoils: "0", nft: 0 },
    signatures: [],
    cluster,
  };
  if (!m) return out;
  const body = m.body;
  if (body.fundSources) {
    const names = new Map((await listSeasons(q)).map((x) => [x.pointsId, x.name] as const));
    const fs = body.fundSources;
    out.fundSources = {
      pool: formatBase(BigInt(fs.pool)),
      carry: fs.carry
        .filter((c) => BigInt(c.unallocated) + BigInt(c.returned) > 0n)
        .map((c) => ({ season: names.get(c.seasonId) ?? c.seasonId, amount: formatBase(BigInt(c.unallocated) + BigInt(c.returned)) })),
      extra: formatBase(BigInt(fs.extra)),
    };
  }
  const guildIds = [...new Set([...body.places.map((p) => p.guildId).filter((g): g is string => g !== null), ...body.cosmetic.map((c) => c.guildId), ...body.removed.map((r) => r.guildId)])];
  const users = [...new Set(body.lines.map((l) => l.userId))];
  const g = guildIds.length
    ? await q.execute<{ id: string; tag: string; name: string }>(sql`select id::text as id, tag, name from guilds where id = any(${uuidArray(guildIds)}::uuid[])`)
    : { rows: [] };
  const gm = new Map(g.rows.map((x) => [x.id.toLowerCase(), x] as const));
  const u = users.length ? await q.execute<{ id: string; nickname: string }>(sql`select id::text as id, nickname from users where id = any(${uuidArray(users)}::uuid[])`) : { rows: [] };
  const um = new Map(u.rows.map((x) => [x.id.toLowerCase(), x.nickname] as const));
  const nftOf = new Map<string, NftTier | null>(body.lines.filter((l) => l.kind === "nft").map((l) => [`${l.place}|${l.userId}`, l.tier ?? null]));
  out.places = body.places.map((p) => ({
    place: p.place,
    tag: p.guildId ? (gm.get(p.guildId)?.tag ?? null) : null,
    name: p.guildId ? (gm.get(p.guildId)?.name ?? null) : null,
    score: p.score,
    recipients: p.recipients + p.nftOnly,
    prize: formatBase(BigInt(p.sg)),
  }));
  out.cosmetic = body.cosmetic.map((c) => ({ place: c.place, tag: gm.get(c.guildId)?.tag ?? "?", score: c.score, recipients: c.recipients }));
  out.removed = body.removed.map((r) => ({ tag: gm.get(r.guildId)?.tag ?? "?", rule: r.rule }));
  const shown = new Set<string>();
  for (const l of body.lines) {
    if (l.kind === "cosmetic") continue;
    const k = `${l.place}|${l.userId}`;
    if (shown.has(k)) continue;
    shown.add(k);
    const spoils = body.lines.find((x) => x.kind === "spoils" && x.place === l.place && x.userId === l.userId);
    out.recipients.push({
      place: l.place,
      tag: gm.get(l.guildId)?.tag ?? "?",
      nickname: um.get(l.userId) ?? "?",
      sharePct: Math.round((spoils?.sharePpm ?? 0) / 100) / 100,
      amount: formatBase(BigInt(spoils?.amount ?? "0")),
      nft: nftOf.get(k) ?? null,
    });
  }
  out.recipients.sort((a, b) => a.place - b.place || Number(b.amount) - Number(a.amount) || (a.nickname < b.nickname ? -1 : 1));
  out.unallocated = body.unallocated.map((x) => ({ place: x.place, reason: x.reason, amount: formatBase(BigInt(x.amount)) }));
  if (fin) {
    const s = await q.execute<{ sig: string }>(sql`
      select distinct tx_sig as sig from season_payouts where season_id = ${season.pointsId} and status = 'sent' and tx_sig is not null and tx_sig not like 'idos:%'
      order by 1`);
    out.signatures = s.rows.map((x) => x.sig);
    const ret = await q.execute<{ spoils: string; nft: number }>(sql`
      select coalesce(sum(amount_base) filter (where kind = 'spoils'), 0)::text as spoils, count(*) filter (where kind = 'nft')::int as nft
      from season_payouts where season_id = ${season.pointsId} and status = 'returned'`);
    out.returned = { spoils: formatBase(BigInt(ret.rows[0]?.spoils ?? "0")), nft: Number(ret.rows[0]?.nft ?? 0) };
  }
  return out;
}

/** Every season whose end has passed (oldest first), with whether its results are published yet (a manifest). */
export async function endedSeasons(q: Q, now: number): Promise<Array<{ season: SeasonInfo; state: "none" | "provisional" | "final" }>> {
  const seasons = (await listSeasons(q)).filter((s) => !s.preseason && s.endsAt !== null && s.endsAt <= now);
  if (seasons.length === 0) return [];
  const r = await q.execute<{ season_id: string; kind: string }>(sql`
    select season_id, kind from season_manifests where season_id = any(${`{${seasons.map((s) => s.pointsId).join(",")}}`}::text[])`);
  const has = new Map<string, "provisional" | "final">();
  for (const x of r.rows) if (x.kind === "final" || !has.has(x.season_id)) has.set(x.season_id, x.kind === "final" ? "final" : "provisional");
  return seasons.map((s) => ({ season: s, state: has.get(s.pointsId) ?? "none" }));
}

/**
 * The season of the results page (`?season=` — any ended season, so the results of S1 stay published after S2 ends;
 * GS §7.5, every S1 NFT links here): the asked one, else the latest ended season that has a manifest, else the latest
 * ended one. Null — no such season.
 */
export async function resultsSeason(q: Q, now: number, id?: string | null): Promise<SeasonInfo | null> {
  const ended = await endedSeasons(q, now);
  if (id) return ended.find((x) => x.season.pointsId === id)?.season ?? null;
  return (ended.filter((x) => x.state !== "none").at(-1) ?? ended.at(-1))?.season ?? null;
}

// ---------------------------------------------------------------- the prize NFT's metadata

export interface NftMetadataDto {
  name: string;
  symbol: string;
  description: string;
  image: string;
  external_url: string;
  attributes: Array<{ trait_type: string; value: string | number }>;
}

/**
 * The Metaplex metadata of a season's prize NFT (GS §7.5): one JSON per season and tier — the season, the place and the
 * tier, never the guild or the player. The art: the Founders medals of /season (public/season/medal-<tier>.jpg, 720×720).
 * Null for a preseason, an unknown season or tier.
 */
export async function nftMetadata(q: Q, seasonId: string, tier: string, origin: string = siteOrigin()): Promise<NftMetadataDto | null> {
  const place = SEASON_RULES.PRIZE.NFT.findIndex((t) => t === tier) + 1;
  if (place < 1 || nftTier(place) !== tier) return null;
  const season = (await listSeasons(q)).find((s) => s.pointsId === seasonId && !s.preseason);
  if (!season) return null;
  const Tier = `${tier[0]!.toUpperCase()}${tier.slice(1)}`;
  const o = origin.replace(/\/+$/, "");
  return {
    name: nftName(season, tier as NftTier),
    symbol: "SPOILS",
    description: `${season.name}: the ${Tier} prize of the guild season — awarded to every prize recipient of the guild in place ${place}.`,
    image: `${o}/season/medal-${tier}.jpg`,
    external_url: `${o}/season/results?season=${encodeURIComponent(season.pointsId)}`,
    attributes: [
      { trait_type: "Season", value: season.name },
      { trait_type: "Place", value: place },
      { trait_type: "Tier", value: Tier },
    ],
  };
}

function siteOrigin(): string {
  return (SITE_URL ?? new URL(MAIN_SITE_URL)).origin;
}
