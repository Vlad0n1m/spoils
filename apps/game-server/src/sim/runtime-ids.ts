/**
 * Identities of a runtime that outlive its index (hex world, WP-7, HW §7.8): a tile room reuses runtime
 * indexes (Match free-list), so whatever names a runtime after its life ends carries the index's life.
 */
import type { PlayerRuntime } from "./types.js";

/** Dog tag ref of a runtime: its self key, with the index's life after a reuse (an old tag never names the new runtime). */
export function tagRefOf(rt: Pick<PlayerRuntime, "selfKey" | "life">): string {
  return rt.life ? `${rt.selfKey}.${rt.life}` : rt.selfKey;
}

/** Corpse id of a runtime: its roster index, with the index's life after a reuse. */
export function corpseIdOf(rt: Pick<PlayerRuntime, "rosterIndex" | "life">): string {
  return rt.life ? `${rt.rosterIndex}.${rt.life}` : String(rt.rosterIndex);
}
