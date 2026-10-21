/**
 * SPOILS store (Shop · Store; docs/SPOILS_ECONOMY_V2.md «Сделано: магазин»). The catalog and its USD
 * prices live in @extract/shared store.ts; this module quotes it in SPOILS at the live rate and starts
 * a purchase as a payment intent of the SPOILS rails (reason "store", ref `<product>.<request id>`,
 * default splits: all to the owner wallet since 21.10). The client then pays the intent (wallet, or the iDos
 * balance inside the iDos client) and the grant (./grant.ts) delivers once. No daily limits (Vlad).
 */
import { sql } from "drizzle-orm";
import { SHOP_GUARD, STORE, STORE_PRODUCTS, kitPartsUsdCents, storeProduct, type StoreProduct } from "@extract/shared";
import type { Db } from "../inventory/db";
import { isUuid } from "../inventory/transition";
import { createIntent, type CreateDeps, type IntentDto } from "../spoils-pay/ledger";
import { usdCentsToSpoils } from "../spoils-pay/rules";
import { guardedQuote, type PriceSample } from "../spoils-pay/price-guard";
import type { TokenPrice } from "../idos/token-price";
import { STORE_REASON, storeRefId } from "./grant";

export interface StoreQuote {
  id: string;
  section: StoreProduct["section"];
  cat: StoreProduct["cat"];
  name: string;
  blurb: string;
  icon: string;
  tier: number | null;
  usdCents: number;
  /** A starter pack: what its gear costs bought one by one (US cents), for "$1.75 separately"; null otherwise. */
  partsUsdCents: number | null;
  /** Whole SPOILS at the live rate (rounded up to 1 000 like the payment); null without a price. */
  spoils: number | null;
  onSale: boolean;
  /** Uniques it delivers (def + rarity) and stacks, for the card. */
  items: Array<{ def: string; rarity: number }>;
  stacks: Array<{ def: string; qty: number }>;
  cosmetic: string | null;
  /** A cosmetic the player already owns. */
  owned: boolean;
}

export interface StoreQuotes {
  products: StoreQuote[];
  /** Raids a bought unique must be extracted in before it can be listed. */
  lockRaids: number;
  priceAt: number | null;
  /**
   * The intent price guard pauses new purchases now (HW §10.14: the spot jumped, or too few price samples):
   * every `spoils` is null and Buy shows `pausedLabel` until it clears.
   */
  priceMoving: boolean;
  pausedLabel: string;
}

async function ownedCosmetics(db: Db, userId: string | null): Promise<Set<string>> {
  if (!userId) return new Set();
  const r = await db.execute<{ reward_id: string }>(sql`select reward_id from pass_unlocks where user_id = ${userId}`);
  return new Set(r.rows.map((x) => x.reward_id));
}

/** Pure: the catalog priced at `usdPerSpoils` (null = no price) for a player owning `owned`. */
export function quoteStoreProducts(usdPerSpoils: number | null, owned: ReadonlySet<string> = new Set()): StoreQuote[] {
  return STORE_PRODUCTS.map((p) => ({
    id: p.id,
    section: p.section,
    cat: p.cat,
    name: p.name,
    blurb: p.blurb,
    icon: p.icon,
    tier: p.tier ?? null,
    usdCents: p.usdCents,
    partsUsdCents: kitPartsUsdCents(p),
    spoils: usdPerSpoils === null ? null : usdCentsToSpoils(p.usdCents, usdPerSpoils),
    onSale: p.onSale,
    items: (p.items ?? []).map((i) => ({ def: i.def, rarity: i.rarity })),
    stacks: (p.stacks ?? []).map((s) => ({ ...s })),
    cosmetic: p.cosmetic ?? null,
    owned: Boolean(p.cosmetic && owned.has(p.cosmetic)),
  }));
}

/**
 * GET /api/store: priced at the guarded rate an intent converts at (price-guard.ts guardedQuote: min(spot, TWAP 30 min,
 * TWAP 6 h)), so the SPOILS a card shows are the SPOILS the purchase asks; while the guard pauses intents, no price
 * and `priceMoving`. `now` and `samples` for tests (default: now, spoils_price_samples when the guard is on).
 */
export async function quoteStore(
  db: Db,
  userId: string | null,
  price: TokenPrice | null,
  o: { now?: Date; samples?: (() => Promise<readonly PriceSample[]>) | null } = {},
): Promise<StoreQuotes> {
  const q = await guardedQuote(db, price, o.now ?? new Date(), o.samples);
  return {
    products: quoteStoreProducts(q.usd, await ownedCosmetics(db, userId)),
    lockRaids: STORE.LOCK_RAIDS,
    priceAt: q.usd === null ? null : (price?.at ?? null),
    priceMoving: q.moving,
    pausedLabel: SHOP_GUARD.INTENT_PAUSED_LABEL,
  };
}

export type StoreBuyErr = "bad_product" | "not_on_sale" | "owned" | "bad_request";

export type StoreBuyResult = { ok: true; intent: IntentDto } | { ok: false; code: StoreBuyErr };

/**
 * Starts (or resumes: same request id → the same intent) a store purchase: a payment intent for the
 * product's USD price. Nothing is delivered here; the grant does it once the intent is paid.
 */
export async function startStorePurchase(db: Db, userId: string, productId: string, requestId: string, deps: CreateDeps = {}): Promise<StoreBuyResult> {
  const p = storeProduct(productId);
  if (!p) return { ok: false, code: "bad_product" };
  if (!p.onSale) return { ok: false, code: "not_on_sale" };
  if (!isUuid(requestId)) return { ok: false, code: "bad_request" };
  if (p.cosmetic && (await ownedCosmetics(db, userId)).has(p.cosmetic)) return { ok: false, code: "owned" };
  const intent = await createIntent(db, { userId, reason: STORE_REASON, refId: storeRefId(p.id, requestId), usdCents: p.usdCents }, deps);
  return { ok: true, intent };
}
