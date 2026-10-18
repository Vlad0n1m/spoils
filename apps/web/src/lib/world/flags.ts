/**
 * Hex world switches on the web (WP-7; HEX_WORLD_PLAN §3 phase B p. 4: "флаг `hex` выключен … включён").
 *
 *   economy_params `world_hex`   1 = the lobby's PLAY goes to the hex world (POST /api/world/join → hexJoin),
 *                                /api/client-config says features.hex; 0 / missing = the Steppe flow.
 *                                Flipped by hand during the cut-over window, after the hosts are up.
 *   env SPOILS_HEX=1             the same switch for a local hex world (never read in production).
 *
 * The maintenance window (HW §15, plan §5 p. 111, 115) is read from economy_params `maintenance`, the
 * value deploy/scripts/maintenance.sh writes: { at, bannerFrom, lobbyCloseAt, note } (ISO UTC). One parser
 * and one set of phases for the whole web: WP-17's reader lib/maintenance/window.ts (the banner, GET
 * /api/maintenance, the Steppe lobby gate); the hex world's assignment, server list and hex join read it
 * through the wrappers below (uncached: a phase change reaches the next host poll at once).
 */
import { sql } from "drizzle-orm";
import type { WorldMaintenancePhase } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { MAINTENANCE_KEY, maintenancePhase, parseMaintenanceWindow, type MaintenanceWindow } from "../maintenance/window";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

export const HEX_PARAM = "world_hex";
export const MAINTENANCE_PARAM = MAINTENANCE_KEY;

/** The hex world is the lobby's world (economy_params world_hex = 1, or SPOILS_HEX=1 outside production). */
export async function hexEnabled(db: Q, env: Readonly<Record<string, string | undefined>> = process.env): Promise<boolean> {
  if (env.NODE_ENV !== "production" && env.SPOILS_HEX === "1") return true;
  const r = await db.execute<{ value: unknown }>(sql`select value from economy_params where key = ${HEX_PARAM}`);
  const v = r.rows[0]?.value;
  return v === 1 || v === true || v === "1";
}

/** A stored maintenance window in epoch ms, or null (missing or malformed: a bad row never closes the world). */
export type MaintenanceWindowMs = Pick<MaintenanceWindow, "at" | "bannerFrom" | "lobbyCloseAt">;

export function parseMaintenance(value: unknown): MaintenanceWindowMs | null {
  return parseMaintenanceWindow(value);
}

/** Phase of a window at `t` (WP-17's phases): none → announced → closing → deploying (until `cancel`). */
export function maintenancePhaseAt(w: MaintenanceWindowMs | null, t: number): WorldMaintenancePhase {
  return maintenancePhase(w, t);
}

export async function readMaintenance(db: Q): Promise<MaintenanceWindowMs | null> {
  const r = await db.execute<{ value: unknown }>(sql`select value from economy_params where key = ${MAINTENANCE_PARAM}`);
  return parseMaintenance(r.rows[0]?.value);
}
