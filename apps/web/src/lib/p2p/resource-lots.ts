/**
 * Resource lots of the player market (HW §9.8 «Рынок: P2P за SPOILS, лот 5–100 единиц одного def, обычная комиссия»;
 * WP-10). The market (./market.ts) sells uniques only; resources are units of the book (resource_units, HW §9.9), so a
 * resource lot names `units` units of one def of its seller instead of an item:
 *
 * - List: RES_MARKET.LOT_MIN…LOT_MAX in_stash units of one resource at a whole price in CR or in SPOILS (pivot 21.10;
 *   a SPOILS lot needs the seller's linked wallet; both need the market unlock level and fewer than P2P.MAX_ACTIVE open
 *   lots — unique and resource lots together). The
 *   units that would NOT score for the seller go first (bought, gifted, carried for nobody, stored), then the latest
 *   extracts: a seller keeps his own guild's units for the base. They move in_stash → `listed` (listing_id = the lot).
 * - Buy a SPOILS lot: the same rails as a unique (reserve → a SPOILS intent `p2p_res` with ref `<lot>.<reserve_n>`, 95 %
 *   to the seller's wallet, the 5 % fee to the owner); on the verified payment `grantResourceLot` moves the lot's units to
 *   the buyer's stash once, `clean = false` — a bought unit builds a base but never scores (GS P-4 p. 2: «единицы с
 *   рынка»; the handler lives in ./grant.ts, which the ledger's grant table imports without a cycle).
 * - Buy a CR lot (buyCrResourceLot): at once on the CR ledger (./cr.ts), the units move the same way (`clean = false`).
 * - Cancel / expiry (7 days, lazy on browse): the units go back to the seller's stash.
 * No custody, no price band. Inside the iDos client the SPOILS rails refuse (idos_unsupported), as for a unique.
 */
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { RES_MARKET, RESOURCE_KEYS, resDefId, resourceOfDef, type MarketCurrency, type ResourceKey } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { isUuid } from "../inventory/transition";
import { PARAM, pausedParam } from "../economy/params";
import { INTENT_TTL_MS, cancelIntent, createIntent, getIntent, type CreateDeps, type IntentDto } from "../spoils-pay/ledger";
import { isWholeSpoils, p2pSplits } from "../spoils-pay/rules";
import { P2P } from "./market";
import { P2P_RES_REASON, p2pRefId } from "./grant";
import { journalUnits, unitKeys } from "../world/resource-journal";
import { isCrPrice, settleCrLot } from "./cr";

export { P2P_RES_REASON } from "./grant";

class Abort<C extends string> extends Error {
  constructor(readonly code: C) {
    super(code);
  }
}

/** SQL: resource lot `l` is held by a live reservation at `now` (as market.ts liveSql). */
function liveSql(now: Date): SQL {
  return sql`(l.reserved_by is not null and (l.reserved_until > ${now} or exists (
    select 1 from spoils_intents si where si.id = l.intent_id
      and (si.status = 'paid' or (si.status = 'pending' and si.last_signature is not null)))))`;
}

/** Units of a lot are a whole number in RES_MARKET.LOT_MIN…LOT_MAX. */
export function lotUnitsOk(units: number): boolean {
  return Number.isInteger(units) && units >= RES_MARKET.LOT_MIN && units <= RES_MARKET.LOT_MAX;
}

// ------------------------------------------------------------------------------------- list / cancel

export type ResLotListErr =
  | "bad_price"
  | "bad_units"
  | "bad_resource"
  | "no_user"
  | "no_wallet"
  | "level_locked"
  | "too_many_listings"
  | "not_enough"
  | "market_paused";

export type ResLotListResult = { ok: true; listingId: string; expiresAt: number; units: number; bp: number } | { ok: false; code: ResLotListErr };

