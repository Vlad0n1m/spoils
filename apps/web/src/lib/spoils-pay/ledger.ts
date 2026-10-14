/**
 * SPOILS payment rails, the server service (docs/SPOILS_ECONOMY_V2.md «Платёжный слой», migration 029).
 *
 *   createIntent    a feature (guild, pass, shop, P2P) asks for `usdCents` (converted at the live
 *                   spot — the DBC pool, Jupiter as the fallback — under the price guard, rounded up to 1 000 SPOILS like the iDos shop) or an exact number
 *                   of SPOILS, with a reason and a unique refId (one intent per (reason, refId): a
 *                   repeated call returns the same intent) and splits (default 50 % owner / 50 %
 *                   season pool). Amounts and receiver wallets are fixed at creation.
 *   wallet backend  prepareWalletPayment builds ONE transaction (ATA create-idempotent + TransferChecked
 *                   per split + memo spoils:pay:<id>, fee payer = the linked wallet); the wallet signs;
 *                   confirmWalletPayment relays it (or takes a signature the wallet sent itself), waits
 *                   for `confirmed`, and verifies it on chain (verify.ts) before recording it.
 *   iDos backend    payIntentWithIdos pays the same amount from the iDos balance with the store offers
 *                   (lib/idos/store-pay.ts payLegs, RelatedEntityID `<intentId>:100k|1k`). It all lands
 *                   in the iDos developer share: the pool part is recorded as owed to the pool.
 *   grant           recordPayment marks the intent paid in one DB transaction (payment row, split
 *                   rows, season pool balance), then runGrant calls the reason's handler (grants.ts)
 *                   in a savepoint and marks it granted. Status guards + unique indexes make every
 *                   step exactly-once; a second valid payment of a paid intent is kept as a duplicate
 *                   (for a refund), never granted twice.
 *
 * Services take the database and their dependencies (config, RPC, price, iDos payer) as parameters;
 * tests use extract_test, fixture transactions and fakes.
 */
import { sql } from "drizzle-orm";
import { SHOP_GUARD } from "@extract/shared";
import { Transaction } from "@solana/web3.js";
import bs58 from "bs58";
import type { Db, Tx } from "../inventory/db";
import { isUuid } from "../inventory/transition";
import { decomposeSpoils } from "../idos/shop-rules";
import { payLegs, type IdosCallOptions, type IdosPlayer, type LegProgress } from "../idos/store-pay";
import type { TokenPrice } from "../idos/token-price";
import { spoilsPayConfig, type SpoilsPayConfig } from "./config";
import { GRANT_HANDLERS, grantHandlerFor, type GrantHandler } from "./grants";
import { faucetShare } from "./faucet";
import type { PayRpc } from "./rpc";
import {
  DEFAULT_SPLITS,
  REASON_RE,
  REF_ID_RE,
  SEASON_ID_RE,
  SPOILS_BASE,
  formatBase,
  isWholeSpoils,
  payMemo,
  splitAmounts,
  splitKind,
  spoilsToBase,
  usdCentsToSpoils,
  validateSplits,
  type SplitKind,
  type SplitSpec,
} from "./rules";
import { buildPaymentTx } from "./tx";
import { verifyPaymentTx, type VerifyCode } from "./verify";
import { PRICE_GUARD, guardedPrice, inJumpHour, priceGuardEnabled, recentSamples, type PriceSample } from "./price-guard";
import { PARAM, getNumberParam } from "../economy/params";

/** Loot v2 (HW §10.14): an intent lives SHOP_GUARD.INTENT.TTL_MS (5 min; was 15). */
export const INTENT_TTL_MS = PRICE_GUARD.TTL_MS;
const CONFIRM_TIMEOUT_MS = 20_000;
/** The guard's refusal (SHOP_GUARD.INTENT_PAUSED_LABEL). */
const PRICE_GUARD_LABEL = SHOP_GUARD.INTENT_PAUSED_LABEL;
const POLL_MS = 1_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type IntentStatus = "pending" | "paid" | "granted" | "refund_owed" | "cancelled";
export type PayBackend = "wallet" | "idos";

export type PayErrCode =
  | "bad_request"
  | "no_price"
  | "ref_conflict"
  | "not_found"
  | "expired"
  | "not_pending"
  | "wallet_off"
  | "no_wallet"
  | "backend_locked"
  | "insufficient_spoils"
  | "idos_unsupported"
  | "idos_unpayable"
  | "idos_failed"
  | "bad_signature"
  | "signature_reused"
  | "tx_failed"
  | "verify_failed"
  | "in_progress"
  | "chain_error";

export class PayError extends Error {
  constructor(
    readonly code: PayErrCode,
    message: string,
    /** For verify_failed: which check failed. */
    readonly detail?: VerifyCode | string,
  ) {
    super(message);
  }
}

