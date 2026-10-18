/**
 * Maintenance window of a breaking release (HW §15, HEX_WORLD_PLAN §3 phase B): the web side of
 * `economy_params.maintenance`, which deploy/scripts/maintenance.sh writes (`schedule`) and removes
 * (`cancel`) with an admin_audit row each time. Value: `{ at, bannerFrom, lobbyCloseAt, note }`, ISO UTC.
 *
 * Phases, on the world clock (lib/world/clock.ts worldNow(): the wall clock in production; outside it
 * WORLD_DEV_CLOCK_OFFSET_MS moves GET /api/maintenance, both lobby gates, the hex world and the feed line together):
 *   none       no window, or before bannerFrom;
 *   announced  bannerFrom ≤ now < lobbyCloseAt: the banner on /play (components/maintenance-banner.tsx);
 *   closing    lobbyCloseAt ≤ now < at: the lobby is closed (only rejoins and admins get in), the old
 *              world drains — hex world: tiles do not reopen after their wipe (WP-7), gates open only one
 *              ring inward or T1 ↔ T1 (drainGateOpen in @extract/shared, WP-8; plan §5 p. 900), raiders see
 *              maintenanceLabel (WP-9);
 *   deploying  now ≥ at until `maintenance.sh cancel`: the new release goes live; the lobby stays
 *              closed for everyone but admins (the smoke test), tiles open normally again.
 * The hex world reads the same parser and phases (lib/world/flags.ts: tile assignment, the server list,
 * hexJoin). This module has no Next.js imports, so deploy/scripts/deploy-db.test.mjs checks it against
 * what maintenance.sh stores.
 */
import { sql } from "drizzle-orm";
import type { Db } from "../inventory/db";

/** economy_params key (deploy/scripts/maintenance.sh KEY). */
export const MAINTENANCE_KEY = "maintenance";

export interface MaintenanceWindow {
  /** The switch: the world is empty from here (epoch ms). */
  at: number;
  /** The banner shows from here (epoch ms). */
  bannerFrom: number;
  /** The lobby entry closes here (epoch ms). */
  lobbyCloseAt: number;
  /** Operator note (admin_audit); never shown to players. */
  note: string | null;
}

export type MaintenancePhase = "none" | "announced" | "closing" | "deploying";

function isoMs(v: unknown): number | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** The stored value, or null when it is missing or malformed (a bad row never closes the lobby). */
export function parseMaintenanceWindow(value: unknown): MaintenanceWindow | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const at = isoMs(v.at);
  const bannerFrom = isoMs(v.bannerFrom);
  const lobbyCloseAt = isoMs(v.lobbyCloseAt);
  if (at == null || bannerFrom == null || lobbyCloseAt == null) return null;
  if (!(bannerFrom <= lobbyCloseAt && lobbyCloseAt <= at)) return null;
  return { at, bannerFrom, lobbyCloseAt, note: typeof v.note === "string" && v.note ? v.note : null };
}

export function maintenancePhase(w: Pick<MaintenanceWindow, "at" | "bannerFrom" | "lobbyCloseAt"> | null, now: number): MaintenancePhase {
  if (!w || now < w.bannerFrom) return "none";
  if (now < w.lobbyCloseAt) return "announced";
  if (now < w.at) return "closing";
  return "deploying";
}

/** Lobby entry is closed (closing, deploying): only rejoins of an active entry and admins. */
export function lobbyClosed(phase: MaintenancePhase): boolean {
  return phase === "closing" || phase === "deploying";
}

/** GET /api/maintenance: public, the same for every viewer. No note (operator text). */
export interface MaintenanceDto {
  phase: MaintenancePhase;
  /** Present unless phase is none. */
  at?: number;
  bannerFrom?: number;
  lobbyCloseAt?: number;
  serverTime: number;
}

export function maintenanceDto(w: MaintenanceWindow | null, now: number): MaintenanceDto {
  const phase = maintenancePhase(w, now);
  if (phase === "none" || !w) return { phase: "none", serverTime: now };
  return { phase, at: w.at, bannerFrom: w.bannerFrom, lobbyCloseAt: w.lobbyCloseAt, serverTime: now };
}

/**
 * The banner line (English; times through `fmtTime`, the viewer's local "HH:mm"). Null when there is
 * nothing to show.
 */
