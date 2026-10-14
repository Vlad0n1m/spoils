/**
 * Money display of the custodial market wallet (`users.balance_cents` minor units; deposits and
 * withdrawals). Loot v2 (WP-3) removed the CR lots and their fees, bands and price parsing: the player
 * market trades in whole SPOILS (lib/p2p; formatSpoils in lib/idos/shop-rules.ts). Client-safe: only
 * NEXT_PUBLIC_* is read here.
 */
export const MARKET_CURRENCY = {
  /** Placeholder label until the settlement currency is decided. */
  code: (process.env.NEXT_PUBLIC_MARKET_CURRENCY || "SOL").slice(0, 8),
  /** Minor units per whole unit: balance_cents is a hundredths ledger. */
  decimals: 2,
} as const;

const MINOR_PER_UNIT = 10n ** BigInt(MARKET_CURRENCY.decimals);

/** "1250" minor → "12.50". Accepts bigint, decimal string or a safe number. */
export function minorToText(minor: bigint | string | number): string {
  let v: bigint;
  try {
    v = BigInt(minor);
  } catch {
    return "0." + "0".repeat(MARKET_CURRENCY.decimals);
  }
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = (abs / MINOR_PER_UNIT).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  const frac = (abs % MINOR_PER_UNIT).toString().padStart(MARKET_CURRENCY.decimals, "0");
  return `${neg ? "−" : ""}${whole}.${frac}`;
}

/** "12.50 SOL". */
export function formatMinor(minor: bigint | string | number): string {
  return `${minorToText(minor)} ${MARKET_CURRENCY.code}`;
}
