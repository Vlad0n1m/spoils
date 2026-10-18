import type { DetectorContext } from "./types";
import type { HolderRound, SidePairSummary, SparringSummary, TrophyRow } from "./events";
import { lateSpikeLoader } from "./loaders/late-spike";
import { transitLoader } from "./loaders/transit";
import { coexistLoader } from "./loaders/coexist";
import { afkHoldLoader } from "./loaders/afk-hold";
import { feederLoader } from "./loaders/feeder";
import { uncontestedShareLoader } from "./loaders/uncontested-share";
import { groundPickupLoader } from "./loaders/ground-pickup";
import { sparringLoader } from "./loaders/sparring";

/**
 * Registry of the loaders of the event detectors (GS §8.3; docs/HEX_WORLD_PLAN.md §0.3 «Реестры»): A-3,
 * A-4, A-5, A-6, A-8, A-12, A-13 `transit_conservation` and A-15 are pure rules in events.ts; their data
 * comes with the package named in EVENT_RULE_DATA. That package writes the loader in a file of its own
 * (`detectors/loaders/<rule>.ts`: rows of its tables → the rule's input below) and registers it here with
 * ONE line. Until then the cron summary shows the rule as `waiting` (table missing) or `loader_missing`
 * (table there, no loader — an alert).
 */

/** What each rule's loader returns: the input of its pure rule (events.ts). */
export interface EventLoaders {
  /** A-3 SOFT_ALLIANCE — two sides of each event of the window (WP-10's EventLedger summary). */
  coexist: (ctx: DetectorContext) => Promise<SidePairSummary[]>;
  /** A-4 AFK_HOLD — one row per pump round and holder. */
  afk_hold: (ctx: DetectorContext) => Promise<HolderRound[]>;
  /** A-5 FEEDER — trophies (P-5) of the last week with the victim's damage to the killer's side. */
  feeder: (ctx: DetectorContext) => Promise<TrophyRow[]>;
  /** A-6 — per guild and closed week: points, and the points of them from uncontested events (×0.5 rows). */
  uncontested_share: (ctx: DetectorContext) => Promise<Array<{ guildId: string; week: string; points: number; uncontested: number }>>;
  /** A-8 — per player: resource units carried out and those first picked up from the ground. */
  ground_pickup: (ctx: DetectorContext) => Promise<Array<{ userId: string; units: number; ground: number }>>;
  /** A-12 — the season's donations in BP (the rule looks at the last A12.LAST_HOURS before the end). */
  late_spike: (ctx: DetectorContext) => Promise<Array<{ guildId: string; userId: string; bp: number; at: number }>>;
  /** A-13 — hops whose items do not add up (WP-8's nightly transit_conservation check). */
  transit_conservation: (ctx: DetectorContext) => Promise<Array<{ hopId: string; userId: string; missing: number; extra: number }>>;
  /** A-15 SPARRING — qualified side pairs of each finished (`DONE`) event of A15.WINDOW_DAYS. */
  sparring: (ctx: DetectorContext) => Promise<SparringSummary[]>;
}
export type EventRule = keyof EventLoaders;

/** Where each rule's data lives and which package registers its loader (plan §1 of that package). */
export const EVENT_RULE_DATA: Readonly<Record<EventRule, { table: string; owner: string }>> = {
  coexist: { table: "world_events", owner: "WP-10" },
  afk_hold: { table: "world_events", owner: "WP-10" },
  feeder: { table: "world_events", owner: "WP-10" },
  uncontested_share: { table: "world_events", owner: "WP-10" },
  ground_pickup: { table: "resource_units", owner: "WP-10" },
  late_spike: { table: "guild_donations", owner: "WP-12 (table, loader) / WP-10 (rows)" },
  transit_conservation: { table: "raid_hops", owner: "WP-8" },
  sparring: { table: "world_events", owner: "WP-10" },
};

/** The registered loaders — one line per rule, added by its owner (EVENT_RULE_DATA). */
export const EVENT_LOADERS: Partial<EventLoaders> = {
  late_spike: lateSpikeLoader, // WP-12: guild_donations (migration 038)
  transit_conservation: transitLoader, // WP-8: raid_hops (migration 035)
  coexist: coexistLoader, // WP-10: world_events ledgers (migration 036)
  afk_hold: afkHoldLoader, // WP-10: world_events ledgers (migration 036)
  feeder: feederLoader, // WP-10: resource_units corpse_kill + pvp_kills (migration 036)
  uncontested_share: uncontestedShareLoader, // WP-10: season_points donate rows (migration 036)
  ground_pickup: groundPickupLoader, // WP-10: resource_units (migration 036)
  sparring: sparringLoader, // WP-10: world_events ledgers (migration 036)
};
