/**
 * Season payouts (GS §7.3, §7.5; WP-16): the manifest, the payout rows and the unsigned batches for Vlad.
 *
 * Manifest. One deterministic JSON per season (canonicalJson of the rules book → sha256): the season, the fund, the
 * prize places (P-15 board after the review's removals, staff and disbanded guilds skipped — board.ts prizePlaces),
 * one line per prize — `spoils` (the rules book's prizeSplit over claims.ts splitInputs: S_g = fund × POOL_BPS, the
 * share by contribution among the recipients with a payout destination by T−14, the leavers after T−21 in the
 * denominator, the cap max(25 %, 1/n)), `nft` (gold / silver / bronze for EVERY recipient of places 1–3, also with
 * P_u = 0 or without a destination — Vlad 14.10), `cosmetic` (places 4–10, the same Z list) — and every amount that is
 * not paid as its own line to the next season's pool (cap cuts, leavers after the lock, no recipients, no points,
 * rounding, a missing place). It holds account and guild ids only: who and how much, never where — a destination may
 * still change under a Z-6 check, and the pair «nick ↔ wallet» is never published (GS §7.5). The digests of the
 * season's weeks are listed, so the manifest commits to the journal it was computed from. buildManifestTwice computes
 * it twice from the database and refuses unless both hashes match; the sum paid never exceeds the fund.
 *
 * Payout rows (season_payouts, one per account, season and kind): draft → approved (Vlad, after the sanctions
 * screening of the wallets, GS §7.6) → sent (the signature of the transaction he signed, or `idos:<ref>`), or held
 * (`hold_reason`: no destination, a destination that no longer matches its link, an open Z-6 flag, no Solana wallet
 * for the NFT yet, a wallet linked after T−14, a destination changed since the approval, or Vlad's manual hold) and
 * returned (final.ts: an NFT without a wallet after NFT_WALLET_WAIT_DAYS, an unclaimed share after UNCLAIMED_DAYS).
 *
 * Batches. The server never holds a key of Vlad's and never sends: it builds unsigned transactions — SPL
 * TransferChecked from the pool wallet's SPOILS account (its CreateIdempotent of the receiver's account first, a memo
 * per transaction), Metaplex Core CreateV1 into the prize collection (each new asset's key signs here, it is the new
 * account's own key and worthless after; the collection's authority and the fee payer sign in Vlad's wallet) — packed
 * up to the packet limit, for him to sign. A row of a batch is never put in another one until that batch's blockhash
 * expired and the chain showed its transaction never landed (reconcileBatches; one that landed marks the row sent), and
 * a sent row never again: a repeat build cannot pay twice. iDos destinations come as a list for a transfer Vlad makes
 * in iDos. The NFT goes to the account's linked Solana wallet (nftWallet), whatever the SPOILS destination.
 */
import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Keypair, PublicKey, Transaction, type TransactionInstruction } from "@solana/web3.js";
import { COSMETICS, SEASON_RULES, canonicalJson, prizeSplit, seasonSchedule, type PayoutKind, type PayoutStatus } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { writeAudit, type AuditActor } from "../integrity/audit";
import { CORE_PROGRAM_ID, createV1Ix } from "../prizes/nft";
import { formatBase } from "../spoils-pay/rules";
import { ataAddress, createAtaIdempotentIx, payMemoIx, transferCheckedIx } from "../spoils-pay/tx";
import { verifyPaymentTx } from "../spoils-pay/verify";
import { prizePlaces, rankBoard, type RankedGuild } from "./board";
import { destByLock, prizeRights, splitInputs } from "./claims";
import type { SeasonInfo } from "./config";
import { feedSeasonName } from "./top3-feed";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const uuidArray = (ids: readonly string[]) => `{${ids.join(",")}}`;

/** Bump on any change of the manifest's shape (its hash changes with it). */
export const MANIFEST_V = 1;
/** Solana's packet limit for one serialized transaction. */
export const TX_MAX_BYTES = 1232;

export type NftTier = "gold" | "silver" | "bronze";
export type UnallocatedReason = "cap_cut" | "left_after_lock" | "no_recipients" | "no_points" | "rounding" | "no_guild";
export type HoldReason = "no_dest" | "dest_not_current" | "payout_dest_flag" | "no_wallet" | "late_wallet" | "dest_changed" | "manual";

/** The NFT of a prize place (SEASON_RULES.PRIZE.NFT): 1 gold, 2 silver, 3 bronze; null outside the places. */
export function nftTier(place: number): NftTier | null {
  const t = SEASON_RULES.PRIZE.NFT[place - 1];
  return t === "gold" || t === "silver" || t === "bronze" ? t : null;
}

export interface ManifestPlace {
  place: number;
  /** null — the board had no guild for this place (its S_g goes to the next pool). */
  guildId: string | null;
  pos: number | null;
  score: number;
  sg: string;
  capAmount: string;
  recipients: number;
  nftOnly: number;
  leftAfterLock: number;
}

export interface ManifestLine {
  kind: PayoutKind;
  place: number;
  guildId: string;
  userId: string;
  /** `nft` */
  tier?: NftTier;
  /** `spoils`: P_u (milli-points, Z-1), the amount (base units), its share of S_g in ppm, cut by the cap. */
  pMilli?: number;
  amount?: string;
  sharePpm?: number;
  capped?: boolean;
}

/**
 * Where the fund comes from (final.ts fundParts, base units): the season's own pool splits paid before T, what earlier
 * seasons left unpaid (GS §7.3: their final manifests' unallocated lines and their `returned` shares, each carried once),
 * and Vlad's addition at the Final.
 */
export interface FundSources {
  pool: string;
  carry: Array<{ seasonId: string; unallocated: string; returned: string }>;
  extra: string;
}

export interface Manifest {
  v: number;
  season: { id: string; pointsId: string; startsAt: number; endsAt: number; rulesVersion: string; rulesSha256: string | null };
  /** The fund split (base units). */
  fund: string;
  /** Its parts (absent when the caller split a bare amount — a test). Σ = fund. */
  fundSources?: FundSources;
  places: ManifestPlace[];
  cosmetic: Array<{ place: number; guildId: string; pos: number; score: number; recipients: number }>;
  removed: Array<{ guildId: string; rule: string }>;
  lines: ManifestLine[];
  unallocated: Array<{ place: number; reason: UnallocatedReason; amount: string }>;
  digests: Array<{ week: string; sha256: string }>;
  totals: { fund: string; paid: string; unallocated: string };
}

export function manifestSha256(m: Manifest): string {
  return createHash("sha256").update(canonicalJson(m)).digest("hex");
}

const KIND_ORDER: Readonly<Record<PayoutKind, number>> = { spoils: 0, nft: 1, cosmetic: 2 };

/** Guilds the review removed (season_results `removed`): guild id → rule. */
export async function removedGuilds(q: Q, season: Pick<SeasonInfo, "pointsId">): Promise<Map<string, string>> {
  const r = await q.execute<{ guild_id: string; rule: string | null }>(sql`
    select guild_id::text as guild_id, rule from season_results where season_id = ${season.pointsId} and status = 'removed' order by guild_id`);
  return new Map(r.rows.map((x) => [x.guild_id.toLowerCase(), x.rule ?? "?"] as const));
}

export class ManifestError extends Error {
  constructor(readonly code: "no_season" | "mismatch" | "over_fund", message: string) {
    super(message);
  }
}

/**
 * The prize places of the season's final board: place → its ranked guild (1…TOP_PLACES), from the board at the
 * season end (holders: the T−21 roster), after the review's removals. Shared by the manifest and the review.
 */
export async function finalPlaces(
  q: Q,
  season: SeasonInfo,
): Promise<{ board: Awaited<ReturnType<typeof rankBoard>>; removed: Map<string, string>; byPlace: Map<number, RankedGuild> }> {
  if (season.preseason || season.startsAt === null || season.endsAt === null) throw new ManifestError("no_season", "a season with a start and an end");
  const board = await rankBoard(q, season, { at: season.endsAt, scope: "season" });
  const removed = await removedGuilds(q, season);
  const places = await prizePlaces(q, season, board.ranked, removed);
  const byPlace = new Map<number, RankedGuild>();
  for (const r of board.ranked) {
    const p = places.get(r.calc.guildId);
    if (p !== undefined && p <= SEASON_RULES.TOP_PLACES) byPlace.set(p, r);
  }
  return { board, removed, byPlace };
}

/**
 * The season's manifest (module doc) for a fund of `fundBase` base units. `now` — Z-5 sanctions are read as of now (a
 * sanction of the review counts); everything else as of the season end: the roster (holders), tenure and activity
 * (Z-2, Z-3), the contribution from the journal (compensations of the review included).
 */
