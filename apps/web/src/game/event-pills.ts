/**
 * Resource event pills of the raid HUD (docs/HEX_WORLD.md §9.5) — mount point only. WP-9 mounts
 * `<EventPills/>` in components/hud.tsx; WP-10 fills this file (announce `eventPillLabel`, pump
 * `pumpLabel`, load `loadLabel`, quota `quotaReachedLabel`) and never touches hud.tsx (HEX_WORLD_PLAN.md §0.3).
 */
export interface EventPillsProps {
  /** Phone layout (touch controls on screen). */
  touch?: boolean;
}

/** Empty until WP-10. */
export function EventPills(_props: EventPillsProps): null {
  return null;
}
