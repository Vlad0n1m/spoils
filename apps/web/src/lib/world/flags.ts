/**
 * Hex world switches on the web (WP-7; HEX_WORLD_PLAN §3 phase B p. 4: "флаг `hex` выключен … включён").
 *
 *   economy_params `world_hex`   1 = the lobby's PLAY goes to the hex world (POST /api/world/join → hexJoin),
 *                                /api/client-config says features.hex; 0 / missing = the Steppe flow.
 *                                Flipped by hand during the cut-over window, after the hosts are up.
 *   env SPOILS_HEX=1             the same switch for a local hex world (never read in production).
 *
 * The maintenance window (HW §15, plan §5 p. 111, 115) is read from economy_params `maintenance`, the
 * value deploy/scripts/maintenance.sh writes: { at, bannerFrom, lobbyCloseAt, note } (ISO UTC). WP-17's
 * reader (lib/maintenance/window.ts, branch wp-17-maintenance-web from main) has the same phases; once it
 * reaches hex-world, `maintenancePhaseAt` becomes a call of its maintenancePhase.
 */
import { sql } from "drizzle-orm";
import type { WorldMaintenancePhase } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

export const HEX_PARAM = "world_hex";
export const MAINTENANCE_PARAM = "maintenance";

/** The hex world is the lobby's world (economy_params world_hex = 1, or SPOILS_HEX=1 outside production). */
export async function hexEnabled(db: Q, env: Readonly<Record<string, string | undefined>> = process.env): Promise<boolean> {
  if (env.NODE_ENV !== "production" && env.SPOILS_HEX === "1") return true;
  const r = await db.execute<{ value: unknown }>(sql`select value from economy_params where key = ${HEX_PARAM}`);
  const v = r.rows[0]?.value;
  return v === 1 || v === true || v === "1";
}

/** A stored maintenance window in epoch ms, or null (missing or malformed: a bad row never closes the world). */
export interface MaintenanceWindowMs {
  at: number;
  bannerFrom: number;
  lobbyCloseAt: number;
}

function isoMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

export function parseMaintenance(value: unknown): MaintenanceWindowMs | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const at = isoMs(v.at);
  const bannerFrom = isoMs(v.bannerFrom);
  const lobbyCloseAt = isoMs(v.lobbyCloseAt);
  if (at === null || bannerFrom === null || lobbyCloseAt === null) return null;
  if (!(bannerFrom <= lobbyCloseAt && lobbyCloseAt <= at)) return null;
  return { at, bannerFrom, lobbyCloseAt };
}

/** Phase of a window at `t` (WP-17's phases): none → announced → closing → deploying (until `cancel`). */
export function maintenancePhaseAt(w: MaintenanceWindowMs | null, t: number): WorldMaintenancePhase {
  if (!w || t < w.bannerFrom) return "none";
  if (t < w.lobbyCloseAt) return "announced";
  if (t < w.at) return "closing";
  return "deploying";
}

export async function readMaintenance(db: Q): Promise<MaintenanceWindowMs | null> {
  const r = await db.execute<{ value: unknown }>(sql`select value from economy_params where key = ${MAINTENANCE_PARAM}`);
  return parseMaintenance(r.rows[0]?.value);
}
