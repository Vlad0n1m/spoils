import { eq, sql } from "drizzle-orm";
import type { TileTier } from "@extract/shared";
import { economyParams } from "../../db/schema";
import type { Db, Tx } from "../inventory/db";

/** Keys in economy_params. Numbers are stored as plain JSON numbers. */
export const PARAM = {
  /** Junk autosell multiplier, steered daily by nextAutosellMult (CR_FLOW.AUTOSELL band, AUTOSELL.MIN..MAX). */
  AUTOSELL_MULT: "autosell_mult",
  /** UTC day (YYYY-MM-DD) the daily regulator last ran (runEconomyDaily, once per day). */
  DAILY_RAN_ON: "daily_ran_on",
  /**
   * Stop-crane (ALPHA_PLAN B7): 1 = the player market takes no new lots and sells none (list / buy
   * answer 503 market_paused); cancelling a lot still works. 0 (default) = open.
   */
  MARKET_PAUSED: "market_paused",
  /**
   * Loot v2 intent price guard (HW §10.14, SHOP_GUARD.INTENT.JUMP_HOUR_MS): during the hour after a price jump,
   * new USD intents are refused once the open ones (pending, not expired) would sum past this many US cents.
   * A sum of money: Vlad's number, set by hand like the emergency mint_mult (public). 0 (default) = no cap.
   */
  INTENT_JUMP_CAP_CENTS: "intent_jump_cap_cents",
  /**
   * Guild base (WP-12, GS §4.2, B-3): the base's step prices and gate BP × this. Before the season starts
   * econ-sim moves it both ways, from the start only down; every edit is public (economy_param_log).
   */
  BASE_COST_SCALE: "base_cost_scale",
  /**
   * Guild base gates (WP-12, GS B-1, HW §9.1): which resources are released and when — JSON null (the phase
   * schedule), a list, or resource → time (lib/guild/base.ts baseParams). Edited by /admin/params with a
   * public line per changed resource (`release_<resource>` in economy_param_log).
   */
  RELEASED_RESOURCES: "released_resources",
  /**
   * Resource events (WP-10, HW §9.2 RES_PLAN.DENSITY): × the event chance and × the hour budget, 0…2 (1 by default).
   * The planner reads the value in force at the start of the hour (an edit acts from the next planning hour);
   * every edit is public (economy_param_log).
   */
  EVENT_DENSITY: "event_density",
} as const;

/**
 * Loot v2 (HW §10.15, migration 033): the regulator's mint_mult of a tier, moved only by economy-daily
 * (regulatorStep, every step in economy_param_log); no manual edit (an emergency one is Vlad's, public).
 */
export function mintMultParam(tier: TileTier): string {
  return `mint_mult_t${tier}`;
}

const DEFAULTS: Record<string, number> = {
  [PARAM.AUTOSELL_MULT]: 1,
  [PARAM.MARKET_PAUSED]: 0,
  [PARAM.INTENT_JUMP_CAP_CENTS]: 0,
  [PARAM.BASE_COST_SCALE]: 1,
  [PARAM.EVENT_DENSITY]: 1,
  [mintMultParam(1)]: 1,
  [mintMultParam(2)]: 1,
  [mintMultParam(3)]: 1,
  [mintMultParam(4)]: 1,
};

/** Reads a numeric param (no lock). Missing or malformed rows fall back to the default. */
export async function getNumberParam(db: Db | Tx, key: string): Promise<number> {
  const rows = await db.select({ value: economyParams.value }).from(economyParams).where(eq(economyParams.key, key));
  const v = rows[0]?.value;
  return typeof v === "number" && Number.isFinite(v) ? v : (DEFAULTS[key] ?? 0);
}

/**
 * Reads a numeric param under a row lock, creating the row first so the lock always exists.
 * Used for values a writer updates read-modify-write (the daily regulator).
 */
export async function lockNumberParam(tx: Tx, key: string): Promise<number> {
  await tx
    .insert(economyParams)
    .values({ key, value: DEFAULTS[key] ?? 0 })
    .onConflictDoNothing();
  const rows = await tx.execute<{ value: unknown }>(
    sql`select value from economy_params where key = ${key} for update`,
  );
  const v = rows.rows[0]?.value;
  return typeof v === "number" && Number.isFinite(v) ? v : (DEFAULTS[key] ?? 0);
}

/** A 0/1 stop-crane param (PARAM.MARKET_PAUSED) is on. */
export async function pausedParam(db: Db | Tx, key: string): Promise<boolean> {
  return (await getNumberParam(db, key)) >= 1;
}

export async function setParam(db: Db | Tx, key: string, value: unknown): Promise<void> {
  await db
    .insert(economyParams)
    .values({ key, value, updatedAt: new Date() })
    .onConflictDoUpdate({ target: economyParams.key, set: { value, updatedAt: new Date() } });
}
