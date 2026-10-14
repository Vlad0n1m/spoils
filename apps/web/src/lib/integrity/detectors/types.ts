import { sql } from "drizzle-orm";
import type { DetectorName } from "@extract/shared";
import type { Db } from "../../inventory/db";
import type { FlagDraft } from "../flags";

/**
 * A detector (GS §8.3): reads the database as of `now`, returns flag drafts (flags.ts writes them
 * idempotently). Each file keeps its decision as a pure function over plain rows (tested on synthetic
 * data) and a loader. A detector whose data arrives with a later package (events, resource units,
 * hops, donations — WP-8, WP-10, WP-11) checks that its tables exist (`tableExists`) and finds nothing
 * until then; its pure rule is already in place.
 */
export interface DetectorContext {
  db: Db;
  now: Date;
  /** The season points / prizes are journaled under (pointsId) — the flags' season. */
  seasonId: string;
}

export interface Detector {
  name: DetectorName;
  /** The package whose tables the loader needs, while they are missing (shown in the cron summary). */
  dataFrom?: string;
  run(ctx: DetectorContext): Promise<FlagDraft[]>;
}

export async function tableExists(db: Pick<Db, "execute">, table: string): Promise<boolean> {
  const r = await db.execute<{ t: string | null }>(sql`select to_regclass(${table})::text as t`);
  return !!r.rows[0]?.t;
}

export const DAY_MS = 86_400_000;
export const utcDayOf = (t: number | Date): string => new Date(t).toISOString().slice(0, 10);
