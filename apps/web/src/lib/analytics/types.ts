/**
 * Player analytics vocabulary (migration 027), client-safe. First-party only (Vlad 13.10): no IPs, no
 * emails, no third-party scripts; the anonymous `sv` cookie lives on the landing and play pages.
 */

/** Platform of a request (lib/analytics/platform.ts detectPlatform). */
export const PLATFORMS = ["web", "idos", "apk", "seeker"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const isPlatform = (s: unknown): s is Platform => typeof s === "string" && (PLATFORMS as readonly string[]).includes(s);

/**
 * Funnel steps in order. landing_view / play_click belong to the anonymous visitor (POST /api/visit);
 * session … registered to an actor (lib/analytics/track.ts); returned_d1 (active on the UTC day after
 * the first one) is derived from activity_days per person, never stored.
 */
export const FUNNEL_STEPS = [
  "landing_view",
  "play_click",
  "session",
  "map_join",
  "first_raid_end",
  "first_extract",
  "second_raid",
  "registered",
  "returned_d1",
] as const;
export type FunnelStep = (typeof FUNNEL_STEPS)[number];
/** The steps a funnel_events row may hold (the table's check constraint). */
export type StoredFunnelStep = Exclude<FunnelStep, "returned_d1">;

/** The steps the beacon may send (the visitor's own). */
export const VISIT_STEPS = ["landing_view", "play_click"] as const;
export type VisitStep = (typeof VISIT_STEPS)[number];

/** First-party cookies: the anonymous visitor id (set by the server) and the platform hint (set by the page). */
export const VISITOR_COOKIE = "sv";
export const PLATFORM_COOKIE = "sp_pf";
