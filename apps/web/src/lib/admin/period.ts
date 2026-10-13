/**
 * Period and "include our own traffic" switches of the /admin metric pages (Vlad 13.10): ?days=7|30|90
 * (UTC days, today included, default 7) and ?internal=1 (admins and analytics_exclude ids counted
 * too; off by default, lib/admin/exclude.ts). Pure, shared by the pages and their JSON twins.
 */

export const PERIODS = [7, 30, 90] as const;
export type PeriodDays = (typeof PERIODS)[number];

export const DAY_MS = 86_400_000;

export interface AdminPeriod {
  days: PeriodDays;
  internal: boolean;
  /** UTC midnight of the window's first day (ms). */
  sinceMs: number;
  /** The request time (ms); the last day is today, still running. */
  nowMs: number;
  /** YYYY-MM-DD of every day in the window, oldest first. */
  dayKeys: string[];
}

type Params = Record<string, string | string[] | undefined> | URLSearchParams | null | undefined;

function param(p: Params, key: string): string | undefined {
  if (!p) return undefined;
  if (p instanceof URLSearchParams) return p.get(key) ?? undefined;
  const v = p[key];
  return Array.isArray(v) ? v[0] : v;
}

export const utcDayStartMs = (ms: number): number => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
};

export const dayKeyOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The window of a page request: an unknown ?days falls back to 7, ?internal is on only for "1". */
export function parsePeriod(p: Params, nowMs = Date.now()): AdminPeriod {
  const raw = Number(param(p, "days"));
  const days: PeriodDays = (PERIODS as readonly number[]).includes(raw) ? (raw as PeriodDays) : 7;
  const internal = param(p, "internal") === "1";
  const sinceMs = utcDayStartMs(nowMs) - (days - 1) * DAY_MS;
  const dayKeys = Array.from({ length: days }, (_, i) => dayKeyOf(sinceMs + i * DAY_MS));
  return { days, internal, sinceMs, nowMs, dayKeys };
}

/** Query string of a period (only what differs from the defaults), e.g. "?days=30&internal=1". */
export function periodQuery(days: number, internal: boolean, extra: Record<string, string | undefined> = {}): string {
  const q = new URLSearchParams();
  if (days !== 7) q.set("days", String(days));
  if (internal) q.set("internal", "1");
  for (const [k, v] of Object.entries(extra)) if (v) q.set(k, v);
  const s = q.toString();
  return s ? `?${s}` : "";
}

/** Day rows (YYYY-MM-DD → value) spread over the window, zeros where a day has no row. */
export function fillDays(dayKeys: string[], rows: Array<{ day: string; v: number }>): number[] {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.day, (m.get(r.day) ?? 0) + r.v);
  return dayKeys.map((d) => m.get(d) ?? 0);
}