export async function buildManifest(q: Q, season: SeasonInfo, o: { fundBase: bigint; now: number; sources?: FundSources }): Promise<Manifest> {
  if (o.sources) {
    const sum = BigInt(o.sources.pool) + BigInt(o.sources.extra) + o.sources.carry.reduce((a, c) => a + BigInt(c.unallocated) + BigInt(c.returned), 0n);
    if (sum !== o.fundBase) throw new ManifestError("over_fund", `fund sources ${sum} ≠ fund ${o.fundBase}`);
  }
  const { board, removed, byPlace } = await finalPlaces(q, season);
  const at = season.endsAt!;
  const fund = o.fundBase > 0n ? o.fundBase : 0n;
  const nftPlaces = SEASON_RULES.PRIZE.POOL_BPS.length;
  const top3 = [...byPlace].filter(([p]) => p <= nftPlaces).map(([, r]) => r.calc.guildId);
  const top10 = [...byPlace.values()].map((r) => r.calc.guildId);
  const calcs = new Map(board.ranked.map((r) => [r.calc.guildId, r.calc] as const));
  const rights = await prizeRights(q, season, top10, at, { holders: board.holders, calcs, blocking: top3, sanctionsAt: o.now });

  const places: ManifestPlace[] = [];
  const lines: ManifestLine[] = [];
  const unallocated: Manifest["unallocated"] = [];
  let paid = 0n;
  let sgSum = 0n;
  const un = (place: number, reason: UnallocatedReason, amount: bigint) => {
    if (amount > 0n) unallocated.push({ place, reason, amount: amount.toString() });
  };
  for (let place = 1; place <= nftPlaces; place++) {
    const r = byPlace.get(place);
    const tier = nftTier(place)!;
    if (!r) {
      const sg = (fund * BigInt(SEASON_RULES.PRIZE.POOL_BPS[place - 1]!)) / 10_000n;
      sgSum += sg;
      un(place, "no_guild", sg);
      places.push({ place, guildId: null, pos: null, score: 0, sg: sg.toString(), capAmount: "0", recipients: 0, nftOnly: 0, leftAfterLock: 0 });
      continue;
    }
    const g = r.calc.guildId;
    const inp = await splitInputs(q, season, g, at, { holders: board.holders, calcs, blocking: top3, rights });
    const split = prizeSplit({ fund, place: place as 1 | 2 | 3, recipients: inp.recipients, leftAfterLock: inp.leftAfterLock, nftOnly: inp.nftOnly });
    sgSum += split.sg;
    const pOf = new Map(inp.recipients.map((x) => [x.userId, x.p] as const));
    for (const s of split.shares) {
      if (s.spoils) {
        const ppm = split.sg > 0n ? Number((s.amount * 1_000_000n) / split.sg) : 0;
        lines.push({ kind: "spoils", place, guildId: g, userId: s.userId, pMilli: pOf.get(s.userId) ?? 0, amount: s.amount.toString(), sharePpm: ppm, capped: s.capped });
        paid += s.amount;
      }
      lines.push({ kind: "nft", place, guildId: g, userId: s.userId, tier });
    }
    const u = split.unallocated;
    un(place, "cap_cut", u.capCut);
    un(place, "left_after_lock", u.leftAfterLock);
    un(place, "no_recipients", u.noRecipients);
    un(place, "no_points", u.noPoints);
    un(place, "rounding", u.rounding);
    places.push({
      place,
      guildId: g,
      pos: r.pos,
      score: r.standing.score,
      sg: split.sg.toString(),
      capAmount: split.capAmount.toString(),
      recipients: inp.recipients.length,
      nftOnly: inp.nftOnly.length,
      leftAfterLock: inp.leftAfterLock.length,
    });
  }
  // S_g are rounded down per place: what the fund keeps beyond them is a rounding line too (place 0 — the fund).
  un(0, "rounding", fund - sgSum);
  const cosmetic: Manifest["cosmetic"] = [];
  for (let place = nftPlaces + 1; place <= SEASON_RULES.TOP_PLACES; place++) {
    const r = byPlace.get(place);
    if (!r) continue;
    const g = r.calc.guildId;
    const who = [...rights.values()].filter((x) => x.guildId === g && x.ok).map((x) => x.userId).sort();
    for (const u of who) lines.push({ kind: "cosmetic", place, guildId: g, userId: u });
    cosmetic.push({ place, guildId: g, pos: r.pos, score: r.standing.score, recipients: who.length });
  }
  lines.sort((a, b) => a.place - b.place || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));
  // One prize per person (GS §7.5, season_payouts unique per account and kind): a second line of one kind would be
  // dropped by the payout rows while the manifest counts it — refuse the manifest instead.
  const seen = new Set<string>();
  for (const l of lines) {
    const k = `${l.kind}|${l.userId}`;
    if (seen.has(k)) throw new ManifestError("over_fund", `two ${l.kind} lines for ${l.userId}`);
    seen.add(k);
  }
  const unTotal = unallocated.reduce((s, x) => s + BigInt(x.amount), 0n);
  if (paid > fund || paid + unTotal !== fund) throw new ManifestError("over_fund", `paid ${paid} + unallocated ${unTotal} ≠ fund ${fund}`);
  const digests = await q.execute<{ week: string; sha256: string }>(sql`
    select to_char(week, 'YYYY-MM-DD') as week, sha256 from season_week_digests where season_id = ${season.pointsId} order by week`);
  return {
    v: MANIFEST_V,
    season: { id: season.id, pointsId: season.pointsId, startsAt: season.startsAt!, endsAt: season.endsAt!, rulesVersion: season.rulesVersion, rulesSha256: season.rulesSha256 },
    fund: fund.toString(),
    ...(o.sources ? { fundSources: o.sources } : {}),
    places,
    cosmetic,
    removed: [...removed].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([guildId, rule]) => ({ guildId, rule })),
    lines,
    unallocated,
    digests: digests.rows.map((x) => ({ week: x.week, sha256: x.sha256 })),
    totals: { fund: fund.toString(), paid: paid.toString(), unallocated: unTotal.toString() },
  };
}

/** GS §7.5 «the manifest twice, the same hash»: two independent computations; a mismatch refuses the payout. */
export async function buildManifestTwice(q: Q, season: SeasonInfo, o: { fundBase: bigint; now: number; sources?: FundSources }): Promise<{ manifest: Manifest; sha256: string }> {
  const a = await buildManifest(q, season, o);
  const b = await buildManifest(q, season, o);
  const ha = manifestSha256(a);
  const hb = manifestSha256(b);
  if (ha !== hb) throw new ManifestError("mismatch", `manifest hashes differ: ${ha} / ${hb}`);
  return { manifest: a, sha256: ha };
}

// ---------------------------------------------------------------- where a payout goes, and whether it waits

/** Payout destination facts of an account now (users.payout_dest, its link, the open Z-6 flag of the season). */
export interface DestFacts {
  dest: string | null;
  destAt: number | null;
  /** The destination still matches the link it was copied from (lib/integrity/payout-dest.ts `current`). */
  current: boolean;
  /** An open Z-6 (`payout_dest`) flag of this season about the account: the payout waits for the manual check. */
  flagOpen: boolean;
  /** The Solana wallet linked to the account now (users.wallet_pubkey, Sign-In with Solana) and when it was linked. */
  wallet?: string | null;
  walletAt?: number | null;
}

export async function destFacts(q: Q, season: Pick<SeasonInfo, "id" | "pointsId">, userIds: readonly string[]): Promise<Map<string, DestFacts>> {
  const out = new Map<string, DestFacts>();
  const ids = [...new Set(userIds.map((u) => u.toLowerCase()))];
  if (ids.length === 0) return out;
  const r = await q.execute<{
    id: string;
    payout_dest: string | null;
    payout_dest_at: Date | string | null;
    wallet_pubkey: string | null;
    wallet_linked_at: Date | string | null;
    idos_user_id: string | null;
    flag_open: boolean;
  }>(sql`
    select u.id::text as id, u.payout_dest, u.payout_dest_at, u.wallet_pubkey, u.wallet_linked_at, u.idos_user_id,
      exists (select 1 from integrity_flags f where f.detector = 'payout_dest' and f.status = 'open'
        and f.season_id in (${season.id}, ${season.pointsId}) and u.id = any(f.user_ids)) as flag_open
    from users u where u.id = any(${uuidArray(ids)}::uuid[])`);
  for (const x of r.rows) {
    const dest = x.payout_dest;
    const current =
      dest === null ? false : dest.startsWith("sol:") ? dest === `sol:${x.wallet_pubkey ?? ""}` && !!x.wallet_pubkey : dest.startsWith("idos:") ? dest === `idos:${x.idos_user_id ?? ""}` && !!x.idos_user_id : false;
    out.set(x.id.toLowerCase(), {
      dest,
      destAt: x.payout_dest_at === null ? null : new Date(x.payout_dest_at).getTime(),
      current,
      flagOpen: Boolean(x.flag_open),
      wallet: x.wallet_pubkey,
      walletAt: x.wallet_linked_at === null ? null : new Date(x.wallet_linked_at).getTime(),
    });
  }
  return out;
}

/** The Solana wallet of a `sol:` destination (null for anything else). */
export function solWallet(dest: string | null): string | null {
  if (!dest?.startsWith("sol:")) return null;
  const w = dest.slice(4);
  try {
    return new PublicKey(w).toBase58() === w ? w : null;
  } catch {
    return null;
  }
}

/**
 * The NFT's wallet (GS Z-6, §7.5 «NFT ждёт привязки кошелька»): the account's linked Solana wallet — the `sol:`
 * destination when that one is current, else the wallet linked to the account (users.wallet_pubkey, proven by Sign-In
 * with Solana). So a recipient paid in iDos, or without a destination, gets the NFT to a wallet it linked — the SPOILS
 * destination does not have to change (that would raise a Z-6 flag and hold the share). Null — none linked.
 */
export function nftWallet(f: DestFacts | undefined): string | null {
  if (!f) return null;
  const fromDest = f.current ? solWallet(f.dest) : null;
  return fromDest ?? solWallet(f.wallet ? `sol:${f.wallet}` : null);
}

/** Where a payout of `kind` goes now: SPOILS — the destination; NFT — `sol:` + its wallet (nftWallet); a cosmetic — nowhere. */
export function payDest(kind: PayoutKind, f: DestFacts | undefined): string | null {
  if (kind === "cosmetic") return null;
  if (kind === "spoils") return f?.dest ?? null;
  const w = nftWallet(f);
  return w ? `sol:${w}` : null;
}

/**
 * Why a payout of `kind` waits (null — it may be approved). SPOILS: a destination, matching its link, no open Z-6
 * flag, and — for a payout row (`rowDest`: the destination the Final wrote, or the one Vlad last released it with) —
 * the same destination: one changed after the Final (so after T−14) waits as `dest_changed` for Vlad's manual check
 * (GS Z-6 «смена адреса после T−14 — held до ручной проверки»). The Z-6 flag cannot be relied on for that: the
 * address routes raise it with the locks of the season running NOW, so once the next season has started a change
 * during this season's payouts raises no flag of this season. NFT: a linked Solana wallet (nftWallet) with no open
 * Z-6 flag; one linked after T−14 and not checked by Vlad (`nftWalletOk` false) waits for the manual check (GS §7.1
 * Z-6). A cosmetic never waits.
 */