export async function createResourceLot(
  db: Db,
  sellerId: string,
  body: { resource: string; units: number; price: number; currency?: MarketCurrency },
  opts: { sellUnlockLevel: number; now?: Date },
): Promise<ResLotListResult> {
  const now = opts.now ?? new Date();
  const currency: MarketCurrency = body.currency ?? "spoils";
  if (currency === "cr" ? !isCrPrice(body.price) : !isWholeSpoils(body.price)) return { ok: false, code: "bad_price" };
  if (!lotUnitsOk(body.units)) return { ok: false, code: "bad_units" };
  if (!(RESOURCE_KEYS as readonly string[]).includes(body.resource)) return { ok: false, code: "bad_resource" };
  if (!isUuid(sellerId)) return { ok: false, code: "no_user" };
  if (await pausedParam(db, PARAM.MARKET_PAUSED)) return { ok: false, code: "market_paused" };
  const def = resDefId(body.resource as ResourceKey);
  try {
    return await db.transaction(async (tx) => {
      const u = await tx.execute<{ level: number; wallet_pubkey: string | null }>(sql`select level, wallet_pubkey from users where id = ${sellerId} for update`);
      const user = u.rows[0];
      if (!user) throw new Abort<ResLotListErr>("no_user");
      if (currency === "spoils" && !user.wallet_pubkey) throw new Abort<ResLotListErr>("no_wallet");
      if (Number(user.level) < opts.sellUnlockLevel) throw new Abort<ResLotListErr>("level_locked");
      const open = await tx.execute<{ n: number }>(sql`
        select (select count(*) from spoils_listings where seller_id = ${sellerId} and status = 'active')
          + (select count(*) from resource_listings where seller_id = ${sellerId} and status = 'active') as n`);
      if (Number(open.rows[0]?.n ?? 0) >= P2P.MAX_ACTIVE) throw new Abort<ResLotListErr>("too_many_listings");
      // The units that would not score for the seller first, then the latest extracts (FOR UPDATE: a donation or
      // another lot of the same units waits, then finds them gone).
      const pick = await tx.execute<{ event_id: string; seq: number; w: number }>(sql`
        select event_id::text as event_id, seq, w from resource_units
        where owner = ${sellerId}::uuid and def = ${def} and state = 'in_stash'
        order by (extracted_by = owner and mint_guild is not null and mint_guild = extracted_guild_id and acq <@ '{mint,pass}'::text[] and clean) asc,
          extracted_at desc nulls last, event_id, seq
        limit ${body.units} for update`);
      if (pick.rows.length < body.units) throw new Abort<ResLotListErr>("not_enough");
      const listingId = randomUUID();
      const expires = new Date(now.getTime() + P2P.TTL_MS);
      const bp = pick.rows.reduce((s, r) => s + Number(r.w), 0);
      await tx.execute(sql`
        insert into resource_listings (id, seller_id, def, units, bp, price_spoils, currency, status, created_at, expires_at)
        values (${listingId}::uuid, ${sellerId}::uuid, ${def}, ${body.units}, ${bp}, ${body.price}, ${currency}, 'active', ${now}, ${expires})`);
      for (const ev of [...new Set(pick.rows.map((r) => r.event_id))]) {
        const seqs = pick.rows.filter((r) => r.event_id === ev).map((r) => Number(r.seq));
        const up = await tx.execute<{ event_id: string; seq: number }>(sql`
          update resource_units set state = 'listed', listing_id = ${listingId}::uuid, updated_at = ${now}
          where event_id = ${ev}::uuid and seq = any(${`{${seqs.join(",")}}`}::int[]) and state = 'in_stash' and owner = ${sellerId}::uuid
          returning event_id::text as event_id, seq`);
        await journalUnits(tx, unitKeys(up.rows), { reason: "list", from: "in_stash", to: "listed", userId: sellerId, ref: listingId }, now);
      }
      return { ok: true, listingId, expiresAt: expires.getTime(), units: body.units, bp } as const;
    });
  } catch (e) {
    if (e instanceof Abort) return { ok: false, code: e.code as ResLotListErr };
    throw e;
  }
}

