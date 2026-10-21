/**
 * Player market (Shop · Market; docs/SPOILS_ECONOMY_V2.md «Рынок», GAME_DESIGN §17 for the rules kept). A lot is
 * priced in CR or in SPOILS (pivot 21.10; `currency`, migration 042).
 *
 * - List: a stash unique (not bound, trade lock spent, durability ≥ ITEM_SINKS.LIST_MIN_DUR — loot v2,
 *   HW §10.12 — a weapon / armor / backpack) at a whole price in CR (1…MARKET.CR_PRICE_MAX) or in SPOILS; the lot
 *   shows durability and its maximum. A SPOILS lot needs the seller's linked wallet (the money goes straight to it);
 *   both need the market unlock level and fewer than MAX_ACTIVE open lots. The item moves to `listed`. Lots live 7 days.
 * - Buy a CR lot (buyCrListing): at once, in one transaction — the buyer's CR to the seller minus the 5 % fee (burned),
 *   the item to the buyer (./cr.ts). No wallets.
 * - Buy a SPOILS lot: the buyer reserves the lot with a payment intent of the SPOILS rails (reason "p2p", ref
 *   `<lot>.<reserve_n>`, splits p2pSplits(seller wallet): 95 % to the seller, the 5 % fee to the owner). The buyer's
 *   wallet pays everyone in one transaction; on the verified payment the grant (./grant.ts) moves the item once. No
 *   custody, no price band, no purchase limits (Vlad). The board shows a SPOILS price in USD at the live rate too.
 * - A reservation is live while reserved_until is ahead (intent TTL + a grace for a transaction signed
 *   just before the TTL) or while its intent has a signature in flight / is paid. A live reservation
 *   blocks other buyers, cancel and expiry, so a paid lot can always be delivered.
 * - Inside the iDos client the buyer has no wallet and iDos cannot pay a seller (needs ServerGrantPolicy
 *   Backed): the rails refuse (idos_unsupported) and the UI sends the player to spoils.gg.
 */
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { ITEM_SINKS, MARKET, templateKey, type ItemCat, type MarketCurrency } from "@extract/shared";
import type { Db } from "../inventory/db";
import { applyMove, isUuid, lockItem } from "../inventory/transition";
import { PARAM, pausedParam } from "../economy/params";
import { INTENT_TTL_MS, cancelIntent, createIntent, getIntent, type CreateDeps, type IntentDto } from "../spoils-pay/ledger";
import { P2P_FEE_BPS, isWholeSpoils, p2pSplits } from "../spoils-pay/rules";
import { P2P_REASON, p2pRefId } from "./grant";
import { isCrPrice, settleCrLot } from "./cr";

export const P2P = {
  MAX_ACTIVE: MARKET.MAX_ACTIVE_LISTINGS,
  TTL_MS: MARKET.LISTING_TTL_MS,
  FEE_BPS: P2P_FEE_BPS,
  /** A signed transaction's blockhash outlives the intent by ~1–2 min; the reservation by this. */
  GRACE_MS: 5 * 60_000,
} as const;

class Abort<C extends string> extends Error {
  constructor(readonly code: C) {
    super(code);
  }
}

const pgCode = (e: unknown) => (e as { code?: string; cause?: { code?: string } })?.code ?? (e as { cause?: { code?: string } })?.cause?.code;

/** SQL: lot `l` is held by a live reservation at `now`. */
function liveSql(now: Date): SQL {
  return sql`(l.reserved_by is not null and (l.reserved_until > ${now} or exists (
    select 1 from spoils_intents si where si.id = l.intent_id
      and (si.status = 'paid' or (si.status = 'pending' and si.last_signature is not null)))))`;
}

// ------------------------------------------------------------------------------------- list / cancel

export type P2pListErr =
  | "bad_price"
  | "no_user"
  | "no_wallet"
  | "level_locked"
  | "too_many_listings"
  | "not_found"
  | "not_in_stash"
  | "bound"
  | "trade_locked"
  | "broken"
  | "worn_down"
  | "not_tradable"
  | "market_paused";