export function holdReason(kind: PayoutKind, f: DestFacts | undefined, nftWalletByLock: boolean, rowDest?: string | null): HoldReason | null {
  if (kind === "cosmetic") return null;
  if (f?.flagOpen) return "payout_dest_flag";
  if (kind === "spoils") {
    if (!f?.dest) return "no_dest";
    if (!f.current) return "dest_not_current";
    return rowDest !== undefined && f.dest !== rowDest ? "dest_changed" : null;
  }
  if (!nftWallet(f)) return "no_wallet";
  return nftWalletByLock ? null : "late_wallet";
}

/** The reference destination of a payout row for holdReason: a SPOILS row's own `dest`; nothing for the others. */
const rowDestOf = (r: Pick<PayoutRow, "kind" | "dest">): string | null | undefined => (r.kind === "spoils" ? r.dest : undefined);

/**
 * The NFT's wallet passes Z-6 (GS §7.1): linked by T−14 (nftWalletsByLock), or it is the very wallet Vlad checked by
 * hand (he released its `late_wallet` hold: season_payouts.wallet_checked). Any other wallet — also one re-linked after
 * his check — waits for the manual check again.
 */
export function nftWalletOk(f: DestFacts | undefined, byLock: boolean, walletChecked: string | null): boolean {
  if (byLock) return true;
  const w = nftWallet(f);
  return w !== null && walletChecked !== null && w === walletChecked;
}

// ---------------------------------------------------------------- payout rows

export interface PayoutRow {
  id: number;
  userId: string;
  kind: PayoutKind;
  guildId: string;
  place: number;
  amount: bigint;
  pMilli: number;
  sharePpm: number;
  dest: string | null;
  status: PayoutStatus;
  holdReason: HoldReason | null;
  batchId: string | null;
  /** The row's transaction in its batch (SPOILS: the memo's `<nnn>`). */
  batchTx: number | null;
  validUntilHeight: number | null;
  txSig: string | null;
  manifestSha256: string;
  /** NFT: the wallet linked after T−14 that Vlad checked by hand (released its `late_wallet` hold). */
  walletChecked: string | null;
}

type RawPayout = {
  id: string | number;
  user_id: string;
  kind: PayoutKind;
  guild_id: string;
  place: number;
  amount_base: string | number;
  p_milli: string | number;
  share_ppm: number;
  dest: string | null;
  status: PayoutStatus;
  hold_reason: HoldReason | null;
  batch_id: string | null;
  batch_tx: number | null;
  valid_until_height: string | number | null;
  tx_sig: string | null;
  manifest_sha256: string;
  wallet_checked: string | null;
};

function toRow(x: RawPayout): PayoutRow {
  return {
    id: Number(x.id),
    userId: x.user_id.toLowerCase(),
    kind: x.kind,
    guildId: x.guild_id.toLowerCase(),
    place: Number(x.place),
    amount: BigInt(x.amount_base),
    pMilli: Number(x.p_milli),
    sharePpm: Number(x.share_ppm),
    dest: x.dest,
    status: x.status,
    holdReason: x.hold_reason,
    batchId: x.batch_id,
    batchTx: x.batch_tx === null || x.batch_tx === undefined ? null : Number(x.batch_tx),
    validUntilHeight: x.valid_until_height === null ? null : Number(x.valid_until_height),
    txSig: x.tx_sig,
    manifestSha256: x.manifest_sha256,
    walletChecked: x.wallet_checked ?? null,
  };
}

const PAYOUT_COLS = sql`id, user_id::text as user_id, kind, guild_id::text as guild_id, place, amount_base, p_milli, share_ppm, dest, status,
  hold_reason, batch_id, batch_tx, valid_until_height, tx_sig, manifest_sha256, wallet_checked`;

export async function seasonPayouts(q: Q, seasonId: string, opts: { ids?: readonly number[]; kind?: PayoutKind } = {}): Promise<PayoutRow[]> {
  const r = await q.execute<RawPayout>(sql`
    select ${PAYOUT_COLS} from season_payouts where season_id = ${seasonId}
      ${opts.kind ? sql`and kind = ${opts.kind}` : sql``}
      ${opts.ids ? sql`and id = any(${`{${opts.ids.map(Number).filter(Number.isSafeInteger).join(",")}}`}::bigint[])` : sql``}
    order by place, kind, user_id`);
  return r.rows.map(toRow);
}

/**
 * The Final's payout rows from its manifest (one per account, season and kind; a re-run writes nothing new — the
 * unique index): `spoils` with an amount above 0, every `nft` (and its season_nft_mints row), every `cosmetic`.
 * Each starts draft, or held with the reason it waits (holdReason). Returns the rows written.
 */
export async function writePayouts(
  tx: Pick<Tx, "execute">,
  season: SeasonInfo,
  m: Manifest,
  sha256: string,
  nftWalletByLock: ReadonlyMap<string, boolean>,
): Promise<number> {
  const facts = await destFacts(tx, season, m.lines.map((l) => l.userId));
  let n = 0;
  for (const l of m.lines) {
    if (l.kind === "spoils" && BigInt(l.amount ?? "0") <= 0n) continue;
    const f = facts.get(l.userId);
    const hold = holdReason(l.kind, f, nftWalletByLock.get(l.userId) ?? false);
    const dest = payDest(l.kind, f);
    const ins = await tx.execute<{ id: string }>(sql`
      insert into season_payouts (season_id, user_id, kind, guild_id, place, amount_base, p_milli, share_ppm, dest, status, hold_reason, manifest_sha256)
      values (${season.pointsId}, ${l.userId}::uuid, ${l.kind}, ${l.guildId}::uuid, ${l.place}, ${l.amount ?? "0"}::bigint, ${l.pMilli ?? 0},
        ${l.sharePpm ?? 0}, ${dest}, ${hold ? "held" : "draft"}, ${hold}, ${sha256})
      on conflict (season_id, user_id, kind) do nothing returning id`);
    const id = ins.rows[0]?.id;
    if (id === undefined) continue;
    n++;
    if (l.kind === "nft") {
      const owner = hold === null || hold === "late_wallet" ? nftWallet(f) : null;
      await tx.execute(sql`
        insert into season_nft_mints (payout_id, season_id, user_id, tier, place, owner)
        values (${id}::bigint, ${season.pointsId}, ${l.userId}::uuid, ${l.tier!}, ${l.place}, ${owner})
        on conflict do nothing`);
    }
  }
  return n;
}

/**
 * Re-reads why the rows wait: an automatic hold that no longer applies goes back to draft (approval again); a held
 * row's reason follows what blocks it now. `manual` and `late_wallet` are Vlad's own (setPayoutHold) and stay; a SPOILS
 * row whose destination is no longer the one it was written or released with is `dest_changed` (holdReason) and stays
 * until the address is back or Vlad releases it — the cron never adopts a new address on its own.
 */
export async function recheckHolds(db: Db, season: SeasonInfo, now: Date = new Date()): Promise<{ released: number; held: number }> {
  return db.transaction(async (tx) => {
    const rows = (await tx.execute<RawPayout>(sql`
      select ${PAYOUT_COLS} from season_payouts where season_id = ${season.pointsId} and status in ('held', 'draft', 'approved')
      order by id for update`)).rows.map(toRow);
    const facts = await destFacts(tx, season, rows.map((r) => r.userId));
    const byLock = await nftWalletsByLock(tx, season, rows.filter((r) => r.kind === "nft").map((r) => r.userId));
    let released = 0;
    let held = 0;
    for (const r of rows) {
      if (r.kind === "cosmetic" || r.holdReason === "manual" || r.holdReason === "late_wallet") continue;
      const f = facts.get(r.userId);
      const why = holdReason(r.kind, f, nftWalletOk(f, byLock.get(r.userId) ?? false, r.walletChecked), rowDestOf(r));
      // A destination (an NFT's wallet) that changed since the row was approved waits as `dest_changed` for a new approval.
      const changed = r.status === "approved" && why === null && payDest(r.kind, f) !== r.dest;
      if (r.status === "held" && why === null) {
        await tx.execute(sql`update season_payouts set status = 'draft', hold_reason = null, dest = ${payDest(r.kind, f)}, updated_at = ${now} where id = ${r.id}`);
        if (r.kind === "nft") await tx.execute(sql`update season_nft_mints set owner = ${nftWallet(f)}, updated_at = ${now} where payout_id = ${r.id} and status <> 'minted'`);
        released++;
      } else if (r.status !== "held" && (why !== null || changed)) {
        if (r.batchId && r.status === "approved") continue; // in a batch: recordSent or the batch's expiry decides
        await tx.execute(sql`update season_payouts set status = 'held', hold_reason = ${why ?? "dest_changed"}, updated_at = ${now} where id = ${r.id}`);
        held++;
      } else if (r.status === "held" && why !== null && why !== r.holdReason) {
        // What blocks the row now (a `dest_changed` row whose new address lost its link waits for the player: expirePayouts).
        await tx.execute(sql`update season_payouts set hold_reason = ${why}, updated_at = ${now} where id = ${r.id}`);
      }
    }
    return { released, held };
  });
}

/**
 * Whether each account's NFT wallet (nftWallet: its linked wallet) counts as linked by T−14 (GS Z-6): the wallet was
 * linked by then (users.wallet_linked_at), or it is the `sol:` destination that counts as set by then (claims.ts
 * destByLock — also one changed after T−14 under a Z-6 flag, whose check is the manual one). Otherwise — a wallet
 * linked after T−14 — it waits as `late_wallet` for Vlad's manual check.
 */
