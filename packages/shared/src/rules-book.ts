/**
 * The rules book as data: every constant object of the world and season modules in one tree, and its
 * canonical JSON (sorted keys, no functions). sha256 of that JSON is the public fingerprint of Rules
 * v1.0 (scripts/rules-digest.mjs prints it; /season/rules shows the same hash). The hash is computed
 * where node:crypto lives (the script, the web); this module stays browser-safe.
 */
import { CHAT, CHAT_CHANNEL_KINDS } from "./chat.js";
import { WORLD } from "./constants.js";
import { XP } from "./economy.js";
import { GUILD } from "./guild.js";
import { BASE } from "./guild-base.js";
import {
  APPEAL_STATUSES, DETECTORS, FLAG_SIDES, FLAG_STATUSES, GUILD_EVIDENCE, INTEGRITY, LINK_SIGNALS, SANCTION_SCOPE, SEASON_SANCTIONS,
  SESSION_BLOCKING_SANCTIONS,
} from "./integrity-rules.js";
import { HEX_ORIGIN } from "./map/hex/coords.js";
import { HEX_LAYOUT_IDS, HEX_LAYOUTS, SECTORS } from "./map/hex/layout.js";
import { HEX_DEPTH_DIV, HEX_EDGE_FRAMES, HEX_EDGE_LIMIT, HEX_HALF_PLANES, HEX_VERTICES } from "./map/hex/shape.js";
import { NPC, POI_GARRISON } from "./npc.js";
import {
  BOSS_EVENT_KINDS, DONATE_BASE_ONLY_LABEL, DONATE_COUNTS_LABEL, EVENT_OBJECT, KOTH_CTL, LOAD, OIL, RES_ACQ, RES_EVENT_KINDS, RES_EVENT_STATES, RES_EVENTS,
  RES_MARKET, RES_MECH, RES_PLAN, RES_UNIT_STATES, RES_WEV_KEY, RESOURCE_KEYS, RESOURCE_NAME,
} from "./resource-events.js";
import {
  PAYOUT_KINDS, PAYOUT_STATUSES, POINT_SOURCES, PRIZE_BLOCKING_SANCTIONS, REVIEW_CHECKS, SANCTION_KINDS, SEASON_RULES, SEASON_RULES_V,
  TIE_STEP_LABEL, ZERO_REASON_LABEL, ZERO_REASON_RULE, ZERO_REASONS,
} from "./season-rules.js";
import {
  BUDGET, CR_FLOW, INCOME_TARGETS, ITEM_SINKS, LOOT_SOURCES, MINT_TABLES, REGULATOR, RV, SHOP_GUARD, STAKE, STEPPE_BUDGET, TILE_SPOTS,
} from "./tile-loot.js";
import {
  BIOMES, DEEP_TIERS, EDGE_SLOTS, ENTRY, EVAC, GATE, GATE_DENY_FALLBACK, GATE_DENY_LABEL, GATE_FLAG, GATE_FLAG_LABEL, GATE_STATE,
  GATE_STATE_LABEL, GATES_STALE_LABEL, GEN, HOP, HOP_STATES, MAINTENANCE, NEWBIE, NPC_TILE, OPEN_LEVEL, SEAT, SERVER, SITE_KINDS, TILE,
  TILE_TIERS, WIPE_ARROW, WORLD_MAP, WORLD_RULES_V,
} from "./world-rules.js";

/**
 * Rule numbers the specs cite that live in the older shared modules (the engine's WORLD, NPC, XP,
 * GUILD), copied by value under the qualified name the spec writes, so the Rules hash covers them
 * too. rules-book.test.ts checks that every `ROOT.KEY` the specs cite outside the book objects is
 * listed here (or is a protocol / map code, not a rule number).
 */
export const WORLD_EXTERNAL = {
  "WORLD.CYCLE_MS": WORLD.CYCLE_MS,
  "WORLD.EXTRACT_ARM_MS": WORLD.EXTRACT_ARM_MS,
  "NPC.MAX_PER_RAID": NPC.MAX_PER_RAID,
  // Post clearances and squads the hex tile generator keeps from the Steppe (HW §6.2, §6.5).
  "NPC.SPAWN_CLEAR_PX": NPC.SPAWN_CLEAR_PX,
  "NPC.EXTRACT_CLEAR_PX": NPC.EXTRACT_CLEAR_PX,
  "NPC.ROAD_CAMP_ZONE_CLEAR_PX": NPC.ROAD_CAMP_ZONE_CLEAR_PX,
  "NPC.ROAD_CAMP_SEP_PX": NPC.ROAD_CAMP_SEP_PX,
  "NPC.POST_MIN_SEP_PX": NPC.POST_MIN_SEP_PX,
  "POI_GARRISON.SPAWN_CLEAR_PX": POI_GARRISON.SPAWN_CLEAR_PX,
  "POI_GARRISON.SQUAD_MAX": POI_GARRISON.SQUAD_MAX,
} as const;
export const SEASON_EXTERNAL = {
  "XP.MIN_ONMAP_MS": XP.MIN_ONMAP_MS,
  "GUILD.LEAVE_COOLDOWN_MS": GUILD.LEAVE_COOLDOWN_MS,
  "GUILD.MAX_MEMBERS": GUILD.MAX_MEMBERS,
} as const;

