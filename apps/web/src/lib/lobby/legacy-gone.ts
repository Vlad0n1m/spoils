import { NextResponse } from "next/server";
import type { ApiError } from "./api-types";

/**
 * Routes loot v2 (WP-3) removed that the iDos shell built before it still calls (deploy/idos-shell
 * bundles the client; it is rebuilt only with shell build #1): the CR gear trader, the CR market, the
 * iDos crate shop, the SOL starter kit and the on-chain items. Each answers a JSON 410 the old client
 * shows as the error of the click (use-lobby.ts api() reads `message`) instead of a bare 404 page.
 * Remove these routes with shell build #1 (docs/OPERATIONS.md «Лут v2 на Steppe»).
 */
export const LEGACY_GONE = {
  traderBound: "Gear is no longer sold for CR. The trader keeps ammo and meds; gear comes from raids and the Market.",
  crMarket: "The CR market is closed. Raiders trade gear for SPOILS on the Market at spoils.gg.",
  crates: "Crates are no longer sold.",
  starterKit: "The starter kit is no longer sold. Drop in with the basic gear or buy gear on the Market.",
  onchain: "On-chain items are closed. Your gear stays in your stash.",
} as const;

export type LegacyGone = keyof typeof LEGACY_GONE;

/** 410 `gone` with the message of `what` (never cached). */
export function legacyGone(what: LegacyGone): NextResponse {
  return NextResponse.json({ error: "gone", message: LEGACY_GONE[what] } satisfies ApiError, {
    status: 410,
    headers: { "Cache-Control": "no-store" },
  });
}