export async function nftWalletsByLock(q: Q, season: SeasonInfo, userIds: readonly string[]): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (userIds.length === 0 || season.startsAt === null) return out;
  const r = await q.execute<{ id: string; payout_dest: string | null; payout_dest_at: Date | string | null; wallet_pubkey: string | null; wallet_linked_at: Date | string | null }>(sql`
    select id::text as id, payout_dest, payout_dest_at, wallet_pubkey, wallet_linked_at from users where id = any(${uuidArray([...new Set(userIds)])}::uuid[])`);
  const times = await destByLock(q, season, r.rows);
  const lock = seasonSchedule(season.startsAt, season.endsAt ?? undefined).walletLockAt;
  const acc = new Map(r.rows.map((x) => [x.id.toLowerCase(), x] as const));
  for (const [u, t] of times) {
    const a = acc.get(u);
    const wallet = a?.wallet_pubkey ?? null;
    if (!wallet) {
      out.set(u, false);
      continue;
    }
    const linkedAt = a?.wallet_linked_at ? new Date(a.wallet_linked_at).getTime() : null;
    // The wallet itself linked by the lock, or it is the `sol:` destination that counts as set by the lock.
    out.set(u, (linkedAt !== null && linkedAt <= lock) || (a?.payout_dest === `sol:${wallet}` && t.solAt !== null && t.solAt <= lock));
  }
  return out;
}

export type PayoutActionError =
  | "not_found"
  | "bad_status"
  | "not_screened"
  | "still_held"
  | "in_batch"
  | "bad_signature"
  | "pending"
  | "tx_failed"
  | "signature_mismatch"
  | "not_in_batch"
  | "not_one_tx"
  | "tx_mismatch"
  | "no_chain"
  | "needs_note"
  | "no_cosmetic";

/**
 * Vlad's approval (GS §7.5–§7.6): draft rows → approved. `screened` — he attests that the wallets were checked against
 * the sanctions lists (Official Season Rules, GS §7.6); without it SPOILS and NFT rows are refused. Each row's
 * destination is read again: one that changed, lost its link or got a Z-6 flag since the Final is held; an NFT wallet
 * linked after T−14 that Vlad has not checked (nftWalletOk) is held `late_wallet` — a re-link between the Final and the
 * approval never skips the manual check. A cosmetic (no wallet, no money) is granted at once: a pass_unlocks row
 * (source `season`) and `sent`. One admin_audit row.
 */
export async function approvePayouts(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  i: { ids: readonly number[]; screened: boolean; note?: string | null },
  now: Date = new Date(),
): Promise<{ ok: true; approved: number; granted: number; held: number } | { ok: false; error: PayoutActionError; ids?: number[] }> {
  return db.transaction(async (tx) => {
    const rows = (await tx.execute<RawPayout>(sql`
      select ${PAYOUT_COLS} from season_payouts where season_id = ${season.pointsId}
        and id = any(${`{${i.ids.map(Number).filter(Number.isSafeInteger).join(",")}}`}::bigint[]) order by id for update`)).rows.map(toRow);
    if (rows.length === 0) return { ok: false as const, error: "not_found" as const };
    const bad = rows.filter((r) => r.status !== "draft").map((r) => r.id);
    if (bad.length) return { ok: false as const, error: "bad_status" as const, ids: bad };
    if (!i.screened && rows.some((r) => r.kind !== "cosmetic")) return { ok: false as const, error: "not_screened" as const };
    const cosmeticId = seasonCosmeticId(season);
    if (rows.some((r) => r.kind === "cosmetic") && !cosmeticId) return { ok: false as const, error: "no_cosmetic" as const };
    let approved = 0;
    let granted = 0;
    let held = 0;
    const facts = await destFacts(tx, season, rows.map((r) => r.userId));
    const byLock = await nftWalletsByLock(tx, season, rows.filter((r) => r.kind === "nft").map((r) => r.userId));
    for (const r of rows) {
      if (r.kind !== "cosmetic") {
        // The approval reads the destination again: one that changed or lost its link since the Final waits.
        const f = facts.get(r.userId);
        const why = holdReason(r.kind, f, r.kind !== "nft" || nftWalletOk(f, byLock.get(r.userId) ?? false, r.walletChecked), rowDestOf(r));
        if (why !== null) {
          await tx.execute(sql`update season_payouts set status = 'held', hold_reason = ${why}, updated_at = ${now} where id = ${r.id}`);
          held++;
          continue;
        }
        await tx.execute(sql`update season_payouts set dest = ${payDest(r.kind, f)} where id = ${r.id}`);
        if (r.kind === "nft") await tx.execute(sql`update season_nft_mints set owner = ${nftWallet(f)}, updated_at = ${now} where payout_id = ${r.id} and status <> 'minted'`);
      }
      if (r.kind === "cosmetic") {
        await tx.execute(sql`insert into pass_unlocks (user_id, reward_id, source, at) values (${r.userId}::uuid, ${cosmeticId!}, 'season', ${now}) on conflict do nothing`);
        await tx.execute(sql`update season_payouts set status = 'sent', approved_at = ${now}, approved_by = ${actor.id}::uuid, sent_at = ${now}, updated_at = ${now} where id = ${r.id}`);
        granted++;
      } else {
        await tx.execute(sql`update season_payouts set status = 'approved', approved_at = ${now}, approved_by = ${actor.id}::uuid, updated_at = ${now} where id = ${r.id}`);
        approved++;
      }
    }
    await writeAudit(tx, actor, {
      action: "season_payout_approve",
      target: `season:${season.pointsId}`,
      newValue: { ids: rows.map((r) => r.id), approved, granted, held, screened: i.screened },
      note: i.note ?? null,
    }, now);
    return { ok: true as const, approved, granted, held };
  });
}

/**
 * Vlad's manual hold (any unsent row) or its release (a held row whose automatic reasons are gone). A release where
 * only a wallet linked after T−14 still blocks an NFT is the manual check of GS Z-6: on a row held `late_wallet` it
 * records that wallet as checked (`wallet_checked`, nftWalletOk) and the row goes back to draft; on a row held for
 * another reason (a manual hold, `dest_changed`) it first shows the reason — the row becomes `late_wallet` and the
 * next release is the check. A wallet re-linked after the check is held again (recheckHolds, approvePayouts). The
 * same for a SPOILS address changed after the Final (`dest_changed`, holdReason): the release that finds it is the
 * check of the new address, and the row keeps that address as its own from then on (any later change waits again).
 */
export async function setPayoutHold(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  i: { id: number; hold: boolean; note?: string | null },
  now: Date = new Date(),
): Promise<{ ok: true; status: PayoutStatus } | { ok: false; error: PayoutActionError; reason?: HoldReason }> {
  return db.transaction(async (tx) => {
    const r = (await tx.execute<RawPayout>(sql`select ${PAYOUT_COLS} from season_payouts where season_id = ${season.pointsId} and id = ${i.id} for update`)).rows.map(toRow)[0];
    if (!r) return { ok: false as const, error: "not_found" as const };
    if (r.status === "sent" || r.status === "returned") return { ok: false as const, error: "bad_status" as const };
    let checked: string | null = null;
    if (i.hold) {
      if (r.batchId && r.status === "approved") return { ok: false as const, error: "in_batch" as const };
      await tx.execute(sql`update season_payouts set status = 'held', hold_reason = 'manual', note = ${i.note ?? null}, updated_at = ${now} where id = ${r.id}`);
    } else {
      if (r.status !== "held") return { ok: false as const, error: "bad_status" as const };
      const f = (await destFacts(tx, season, [r.userId])).get(r.userId);
      const byLock = r.kind === "nft" ? ((await nftWalletsByLock(tx, season, [r.userId])).get(r.userId) ?? false) : true;
      const why = holdReason(r.kind, f, r.kind !== "nft" || nftWalletOk(f, byLock, r.walletChecked), rowDestOf(r));
      // The two holds whose release IS Vlad's check (a wallet linked after T−14, a SPOILS address changed after the
      // Final): under another reason they are shown first, the next release is the check.
      const checkable = why === "late_wallet" || why === "dest_changed";
      if (checkable && r.holdReason !== why) {
        await tx.execute(sql`update season_payouts set hold_reason = ${why}, updated_at = ${now} where id = ${r.id}`);
        return { ok: false as const, error: "still_held" as const, reason: why };
      }
      if (why !== null && !checkable) return { ok: false as const, error: "still_held" as const, reason: why };
      if (why === "late_wallet") checked = nftWallet(f);
      await tx.execute(sql`
        update season_payouts set status = 'draft', hold_reason = null, dest = ${payDest(r.kind, f)}, note = ${i.note ?? null},
          wallet_checked = coalesce(${checked}, wallet_checked), updated_at = ${now}
        where id = ${r.id}`);
      if (r.kind === "nft") await tx.execute(sql`update season_nft_mints set owner = ${nftWallet(f)}, updated_at = ${now} where payout_id = ${r.id} and status <> 'minted'`);
    }
    await writeAudit(tx, actor, {
      action: i.hold ? "season_payout_hold" : "season_payout_release",
      target: `season_payout:${r.id}`,
      oldValue: { status: r.status, hold: r.holdReason },
      newValue: { status: i.hold ? "held" : "draft", ...(checked ? { walletChecked: checked } : {}) },
      note: i.note ?? null,
    }, now);
    return { ok: true as const, status: i.hold ? ("held" as const) : ("draft" as const) };
  });
}

/**
 * Vlad returns an unpaid row to the fund (GS §7.3, §7.6: a wallet that failed the sanctions screening, a prize he
 * refuses after his manual check): a draft or held row → `returned` (an NFT's mint too); the next season's Final carries
 * the share (final.ts fundCarry). A note (the reason) is required; one admin_audit row. Approved rows are held first,
 * sent ones never change.
 */
