/**
 * DTOs of the player pages of /admin («Обзор», /admin/retention, /admin/funnel) and their JSON twins
 * under /api/admin (client-safe). Days are UTC (Vlad 13.10). A "person" is one human: a guest and the
 * account registered from it, and merged accounts, count once (lib/admin/person.ts).
 */
import type { FunnelStep, Platform } from "../analytics/types";

export const PERIODS = [7, 30, 90] as const;

/** Platform names in the admin (lib/analytics/platform.ts: apk = the Android app, TWA or webshell). */
export const PLATFORM_LABEL: Record<Platform, string> = { web: "Веб", idos: "iDos", apk: "Android-приложение", seeker: "Seeker" };
export type PeriodDays = (typeof PERIODS)[number];

/** How an overview number is shown: count, share 0…1, decimal, milliseconds. */
export type OverviewFmt = "int" | "pct" | "dec" | "ms";

export interface OverviewKpi {
  id: string;
  label: string;
  /** null = нет данных (empty cohort, no raids…). */
  value: number | null;
  /** The same number over the previous period of the same length (for the delta). */
  prev: number | null;
  fmt: OverviewFmt;
  /** How it is counted. */
  note: string;
}

export interface OverviewDay {
  /** YYYY-MM-DD (UTC). */
  day: string;
  dau: number;
  accounts: number;
  guests: number;
}

export interface AdminOverview {
  generatedAt: number;
  days: PeriodDays;
  includeInternal: boolean;
  /** Current period [from, to] and the previous one, YYYY-MM-DD inclusive; `to` is today. */
  range: { from: string; to: string; prevFrom: string; prevTo: string };
  online: { total: number; registered: number; guests: number; mapNumber: number };
  /** One row per day of the current period, oldest first (the last one is today). */
  series: OverviewDay[];
  kpis: OverviewKpi[];
}

export type RetentionMode = "day" | "week";
export type PersonKind = "all" | "account" | "guest";

export interface CohortRow {
  /** YYYY-MM-DD: the first-seen day, or the Monday of the first-seen week. */
  cohort: string;
  size: number;
  /** Share of the cohort active at offset k (index k = 0…maxOffset); null = not observable yet. */
  cells: Array<number | null>;
}

export interface CurvePoint {
  offset: number;
  /** Weighted over the cohorts that can be observed at that offset; null when none can. */
  rate: number | null;
  /** People in those cohorts. */
  base: number;
}

export interface AdminRetention {
  generatedAt: number;
  mode: RetentionMode;
  platform: Platform | null;
  kind: PersonKind;
  includeInternal: boolean;
  maxOffset: number;
  /** Offsets shown as table columns (the curve uses all of 1…maxOffset). */
  columns: number[];
  rows: CohortRow[];
  curve: CurvePoint[];
}

export interface FunnelStepRow {
  step: FunnelStep;
  label: string;
  total: number;
  byPlatform: Record<Platform, number>;
  /** total / previous step's total; null for the first step or an empty previous step. */
  conv: number | null;
  convByPlatform: Record<Platform, number | null>;
}

export interface AdminFunnel {
  generatedAt: number;
  days: PeriodDays;
  includeInternal: boolean;
  range: { from: string; to: string };
  /** People whose first funnel step falls inside the period. */
  people: number;
  steps: FunnelStepRow[];
}