export type P2pListResult = { ok: true; listingId: string; expiresAt: number } | { ok: false; code: P2pListErr };

export async function createP2pListing(
  db: Db,
  sellerId: string,
  itemId: string,
  price: number,
  opts: { sellUnlockLevel: number; now?: Date; currency?: MarketCurrency },
): Promise<P2pListResult> {
  const now = opts.now ?? new Date();
  const currency: MarketCurrency = opts.currency ?? "spoils";
  if (currency === "cr" ? !isCrPrice(price) : !isWholeSpoils(price)) return { ok: false, code: "bad_price" };
  if (!isUuid(sellerId)) return { ok: false, code: "no_user" };
  if (await pausedParam(db, PARAM.MARKET_PAUSED)) return { ok: false, code: "market_paused" };
  try {
    return await db.transaction(async (tx) => {
      const u = await tx.execute<{ level: number; wallet_pubkey: string | null }>(sql`select level, wallet_pubkey from users where id = ${sellerId} for update`);
      const user = u.rows[0];
      if (!user) throw new Abort<P2pListErr>("no_user");
      // A CR lot needs no wallet: the CR ledger settles it.
      if (currency === "spoils" && !user.wallet_pubkey) throw new Abort<P2pListErr>("no_wallet");
      if (Number(user.level) < opts.sellUnlockLevel) throw new Abort<P2pListErr>("level_locked");
      // Unique and resource lots together (WP-10, lib/p2p/resource-lots.ts counts the same two): both lock the seller first.
      const open = await tx.execute<{ n: number }>(sql`
        select (select count(*) from spoils_listings where seller_id = ${sellerId} and status = 'active')
          + (select count(*) from resource_listings where seller_id = ${sellerId}::uuid and status = 'active') as n`);
      if (Number(open.rows[0]?.n ?? 0) >= P2P.MAX_ACTIVE) throw new Abort<P2pListErr>("too_many_listings");
      const it = await lockItem(tx, itemId);
      if (!it || it.ownerId !== sellerId) throw new Abort<P2pListErr>("not_found");
      if (it.state !== "in_stash") throw new Abort<P2pListErr>("not_in_stash");
      if (it.bound) throw new Abort<P2pListErr>("bound");
      if (it.lockRaids > 0) throw new Abort<P2pListErr>("trade_locked");
      if (it.durability <= 0) throw new Abort<P2pListErr>("broken");
      if (it.durability < ITEM_SINKS.LIST_MIN_DUR * 100) throw new Abort<P2pListErr>("worn_down");
      const template = templateKey({ def: it.defId, rarity: it.rarity });
      if (!template) throw new Abort<P2pListErr>("not_tradable");
      const listingId = randomUUID();
      const expires = new Date(now.getTime() + P2P.TTL_MS);
      await applyMove(tx, it, { state: "listed" }, { reason: "p2p_list", refId: listingId });
      await tx.execute(sql`
        insert into spoils_listings (id, item_id, seller_id, template, price_spoils, currency, status, created_at, expires_at)
        values (${listingId}, ${it.id}, ${sellerId}, ${template}, ${price}, ${currency}, 'active', ${now}, ${expires})`);
      return { ok: true, listingId, expiresAt: expires.getTime() } as const;
    });
  } catch (e) {
    if (e instanceof Abort) return { ok: false, code: e.code as P2pListErr };
    if (pgCode(e) === "23505") return { ok: false, code: "not_in_stash" };
    throw e;
  }
}

type LotRow = {
  id: string;
  item_id: string;
  seller_id: string;
  status: string;
  price_spoils: string;
  currency: MarketCurrency;
  expires_at: Date;
  reserve_n: number;
  reserved_by: string | null;
  intent_id: string | null;
  live: boolean;
};

