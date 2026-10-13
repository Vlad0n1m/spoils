/**
 * The one switch between the SPOILS economy v2 menu and the old one (docs/SPOILS_ECONOMY_V2.md).
 *
 * false (v2, live): Shop · Store (lib/store, paid in SPOILS), Shop · Market = the player market in
 * SPOILS (lib/p2p), Shop · SPOILS = Buy SPOILS (outside iDos) or the iDos wallet link (inside iDos).
 * true (legacy): Shop · Market = the CR lots (lib/market), Shop · SPOILS inside iDos = the old iDos
 * shop with lost-pool crates, the kit and the CR pack (lib/idos/shop.ts), and the On-chain link
 * (SOL kit, SOL escrow market: lib/onchain, /onchain) in the top bar.
 *
 * The legacy code (CR market, SOL escrow, the paid kit, the lost pool, the crates) is only hidden, not
 * removed: a later task deletes it. Flip this to compare or to roll back the menu.
 */
export const LEGACY_ECONOMY_UI = false;
