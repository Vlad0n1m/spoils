/**
 * The rules book as data: every constant object of the world and season modules in one tree, and its
 * canonical JSON (sorted keys, no functions). sha256 of that JSON is the public fingerprint of Rules
 * v1.0 (scripts/rules-digest.mjs prints it; /season/rules shows the same hash). The hash is computed
 * where node:crypto lives (the script, the web); this module stays browser-safe.
 */
import { CHAT } from "./chat.js";
import { BASE } from "./guild-base.js";
import { LOAD, OIL, RES_EVENTS, RES_MARKET, RES_MECH, RES_PLAN } from "./resource-events.js";
import { SEASON_RULES, SEASON_RULES_V, ZERO_REASON_LABEL, ZERO_REASON_RULE } from "./season-rules.js";
import { BUDGET, CR_FLOW, INCOME_TARGETS, ITEM_SINKS, LOOT_SOURCES, MINT_TABLES, REGULATOR, RV, SHOP_GUARD, STAKE, TILE_SPOTS } from "./tile-loot.js";
import {
  ENTRY, EVAC, GATE, GATE_DENY_LABEL, GATE_STATE, GEN, HOP, NEWBIE, NPC_TILE, OPEN_LEVEL, SEAT, SERVER, TILE,
  WIPE_ARROW, WORLD_MAP, WORLD_RULES_V,
} from "./world-rules.js";

export const RULES_BOOK = {
  world: {
    version: WORLD_RULES_V,
    TILE, OPEN_LEVEL, SERVER, GEN, NPC_TILE, GATE, GATE_STATE, GATE_DENY_LABEL, HOP, SEAT, EVAC, NEWBIE, ENTRY, WORLD_MAP, WIPE_ARROW,
    RES_EVENTS, RES_PLAN, LOAD, OIL, RES_MECH, RES_MARKET,
    RV, STAKE, TILE_SPOTS, BUDGET, MINT_TABLES, LOOT_SOURCES, CR_FLOW, ITEM_SINKS, REGULATOR, INCOME_TARGETS, SHOP_GUARD,
    CHAT,
  },
  season: {
    version: SEASON_RULES_V,
    SEASON_RULES, ZERO_REASON_LABEL, ZERO_REASON_RULE,
    BASE,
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