export async function returnPayout(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  i: { id: number; note: string },
  now: Date = new Date(),
): Promise<{ ok: true } | { ok: false; error: PayoutActionError }> {
  const note = i.note.trim();
  if (!note) return { ok: false, error: "needs_note" };
  return db.transaction(async (tx) => {
    const r = (await tx.execute<RawPayout>(sql`select ${PAYOUT_COLS} from season_payouts where season_id = ${season.pointsId} and id = ${i.id} for update`)).rows.map(toRow)[0];
    if (!r) return { ok: false as const, error: "not_found" as const };
    if (r.kind === "cosmetic" || (r.status !== "draft" && r.status !== "held")) return { ok: false as const, error: "bad_status" as const };
    await tx.execute(sql`update season_payouts set status = 'returned', note = ${note}, updated_at = ${now} where id = ${r.id}`);
    if (r.kind === "nft") await tx.execute(sql`update season_nft_mints set status = 'returned', updated_at = ${now} where payout_id = ${r.id} and status <> 'minted'`);
    await writeAudit(tx, actor, {
      action: "season_payout_return",
      target: `season_payout:${r.id}`,
      oldValue: { status: r.status, hold: r.holdReason },
      newValue: { status: "returned" },
      note,
    }, now);
    return { ok: true as const };
  });
}

/** Season cosmetics of the shared catalog (COSMETICS, grant `season`). */
const SEASON_COSMETICS: ReadonlySet<string> = new Set(Object.values(COSMETICS).filter((c) => c.grant === "season").map((c) => c.id));

/** The season cosmetic of places 4–10 (`t-<season>-top10`, grant `season`); null when the catalog has none for it. */
export function seasonCosmeticId(season: Pick<SeasonInfo, "pointsId">): string | null {
  const id = `t-${season.pointsId}-top10`;
  return SEASON_COSMETICS.has(id) ? id : null;
}

// ---------------------------------------------------------------- unsigned batches

export interface BatchTx {
  /** The serialized transaction (base64; signed only by the new assets' keys). */
  base64: string;
  payoutIds: number[];
  bytes: number;
  memo?: string;
  assets?: string[];
}

export interface Batch {
  batchId: string;
  kind: "spoils" | "nft";
  txs: BatchTx[];
  /** spoils: Σ amounts (base units). */
  total: string;
  /** The blockhash's last valid height: after it these transactions can never land. */
  validUntilHeight: number;
  /** Rows left out and why (a live batch, a destination changed since the approval, …). */
  skipped: Array<{ id: number; reason: string }>;
}

/** The wire size of a transaction (shortvec signature count + 64 bytes a signature + the message), without serializing it (that throws past the limit). */
function txSize(t: Transaction): number {
  const message = t.compileMessage();
  const n = message.header.numRequiredSignatures;
  return (n < 0x80 ? 1 : 2) + 64 * n + message.serialize().length;
}

/**
 * Packs instruction groups into transactions of at most TX_MAX_BYTES (fee payer `payer`), in order; a group never
 * splits. Throws if one group alone does not fit.
 */
function pack<T>(
  groups: ReadonlyArray<{ item: T; ixs: TransactionInstruction[] }>,
  build: (items: T[], ixs: TransactionInstruction[]) => Transaction,
): Array<{ items: T[]; tx: Transaction }> {
  const out: Array<{ items: T[]; tx: Transaction }> = [];
  let items: T[] = [];
  let ixs: TransactionInstruction[] = [];
  for (const g of groups) {
    const tryItems = [...items, g.item];
    const tryIxs = [...ixs, ...g.ixs];
    if (txSize(build(tryItems, tryIxs)) <= TX_MAX_BYTES) {
      items = tryItems;
      ixs = tryIxs;
      continue;
    }
    if (items.length === 0) throw new Error("payout: one payout does not fit a transaction");
    out.push({ items, tx: build(items, ixs) });
    items = [g.item];
    ixs = [...g.ixs];
    if (txSize(build(items, ixs)) > TX_MAX_BYTES) throw new Error("payout: one payout does not fit a transaction");
  }
  if (items.length) out.push({ items, tx: build(items, ixs) });
  return out;
}

/**
 * Rows that may go into a new batch: approved, unsent and in no batch. A row of an earlier batch comes back only through
 * reconcileBatches — after that batch's blockhash expired AND the chain showed its transaction never landed — so a
 * repeat build can never pay twice, whatever the wallet did with the earlier one.
 */
function batchable(r: PayoutRow): boolean {
  return r.status === "approved" && !r.txSig && !r.batchId;
}

/** The memo of transaction `k` of a SPOILS batch (fixed width: the packing measures each transaction with its own). */
export function batchMemo(seasonId: string, batchId: string, k: number): string {
  return `spoils:prize:${seasonId}:${batchId}:${String(k).padStart(3, "0")}`;
}

/**
 * The unsigned SPOILS transfers of a batch (pure; buildSpoilsBatch, the devnet dry run): per item the receiver's
 * SPOILS account (CreateIdempotent, paid by the pool) and TransferChecked from the pool's account, packed up to
 * TX_MAX_BYTES with one memo `<memoPrefix>:<nnn>` each; fee payer and token authority = the pool wallet.
 */
export function spoilsTxs(o: {
  pool: string;
  mint: string;
  decimals: number;
  blockhash: string;
  lastValidBlockHeight: number;
  memoPrefix: string;
  items: ReadonlyArray<{ id: number; wallet: string; amount: bigint }>;
}): BatchTx[] {
  const pool = new PublicKey(o.pool);
  const mint = new PublicKey(o.mint);
  const source = ataAddress(pool, mint);
  // Fixed width (batchMemo): the packing measures each transaction with its own memo's length.
  const memoOf = (k: number) => `${o.memoPrefix}:${String(k).padStart(3, "0")}`;
  let k = 0;
  const build = (_items: unknown[], ixs: TransactionInstruction[]) => {
    const t = new Transaction({ feePayer: pool, blockhash: o.blockhash, lastValidBlockHeight: o.lastValidBlockHeight });
    t.add(...ixs, payMemoIx(memoOf(k), pool));
    return t;
  };
  const groups = o.items.map((r) => {
    const owner = new PublicKey(r.wallet);
    return {
      item: r,
      ixs: [createAtaIdempotentIx(pool, owner, mint), transferCheckedIx({ source, mint, destination: ataAddress(owner, mint), owner: pool, amount: r.amount, decimals: o.decimals })],
    };
  });
  const txs: BatchTx[] = [];
  for (const p of pack(groups, build)) {
    const memo = memoOf(k);
    const t = build(p.items, p.tx.instructions.slice(0, -1));
    txs.push({ base64: t.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), payoutIds: p.items.map((r) => r.id), bytes: txSize(t), memo });
    k++;
  }
  return txs;
}

/**
 * The CreateV1 transactions of an NFT batch (pure; buildNftBatch, the devnet dry run): per item one Core asset into
 * `collection`, owned by the item's wallet, name nftName, metadata nftUri; packed up to TX_MAX_BYTES and signed by
 * the new assets' own keys only — the authority and the fee payer (`payer`, default the authority) sign later.
 */
export function nftTxs(o: {
  authority: string;
  payer?: string;
  collection: string;
  uriBase: string;
  season: Pick<SeasonInfo, "pointsId" | "name">;
  blockhash: string;
  lastValidBlockHeight: number;
  items: ReadonlyArray<{ id: number; owner: string; tier: NftTier; asset: Keypair }>;
}): BatchTx[] {
  const authority = new PublicKey(o.authority);
  const payer = new PublicKey(o.payer ?? o.authority);
  const collection = new PublicKey(o.collection);
  const build = (_items: unknown[], ixs: TransactionInstruction[]) => {
    const t = new Transaction({ feePayer: payer, blockhash: o.blockhash, lastValidBlockHeight: o.lastValidBlockHeight });
    t.add(...ixs);
    return t;
  };
  const groups = o.items.map((m) => ({
    item: m,
    ixs: [
      createV1Ix({
        asset: m.asset.publicKey,
        collection,
        authority,
        payer,
        owner: new PublicKey(m.owner),
        name: nftName(o.season, m.tier),
        uri: nftUri(o.uriBase, o.season, m.tier),
      }),
    ],
  }));
  const txs: BatchTx[] = [];
  for (const p of pack(groups, build)) {
    const t = p.tx;
    t.partialSign(...p.items.map((m) => m.asset));
    const raw = t.serialize({ requireAllSignatures: false, verifySignatures: false });
    txs.push({ base64: raw.toString("base64"), payoutIds: p.items.map((m) => m.id), bytes: raw.length, assets: p.items.map((m) => m.asset.publicKey.toBase58()) });
  }
  return txs;
}

/**
 * The SPOILS batch for Vlad (module doc): every approved `spoils` row paid to a `sol:` wallet (or `ids`), as
 * TransferChecked from the pool wallet's SPOILS account, fee payer = the pool wallet. A destination that changed since
 * the approval is held (`dest_changed`) and left out; a row already in a batch is left out (`batch_live`) until
 * reconcileBatches has checked that batch on chain — so a repeat build never pays twice. `poolBalance` (base units,
 * read on chain by the route): the batch is refused when it pays more than the pool holds. Each row records its batch,
 * the transaction's index in it (its memo, batchMemo) and when it was built.
 */