type LotRow = {
  id: string;
  seller_id: string;
  def: string;
  units: number;
  status: string;
  price_spoils: string;
  currency: MarketCurrency;
  expires_at: Date;
  reserve_n: number;
  reserved_by: string | null;
  intent_id: string | null;
  live: boolean;
};

async function lockLot(tx: Tx, id: string, now: Date): Promise<LotRow | null> {
  const r = await tx.execute<LotRow>(sql`
    select l.id::text as id, l.seller_id::text as seller_id, l.def, l.units, l.status, l.price_spoils, l.currency, l.expires_at, l.reserve_n,
      l.reserved_by::text as reserved_by, l.intent_id::text as intent_id, ${liveSql(now)} as live
    from resource_listings l where l.id = ${id}::uuid for update`);
  return r.rows[0] ?? null;
}

/** The lot closes (cancelled / expired): its units go back to the seller's stash. */
async function closeLot(tx: Tx, l: Pick<LotRow, "id" | "seller_id" | "intent_id">, status: "cancelled" | "expired", now: Date): Promise<void> {
  await tx.execute(sql`update resource_listings set status = ${status}, closed_at = ${now} where id = ${l.id}::uuid`);
  if (l.intent_id) await tx.execute(sql`update spoils_intents set status = 'cancelled', updated_at = ${now} where id = ${l.intent_id}::uuid and status = 'pending' and last_signature is null`);
  const up = await tx.execute<{ event_id: string; seq: number }>(sql`
    update resource_units set state = 'in_stash', listing_id = null, updated_at = ${now}
    where listing_id = ${l.id}::uuid and state = 'listed' and owner = ${l.seller_id}::uuid
    returning event_id::text as event_id, seq`);
  await journalUnits(tx, unitKeys(up.rows), { reason: "delist", from: "listed", to: "in_stash", userId: l.seller_id, ref: l.id }, now);
}

export type ResLotCancelErr = "not_found" | "not_yours" | "gone" | "reserved";

/** The seller withdraws an open lot (not while a buyer's payment is in flight). */
export async function cancelResourceLot(db: Db, userId: string, listingId: string, now = new Date()): Promise<{ ok: true } | { ok: false; code: ResLotCancelErr }> {
  if (!isUuid(listingId)) return { ok: false, code: "not_found" };
  return db.transaction(async (tx) => {
    const l = await lockLot(tx, listingId, now);
    if (!l) return { ok: false, code: "not_found" } as const;
    if (l.seller_id !== userId.toLowerCase()) return { ok: false, code: "not_yours" } as const;
    if (l.status !== "active") return { ok: false, code: "gone" } as const;
    if (l.live) return { ok: false, code: "reserved" } as const;
    await closeLot(tx, l, "cancelled", now);
    return { ok: true } as const;
  });
}

/** Lazy expiry (on browse): lots past expires_at without a live reservation go back to their sellers. */
export async function expireResourceLots(db: Db, now = new Date(), limit = 200): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx.execute<LotRow>(sql`
      select l.id::text as id, l.seller_id::text as seller_id, l.intent_id::text as intent_id from resource_listings l
      where l.status = 'active' and l.expires_at <= ${now} and not ${liveSql(now)}
      order by l.expires_at limit ${limit} for update skip locked`);
    for (const l of rows.rows) await closeLot(tx, l, "expired", now);
    return rows.rows.length;
  });
}

// ------------------------------------------------------------------------------------------ buy

export type ResLotBuyErr =
  | "not_found"
  | "gone"
  | "expired"
  | "own_listing"
  | "reserved"
  | "no_wallet"
  | "seller_no_wallet"
  | "same_wallet"
  | "market_paused"
  | "cr_lot"
  | "spoils_lot"
  | "no_credits";

export type ResLotBuyResult = { ok: true; intent: IntentDto; resumed: boolean } | { ok: false; code: ResLotBuyErr };

