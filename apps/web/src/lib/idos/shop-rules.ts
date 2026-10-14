/**
 * SPOILS payments from the custodial iDos balance (docs/IDOS_EDITION.md §3.5) and the SPOILS number
 * formats: every pure rule in one place. Loot v2 (WP-3) removed the crate shop that lived here (crates
 * from the lost pool, the starter kit, the CR pack, the donation titles); what stays is the payment
 * plumbing the SPOILS store, the season pass and the guild use inside the iDos client.
 *
 * Why this shape. The SPOILS token lives in the player's custodial iDos balance (crypto currency
 * "Main" of the Title, docs/idos-token-research.md §2–3). iDos has no server API to debit it, but its
 * store can: our Title store has two fixed-price offers, `pay_1k` and `pay_100k`, costing exactly
 * 1 000 and 100 000 SPOILS and granting a record-only virtual currency. Our server buys `a × pay_100k +
 * b × pay_1k` with the player's own ticket, checks what iDos says it debited, and only then delivers
 * in our database. So every price is a whole multiple of 1 000 SPOILS, and at most 100 of each offer
 * per purchase (the store's Count limit). Each quote converts cents to SPOILS at the live price
 * (lib/idos/token-price.ts) and rounds UP to the next 1 000, so rounding never undercharges.
 */

/** The fixed payment offers of the Title store (storefront "spoils", section "pay", Fixed slots). */
export const IDOS_STORE = {
  storeId: "spoils",
  sectionId: "pay",
  /** The PriceOptions key of both offers (the SPOILS price). */
  optionId: "spoils",
  /** Offer (and slot) ids with their exact SPOILS price, biggest first: the order we pay them in. */
  offers: [
    { id: "pay_100k", spoils: 100_000 },
    { id: "pay_1k", spoils: 1_000 },
  ],
  /** iDos Store/Purchase accepts Count 1..100. */
  maxCount: 100,
  /** The Title's crypto currency id of the SPOILS token. */
  currencyId: "Main",
} as const;

/** The smallest payable step: every SPOILS price is a multiple of the smallest offer. */
export const SPOILS_STEP = IDOS_STORE.offers[IDOS_STORE.offers.length - 1]!.spoils;
/** The largest payable amount: 100 × 100 000 + 99 × 1 000 (a 100th 1k payment would be a 100k one). */
export const SPOILS_MAX_PAYABLE = IDOS_STORE.maxCount * 100_000 + (100_000 / SPOILS_STEP - 1) * SPOILS_STEP;

export const IDOS_SHOP = {
  /** Token price: refetched after 60 s; no purchase on a price older than 10 minutes. */
  PRICE_CACHE_MS: 60_000,
  PRICE_MAX_AGE_MS: 10 * 60_000,
  /** Pay calls per player: 10 at once, then one every 6 s (10 a minute). */
  BUY_BURST: 10,
  BUY_REFILL_MS: 6_000,
} as const;

/**
 * Cents → SPOILS at `usdPerSpoils`, rounded UP to a multiple of SPOILS_STEP (1 000) and never below
 * one step. Null when the price is not a positive finite number or the amount cannot be paid with
 * the two offers (above SPOILS_MAX_PAYABLE: the token would have to be worth almost nothing). The
 * tiny epsilon keeps an exact multiple (e.g. 13 000.000000001 from float division) from jumping a
 * whole step.
 */
export function spoilsForCents(cents: number, usdPerSpoils: number): number | null {
  if (!(usdPerSpoils > 0) || !Number.isFinite(usdPerSpoils) || !(cents > 0)) return null;
  const raw = cents / 100 / usdPerSpoils;
  const steps = Math.max(1, Math.ceil(raw / SPOILS_STEP - 1e-9));
  const amount = steps * SPOILS_STEP;
  return Number.isSafeInteger(amount) && amount <= SPOILS_MAX_PAYABLE ? amount : null;
}

/** SPOILS per US cent at `usdPerSpoils` (display only: "1¢ ≈ 2,750 SPOILS"). */
export function spoilsPerCent(usdPerSpoils: number): number {
  return usdPerSpoils > 0 && Number.isFinite(usdPerSpoils) ? 0.01 / usdPerSpoils : 0;
}

export interface PaymentLeg {
  offerId: string;
  /** Store/Purchase Count, 1..100. */
  count: number;
  /** count × the offer's price: what iDos must report as debited. */
  spoils: number;
  /** Suffix of the leg's RelatedEntityID (`${orderId}:${key}`), iDos' idempotency key. */
  key: "100k" | "1k";
}

/**
 * `amount` as `a × pay_100k + b × pay_1k` (biggest first, legs with count 0 left out). Null when the
 * amount is not a positive multiple of 1 000 or needs more than 100 of an offer.
 */
export function decomposeSpoils(amount: number): PaymentLeg[] | null {
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount % SPOILS_STEP !== 0) return null;
  const a = Math.floor(amount / 100_000);
  const b = (amount - a * 100_000) / 1_000;
  if (a > IDOS_STORE.maxCount || b > IDOS_STORE.maxCount) return null;
  const legs: PaymentLeg[] = [];
  if (a > 0) legs.push({ offerId: "pay_100k", count: a, spoils: a * 100_000, key: "100k" });
  if (b > 0) legs.push({ offerId: "pay_1k", count: b, spoils: b * 1_000, key: "1k" });
  return legs;
}

/** "$0.05". */
export function formatUsdCents(cents: number): string {
  return `$${(Math.max(0, Math.round(cents)) / 100).toFixed(2)}`;
}

/** "13,000". */
export function formatSpoils(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

/**
 * The top-bar pill value: whole SPOILS grouped with spaces like CR below 100 000 ("12 345"), then compact
 * ("123K", "1.2M", "12M", "1.5B"); rounded down so the pill never shows more than the player has.
 */
export function formatSpoilsCompact(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  const whole = Math.floor(n);
  if (whole < 100_000) return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  const units: Array<[number, string]> = [
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "K"],
  ];
  for (const [size, suffix] of units) {
    if (whole < size) continue;
    const v = whole / size;
    const shown = v < 10 ? Math.floor(v * 10) / 10 : Math.floor(v);
    return `${shown}${suffix}`;
  }
  return String(whole);
}

/** Where to get SPOILS (Jupiter, SOL → SPOILS) and where the client says to deposit them. */
export const SPOILS_SWAP_URL = "https://jup.ag/swap/SOL-2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos";