async function lockLot(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], id: string, now: Date): Promise<LotRow | null> {
  const r = await tx.execute<LotRow>(sql`
    select l.id, l.item_id, l.seller_id, l.status, l.price_spoils, l.currency, l.expires_at, l.reserve_n, l.reserved_by, l.intent_id,
      ${liveSql(now)} as live
    from spoils_listings l where l.id = ${id} for update`);
  return r.rows[0] ?? null;
}

export type P2pCancelErr = "not_found" | "not_yours" | "gone" | "reserved";

/** The seller withdraws an open lot (not while a buyer's payment is in flight): the item goes back to the stash. */
export async function cancelP2pListing(db: Db, userId: string, listingId: string, now = new Date()): Promise<{ ok: true } | { ok: false; code: P2pCancelErr }> {
  if (!isUuid(listingId)) return { ok: false, code: "not_found" };
  return db.transaction(async (tx) => {
    const l = await lockLot(tx, listingId, now);
    if (!l) return { ok: false, code: "not_found" } as const;
    if (l.seller_id !== userId) return { ok: false, code: "not_yours" } as const;
    if (l.status !== "active") return { ok: false, code: "gone" } as const;
    if (l.live) return { ok: false, code: "reserved" } as const;
    await closeLot(tx, l, "cancelled", now);
    return { ok: true } as const;
  });
}

async function closeLot(tx: Parameters<Parameters<Db["transaction"]>[0]>[0], l: Pick<LotRow, "id" | "item_id" | "intent_id">, status: "cancelled" | "expired", now: Date) {
  await tx.execute(sql`update spoils_listings set status = ${status}, closed_at = ${now} where id = ${l.id}`);
  // A stale reservation's intent can no longer be paid for this lot.
  if (l.intent_id) await tx.execute(sql`update spoils_intents set status = 'cancelled', updated_at = ${now} where id = ${l.intent_id} and status = 'pending' and last_signature is null`);
  const it = await lockItem(tx, l.item_id);
  if (!it || it.state !== "listed") return;
  await applyMove(tx, it, { state: "in_stash" }, { reason: status === "cancelled" ? "p2p_delist" : "p2p_expire", refId: l.id });
}

/** Lazy expiry (on browse): lots past expires_at without a live reservation go back to their sellers. */
export async function expireP2pListings(db: Db, now = new Date(), limit = 200): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx.execute<LotRow>(sql`
      select l.id, l.item_id, l.intent_id from spoils_listings l
      where l.status = 'active' and l.expires_at <= ${now} and not ${liveSql(now)}
      order by l.expires_at limit ${limit} for update skip locked`);
    for (const l of rows.rows) await closeLot(tx, l, "expired", now);
    return rows.rows.length;
  });
}

// ------------------------------------------------------------------------------------------ buy

export type P2pBuyErr =
  | "not_found"
  | "gone"
  | "expired"
  | "own_listing"
  | "reserved"
  | "no_wallet"
  | "seller_no_wallet"
  | "same_wallet"
  | "market_paused"
  /** A CR lot asked for a SPOILS payment (buy it with buyCrListing). */
  | "cr_lot"
  /** A SPOILS lot asked for CR (pay it through the rails). */
  | "spoils_lot"
  | "no_credits";

export type P2pBuyResult = { ok: true; intent: IntentDto; resumed: boolean } | { ok: false; code: P2pBuyErr };

/**
 * Reserves a lot for `buyerId` and returns the payment intent to pay (the same one again while it is
 * still payable). The buyer then pays it with the linked wallet (POST /api/spoils/pay/<id>/prepare …).
 */