/** Reserves a resource lot for `buyerId` and returns the payment intent (as reserveP2pListing). */
export async function reserveResourceLot(db: Db, buyerId: string, listingId: string, deps: CreateDeps = {}): Promise<ResLotBuyResult> {
  const now = deps.now?.() ?? new Date();
  if (!isUuid(listingId)) return { ok: false, code: "not_found" };
  if (await pausedParam(db, PARAM.MARKET_PAUSED)) return { ok: false, code: "market_paused" };
  type Plan = { resume: string } | { n: number; seller: string; price: number; stale: string | null };
  let plan: Plan;
  try {
    plan = await db.transaction(async (tx): Promise<Plan> => {
      const l = await lockLot(tx, listingId, now);
      if (!l) throw new Abort<ResLotBuyErr>("not_found");
      if (l.status !== "active") throw new Abort<ResLotBuyErr>("gone");
      if (l.seller_id === buyerId.toLowerCase()) throw new Abort<ResLotBuyErr>("own_listing");
      if (l.currency === "cr") throw new Abort<ResLotBuyErr>("cr_lot");
      const w = await tx.execute<{ id: string; wallet_pubkey: string | null }>(sql`select id::text as id, wallet_pubkey from users where id in (${buyerId}::uuid, ${l.seller_id}::uuid)`);
      const buyerWallet = w.rows.find((x) => x.id === buyerId.toLowerCase())?.wallet_pubkey ?? null;
      const sellerWallet = w.rows.find((x) => x.id === l.seller_id)?.wallet_pubkey ?? null;
      if (l.live && l.reserved_by !== buyerId.toLowerCase()) throw new Abort<ResLotBuyErr>("reserved");
      if (l.live && l.intent_id) {
        const it = await tx.execute<{ status: string; expires_at: Date; last_signature: string | null }>(sql`select status, expires_at, last_signature from spoils_intents where id = ${l.intent_id}::uuid`);
        const i = it.rows[0];
        if (i && (i.status === "paid" || i.status === "granted" || i.last_signature || (i.status === "pending" && new Date(i.expires_at).getTime() > now.getTime()))) {
          return { resume: l.intent_id };
        }
      }
      if (new Date(l.expires_at).getTime() <= now.getTime()) throw new Abort<ResLotBuyErr>("expired");
      if (!buyerWallet) throw new Abort<ResLotBuyErr>("no_wallet");
      if (!sellerWallet) throw new Abort<ResLotBuyErr>("seller_no_wallet");
      if (buyerWallet === sellerWallet) throw new Abort<ResLotBuyErr>("same_wallet");
      const n = Number(l.reserve_n) + 1;
      await tx.execute(sql`
        update resource_listings set reserve_n = ${n}, reserved_by = ${buyerId}::uuid, intent_id = null,
          reserved_until = ${new Date(now.getTime() + INTENT_TTL_MS + P2P.GRACE_MS)}
        where id = ${l.id}::uuid`);
      return { n, seller: sellerWallet, price: Number(l.price_spoils), stale: l.intent_id };
    });
  } catch (e) {
    if (e instanceof Abort) return { ok: false, code: e.code as ResLotBuyErr };
    throw e;
  }
  if ("resume" in plan) {
    const intent = await getIntent(db, buyerId, plan.resume);
    if (intent) return { ok: true, intent, resumed: true };
    return { ok: false, code: "reserved" };
  }
  if (plan.stale) await db.execute(sql`update spoils_intents set status = 'cancelled', updated_at = ${now} where id = ${plan.stale}::uuid and status = 'pending' and last_signature is null`);
  try {
    const intent = await createIntent(
      db,
      { userId: buyerId, reason: P2P_RES_REASON, refId: p2pRefId(listingId, plan.n), spoils: plan.price, splits: p2pSplits(plan.seller) },
      deps,
    );
    await db.execute(sql`update resource_listings set intent_id = ${intent.id}::uuid where id = ${listingId}::uuid and reserve_n = ${plan.n} and reserved_by = ${buyerId}::uuid`);
    return { ok: true, intent, resumed: false };
  } catch (e) {
    await db.execute(sql`update resource_listings set reserved_by = null, reserved_until = null where id = ${listingId}::uuid and reserve_n = ${plan.n} and intent_id is null`);
    throw e;
  }
}