export interface ResolvedSplit {
  kind: SplitKind;
  /** Null when the env wallet was unset at creation (the wallet backend then refuses the intent). */
  wallet: string | null;
  bps: number;
  /** Base units, as a decimal string. */
  amount: string;
  role?: string;
}

/** Raw spoils_intents row (bigint columns as strings). */
type IntentRow = {
  id: string;
  user_id: string;
  reason: string;
  ref_id: string;
  season_id: string;
  usd_cents: number | null;
  price_usd: number | null;
  amount_base: string;
  splits: ResolvedSplit[];
  status: IntentStatus;
  backend: PayBackend | null;
  payer: string | null;
  tx_message: string | null;
  last_valid_block_height: string | null;
  last_signature: string | null;
  idos_legs: LegProgress | null;
  detail: Record<string, unknown> | null;
  grant_error: string | null;
  created_at: Date | string;
  expires_at: Date | string;
  paid_at: Date | string | null;
  granted_at: Date | string | null;
};

export interface IntentDto {
  id: string;
  reason: string;
  refId: string;
  seasonId: string;
  status: IntentStatus;
  /** Whole SPOILS (decimal string, e.g. "13000"). */
  spoils: string;
  amountBase: string;
  usdCents: number | null;
  splits: Array<{ kind: SplitKind; wallet: string | null; bps: number; spoils: string; role?: string }>;
  backend: PayBackend | null;
  memo: string;
  expiresAt: number;
  paidAt: number | null;
  grantedAt: number | null;
  grantError: string | null;
}

const ms = (v: Date | string | null): number | null => (v === null ? null : new Date(v).getTime());

export function toIntentDto(r: IntentRow): IntentDto {
  return {
    id: r.id,
    reason: r.reason,
    refId: r.ref_id,
    seasonId: r.season_id,
    status: r.status,
    spoils: formatBase(r.amount_base),
    amountBase: String(r.amount_base),
    usdCents: r.usd_cents,
    splits: r.splits.map((s) => ({ kind: s.kind, wallet: s.wallet, bps: s.bps, spoils: formatBase(s.amount), ...(s.role ? { role: s.role } : {}) })),
    backend: r.backend,
    memo: payMemo(r.id),
    expiresAt: ms(r.expires_at)!,
    paidAt: ms(r.paid_at),
    grantedAt: ms(r.granted_at),
    grantError: r.grant_error,
  };
}

async function readIntent(q: Db | Tx, id: string, lock = false): Promise<IntentRow | null> {
  if (!isUuid(id)) return null;
  const r = await q.execute<IntentRow>(
    lock ? sql`select * from spoils_intents where id = ${id} for update` : sql`select * from spoils_intents where id = ${id}`,
  );
  const row = r.rows[0];
  return row ? { ...row, amount_base: String(row.amount_base) } : null;
}

/** The intent of `userId` (null when missing or someone else's). */
export async function getIntent(db: Db, userId: string, id: string): Promise<IntentDto | null> {
  const r = await readIntent(db, id);
  return r && r.user_id === userId ? toIntentDto(r) : null;
}

async function ownIntent(db: Db, userId: string, id: string): Promise<IntentRow> {
  const r = await readIntent(db, id);
  if (!r || r.user_id !== userId) throw new PayError("not_found", "Unknown payment.");
  return r;
}

// ---------------------------------------------------------------------------------------- create

export interface CreateIntentInput {
  userId: string;
  reason: string;
  refId: string;
  /** Price in US cents (converted at the live price), or … */
  usdCents?: number;
  /** … an exact number of whole SPOILS (P2P prices). Exactly one of the two. */
  spoils?: number;
  splits?: readonly SplitSpec[];
  seasonId?: string;
  ttlMs?: number;
}

export interface CreateDeps {
  cfg?: SpoilsPayConfig;
  /** The token price (lib/spoils-pay/spot-price.ts spoilsSpot.get in production: DBC pool, Jupiter fallback). Needed for usdCents. */
  price?: () => Promise<TokenPrice | null>;
  now?: () => Date;
  /** The price guard's samples (default: spoils_price_samples of the last 6 h); null = the guard is off. */
  samples?: (() => Promise<readonly PriceSample[]>) | null;
}

/**
 * A payment intent (idempotent on (reason, refId) for the same user: the existing one comes back,
 * whatever its status; another user's → ref_conflict).
 */
