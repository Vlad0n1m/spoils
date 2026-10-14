/**
 * The week digest (GS §8.7, WP-11): at the week close, the sha256 of the week's journal rows in id order —
 * one line `id|guild_id|source|points|state` each (state: `ok`, `held` — its latest mark is a hold, `void` — a
 * compensating row) — and the totals per guild (counted, voided, voided by rule — `−X pts (rule N)` —, held, by
 * source; a void of a held row is held with it). The rule is not in the hashed line (the line format is the published one). Published on /season
 * (GET /api/season/digests); the final manifest refers to the digests. The digest fixes the journal rows,
 * not the roster: a leave before the lock changes the score (M-4) but never a published digest.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { voidedPointsLabel } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

export interface DigestRow {
  id: number;
  guildId: string | null;
  source: string;
  points: number;
  state: "ok" | "held" | "void";
  /** A compensating row's rule (`void` rows), for the totals only — not in the hashed line. */
  rule?: string | null;
  /**
   * A `void` row whose voided row is held (it goes with that row: held in the totals, not counted or voided, as on
   * the board — board.ts HELD). For the totals only — not in the hashed line.
   */
  onHold?: boolean;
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
  /** Voided points by rule (GS §8.7 «−X pts (rule N)»; P-11 / P-12 of the close, review rules). */
  voidedByRule: Record<string, number>;
  held: number;
  bySource: Record<string, number>;
}

/** Totals per guild (personal-only rows under ""). */
export function digestTotals(rows: readonly DigestRow[]): Record<string, GuildTotals> {
  const out: Record<string, GuildTotals> = {};
  for (const r of rows) {
    const g = r.guildId ? r.guildId.toLowerCase() : "";
    const t = (out[g] ??= { counted: 0, voided: 0, voidedByRule: {}, held: 0, bySource: {} });
    if (r.state === "held" || (r.state === "void" && r.onHold)) {
      t.held += r.points;
      continue;
    }
    t.counted += r.points;
    if (r.state === "void") {
      t.voided += -r.points;
      const rule = r.rule ?? "?";
      t.voidedByRule[rule] = (t.voidedByRule[rule] ?? 0) - r.points;
    }
    t.bySource[r.source] = (t.bySource[r.source] ?? 0) + r.points;
  }
  return out;
}

/** The week's rows of a season (`week` = the week's first day). */
export async function weekRows(q: Q, seasonId: string, week: string): Promise<DigestRow[]> {
  const r = await q.execute<{ id: number; guild_id: string | null; source: string; points: number; held: boolean; comp: boolean; rule: string | null }>(sql`
    with held as (select distinct on (point_id) point_id, kind from season_point_marks order by point_id, at desc, id desc)
    select p.id, p.guild_id::text as guild_id, p.source, p.points, coalesce(held.kind = 'hold', false) as held, (p.voids_id is not null) as comp, p.rule
    from season_points p left join held on held.point_id = coalesce(p.voids_id, p.id)
    where p.season_id = ${seasonId} and p.week = ${week}::date order by p.id`);
  return r.rows.map((x) => ({
    id: Number(x.id),
    guildId: x.guild_id,
    source: x.source,
    points: Number(x.points),
    state: x.comp ? "void" : x.held ? "held" : "ok",
    rule: x.comp ? x.rule : null,
    ...(x.comp && x.held ? { onHold: true } : {}),
  }));
}

/** GS §8.7: the public lines of a week's voids — one per (guild, rule), `−X pts (rule N)`, larger first. */
export function voidedLines(totals: Readonly<Record<string, unknown>>): Array<{ guildId: string | null; rule: string; points: number; label: string }> {
  const out: Array<{ guildId: string | null; rule: string; points: number; label: string }> = [];
  for (const [g, t] of Object.entries(totals)) {
    const by = (t as Partial<GuildTotals> | null)?.voidedByRule;
    if (!by || typeof by !== "object") continue;
    for (const [rule, v] of Object.entries(by)) {
      const points = Number(v);
      if (points > 0) out.push({ guildId: g || null, rule, points, label: voidedPointsLabel(points, rule) });
    }
  }
  return out.sort((a, b) => b.points - a.points || (a.guildId ?? "").localeCompare(b.guildId ?? "") || a.rule.localeCompare(b.rule));
}