/**
 * Every exported constant of the rule modules, under its export name (rules-book.test.ts checks
 * that none is missing): world-rules, resource-events, tile-loot, chat and map/hex (the layout data
 * HEX_LAYOUTS — tier, biome, name and place of every tile — and the hexagon derived from TILE.HEX) in
 * `world`; season-rules, guild-base and integrity-rules in `season`; `EXTERNAL` — the older modules'
 * numbers the specs cite. Version strings are the parts' `version`.
 */
export const RULES_BOOK = {
  world: {
    version: WORLD_RULES_V,
    // world-rules.ts
    TILE_TIERS, DEEP_TIERS, EDGE_SLOTS, TILE, OPEN_LEVEL, SERVER, BIOMES, SITE_KINDS, GEN, NPC_TILE,
    GATE_STATE, GATE_STATE_LABEL, GATE_DENY_LABEL, GATE_DENY_FALLBACK, GATE_FLAG, GATE_FLAG_LABEL, GATE, GATES_STALE_LABEL,
    SEAT, HOP_STATES, HOP, EVAC, NEWBIE, ENTRY, WORLD_MAP, WIPE_ARROW, MAINTENANCE,
    // resource-events.ts
    RES_EVENT_KINDS, RESOURCE_KEYS, RESOURCE_NAME, RES_EVENTS, RES_PLAN, LOAD, RES_MARKET, RES_ACQ, RES_UNIT_STATES, RES_EVENT_STATES,
    KOTH_CTL, OIL, RES_MECH,
    // resource-events.ts, WP-10: the event bosses the planner writes, the wev key, the donate window's two states
    BOSS_EVENT_KINDS, RES_WEV_KEY, DONATE_COUNTS_LABEL, DONATE_BASE_ONLY_LABEL,
    // resource-events.ts, WP-10 third pass: the event objects (the convoy truck, the vault drill) — their hit radius is a rule
    EVENT_OBJECT,
    // tile-loot.ts
    RV, STAKE, TILE_SPOTS, BUDGET, STEPPE_BUDGET, MINT_TABLES, LOOT_SOURCES, CR_FLOW, ITEM_SINKS, REGULATOR, INCOME_TARGETS, SHOP_GUARD,
    // chat.ts
    CHAT_CHANNEL_KINDS, CHAT,
    // map/hex/{coords,layout,shape}.ts (schedule.ts and open-level.ts export no constants)
    HEX_ORIGIN, SECTORS, HEX_LAYOUTS, HEX_LAYOUT_IDS, HEX_DEPTH_DIV, HEX_EDGE_LIMIT, HEX_VERTICES, HEX_EDGE_FRAMES, HEX_HALF_PLANES,
    // older modules, by qualified name
    EXTERNAL: WORLD_EXTERNAL,
  },
  season: {
    version: SEASON_RULES_V,
    // season-rules.ts
    SEASON_RULES, POINT_SOURCES, ZERO_REASON_LABEL, ZERO_REASON_RULE, ZERO_REASONS, TIE_STEP_LABEL, SANCTION_KINDS,
    PRIZE_BLOCKING_SANCTIONS, PAYOUT_KINDS, PAYOUT_STATUSES, REVIEW_CHECKS,
    // guild-base.ts
    BASE,
    // integrity-rules.ts (GS §8, WP-13)
    INTEGRITY, LINK_SIGNALS, FLAG_SIDES, FLAG_STATUSES, DETECTORS, SANCTION_SCOPE, SEASON_SANCTIONS, SESSION_BLOCKING_SANCTIONS, APPEAL_STATUSES,
    GUILD_EVIDENCE,
    // older modules, by qualified name
    EXTERNAL: SEASON_EXTERNAL,
  },
} as const;

export type RulesPart = keyof typeof RULES_BOOK;

/**
 * Canonical JSON: object keys sorted, arrays in order, no whitespace; functions and undefined are
 * dropped; non-finite numbers are refused (a rule must be a real number).
 */
export function canonicalJson(value: unknown): string {
  const walk = (v: unknown, path: string): string => {
    if (v === null) return "null";
    switch (typeof v) {
      case "number":
        if (!Number.isFinite(v)) throw new Error(`rules: non-finite number at ${path}`);
        return JSON.stringify(v);
      case "string":
      case "boolean":
        return JSON.stringify(v);
      case "bigint":
        return JSON.stringify(v.toString());
      case "object": {
        if (Array.isArray(v)) return `[${v.map((x, k) => walk(x === undefined || typeof x === "function" ? null : x, `${path}[${k}]`)).join(",")}]`;
        const keys = Object.keys(v as object)
          .filter((k) => {
            const x = (v as Record<string, unknown>)[k];
            return x !== undefined && typeof x !== "function";
          })
          .sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${walk((v as Record<string, unknown>)[k], `${path}.${k}`)}`).join(",")}}`;
      }
      default:
        return "null";
    }
  };
  return walk(value, "$");
}

/** Canonical JSON of the whole book or one part ("world" — WORLD_RULES_V, "season" — SEASON_RULES_V). */
export function rulesCanonicalJson(part?: RulesPart): string {
  return canonicalJson(part ? RULES_BOOK[part] : RULES_BOOK);
}