export async function buildSpoilsBatch(
  db: Db,
  season: SeasonInfo,
  o: { pool: string; mint: string; decimals: number; blockhash: string; lastValidBlockHeight: number; ids?: readonly number[]; poolBalance?: bigint | null },
  now: Date = new Date(),
): Promise<{ ok: true; batch: Batch } | { ok: false; error: "nothing" | "pool_short"; need?: string }> {
  return db.transaction(async (tx) => {
    const all = (await tx.execute<RawPayout>(sql`
      select ${PAYOUT_COLS} from season_payouts where season_id = ${season.pointsId} and kind = 'spoils' and status = 'approved'
        and dest like 'sol:%' ${o.ids ? sql`and id = any(${`{${o.ids.map(Number).filter(Number.isSafeInteger).join(",")}}`}::bigint[])` : sql``}
      order by id for update`)).rows.map(toRow);
    const skipped: Batch["skipped"] = [];
    const facts = await destFacts(tx, season, all.map((r) => r.userId));
    const ok: PayoutRow[] = [];
    for (const r of all) {
      if (!batchable(r)) {
        skipped.push({ id: r.id, reason: "batch_live" });
        continue;
      }
      const f = facts.get(r.userId);
      if (!f || f.dest !== r.dest || !f.current || f.flagOpen || !solWallet(r.dest)) {
        await tx.execute(sql`update season_payouts set status = 'held', hold_reason = ${f?.flagOpen ? "payout_dest_flag" : "dest_changed"}, updated_at = ${now} where id = ${r.id}`);
        skipped.push({ id: r.id, reason: "dest_changed" });
        continue;
      }
      ok.push(r);
    }
    if (ok.length === 0) return { ok: false as const, error: "nothing" as const };
    const total = ok.reduce((s, r) => s + r.amount, 0n);
    if (o.poolBalance !== undefined && o.poolBalance !== null && total > o.poolBalance) return { ok: false as const, error: "pool_short" as const, need: total.toString() };
    const batchId = `b${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const txs = spoilsTxs({
      pool: o.pool,
      mint: o.mint,
      decimals: o.decimals,
      blockhash: o.blockhash,
      lastValidBlockHeight: o.lastValidBlockHeight,
      memoPrefix: `spoils:prize:${season.pointsId}:${batchId}`,
      items: ok.map((r) => ({ id: r.id, wallet: solWallet(r.dest)!, amount: r.amount })),
    });
    for (const [k, t] of txs.entries()) {
      if (t.memo !== batchMemo(season.pointsId, batchId, k)) throw new Error("payout: batch memo out of order");
      await tx.execute(sql`
        update season_payouts set batch_id = ${batchId}, batch_tx = ${k}, batch_at = ${now}, valid_until_height = ${o.lastValidBlockHeight}, updated_at = ${now}
        where id = any(${`{${t.payoutIds.join(",")}}`}::bigint[])`);
    }
    return { ok: true as const, batch: { batchId, kind: "spoils" as const, txs, total: total.toString(), validUntilHeight: o.lastValidBlockHeight, skipped } };
  });
}

/**
 * The prize NFT's metadata URI: one per season and tier (`/api/season/nft/<season>/<tier>`), never per account — the
 * metadata names the season, the place and the tier, not the guild or the player (GS §7.5: no «nick ↔ wallet»).
 */
export function nftUri(base: string, season: Pick<SeasonInfo, "pointsId">, tier: NftTier): string {
  return `${base.replace(/\/+$/, "")}/api/season/nft/${encodeURIComponent(season.pointsId)}/${tier}`;
}

/** The prize NFT's on-chain name (≤ 32 bytes): "SPOILS Season 1 Gold". */
export function nftName(season: Pick<SeasonInfo, "name">, tier: NftTier): string {
  return `SPOILS ${feedSeasonName(season.name)} ${tier[0]!.toUpperCase()}${tier.slice(1)}`.slice(0, 32);
}

/**
 * The NFT batch for Vlad (module doc): every approved `nft` row with an owner wallet whose mint is not minted, as
 * Metaplex Core CreateV1 into `collection` (its update authority `authority` signs, `payer` — default the authority —
 * pays), metadata at nftUri (per season and tier). The owner is read again (nftWallet): a wallet changed since the
 * approval, or an open Z-6 flag, holds the row (`dest_changed`, `payout_dest_flag`); a wallet linked after T−14 that
 * Vlad has not checked (nftWalletOk) holds it `late_wallet` — whatever happened between the approval and the build.
 * Each new asset's key signs here; the rows record the asset and the batch. A row already in a batch waits for
 * reconcileBatches (as buildSpoilsBatch).
 */
export async function buildNftBatch(
  db: Db,
  season: SeasonInfo,
  o: { authority: string; payer?: string; collection: string; uriBase: string; blockhash: string; lastValidBlockHeight: number; ids?: readonly number[] },
  now: Date = new Date(),
): Promise<{ ok: true; batch: Batch } | { ok: false; error: "nothing" }> {
  return db.transaction(async (tx) => {
    const r = await tx.execute<RawPayout & { mint_id: string; tier: NftTier; owner: string | null; mint_status: string }>(sql`
      select p.id, p.user_id::text as user_id, p.kind, p.guild_id::text as guild_id, p.place, p.amount_base, p.p_milli, p.share_ppm, p.dest,
        p.status, p.hold_reason, m.batch_id, p.batch_tx, m.valid_until_height, p.tx_sig, p.manifest_sha256, p.wallet_checked,
        m.id as mint_id, m.tier, m.owner, m.status as mint_status
      from season_payouts p join season_nft_mints m on m.payout_id = p.id
      where p.season_id = ${season.pointsId} and p.kind = 'nft' and p.status = 'approved' and m.status in ('pending', 'prepared')
        ${o.ids ? sql`and p.id = any(${`{${o.ids.map(Number).filter(Number.isSafeInteger).join(",")}}`}::bigint[])` : sql``}
      order by p.id for update of p, m`);
    const skipped: Batch["skipped"] = [];
    const ok: Array<{ row: PayoutRow; mintId: number; tier: NftTier; owner: string }> = [];
    const facts = await destFacts(tx, season, r.rows.map((x) => x.user_id));
    const byLock = await nftWalletsByLock(tx, season, r.rows.map((x) => x.user_id.toLowerCase()));
    for (const x of r.rows) {
      const row = toRow(x);
      if (!batchable(row)) {
        skipped.push({ id: row.id, reason: "batch_live" });
        continue;
      }
      const owner = x.owner && solWallet(`sol:${x.owner}`);
      if (!owner) {
        skipped.push({ id: row.id, reason: "no_wallet" });
        continue;
      }
      const f = facts.get(row.userId);
      if (!f || f.flagOpen || nftWallet(f) !== owner) {
        await tx.execute(sql`update season_payouts set status = 'held', hold_reason = ${f?.flagOpen ? "payout_dest_flag" : "dest_changed"}, updated_at = ${now} where id = ${row.id}`);
        skipped.push({ id: row.id, reason: "dest_changed" });
        continue;
      }
      if (!nftWalletOk(f, byLock.get(row.userId) ?? false, row.walletChecked)) {
        await tx.execute(sql`update season_payouts set status = 'held', hold_reason = 'late_wallet', updated_at = ${now} where id = ${row.id}`);
        skipped.push({ id: row.id, reason: "late_wallet" });
        continue;
      }
      ok.push({ row, mintId: Number(x.mint_id), tier: x.tier, owner });
    }
    if (ok.length === 0) return { ok: false as const, error: "nothing" as const };
    const batchId = `n${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const assets = new Map(ok.map((m) => [m.mintId, Keypair.generate()] as const));
    const txs = nftTxs({
      authority: o.authority,
      payer: o.payer,
      collection: o.collection,
      uriBase: o.uriBase,
      season,
      blockhash: o.blockhash,
      lastValidBlockHeight: o.lastValidBlockHeight,
      items: ok.map((m) => ({ id: m.row.id, owner: m.owner, tier: m.tier, asset: assets.get(m.mintId)! })),
    });
    const txOf = new Map(txs.flatMap((t, k) => t.payoutIds.map((id) => [id, k] as const)));
    for (const m of ok) {
      await tx.execute(sql`
        update season_nft_mints set asset = ${assets.get(m.mintId)!.publicKey.toBase58()}, batch_id = ${batchId}, valid_until_height = ${o.lastValidBlockHeight},
          status = 'prepared', prepared_at = ${now}, updated_at = ${now} where id = ${m.mintId}`);
      await tx.execute(sql`
        update season_payouts set batch_id = ${batchId}, batch_tx = ${txOf.get(m.row.id) ?? null}, batch_at = ${now}, valid_until_height = ${o.lastValidBlockHeight},
          updated_at = ${now} where id = ${m.row.id}`);
    }
    return { ok: true as const, batch: { batchId, kind: "nft" as const, txs, total: "0", validUntilHeight: o.lastValidBlockHeight, skipped } };
  });
}

// ---------------------------------------------------------------- proof on chain

/**
 * A transaction as the cluster returns it — getTransaction (jsonParsed, `confirmed`, v0 allowed): null when it is not
 * known or not confirmed yet. Throws when the cluster cannot be read.
 */
export type TxFetch = (signature: string) => Promise<unknown | null>;

/** What a payout transaction is checked against (payout-route.ts payoutChain reads it from env; the tests fake it). */
export interface PayoutChain {
  fetchTx: TxFetch;
  /** SPOILS: the pool wallet (fee payer, signer, token authority), the SPOILS mint and its decimals. */
  pool: string | null;
  mint: string;
  decimals: number;
  /** NFT: the prize collection. */
  collection: string | null;
}

/** The rows of one transaction of a batch, as its proof is checked. */
export interface BatchTxRows {
  kind: "spoils" | "nft";
  batchId: string;
  batchTx: number;
  rows: ReadonlyArray<{ id: number; dest: string | null; amount: bigint; asset: string | null; owner: string | null }>;
}

/** confirmed — the transaction landed and is the one of these rows; pending — not known or not confirmed yet; failed — it landed with an error; mismatch — another transaction. */
export type TxVerdict = "confirmed" | "pending" | "failed" | "mismatch";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/**
 * Is `raw` (getTransaction jsonParsed) the batch transaction of `t`? A signature alone proves nothing — any confirmed
 * transaction has one. SPOILS (spoils-pay verify.ts verifyPaymentTx): signed by the pool wallet, the memo of exactly this
 * transaction (batchMemo: season, batch, `<nnn>`), and for every row one TransferChecked of the SPOILS mint from the
 * pool to the row's wallet's token account of exactly its amount, the balance delta equal. NFT: every row's new asset
 * signed it (its key existed only in the batch the server built, so the message is that batch's) and a Core CreateV1
 * of that asset into the prize collection to the row's owner.
 */
export function checkBatchTx(raw: unknown, season: Pick<SeasonInfo, "pointsId">, t: BatchTxRows, c: Omit<PayoutChain, "fetchTx">): TxVerdict {
  const tx = obj(raw);
  if (!tx) return "pending";
  const meta = obj(tx.meta);
  if (!meta) return "mismatch";
  if (meta.err !== null && meta.err !== undefined) return "failed";
  if (t.rows.length === 0) return "mismatch";
  if (t.kind === "spoils") {
    if (!c.pool) return "mismatch";
    const legs = t.rows.map((r) => ({ wallet: solWallet(r.dest), amount: r.amount }));
    if (legs.some((l) => l.wallet === null || l.amount <= 0n)) return "mismatch";
    const v = verifyPaymentTx(raw, {
      intentId: t.batchId,
      memo: batchMemo(season.pointsId, t.batchId, t.batchTx),
      payer: c.pool,
      mint: c.mint,
      decimals: c.decimals,
      legs: legs.map((l) => ({ wallet: l.wallet!, amount: l.amount })),
    });
    return v.ok ? "confirmed" : v.code === "not_found" ? "pending" : v.code === "tx_failed" ? "failed" : "mismatch";
  }
  if (!c.collection) return "mismatch";
  const message = obj(obj(tx.transaction)?.message);
  const signers = new Set(
    arr(message?.accountKeys)
      .map(obj)
      .filter((k): k is Obj => !!k && k.signer === true && typeof k.pubkey === "string")
      .map((k) => k.pubkey as string),
  );
  const creates = arr(message?.instructions)
    .map(obj)
    .filter((ix): ix is Obj => !!ix && ix.programId === CORE_PROGRAM_ID.toBase58())
    .map((ix) => arr(ix.accounts).map((a) => (typeof a === "string" ? a : "")));
  for (const r of t.rows) {
    if (!r.asset || !r.owner || !signers.has(r.asset)) return "mismatch";
    if (!creates.some((a) => a[0] === r.asset && a[1] === c.collection && a[4] === r.owner)) return "mismatch";
  }
  return "confirmed";
}

/** An earlier batch whose blockhash expired with rows still unsent (reconcileBatches asks the chain about it). */
export interface ExpiredBatch {
  batchId: string;
  kind: "spoils" | "nft";
  /** When it was built (ms; null — unknown, the lookup must search without a floor or refuse). */
  builtAt: number | null;
  /** spoils: the memo of each of its transactions (batchMemo) → the payout ids in it. */
  memos: Map<string, number[]>;
  /** nft: each asset the batch created → its payout id. */
  assets: Map<string, number>;
}

/**
 * What the chain shows about an expired batch: memo (spoils) or asset (nft) → the signatures of the successful
 * transactions that carry it (candidates: reconcileBatches checks each with checkBatchTx — anyone can write a memo or
 * touch an asset account, only the batch's own transaction passes).
 */
export type BatchLanding = Map<string, string[]>;

/**
 * Blocks past a batch's last valid height before reconcileBatches decides it (~1 min): a transaction that landed in one
 * of its last blocks must already show in the history the lookup reads, or a lagging RPC node would release — and a new
 * batch pay again — a row that was paid.
 */
export const EXPIRY_MARGIN_BLOCKS = 150;

/**
 * Before a new batch (the route calls it with the current block height): every earlier batch of `kind` whose blockhash
 * expired with a margin (valid_until_height + EXPIRY_MARGIN_BLOCKS < `currentHeight` — its transactions can never land
 * any more, and the RPC node the lookup reads has had time to see a block at the last valid height: behind a load
 * balancer the node that answered the height may be ahead of the one that answers the history) with rows still
 * approved and unsent is checked on chain: `lookup` finds the candidate signatures (SPOILS by the memo of each transaction on the
 * pool wallet, NFTs by the new asset accounts) and each candidate is read (`chain.fetchTx`) and checked (checkBatchTx).
 * A row whose transaction landed is marked sent with that signature (and its mint minted); every other row leaves the
 * batch and may be batched again. A live batch is left alone; a lookup or a read that fails, or a candidate the cluster
 * does not confirm, throws — nothing is released, so a row is never paid twice because the chain could not be read.
 * One admin_audit row per batch decided.
 */
export async function reconcileBatches(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  o: { kind: "spoils" | "nft"; currentHeight: number; lookup: (b: ExpiredBatch) => Promise<BatchLanding>; chain: PayoutChain },
  now: Date = new Date(),
): Promise<{ landed: number[]; released: number[]; live: number }> {
  const r = await db.execute<{
    id: string;
    batch_id: string;
    batch_tx: number | null;
    batch_at: Date | string | null;
    valid_until_height: string;
    dest: string | null;
    amount_base: string;
    asset: string | null;
    owner: string | null;
  }>(sql`
    select p.id, p.batch_id, p.batch_tx, p.batch_at, p.valid_until_height, p.dest, p.amount_base, m.asset, m.owner
    from season_payouts p left join season_nft_mints m on m.payout_id = p.id
    where p.season_id = ${season.pointsId} and p.kind = ${o.kind} and p.status = 'approved' and p.tx_sig is null and p.batch_id is not null
    order by p.id`);
  const batches = new Map<string, ExpiredBatch>();
  const rowOf = new Map<number, BatchTxRows["rows"][number] & { batchTx: number | null }>();
  let live = 0;
  for (const x of r.rows) {
    if (x.valid_until_height === null || Number(x.valid_until_height) + EXPIRY_MARGIN_BLOCKS >= o.currentHeight) {
      live++;
      continue;
    }
    let b = batches.get(x.batch_id);
    if (!b) batches.set(x.batch_id, (b = { batchId: x.batch_id, kind: o.kind, builtAt: x.batch_at ? new Date(x.batch_at).getTime() : null, memos: new Map(), assets: new Map() }));
    const id = Number(x.id);
    rowOf.set(id, { id, dest: x.dest, amount: BigInt(x.amount_base), asset: x.asset, owner: x.owner, batchTx: x.batch_tx === null ? null : Number(x.batch_tx) });
    if (o.kind === "spoils") {
      // A row without its transaction's index cannot be told apart on chain: it stays in its batch (never paid twice).
      if (x.batch_tx === null) continue;
      const memo = batchMemo(season.pointsId, x.batch_id, Number(x.batch_tx));
      b.memos.set(memo, [...(b.memos.get(memo) ?? []), id]);
    } else if (x.asset) b.assets.set(x.asset, id);
  }
  const landed: number[] = [];
  const released: number[] = [];
  for (const b of batches.values()) {
    const keys = o.kind === "spoils" ? b.memos : b.assets;
    if (keys.size === 0) continue;
    const found = await o.lookup(b);
    // The key the chain is asked about (a transaction's memo, or an asset) → its rows.
    const groups = new Map<string, number[]>(o.kind === "spoils" ? [...b.memos] : [...b.assets].map(([asset, id]) => [asset, [id]] as [string, number[]]));
    const sigOf = new Map<number, string>();
    for (const [key, ids] of groups) {
      const candidates = [...new Set(found.get(key) ?? [])];
      const rows = ids.map((id) => rowOf.get(id)!);
      const t: BatchTxRows = { kind: o.kind, batchId: b.batchId, batchTx: rows[0]!.batchTx ?? -1, rows };
      for (const sig of candidates) {
        if (!SOL_SIG_RE.test(sig)) throw new Error(`payout: the lookup returned a bad signature ${sig.slice(0, 20)}`);
        const v = checkBatchTx(await o.chain.fetchTx(sig), season, t, o.chain);
        if (v === "pending") throw new Error(`payout: ${sig.slice(0, 12)}… of batch ${b.batchId} is not confirmed yet — decide the batch later`);
        if (v !== "confirmed") continue;
        for (const id of ids) sigOf.set(id, sig);
        break;
      }
    }
    const ids = [...groups.values()].flat();
    await db.transaction(async (tx) => {
      // Re-read under the lock: a row reported sent meanwhile (recordSent) is not touched.
      const still = await tx.execute<{ id: string }>(sql`
        select id from season_payouts where id = any(${`{${ids.join(",")}}`}::bigint[]) and batch_id = ${b.batchId} and status = 'approved' and tx_sig is null
        order by id for update`);
      const done: { landed: Array<[number, string]>; released: number[] } = { landed: [], released: [] };
      for (const x of still.rows) {
        const id = Number(x.id);
        const sig = sigOf.get(id);
        if (sig) {
          await tx.execute(sql`update season_payouts set status = 'sent', tx_sig = ${sig}, sent_at = ${now}, updated_at = ${now} where id = ${id}`);
          if (o.kind === "nft") await tx.execute(sql`update season_nft_mints set status = 'minted', tx_sig = ${sig}, minted_at = ${now}, updated_at = ${now} where payout_id = ${id}`);
          done.landed.push([id, sig]);
        } else {
          await tx.execute(sql`
            update season_payouts set batch_id = null, batch_tx = null, batch_at = null, valid_until_height = null, updated_at = ${now} where id = ${id}`);
          if (o.kind === "nft") {
            await tx.execute(sql`
              update season_nft_mints set asset = null, batch_id = null, valid_until_height = null, status = 'pending', prepared_at = null, updated_at = ${now}
              where payout_id = ${id} and status = 'prepared'`);
          }
          done.released.push(id);
        }
      }
      if (done.landed.length || done.released.length) {
        await writeAudit(tx, actor, {
          action: "season_payout_reconcile",
          target: `season:${season.pointsId}`,
          newValue: { batchId: b.batchId, kind: o.kind, landed: done.landed.map(([id, sig]) => ({ id, sig })), released: done.released },
        }, now);
      }
      landed.push(...done.landed.map(([id]) => id));
      released.push(...done.released);
    });
  }
  return { landed: landed.sort((a, b) => a - b), released: released.sort((a, b) => a - b), live };
}

/** Approved SPOILS rows paid to an iDos account: the list for the transfer Vlad makes in iDos (no transaction here). */
export async function idosPayoutList(q: Q, season: SeasonInfo): Promise<Array<{ id: number; userId: string; idosUserId: string; amount: string }>> {
  const r = await q.execute<RawPayout>(sql`
    select ${PAYOUT_COLS} from season_payouts where season_id = ${season.pointsId} and kind = 'spoils' and status = 'approved' and dest like 'idos:%'
    order by id`);
  return r.rows.map(toRow).map((x) => ({ id: x.id, userId: x.userId, idosUserId: x.dest!.slice(5), amount: x.amount.toString() }));
}

const SOL_SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const IDOS_REF_RE = /^idos:[A-Za-z0-9._:-]{1,120}$/;

type SentRow = PayoutRow & { asset: string | null; owner: string | null };

/** The rows a proof is about, with their mints (for update when `lock`). */
async function sentRows(q: Pick<Tx, "execute">, season: Pick<SeasonInfo, "pointsId">, ids: readonly number[], lock: boolean): Promise<SentRow[]> {
  const r = await q.execute<RawPayout & { asset: string | null; owner: string | null }>(sql`
    select p.id, p.user_id::text as user_id, p.kind, p.guild_id::text as guild_id, p.place, p.amount_base, p.p_milli, p.share_ppm, p.dest, p.status,
      p.hold_reason, p.batch_id, p.batch_tx, p.valid_until_height, p.tx_sig, p.manifest_sha256, p.wallet_checked, m.asset, m.owner
    from season_payouts p left join season_nft_mints m on m.payout_id = p.id
    where p.season_id = ${season.pointsId} and p.id = any(${`{${ids.map(Number).filter(Number.isSafeInteger).join(",")}}`}::bigint[])
    order by p.id ${lock ? sql`for update of p` : sql``}`);
  return r.rows.map((x) => ({ ...toRow(x), asset: x.asset, owner: x.owner }));
}

/**
 * Which rows a proof marks sent, or why not: rows already sent with the same proof are skipped (a repeat is a no-op),
 * with another proof refused; the rest must be approved (no cosmetic). An `idos:<ref>` proof — iDos SPOILS rows only. A
 * Solana signature — rows of ONE transaction of a batch the server built (the same batch and `batch_tx`, an NFT with its
 * asset): a row never put in a batch, or rows of two transactions, cannot share one signature.
 */
function sentPlan(rows: readonly SentRow[], proof: string, idos: boolean): { todo: SentRow[]; group: BatchTxRows | null } | { error: PayoutActionError; ids?: number[] } {
  if (rows.length === 0) return { error: "not_found" };
  const other = rows.filter((r) => r.status === "sent" && r.txSig !== proof).map((r) => r.id);
  if (other.length) return { error: "signature_mismatch", ids: other };
  const todo = rows.filter((r) => r.status !== "sent");
  const bad = todo.filter((r) => r.status !== "approved" || r.kind === "cosmetic" || (idos ? !r.dest?.startsWith("idos:") || r.kind !== "spoils" : r.kind === "spoils" && !r.dest?.startsWith("sol:"))).map((r) => r.id);
  if (bad.length) return { error: "bad_status", ids: bad };
  if (idos || todo.length === 0) return { todo, group: null };
  const loose = todo.filter((r) => !r.batchId || r.batchTx === null || (r.kind === "nft" && !r.asset)).map((r) => r.id);
  if (loose.length) return { error: "not_in_batch", ids: loose };
  const first = todo[0]!;
  const apart = todo.filter((r) => r.kind !== first.kind || r.batchId !== first.batchId || r.batchTx !== first.batchTx).map((r) => r.id);
  if (apart.length) return { error: "not_one_tx", ids: apart };
  return {
    todo,
    group: { kind: first.kind as "spoils" | "nft", batchId: first.batchId!, batchTx: first.batchTx!, rows: todo.map((r) => ({ id: r.id, dest: r.dest, amount: r.amount, asset: r.asset, owner: r.owner })) },
  };
}

/**
 * Marks rows sent with the proof of the transaction Vlad signed and sent, or of a transfer he made in iDos
 * (`idos:<ref>`, iDos rows only). A Solana signature is a proof only when the cluster shows it is THE transaction of
 * these rows (sentPlan: rows of one batch transaction; checkBatchTx: the pool's transfers of exactly these amounts with
 * the batch memo, or the batch's own assets into the collection): not confirmed yet — `pending` (the page asks again);
 * landed with an error — `tx_failed`; another transaction (a mistyped or unrelated signature) — `tx_mismatch`; no
 * chain config — `no_chain`. A row already sent with the same proof is left as is, with another proof refused. An NFT
 * row also marks its mint `minted`. One admin_audit row. A signature never confirmed leaves the rows in their batch:
 * reconcileBatches decides them once its blockhash expired.
 */
export async function recordSent(
  db: Db,
  actor: AuditActor,
  season: SeasonInfo,
  i: { ids: readonly number[]; proof: string; note?: string | null },
  now: Date = new Date(),
  chain?: PayoutChain,
): Promise<{ ok: true; sent: number } | { ok: false; error: PayoutActionError; ids?: number[] }> {
  const proof = i.proof.trim();
  const idos = IDOS_REF_RE.test(proof);
  if (!idos && !SOL_SIG_RE.test(proof)) return { ok: false, error: "bad_signature" };
  const plan = sentPlan(await sentRows(db, season, i.ids, false), proof, idos);
  if ("error" in plan) return { ok: false, ...plan };
  if (plan.group) {
    if (!chain) return { ok: false, error: "no_chain" };
    let raw: unknown;
    try {
      raw = await chain.fetchTx(proof);
    } catch {
      return { ok: false, error: "pending" }; // the cluster could not be read: ask again
    }
    const v = checkBatchTx(raw, season, plan.group, chain);
    if (v === "pending") return { ok: false, error: "pending" };
    if (v === "failed") return { ok: false, error: "tx_failed" };
    if (v === "mismatch") return { ok: false, error: "tx_mismatch" };
  }
  return db.transaction(async (tx) => {
    // Under the lock the rows must be what the chain was checked against (a reconcile or another report meanwhile).
    const again = sentPlan(await sentRows(tx, season, i.ids, true), proof, idos);
    if ("error" in again) return { ok: false as const, ...again };
    const same = (a: BatchTxRows | null, b: BatchTxRows | null) =>
      a === b || (!!a && !!b && a.batchId === b.batchId && a.batchTx === b.batchTx && a.rows.map((r) => r.id).join() === b.rows.map((r) => r.id).join());
    if (!same(again.group, plan.group)) return { ok: false as const, error: "bad_status" as const, ids: again.todo.map((r) => r.id) };
    for (const r of again.todo) {
      await tx.execute(sql`update season_payouts set status = 'sent', tx_sig = ${proof}, sent_at = ${now}, updated_at = ${now} where id = ${r.id}`);
      if (r.kind === "nft") {
        await tx.execute(sql`update season_nft_mints set status = 'minted', tx_sig = ${proof}, minted_at = ${now}, updated_at = ${now} where payout_id = ${r.id}`);
      }
    }
    if (again.todo.length) {
      await writeAudit(tx, actor, { action: "season_payout_sent", target: `season:${season.pointsId}`, newValue: { ids: again.todo.map((r) => r.id), proof }, note: i.note ?? null }, now);
    }
    return { ok: true as const, sent: again.todo.length };
  });
}

// ---------------------------------------------------------------- the admin's list

export interface PayoutAdminRow {
  id: number;
  kind: PayoutKind;
  place: number;
  tag: string;
  nickname: string;
  userId: string;
  /** Whole SPOILS (spoils), "0" otherwise. */
  amount: string;
  sharePct: number;
  status: PayoutStatus;
  holdReason: HoldReason | null;
  /** The destination as stored (admin only — never published, GS §7.5). */
  dest: string | null;
  batchId: string | null;
  txSig: string | null;
  mint: { tier: NftTier; owner: string | null; asset: string | null; status: string } | null;
  /** NFT: the wallet linked after T−14 that Vlad checked by hand. */
  walletChecked: string | null;
}

export interface PayoutsAdminDto {
  rows: PayoutAdminRow[];
  totals: Record<PayoutStatus, { count: number; spoils: string }>;
}

/** Every payout row of the season with its guild, nick and mint (the admin page). */
export async function payoutsAdminView(q: Q, season: Pick<SeasonInfo, "pointsId">): Promise<PayoutsAdminDto> {
  const r = await q.execute<RawPayout & { tag: string | null; nickname: string | null; tier: NftTier | null; owner: string | null; asset: string | null; mint_status: string | null }>(sql`
    select p.id, p.user_id::text as user_id, p.kind, p.guild_id::text as guild_id, p.place, p.amount_base, p.p_milli, p.share_ppm, p.dest, p.status,
      p.hold_reason, p.batch_id, p.batch_tx, p.valid_until_height, p.tx_sig, p.manifest_sha256, p.wallet_checked, g.tag, u.nickname, m.tier, m.owner, m.asset,
      m.status as mint_status
    from season_payouts p left join guilds g on g.id = p.guild_id left join users u on u.id = p.user_id left join season_nft_mints m on m.payout_id = p.id
    where p.season_id = ${season.pointsId}
    order by p.place, p.kind, p.amount_base desc, p.id`);
  const totals = Object.fromEntries((["draft", "approved", "sent", "held", "returned"] as PayoutStatus[]).map((s) => [s, { count: 0, spoils: 0n }])) as Record<PayoutStatus, { count: number; spoils: bigint }>;
  const rows = r.rows.map((x) => {
    const p = toRow(x);
    totals[p.status].count++;
    if (p.kind === "spoils") totals[p.status].spoils += p.amount;
    return {
      id: p.id,
      kind: p.kind,
      place: p.place,
      tag: x.tag ?? "?",
      nickname: x.nickname ?? "?",
      userId: p.userId,
      amount: formatBase(p.amount),
      sharePct: Math.round(p.sharePpm / 100) / 100,
      status: p.status,
      holdReason: p.holdReason,
      dest: p.dest,
      batchId: p.batchId,
      txSig: p.txSig,
      mint: x.tier ? { tier: x.tier, owner: x.owner, asset: x.asset, status: x.mint_status ?? "pending" } : null,
      walletChecked: p.walletChecked,
    };
  });
  const out = {} as PayoutsAdminDto["totals"];
  for (const [k, v] of Object.entries(totals) as Array<[PayoutStatus, { count: number; spoils: bigint }]>) out[k] = { count: v.count, spoils: formatBase(v.spoils) };
  return { rows, totals: out };
}
