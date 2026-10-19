import { sql } from "drizzle-orm";
import type { DetectorName } from "@extract/shared";
import type { Db } from "../../inventory/db";
import type { FlagDraft } from "../flags";

/**
 * A detector (GS §8.3): reads the database as of `now`, returns flag drafts (flags.ts writes them
 * idempotently). Each file keeps its decision as a pure function over plain rows (tested on synthetic
 * data) and a loader. A detector whose data arrives with a later package (events, resource units,
 * hops, donations — WP-8, WP-10) gets its loader from the registry detectors/loaders.ts; until then it
 * says so in the run summary — `waiting` while the table is missing, `loader_missing` (an alert) once
 * the table exists and nobody registered the loader. A detector that ran on part of its data (a table
 * of another package missing or not matching its contract) answers `partial` with a note (an alert when
 * the table is there but does not match).
 */
export interface DetectorContext {
  db: Db;
  now: Date;
  /** The season points / prizes are journaled under (pointsId) — the flags' season. */
  seasonId: string;
  /** Wall ms of the season end (SPOILS_SEASON_END; WP-11's `seasons`), null when unknown. */
  seasonEndsAt: number | null;
  /** The roster lock T−21 (season-clock.ts), null in the preseason or without an end date. */
  rosterLockAt: number | null;
  /**
   * WP-10: the event rules' run at an event's DONE (lib/integrity/event-done.ts) — the event loaders read only the events
   * (and trophies) of these guilds, the sides of that event; absent — everything (the nightly run).
   */
  guilds?: readonly string[];
}

/** How a detector's run went (the cron summary; `loader_missing` and `schema_mismatch` alert the admin). */
export type DetectorStatus = "ok" | "waiting" | "loader_missing" | "partial" | "schema_mismatch";

export interface DetectorResult {
  drafts: FlagDraft[];
  status?: DetectorStatus;
  /** What is missing or wrong (a table, a package, a column list). */
  note?: string;
}

export interface Detector {
  name: DetectorName;
  run(ctx: DetectorContext): Promise<FlagDraft[] | DetectorResult>;
}

/** A detector's answer in one shape. */
export function asResult(x: FlagDraft[] | DetectorResult): Required<Pick<DetectorResult, "drafts" | "status">> & Pick<DetectorResult, "note"> {
  return Array.isArray(x) ? { drafts: x, status: "ok" } : { drafts: x.drafts, status: x.status ?? "ok", ...(x.note ? { note: x.note } : {}) };
}

/** The columns of `table` (public schema) — empty when the table does not exist. */
export async function tableColumns(db: Pick<Db, "execute">, table: string): Promise<Set<string>> {
  const r = await db.execute<{ c: string }>(sql`
    select column_name::text as c from information_schema.columns where table_schema = current_schema() and table_name = ${table}`);
  return new Set(r.rows.map((x) => x.c));
}

export async function tableExists(db: Pick<Db, "execute">, table: string): Promise<boolean> {
  const r = await db.execute<{ t: string | null }>(sql`select to_regclass(${table})::text as t`);
  return !!r.rows[0]?.t;
}

export const DAY_MS = 86_400_000;
export const utcDayOf = (t: number | Date): string => new Date(t).toISOString().slice(0, 10);