export async function reserveP2pListing(db: Db, buyerId: string, listingId: string, deps: CreateDeps = {}): Promise<P2pBuyResult> {
  const now = deps.now?.() ?? new Date();
  if (!isUuid(listingId)) return { ok: false, code: "not_found" };
  if (await pausedParam(db, PARAM.MARKET_PAUSED)) return { ok: false, code: "market_paused" };
  type Plan = { resume: string } | { n: number; seller: string; price: number; stale: string | null };
  let plan: Plan;
  try {
    plan = await db.transaction(async (tx): Promise<Plan> => {
      const l = await lockLot(tx, listingId, now);
      if (!l) throw new Abort<P2pBuyErr>("not_found");
      if (l.status !== "active") throw new Abort<P2pBuyErr>("gone");
      if (l.seller_id === buyerId) throw new Abort<P2pBuyErr>("own_listing");
      if (l.currency === "cr") throw new Abort<P2pBuyErr>("cr_lot");
      const w = await tx.execute<{ id: string; wallet_pubkey: string | null }>(sql`select id, wallet_pubkey from users where id in (${buyerId}, ${l.seller_id})`);
      const buyerWallet = w.rows.find((x) => x.id === buyerId)?.wallet_pubkey ?? null;
      const sellerWallet = w.rows.find((x) => x.id === l.seller_id)?.wallet_pubkey ?? null;
      if (l.live && l.reserved_by !== buyerId) throw new Abort<P2pBuyErr>("reserved");
      if (l.live && l.intent_id) {
        // The same buyer again: their intent while it can still be paid (or is being paid).
        const it = await tx.execute<{ status: string; expires_at: Date; last_signature: string | null }>(
          sql`select status, expires_at, last_signature from spoils_intents where id = ${l.intent_id}`,
        );
        const i = it.rows[0];
        if (i && (i.status === "paid" || i.status === "granted" || i.last_signature || (i.status === "pending" && new Date(i.expires_at).getTime() > now.getTime()))) {
          return { resume: l.intent_id };
        }
      }
      if (new Date(l.expires_at).getTime() <= now.getTime()) throw new Abort<P2pBuyErr>("expired");
      if (!buyerWallet) throw new Abort<P2pBuyErr>("no_wallet");
      if (!sellerWallet) throw new Abort<P2pBuyErr>("seller_no_wallet");
      if (buyerWallet === sellerWallet) throw new Abort<P2pBuyErr>("same_wallet");
      const n = Number(l.reserve_n) + 1;
      await tx.execute(sql`
        update spoils_listings set reserve_n = ${n}, reserved_by = ${buyerId}, intent_id = null,
          reserved_until = ${new Date(now.getTime() + INTENT_TTL_MS + P2P.GRACE_MS)}
        where id = ${l.id}`);
      return { n, seller: sellerWallet, price: Number(l.price_spoils), stale: l.intent_id };
    });
  } catch (e) {
    if (e instanceof Abort) return { ok: false, code: e.code as P2pBuyErr };
    throw e;
  }
  if ("resume" in plan) {
    const intent = await getIntent(db, buyerId, plan.resume);
    if (intent) return { ok: true, intent, resumed: true };
    return { ok: false, code: "reserved" };
  }
  // The previous (lapsed) reservation's intent can no longer be paid for this lot.
  if (plan.stale) await db.execute(sql`update spoils_intents set status = 'cancelled', updated_at = ${now} where id = ${plan.stale} and status = 'pending' and last_signature is null`);
  try {
    const intent = await createIntent(
      db,
      { userId: buyerId, reason: P2P_REASON, refId: p2pRefId(listingId, plan.n), spoils: plan.price, splits: p2pSplits(plan.seller) },
      deps,
    );
    await db.execute(sql`update spoils_listings set intent_id = ${intent.id} where id = ${listingId} and reserve_n = ${plan.n} and reserved_by = ${buyerId}`);
    return { ok: true, intent, resumed: false };
  } catch (e) {
    await db.execute(sql`update spoils_listings set reserved_by = null, reserved_until = null where id = ${listingId} and reserve_n = ${plan.n} and intent_id is null`);
    throw e;
  }
}

