/**
 * The raid's world feed and tile ticker (docs/HEX_WORLD.md §11, §12.3) — mount point only. WP-9 mounts
 * `<FeedTicker/>` in components/hud.tsx; WP-14 fills this file (lines from the host's feed relay,
 * `tileTickerText` / `feedText` of the rules book) and never touches hud.tsx (HEX_WORLD_PLAN.md §0.3).
 */
export interface FeedTickerProps {
  /** Phone layout (touch controls on screen). */
  touch?: boolean;
}

/** Empty until WP-14. */
export function FeedTicker(_props: FeedTickerProps): null {
  return null;
}