export type ResLotCrBuyResult = { ok: true; listingId: string; units: number; price: number; credits: number } | { ok: false; code: ResLotBuyErr };

/**
 * Buys a CR resource lot at once (module doc, ./cr.ts): the CR moves, the lot's units go to the buyer's stash with
 * clean = false (bought units never score, GS P-4 p. 2) and the lot is sold — one transaction under the lot's lock.
 */
export async function buyCrResourceLot(db: Db, buyerId: string, listingId: string, now = new Date()): Promise<ResLotCrBuyResult> {
  if (!isUuid(listingId) || !isUuid(buyerId)) return { ok: false, code: "not_found" };
  if (await pausedParam(db, PARAM.MARKET_PAUSED)) return { ok: false, code: "market_paused" };
  const buyer = buyerId.toLowerCase();
  try {
    return await db.transaction(async (tx) => {
      const l = await lockLot(tx, listingId, now);
      if (!l) throw new Abort<ResLotBuyErr>("not_found");
      if (l.status !== "active") throw new Abort<ResLotBuyErr>("gone");
      if (l.currency !== "cr") throw new Abort<ResLotBuyErr>("spoils_lot");
      if (l.seller_id === buyer) throw new Abort<ResLotBuyErr>("own_listing");
      if (new Date(l.expires_at).getTime() <= now.getTime()) throw new Abort<ResLotBuyErr>("expired");
      const price = Number(l.price_spoils);
      const paid = await settleCrLot(tx, { buyerId: buyer, sellerId: l.seller_id, price, lotId: l.id });
      if (!paid.ok) throw new Abort<ResLotBuyErr>("no_credits");
      const up = await tx.execute<{ event_id: string; seq: number }>(sql`
        update resource_units set state = 'in_stash', owner = ${buyer}::uuid, listing_id = null, clean = false, updated_at = ${now}
        where listing_id = ${l.id}::uuid and state = 'listed' and owner = ${l.seller_id}::uuid
        returning event_id::text as event_id, seq`);
      if (up.rows.length !== Number(l.units)) throw new Error(`p2p_res cr: ${up.rows.length} of ${l.units} units still listed`);
      await journalUnits(tx, unitKeys(up.rows), { reason: "buy", from: "listed", to: "in_stash", userId: buyer, ref: l.id }, now);
      await tx.execute(sql`update resource_listings set status = 'sold', buyer_id = ${buyer}::uuid, closed_at = ${now} where id = ${l.id}::uuid`);
      return { ok: true, listingId: l.id, units: Number(l.units), price, credits: paid.buyerCredits } as const;
    });
  } catch (e) {
    if (e instanceof Abort) return { ok: false, code: e.code as ResLotBuyErr };
    throw e;
  }
}

/** The buyer abandons the payment before signing: the intent is cancelled and the lot freed. */
export async function releaseResourceLot(db: Db, buyerId: string, listingId: string): Promise<boolean> {
  if (!isUuid(listingId)) return false;
  const r = await db.execute<{ intent_id: string | null }>(sql`
    select intent_id::text as intent_id from resource_listings where id = ${listingId}::uuid and reserved_by = ${buyerId}::uuid and status = 'active'`);
  const intentId = r.rows[0]?.intent_id;
  if (!intentId || !(await cancelIntent(db, buyerId, intentId))) return false;
  await db.execute(sql`update resource_listings set reserved_by = null, reserved_until = null where id = ${listingId}::uuid and intent_id = ${intentId}::uuid`);
  return true;
}