export type P2pCrBuyResult = { ok: true; listingId: string; itemId: string; price: number; credits: number } | { ok: false; code: P2pBuyErr };

/**
 * Buys a CR lot at once (module doc, ./cr.ts): the buyer's CR goes to the seller minus the fee, the item to the buyer's
 * stash, the lot is sold — one transaction under the lot's row lock, so two buyers never both get it.
 */
export async function buyCrListing(db: Db, buyerId: string, listingId: string, now = new Date()): Promise<P2pCrBuyResult> {
  if (!isUuid(listingId) || !isUuid(buyerId)) return { ok: false, code: "not_found" };
  if (await pausedParam(db, PARAM.MARKET_PAUSED)) return { ok: false, code: "market_paused" };
  try {
    return await db.transaction(async (tx) => {
      const l = await lockLot(tx, listingId, now);
      if (!l) throw new Abort<P2pBuyErr>("not_found");
      if (l.status !== "active") throw new Abort<P2pBuyErr>("gone");
      if (l.currency !== "cr") throw new Abort<P2pBuyErr>("spoils_lot");
      if (l.seller_id === buyerId) throw new Abort<P2pBuyErr>("own_listing");
      if (new Date(l.expires_at).getTime() <= now.getTime()) throw new Abort<P2pBuyErr>("expired");
      const it = await lockItem(tx, l.item_id);
      if (!it || it.state !== "listed" || it.ownerId !== l.seller_id) throw new Abort<P2pBuyErr>("gone");
      const price = Number(l.price_spoils);
      const paid = await settleCrLot(tx, { buyerId, sellerId: l.seller_id, price, lotId: l.id });
      if (!paid.ok) throw new Abort<P2pBuyErr>("no_credits");
      await applyMove(tx, it, { state: "in_stash", ownerId: buyerId, matchId: null, loadoutId: null }, { reason: "p2p_buy", refId: l.id });
      await tx.execute(sql`update spoils_listings set status = 'sold', buyer_id = ${buyerId}, closed_at = ${now} where id = ${l.id}`);
      return { ok: true, listingId: l.id, itemId: it.id, price, credits: paid.buyerCredits } as const;
    });
  } catch (e) {
    if (e instanceof Abort) return { ok: false, code: e.code as P2pBuyErr };
    throw e;
  }
}

/** The buyer abandons the payment before signing: the intent is cancelled and the lot freed. */
export async function releaseP2pReservation(db: Db, buyerId: string, listingId: string): Promise<boolean> {
  if (!isUuid(listingId)) return false;
  const r = await db.execute<{ intent_id: string | null }>(sql`select intent_id from spoils_listings where id = ${listingId} and reserved_by = ${buyerId} and status = 'active'`);
  const intentId = r.rows[0]?.intent_id;
  if (!intentId || !(await cancelIntent(db, buyerId, intentId))) return false;
  await db.execute(sql`update spoils_listings set reserved_by = null, reserved_until = null where id = ${listingId} and intent_id = ${intentId}`);
  return true;
}

// ------------------------------------------------------------------------------------------ reads

export interface P2pListingDto {
  id: string;
  item: { id: string; def: string; rarity: number; dur: number; maxDur: number };
  template: string;
  seller: string;
  mine: boolean;
  /** Whole units of `currency`. */
  price: number;
  /** CR (bought at once) or SPOILS (wallet to wallet; the board adds the USD at the live rate). */
  currency: MarketCurrency;
  status: "active" | "sold" | "cancelled" | "expired";
  /** Another buyer is paying for it right now. */
  reserved: boolean;
  /** The viewer holds the reservation (resume the payment). */
  reservedByMe: boolean;
  createdAt: number;
  expiresAt: number;
  closedAt: number | null;
}

