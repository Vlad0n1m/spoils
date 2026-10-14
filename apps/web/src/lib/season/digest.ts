/**
 * The week digest (GS §8.7, WP-11): at the week close, the sha256 of the week's journal rows in id order —
 * one line `id|guild_id|source|points|state` each (state: `ok`, `held` — its latest mark is a hold, `void` — a
 * compensating row) — and the totals per guild (counted, voided, held, by source). Published on /season
 * (GET /api/season/digests); the final manifest refers to the digests. The digest fixes the journal rows,
 * not the roster: a leave before the lock changes the score (M-4) but never a published digest.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../inventory/db";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

export interface DigestRow {
  id: number;
  guildId: string | null;
  source: string;
  points: number;
  state: "ok" | "held" | "void";
}

/** One canonical line of a row. */
export function digestLine(r: DigestRow): string {
  return `${r.id}|${r.guildId ? r.guildId.toLowerCase() : ""}|${r.source}|${r.points}|${r.state}`;
}

/** sha256 (hex) of the rows in id order — the same rows give the same hash whatever order they came in. */
export function digestOf(rows: readonly DigestRow[]): string {
  const h = createHash("sha256");
  for (const r of [...rows].sort((a, b) => a.id - b.id)) h.update(`${digestLine(r)}\n`, "utf8");
  return h.digest("hex");
}

export interface GuildTotals {
  counted: number;
  voided: number;
  held: number;
  bySource: Record<string, number>;
}

/** Totals per guild (personal-only rows under ""). */
export function digestTotals(rows: readonly DigestRow[]): Record<string, GuildTotals> {
  const out: Record<string, GuildTotals> = {};
  for (const r of rows) {
    const g = r.guildId ? r.guildId.toLowerCase() : "";
    const t = (out[g] ??= { counted: 0, voided: 0, held: 0, bySource: {} });
    if (r.state === "held") {
      t.held += r.points;
      continue;
    }
    t.counted += r.points;
    if (r.state === "void") t.voided += -r.points;
    t.bySource[r.source] = (t.bySource[r.source] ?? 0) + r.points;
  }
  return out;
}

/** The week's rows of a season (`week` = the week's first day). */
export async function weekRows(q: Q, seasonId: string, week: string): Promise<DigestRow[]> {
  const r = await q.execute<{ id: number; guild_id: string | null; source: string; points: number; held: boolean; comp: boolean }>(sql`
    with held as (select distinct on (point_id) point_id, kind from season_point_marks order by point_id, at desc, id desc)
    select p.id, p.guild_id::text as guild_id, p.source, p.points, coalesce(held.kind = 'hold', false) as held, (p.voids_id is not null) as comp
    from season_points p left join held on held.point_id = p.id
    where p.season_id = ${seasonId} and p.week = ${week}::date order by p.id`);
  return r.rows.map((x) => ({
    id: Number(x.id),
    guildId: x.guild_id,
    source: x.source,
    points: Number(x.points),
    state: x.comp ? "void" : x.held ? "held" : "ok",
  }));
}