export function maintenanceBannerText(dto: MaintenanceDto | null, now: number, fmtTime: (ms: number) => string): string | null {
  if (!dto || dto.at == null || dto.lobbyCloseAt == null) return null;
  const phase = maintenancePhase({ at: dto.at, bannerFrom: dto.bannerFrom ?? dto.lobbyCloseAt, lobbyCloseAt: dto.lobbyCloseAt }, now);
  if (phase === "announced") {
    return `Update at ${fmtTime(dto.at)}: new drops close at ${fmtTime(dto.lobbyCloseAt)}, raids on the map play out.`;
  }
  if (phase === "closing") return `Update at ${fmtTime(dto.at)}: new drops are closed. Raids on the map play out.`;
  if (phase === "deploying") return "The world is updating. Drops reopen soon.";
  return null;
}

/**
 * A banner time in the viewer's locale and zone (maintenance-banner.tsx passes it as `fmtTime`): "06:00" on the
 * viewer's own day of `now`, else with the weekday — "Tue 06:00". The banner shows from bannerFrom, 24 h ahead: a bare
 * "Update at 06:00" seen at 07:00 reads as an update that already happened, or one in an hour's time.
 */
export function bannerClock(ms: number, now: number, locales: string | string[] = []): string {
  const d = new Date(ms);
  const n = new Date(now);
  const today = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return d.toLocaleString(locales, today ? { hour: "2-digit", minute: "2-digit" } : { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** The refusal of a fresh drop while the lobby is closed (old clients show `message` as it is). */
export function lobbyClosedMessage(phase: MaintenancePhase): string {
  return phase === "deploying"
    ? "The world is updating. Drops reopen soon."
    : "New drops are closed for an update. Raids on the map play out.";
}

export interface MaintenanceRefusal {
  ok: false;
  status: 503;
  body: { error: "maintenance"; message: string; serverTime: number; maintenanceAt: number };
}

/**
 * The lobby gate of POST /api/world/join. Outside closing / deploying it is just `join(rejoinOnly)`.
 * While the lobby is closed: admins join as usual (the smoke test before `maintenance.sh cancel`);
 * everyone else gets only a rejoin of their active entry (`join(true)`), and a caller with nothing to
 * rejoin gets 503 `maintenance` instead of `not_on_map` (unless the client itself asked for a rejoin).
 */
export async function gateWorldJoin<R extends { ok: boolean; body: unknown }>(o: {
  window: MaintenanceWindow | null;
  now: number;
  serverTime: number;
  rejoinOnly: boolean;
  isAdmin: () => Promise<boolean>;
  join: (rejoinOnly: boolean) => Promise<R>;
}): Promise<R | MaintenanceRefusal> {
  const phase = maintenancePhase(o.window, o.now);
  if (!lobbyClosed(phase) || !o.window) return o.join(o.rejoinOnly);
  if (await o.isAdmin()) return o.join(o.rejoinOnly);
  const r = await o.join(true);
  if (r.ok || o.rejoinOnly) return r;
  const code = (r.body as { error?: unknown } | null)?.error;
  if (code !== "not_on_map") return r;
  return {
    ok: false,
    status: 503,
    body: { error: "maintenance", message: lobbyClosedMessage(phase), serverTime: o.serverTime, maintenanceAt: o.window.at },
  };
}

const CACHE_MS = 5_000;
let cached: { readAt: number; value: MaintenanceWindow | null } | null = null;

/**
 * The stored window (a 5 s in-process cache: every join and banner poll reads it). `now` is the cache's own
 * wall clock (Date.now()), not the phase clock: callers take the phase at worldNow().
 */
export async function readMaintenanceWindow(db: Pick<Db, "execute">, now = Date.now()): Promise<MaintenanceWindow | null> {
  if (cached && now - cached.readAt >= 0 && now - cached.readAt < CACHE_MS) return cached.value;
  const r = await db.execute<{ value: unknown }>(sql`select value from economy_params where key = ${MAINTENANCE_KEY}`);
  const value = parseMaintenanceWindow(r.rows[0]?.value);
  if (r.rows[0] && !value) console.warn("[maintenance] economy_params.maintenance is malformed: ignored (lobby stays open)");
  cached = { readAt: now, value };
  return value;
}

/** Tests: forget the cached window. */
export function resetMaintenanceCache(): void {
  cached = null;
}