type ReadRow = {
  id: string;
  item_id: string;
  def_id: string;
  rarity: number;
  durability: number;
  max_durability: number;
  seller_id: string;
  seller_nick: string | null;
  template: string;
  price_spoils: string;
  currency: MarketCurrency;
  status: P2pListingDto["status"];
  reserved_by: string | null;
  live: boolean;
  created_at: Date;
  expires_at: Date;
  closed_at: Date | null;
};

function toDto(r: ReadRow, viewerId: string | null): P2pListingDto {
  const live = Boolean(r.live) && r.status === "active";
  return {
    id: r.id,
    item: { id: r.item_id, def: r.def_id, rarity: Number(r.rarity), dur: Number(r.durability), maxDur: Number(r.max_durability) },
    template: r.template,
    seller: r.seller_nick ?? "?",
    mine: viewerId !== null && r.seller_id === viewerId,
    price: Number(r.price_spoils),
    currency: r.currency === "cr" ? "cr" : "spoils",
    status: r.status,
    reserved: live && r.reserved_by !== viewerId,
    reservedByMe: live && viewerId !== null && r.reserved_by === viewerId,
    createdAt: new Date(r.created_at).getTime(),
    expiresAt: new Date(r.expires_at).getTime(),
    closedAt: r.closed_at ? new Date(r.closed_at).getTime() : null,
  };
}

export type P2pSort = "price_asc" | "price_desc" | "newest" | "rarity";
export const P2P_SORTS: readonly P2pSort[] = ["price_asc", "price_desc", "newest", "rarity"];

const COLS = (now: Date) => sql`l.id, l.item_id, i.def_id, i.rarity, i.durability, i.max_durability, l.seller_id, u.nickname as seller_nick,
  l.template, l.price_spoils, l.currency, l.status, l.reserved_by, ${liveSql(now)} as live, l.created_at, l.expires_at, l.closed_at`;

export async function browseP2pListings(
  db: Db,
  q: { viewerId: string | null; cat?: ItemCat | "all"; sort?: P2pSort; limit?: number; now?: Date; currency?: MarketCurrency | "all" },
): Promise<P2pListingDto[]> {
  const now = q.now ?? new Date();
  const limit = Math.max(1, Math.min(200, q.limit ?? 100));
  const prefix = q.cat && q.cat !== "all" ? `${q.cat}:` : null;
  const cur = q.currency === "cr" || q.currency === "spoils" ? q.currency : null;
  // Prices of two currencies do not compare: with both shown, the CR lots come first, each currency by its price.
  const byCur = cur ? sql`` : sql`(l.currency = 'cr') desc, `;
  const order =
    q.sort === "price_desc"
      ? sql`${byCur}l.price_spoils desc, l.created_at desc`
      : q.sort === "newest"
        ? sql`l.created_at desc`
        : q.sort === "rarity"
          ? sql`i.rarity desc, ${byCur}l.price_spoils asc`
          : sql`${byCur}l.price_spoils asc, l.created_at asc`;
  const r = await db.execute<ReadRow>(sql`
    select ${COLS(now)} from spoils_listings l
    join items i on i.id = l.item_id
    left join users u on u.id = l.seller_id
    where l.status = 'active' and l.expires_at > ${now} ${prefix ? sql`and l.template like ${prefix + "%"}` : sql``}
      ${cur ? sql`and l.currency = ${cur}` : sql``}
    order by ${order} limit ${limit}`);
  return r.rows.map((x) => toDto(x, q.viewerId));
}

/** The seller's lots: open first, then the latest closed. */
export async function myP2pListings(db: Db, userId: string, limit = 50, now = new Date()): Promise<P2pListingDto[]> {
  const r = await db.execute<ReadRow>(sql`
    select ${COLS(now)} from spoils_listings l
    join items i on i.id = l.item_id
    left join users u on u.id = l.seller_id
    where l.seller_id = ${userId}
    order by (l.status = 'active') desc, coalesce(l.closed_at, l.created_at) desc
    limit ${Math.max(1, Math.min(200, limit))}`);
  return r.rows.map((x) => toDto(x, userId));
}