export async function createIntent(db: Db, input: CreateIntentInput, deps: CreateDeps = {}): Promise<IntentDto> {
  const cfg = deps.cfg ?? spoilsPayConfig();
  const now = deps.now?.() ?? new Date();
  if (!REASON_RE.test(input.reason) || !REF_ID_RE.test(input.refId)) throw new PayError("bad_request", "Bad payment reason or reference.");
  const seasonId = input.seasonId ?? cfg.seasonId;
  if (!SEASON_ID_RE.test(seasonId)) throw new PayError("bad_request", "Bad season id.");
  const hasUsd = input.usdCents !== undefined;
  const hasSpoils = input.spoils !== undefined;
  if (hasUsd === hasSpoils) throw new PayError("bad_request", "Give either usdCents or spoils.");
  const specs = input.splits ?? DEFAULT_SPLITS;
  const bad = validateSplits(specs);
  if (bad) throw new PayError("bad_request", `Bad splits: ${bad}.`);

  const existing = await db.execute<IntentRow>(sql`select * from spoils_intents where reason = ${input.reason} and ref_id = ${input.refId}`);
  if (existing.rows[0]) return sameUser(existing.rows[0], input.userId);

  let whole: number;
  let priceUsd: number | null = null;
  /** The open-intent cap of a price-jump hour applies to this intent (HW §10.14): US cents, 0 = none. */
  let jumpCap = 0;
  if (hasUsd) {
    if (!Number.isInteger(input.usdCents) || input.usdCents! <= 0) throw new PayError("bad_request", "Bad USD price.");
    const p = await deps.price?.();
    if (!p) throw new PayError("no_price", "The SPOILS price is not available right now. Try again in a minute.");
    // Loot v2 price guard (HW §10.14): min(spot, TWAP 30 min, TWAP 6 h); no new intent on a jump or
    // without enough samples; in the hour after a jump, open USD intents are capped (PARAM.INTENT_JUMP_CAP_CENTS).
    let usd = p.usd;
    const samples = deps.samples === undefined ? (priceGuardEnabled() ? () => recentSamples(db, now) : null) : deps.samples;
    if (samples) {
      const list = await samples();
      const g = guardedPrice(list, p.usd, now.getTime());
      if (!g.ok) throw new PayError("no_price", PRICE_GUARD_LABEL);
      usd = g.usd;
      const cap = await getNumberParam(db, PARAM.INTENT_JUMP_CAP_CENTS);
      if (cap > 0 && inJumpHour(list, now.getTime())) jumpCap = cap;
    }
    const n = usdCentsToSpoils(input.usdCents!, usd);
    if (n === null) throw new PayError("no_price", "The SPOILS price is not usable right now.");
    whole = n;
    priceUsd = usd;
  } else {
    if (!isWholeSpoils(input.spoils)) throw new PayError("bad_request", "The price must be a whole number of SPOILS.");
    whole = input.spoils;
  }
  const total = spoilsToBase(whole);
  let amounts: bigint[];
  try {
    amounts = splitAmounts(total, specs);
  } catch (e) {
    throw new PayError("bad_request", e instanceof Error ? e.message : "Bad splits.");
  }
  const splits: ResolvedSplit[] = specs.map((s, i) => {
    const kind = splitKind(s.to);
    const wallet = kind === "owner" ? (cfg.wallets?.owner ?? null) : kind === "pool" ? (cfg.wallets?.pool ?? null) : (s.to as { wallet: string }).wallet;
    const role = typeof s.to === "object" ? s.to.role : undefined;
    return { kind, wallet, bps: s.bps, amount: amounts[i]!.toString(), ...(role ? { role } : {}) };
  });
  const expires = new Date(now.getTime() + (input.ttlMs ?? INTENT_TTL_MS));
  const insert = (q: Pick<Db, "execute">) =>
    q.execute<IntentRow>(sql`
    insert into spoils_intents (user_id, reason, ref_id, season_id, usd_cents, price_usd, amount_base, splits, expires_at, created_at, updated_at)
    values (${input.userId}, ${input.reason}, ${input.refId}, ${seasonId}, ${hasUsd ? input.usdCents! : null}, ${priceUsd},
            ${total.toString()}::bigint, ${JSON.stringify(splits)}::jsonb, ${expires}, ${now}, ${now})
    on conflict (reason, ref_id) do nothing
    returning *`);
  const ins =
    jumpCap > 0
      ? // A price-jump hour: the open USD intents and this one stay within the cap (serialized, so two buyers
        // cannot both take the last room).
        await db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext('spoils/intent-jump-cap'))`);
          const open = await tx.execute<{ c: string | number }>(sql`
            select coalesce(sum(usd_cents), 0) as c from spoils_intents
            where status = 'pending' and usd_cents is not null and expires_at > ${now}`);
          if (Number(open.rows[0]?.c ?? 0) + input.usdCents! > jumpCap) throw new PayError("no_price", PRICE_GUARD_LABEL);
          return insert(tx);
        })
      : await insert(db);
  const row = ins.rows[0] ?? (await db.execute<IntentRow>(sql`select * from spoils_intents where reason = ${input.reason} and ref_id = ${input.refId}`)).rows[0];
  if (!row) throw new Error("spoils-pay: the new intent vanished");
  return sameUser(row, input.userId);
}

function sameUser(row: IntentRow, userId: string): IntentDto {
  if (row.user_id !== userId) throw new PayError("ref_conflict", "This purchase belongs to another player.");
  return toIntentDto({ ...row, amount_base: String(row.amount_base) });
}

/** Cancels a pending intent nobody has started paying (the caller's flow was abandoned). */
export async function cancelIntent(db: Db, userId: string, id: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const r = await db.execute(sql`
    update spoils_intents set status = 'cancelled', updated_at = now()
    where id = ${id} and user_id = ${userId} and status = 'pending' and backend is null and last_signature is null`);
  return (r.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------------------- record + grant

type Settlement = "onchain" | "idos_dev_share" | "owed_to_pool";

interface PaymentProof {
  backend: PayBackend;
  signature?: string;
  idosRef?: string;
  payer: string | null;
  slot?: number | null;
}

export interface ConfirmResult {
  status: "pending" | "paid" | "granted" | "refund_owed";
  intent: IntentDto;
  signature?: string;
  /** This payment arrived for an intent that was already paid: kept for a refund. */
  duplicate?: boolean;
  message?: string;
}

function settlementOf(backend: PayBackend, kind: SplitKind): Settlement {
  if (backend === "wallet") return "onchain";
  return kind === "pool" ? "owed_to_pool" : "idos_dev_share";
}

const isUniqueViolation = (e: unknown) => (e as { code?: string; cause?: { code?: string } })?.code === "23505" || (e as { cause?: { code?: string } })?.cause?.code === "23505";

/**
 * Records a verified payment once. Pending intent → paid with its payment, split rows and season pool
 * balance in one transaction; an already paid intent → the same proof is a no-op, a different one is a
 * duplicate payment (kept, not granted). A proof already used for another intent → signature_reused.
 */
async function recordPayment(db: Db, intentId: string, proof: PaymentProof, now: Date): Promise<{ duplicate: boolean }> {
  try {
    return await db.transaction(async (tx) => {
      const it = await readIntent(tx, intentId, true);
      if (!it) throw new PayError("not_found", "Unknown payment.");
      const used = await tx.execute<{ intent_id: string; duplicate: boolean }>(sql`
        select intent_id, duplicate from spoils_payments
        where ${proof.signature ? sql`signature = ${proof.signature}` : sql`idos_ref = ${proof.idosRef!}`}`);
      const prev = used.rows[0];
      if (prev && prev.intent_id !== intentId) throw new PayError("signature_reused", "This transaction already paid for something else.");
      if (prev) return { duplicate: prev.duplicate };
      const amount = it.amount_base;
      if (it.status !== "pending") {
        await tx.execute(sql`
          insert into spoils_payments (intent_id, backend, signature, idos_ref, payer, amount_base, slot, duplicate, created_at)
          values (${intentId}, ${proof.backend}, ${proof.signature ?? null}, ${proof.idosRef ?? null}, ${proof.payer}, ${amount}::bigint, ${proof.slot ?? null}, true, ${now})`);
        await tx.execute(sql`
          update spoils_intents set detail = coalesce(detail, '{}'::jsonb) || ${JSON.stringify({ duplicatePaid: true })}::jsonb, updated_at = ${now}
          where id = ${intentId}`);
        return { duplicate: true };
      }
      await tx.execute(sql`
        insert into spoils_payments (intent_id, backend, signature, idos_ref, payer, amount_base, slot, created_at)
        values (${intentId}, ${proof.backend}, ${proof.signature ?? null}, ${proof.idosRef ?? null}, ${proof.payer}, ${amount}::bigint, ${proof.slot ?? null}, ${now})`);
      await tx.execute(sql`
        update spoils_intents set status = 'paid', paid_at = ${now}, updated_at = ${now}, backend = ${proof.backend},
          payer = coalesce(${proof.payer}, payer), last_signature = coalesce(${proof.signature ?? null}, last_signature)
        where id = ${intentId} and status = 'pending'`);
      it.splits = await faucetShare(tx, it, proof.backend, now); // WP-13 (GS §8.9): quest SPOILS spent through iDos add nothing to the pool
      let pool = 0n;
      for (const [i, s] of it.splits.entries()) {
        const settlement = settlementOf(proof.backend, s.kind);
        await tx.execute(sql`
          insert into spoils_pay_splits (intent_id, idx, kind, wallet, amount_base, settlement, season_id, created_at)
          values (${intentId}, ${i}, ${s.kind}, ${proof.backend === "wallet" ? s.wallet : null}, ${s.amount}::bigint, ${settlement}, ${it.season_id}, ${now})`);
        if (s.kind === "pool") pool += BigInt(s.amount);
      }
      if (pool > 0n) {
        const col = proof.backend === "wallet" ? sql`onchain_base` : sql`owed_base`;
        await tx.execute(sql`
          insert into spoils_season_pool (season_id, ${col}, updated_at) values (${it.season_id}, ${pool.toString()}::bigint, ${now})
          on conflict (season_id) do update set ${col} = spoils_season_pool.${col} + excluded.${col}, updated_at = excluded.updated_at`);
      }
      return { duplicate: false };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new PayError("signature_reused", "This transaction already paid for something else.");
    throw e;
  }
}

export interface GrantDeps {
  /** Handlers by reason (default grants.ts GRANT_HANDLERS). */
  handlers?: Readonly<Record<string, GrantHandler>>;
  now?: () => Date;
}

/**
 * Runs the reason's grant for a paid intent, exactly once (row lock + status guard): granted on
 * success; on a throw (or no handler) the intent stays paid with grant_error. Safe to call again.
 */
export async function runGrant(db: Db, intentId: string, deps: GrantDeps = {}): Promise<IntentStatus | null> {
  return (await grantOnce(db, intentId, deps)).status;
}

/** runGrant plus `granted`: true only for the call that granted it (not for one that found it granted). */
async function grantOnce(db: Db, intentId: string, deps: GrantDeps): Promise<{ status: IntentStatus | null; granted: boolean }> {
  const now = deps.now?.() ?? new Date();
  return db.transaction(async (tx) => {
    const it = await readIntent(tx, intentId, true);
    if (!it) return { status: null, granted: false };
    if (it.status !== "paid") return { status: it.status, granted: false };
    const handler = grantHandlerFor(it.reason, deps.handlers ?? GRANT_HANDLERS);
    if (!handler) {
      await tx.execute(sql`update spoils_intents set grant_error = 'no_handler', updated_at = ${now} where id = ${intentId}`);
      return { status: "paid", granted: false };
    }
    try {
      const result = await tx.transaction(async (sp) =>
        handler(sp, { id: it.id, userId: it.user_id, reason: it.reason, refId: it.ref_id, seasonId: it.season_id, amountBase: BigInt(it.amount_base) }),
      );
      await tx.execute(sql`
        update spoils_intents set status = 'granted', granted_at = ${now}, updated_at = ${now}, grant_error = null,
          detail = coalesce(detail, '{}'::jsonb) || ${JSON.stringify({ grant: result ?? {} })}::jsonb
        where id = ${intentId} and status = 'paid'`);
      return { status: "granted", granted: true };
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      await tx.execute(sql`update spoils_intents set grant_error = ${msg}, updated_at = ${now} where id = ${intentId}`);
      return { status: "paid", granted: false };
    }
  });
}

/**
 * Admin / cron (`/api/cron/retry-grants`): re-runs grants of paid intents (after a handler fix or a
 * deploy that added one). Least recently tried first (a failed attempt bumps updated_at), so intents
 * that keep failing for good (already_has_pass, on record for a refund) never starve the others.
 * Returns how many this call granted: overlapping runs wait on the intent's row lock, and the one that
 * comes second finds it granted and does not count it.
 */
export async function retryGrants(db: Db, deps: GrantDeps = {}, limit = 50): Promise<number> {
  const r = await db.execute<{ id: string }>(sql`select id from spoils_intents where status = 'paid' order by updated_at, paid_at limit ${limit}`);
  let n = 0;
  for (const { id } of r.rows) if ((await grantOnce(db, id, deps)).granted) n++;
  return n;
}

async function settle(db: Db, intentId: string, proof: PaymentProof, deps: GrantDeps): Promise<ConfirmResult> {
  const now = deps.now?.() ?? new Date();
  const { duplicate } = await recordPayment(db, intentId, proof, now);
  if (!duplicate) await runGrant(db, intentId, deps);
  const it = (await readIntent(db, intentId))!;
  return {
    status: it.status === "granted" ? "granted" : it.status === "refund_owed" ? "refund_owed" : "paid",
    intent: toIntentDto(it),
    ...(proof.signature ? { signature: proof.signature } : {}),
    ...(duplicate ? { duplicate: true, message: "This purchase was already paid. The second payment is on record for a refund." } : {}),
  };
}

// ---------------------------------------------------------------------------------------- wallet backend

export interface WalletDeps extends GrantDeps {
  cfg?: SpoilsPayConfig;
  rpc: PayRpc;
  confirmTimeoutMs?: number;
  pollMs?: number;
}

async function linkedWallet(q: Db | Tx, userId: string): Promise<string | null> {
  const r = await q.execute<{ wallet_pubkey: string | null }>(sql`select wallet_pubkey from users where id = ${userId}`);
  return r.rows[0]?.wallet_pubkey ?? null;
}

function legsOf(it: IntentRow): Array<{ wallet: string; amount: bigint }> | null {
  const legs = it.splits.map((s) => (s.wallet ? { wallet: s.wallet, amount: BigInt(s.amount) } : null));
  return legs.every((l) => l !== null) ? (legs as Array<{ wallet: string; amount: bigint }>) : null;
}

export interface PreparedPayment {
  intentId: string;
  /** Unsigned transaction (base64) for the linked wallet to sign. */
  tx: string;
  payer: string;
  memo: string;
  spoils: string;
}

/** Builds the payment transaction of a pending intent for the linked wallet (a new blockhash each call). */
export async function prepareWalletPayment(db: Db, deps: WalletDeps, userId: string, intentId: string): Promise<PreparedPayment> {
  const cfg = deps.cfg ?? spoilsPayConfig();
  const now = deps.now?.() ?? new Date();
  const it = await ownIntent(db, userId, intentId);
  if (it.status !== "pending") throw new PayError("not_pending", "This purchase is already paid.");
  if (new Date(it.expires_at).getTime() <= now.getTime()) throw new PayError("expired", "This price expired. Start the purchase again.");
  const legs = legsOf(it);
  if (!cfg.wallets || !legs) throw new PayError("wallet_off", "Wallet payments are not enabled on this server.");
  const payer = await linkedWallet(db, userId);
  if (!payer) throw new PayError("no_wallet", "Link a Solana wallet first.");
  if (legs.some((l) => l.wallet === payer)) throw new PayError("bad_request", "You cannot pay yourself.");

  try {
    const have = await deps.rpc.getTokenBalance(payer, cfg.mint);
    if (have < BigInt(it.amount_base)) {
      throw new PayError("insufficient_spoils", `Not enough SPOILS in your wallet: ${formatBase(it.amount_base)} needed, ${formatBase(have)} held.`);
    }
  } catch (e) {
    if (e instanceof PayError) throw e;
    // The balance pre-check is a courtesy: an RPC hiccup does not block the payment (the chain decides).
  }

  let bh: { blockhash: string; lastValidBlockHeight: number };
  try {
    bh = await deps.rpc.getLatestBlockhash();
  } catch {
    throw new PayError("chain_error", "Solana did not answer in time. Try again in a moment.");
  }
  const tx = buildPaymentTx({ payer, mint: cfg.mint, decimals: cfg.decimals, legs, memo: payMemo(it.id), ...bh });
  const message = tx.serializeMessage().toString("base64");
  const locked = await db.execute(sql`
    update spoils_intents set backend = 'wallet', payer = ${payer}, tx_message = ${message},
      last_valid_block_height = ${bh.lastValidBlockHeight}, updated_at = ${now}
    where id = ${it.id} and status = 'pending' and (backend is null or backend = 'wallet')`);
  if ((locked.rowCount ?? 0) === 0) throw new PayError("backend_locked", "This purchase is being paid from your iDos balance.");
  return {
    intentId: it.id,
    tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    payer,
    memo: payMemo(it.id),
    spoils: formatBase(it.amount_base),
  };
}

const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

/**
 * Confirms a wallet payment: `signedTx` (the prepared transaction signed by the wallet; relayed by us)
 * or `signature` (a transaction the wallet sent itself). Pending while the chain has not confirmed it
 * (call again with the same signature); granted / paid once verified.
 */
export async function confirmWalletPayment(
  db: Db,
  deps: WalletDeps,
  userId: string,
  intentId: string,
  input: { signedTx?: string; signature?: string },
): Promise<ConfirmResult> {
  const cfg = deps.cfg ?? spoilsPayConfig();
  const it = await ownIntent(db, userId, intentId);
  if (it.status === "cancelled") throw new PayError("not_pending", "This purchase was cancelled.");
  if (it.backend === "idos") throw new PayError("backend_locked", "This purchase is being paid from your iDos balance.");
  const legs = legsOf(it);
  if (!legs) throw new PayError("wallet_off", "Wallet payments are not enabled on this server.");
  const payer = it.payer ?? (await linkedWallet(db, userId));
  if (!payer) throw new PayError("no_wallet", "Link a Solana wallet first.");

  let signature: string;
  if (input.signedTx) {
    if (!it.tx_message) throw new PayError("bad_signature", "Prepare the payment first.");
    let tx: Transaction;
    try {
      tx = Transaction.from(Buffer.from(input.signedTx, "base64"));
    } catch {
      throw new PayError("bad_signature", "The wallet returned an unreadable transaction.");
    }
    if (!tx.serializeMessage().equals(Buffer.from(it.tx_message, "base64"))) {
      throw new PayError("bad_signature", "The signed transaction does not match the one the game prepared.");
    }
    if (!tx.signature || !tx.verifySignatures()) throw new PayError("bad_signature", "The wallet signature is missing or invalid.");
    signature = bs58.encode(tx.signature);
    await db.execute(sql`update spoils_intents set last_signature = ${signature}, updated_at = now() where id = ${it.id} and status = 'pending'`);
    try {
      await deps.rpc.sendTransaction(tx.serialize().toString("base64"));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/already been processed/i.test(msg)) {
        throw new PayError("tx_failed", /insufficient|no record of a prior credit/i.test(msg) ? "Not enough SOL or SPOILS for this payment." : "Solana rejected the payment.", msg.slice(0, 200));
      }
    }
    const st = await waitConfirmed(deps, signature);
    if (st === "failed") throw new PayError("tx_failed", "The payment transaction failed on chain. Nothing was charged.");
    if (st === "pending") return { status: "pending", intent: toIntentDto((await readIntent(db, it.id))!), signature };
  } else if (input.signature && SIG_RE.test(input.signature)) {
    signature = input.signature;
  } else {
    throw new PayError("bad_request", "Send the signed transaction or its signature.");
  }

  // An already paid intent answers its state for its own signature without another RPC call.
  if ((it.status === "granted" || it.status === "refund_owed") && it.last_signature === signature) {
    return { status: it.status === "granted" ? "granted" : it.status === "refund_owed" ? "refund_owed" : "paid", intent: toIntentDto(it), signature };
  }

  let raw: unknown;
  try {
    raw = await deps.rpc.getTransaction(signature);
  } catch {
    throw new PayError("chain_error", "Solana did not answer in time. Try again in a moment.");
  }
  if (raw === null || raw === undefined) return { status: "pending", intent: toIntentDto(it), signature };
  const v = verifyPaymentTx(raw, {
    intentId: it.id,
    memo: payMemo(it.id),
    payer,
    mint: cfg.mint,
    decimals: cfg.decimals,
    legs,
  });
  if (!v.ok) {
    if (v.code === "not_found") return { status: "pending", intent: toIntentDto(it), signature };
    throw new PayError(v.code === "tx_failed" ? "tx_failed" : "verify_failed", v.message, v.code);
  }
  if (it.status === "pending" && it.backend !== "wallet") {
    // Paid without prepare (a signature from the wallet itself): lock the backend now.
    await db.execute(sql`update spoils_intents set backend = 'wallet' where id = ${it.id} and backend is null`);
  }
  return settle(db, it.id, { backend: "wallet", signature, payer, slot: v.slot }, deps);
}

async function waitConfirmed(deps: WalletDeps, signature: string): Promise<"confirmed" | "failed" | "pending"> {
  const deadline = Date.now() + (deps.confirmTimeoutMs ?? CONFIRM_TIMEOUT_MS);
  for (;;) {
    const st = await deps.rpc.getSignatureStatus(signature).catch(() => null);
    if (st?.err) return "failed";
    if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return "confirmed";
    if (Date.now() >= deadline) return "pending";
    await sleep(deps.pollMs ?? POLL_MS);
  }
}

/**
 * Polling (GET of an intent): a pending wallet intent with a relayed signature is checked again on
 * chain; one whose blockhash expired without landing frees its signature so it can be prepared again.
 */
export async function refreshIntent(db: Db, deps: WalletDeps, userId: string, intentId: string): Promise<IntentDto> {
  const it = await ownIntent(db, userId, intentId);
  if (it.status !== "pending" || it.backend !== "wallet" || !it.last_signature) return toIntentDto(it);
  try {
    const r = await confirmWalletPayment(db, deps, userId, intentId, { signature: it.last_signature });
    if (r.status === "pending" && it.last_valid_block_height) {
      const st = await deps.rpc.getSignatureStatus(it.last_signature).catch(() => undefined);
      const height = await deps.rpc.getBlockHeight().catch(() => 0);
      if (st === null && height > Number(it.last_valid_block_height)) {
        await db.execute(sql`update spoils_intents set last_signature = null, updated_at = now() where id = ${it.id} and status = 'pending' and last_signature = ${it.last_signature}`);
      }
    }
    return r.intent;
  } catch (e) {
    if (e instanceof PayError && (e.code === "tx_failed" || e.code === "verify_failed")) {
      await db.execute(sql`update spoils_intents set last_signature = null, updated_at = now() where id = ${it.id} and status = 'pending' and last_signature = ${it.last_signature}`);
      return toIntentDto((await readIntent(db, it.id))!);
    }
    throw e;
  }
}

// ---------------------------------------------------------------------------------------- iDos backend

export interface IdosPayDeps extends GrantDeps {
  pay?: typeof payLegs;
  idos?: IdosCallOptions;
}

const idosInFlight = new Set<string>();

/**
 * Pays a pending intent from the player's iDos SPOILS balance (inside the iDos frame). The whole amount
 * lands in the iDos developer share; the pool split is recorded as owed to the season pool. Third-party
 * splits are refused (iDos cannot pay a seller until ServerGrantPolicy Backed). Retry-safe: the same
 * intent re-sends the same iDos idempotency keys and skips legs already paid.
 */
export async function payIntentWithIdos(db: Db, userId: string, player: IdosPlayer, intentId: string, deps: IdosPayDeps = {}): Promise<ConfirmResult> {
  const now = deps.now?.() ?? new Date();
  const it = await ownIntent(db, userId, intentId);
  if (it.status !== "pending") {
    if (it.status === "cancelled") throw new PayError("not_pending", "This purchase was cancelled.");
    return { status: it.status === "granted" ? "granted" : it.status === "refund_owed" ? "refund_owed" : "paid", intent: toIntentDto(it) };
  }
  if (it.splits.some((s) => s.kind === "recipient")) throw new PayError("idos_unsupported", "This purchase can only be paid from a wallet.");
  const base = BigInt(it.amount_base);
  const legs = base % SPOILS_BASE === 0n ? decomposeSpoils(Number(base / SPOILS_BASE)) : null;
  if (!legs) throw new PayError("idos_unpayable", "This amount cannot be paid from the iDos balance.");
  const started = it.idos_legs && Object.values(it.idos_legs).some((l) => l?.ok);
  if (!started && new Date(it.expires_at).getTime() <= now.getTime()) throw new PayError("expired", "This price expired. Start the purchase again.");
  const locked = await db.execute(sql`
    update spoils_intents set backend = 'idos', updated_at = ${now}
    where id = ${it.id} and status = 'pending' and (backend is null or backend = 'idos') and last_signature is null`);
  if ((locked.rowCount ?? 0) === 0) throw new PayError("backend_locked", "This purchase is being paid from your wallet.");

  if (idosInFlight.has(it.id)) throw new PayError("in_progress", "That payment is already being processed.");
  idosInFlight.add(it.id);
  try {
    const out = await (deps.pay ?? payLegs)(player, it.id, legs, it.idos_legs ?? {}, deps.idos);
    const saveLegs = (extra: Record<string, unknown> = {}) =>
      db.execute(sql`
        update spoils_intents set idos_legs = ${JSON.stringify(out.legs)}::jsonb, updated_at = ${now},
          detail = coalesce(detail, '{}'::jsonb) || ${JSON.stringify(extra)}::jsonb
        where id = ${it.id} and status = 'pending'`);
    if (out.status === "unknown") {
      await saveLegs();
      return { status: "pending", intent: toIntentDto((await readIntent(db, it.id))!), message: out.message };
    }
    if (out.status === "failed") {
      await saveLegs({ lastError: out.code });
      // Nothing was taken: the player may switch to the wallet instead.
      await db.execute(sql`update spoils_intents set backend = null where id = ${it.id} and status = 'pending' and backend = 'idos'`);
      throw new PayError("idos_failed", out.message, out.code);
    }
    if (out.status === "refund_owed") {
      await db.execute(sql`
        update spoils_intents set status = 'refund_owed', idos_legs = ${JSON.stringify(out.legs)}::jsonb, updated_at = ${now},
          detail = coalesce(detail, '{}'::jsonb) || ${JSON.stringify({ refundSpoils: out.paid, code: out.code, message: out.message })}::jsonb
        where id = ${it.id} and status = 'pending'`);
      return {
        status: "refund_owed",
        intent: toIntentDto((await readIntent(db, it.id))!),
        message: `${out.message} ${out.paid.toLocaleString("en-US")} SPOILS were taken and will be refunded; nothing was delivered.`,
      };
    }
    await saveLegs();
    return await settle(db, it.id, { backend: "idos", idosRef: it.id, payer: null }, deps);
  } finally {
    idosInFlight.delete(it.id);
  }
}

// ---------------------------------------------------------------------------------------- season pool

export interface SeasonPoolDto {
  seasonId: string;
  /** Whole SPOILS (decimal strings). onchain: in the pool wallet; owed: from iDos spends, not moved yet. */
  onchain: string;
  owed: string;
  moved: string;
  /** Everything earmarked for the season's prize: onchain + owed. */
  total: string;
}

/** The live prize pool of a season (for the season page). */
export async function seasonPool(db: Db | Tx, seasonId: string = spoilsPayConfig().seasonId): Promise<SeasonPoolDto> {
  const r = await db.execute<{ onchain_base: string; owed_base: string; moved_base: string }>(
    sql`select onchain_base, owed_base, moved_base from spoils_season_pool where season_id = ${seasonId}`,
  );
  const row = r.rows[0];
  const onchain = BigInt(row?.onchain_base ?? 0);
  const owed = BigInt(row?.owed_base ?? 0);
  const moved = BigInt(row?.moved_base ?? 0);
  return { seasonId, onchain: formatBase(onchain), owed: formatBase(owed), moved: formatBase(moved), total: formatBase(onchain + owed) };
}