// ------------------------------------------------------------------------------------------ reads

export interface ResourceLotDto {
  id: string;
  /** The resource key ("oil") and its def ("res_oil"). */
  resource: ResourceKey;
  def: string;
  units: number;
  bp: number;
  seller: string;
  mine: boolean;
  /** Whole units of `currency` for the whole lot. */
  price: number;
  currency: MarketCurrency;
  status: "active" | "sold" | "cancelled" | "expired";
  reserved: boolean;
  reservedByMe: boolean;
  createdAt: number;
  expiresAt: number;
  closedAt: number | null;
}

type ReadRow = {
  id: string;
  seller_id: string;
  seller_nick: string | null;
  def: string;
  units: number;
  bp: number;
  price_spoils: string;
  currency: MarketCurrency;
  status: ResourceLotDto["status"];
  reserved_by: string | null;
  live: boolean;
  created_at: Date;
  expires_at: Date;
  closed_at: Date | null;
};

function toDto(r: ReadRow, viewerId: string | null): ResourceLotDto | null {
  const resource = resourceOfDef(r.def);
  if (!resource) return null;
  const live = Boolean(r.live) && r.status === "active";
  const viewer = viewerId?.toLowerCase() ?? null;
  return {
    id: r.id,
    resource,
    def: r.def,
    units: Number(r.units),
    bp: Number(r.bp),
    seller: r.seller_nick ?? "?",
    mine: viewer !== null && r.seller_id === viewer,
    price: Number(r.price_spoils),
    currency: r.currency === "cr" ? "cr" : "spoils",
    status: r.status,
    reserved: live && r.reserved_by !== viewer,
    reservedByMe: live && viewer !== null && r.reserved_by === viewer,
    createdAt: new Date(r.created_at).getTime(),
    expiresAt: new Date(r.expires_at).getTime(),
    closedAt: r.closed_at ? new Date(r.closed_at).getTime() : null,
  };
}

const COLS = (now: Date) => sql`l.id::text as id, l.seller_id::text as seller_id, u.nickname as seller_nick, l.def, l.units, l.bp, l.price_spoils, l.currency,
  l.status, l.reserved_by::text as reserved_by, ${liveSql(now)} as live, l.created_at, l.expires_at, l.closed_at`;

/** Open resource lots: the CR lots first, then the SPOILS lots, each cheapest per BP first (`resource` narrows to one def). */
export async function browseResourceLots(db: Db, q: { viewerId: string | null; resource?: ResourceKey | null; limit?: number; now?: Date }): Promise<ResourceLotDto[]> {
  const now = q.now ?? new Date();
  const limit = Math.max(1, Math.min(200, q.limit ?? 100));
  const def = q.resource ? resDefId(q.resource) : null;
  const r = await db.execute<ReadRow>(sql`
    select ${COLS(now)} from resource_listings l left join users u on u.id = l.seller_id
    where l.status = 'active' and l.expires_at > ${now} ${def ? sql`and l.def = ${def}` : sql``}
    order by (l.currency = 'cr') desc, l.price_spoils::numeric / greatest(l.bp, 1), l.created_at limit ${limit}`);
  return r.rows.map((x) => toDto(x, q.viewerId)).filter((x): x is ResourceLotDto => x !== null);
}

/** The seller's resource lots: open first, then the latest closed. */
export async function myResourceLots(db: Db, userId: string, limit = 50, now = new Date()): Promise<ResourceLotDto[]> {
  const r = await db.execute<ReadRow>(sql`
    select ${COLS(now)} from resource_listings l left join users u on u.id = l.seller_id
    where l.seller_id = ${userId}::uuid
    order by (l.status = 'active') desc, coalesce(l.closed_at, l.created_at) desc limit ${Math.max(1, Math.min(200, limit))}`);
  return r.rows.map((x) => toDto(x, userId)).filter((x): x is ResourceLotDto => x !== null);
}
