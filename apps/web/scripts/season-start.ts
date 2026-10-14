/**
 * Start a season (GS §1, WP-11; docs/OPERATIONS.md «Сезон v1»): the Season 1 row on the hex world launch day —
 * the points reset; the preseason `s0` gets its end and stays in the journal. Changelog lines first, then the
 * row (lib/season/start.ts). Idempotent: a second run with the same id writes nothing.
 *
 *   DATABASE_URL=… tsx scripts/season-start.ts --id s1 --name "Season 1 — Founders" --starts 2026-11-02 [--freeze] [--dry-run]
 *
 * --starts  the launch day (UTC, 00:00); --freeze writes the running code's rules hash (Rules v1.0 frozen);
 * --dry-run prints the dates and writes nothing. Never prints the database URL.
 */
import { config as loadEnv } from "dotenv";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { seasonSchedule } from "@extract/shared";
import * as schema from "../src/db/schema";
import { startSeason } from "../src/lib/season/start";

loadEnv({ path: ".env.local" });
loadEnv();

function arg(name: string): string | null {
  const k = process.argv.indexOf(`--${name}`);
  return k >= 0 ? (process.argv[k + 1] ?? null) : null;
}

async function main(): Promise<number> {
  const id = arg("id");
  const name = arg("name");
  const starts = arg("starts");
  if (!id || !name || !starts || !/^\d{4}-\d{2}-\d{2}$/.test(starts)) {
    console.error('usage: tsx scripts/season-start.ts --id s1 --name "Season 1 — Founders" --starts YYYY-MM-DD [--freeze] [--dry-run]');
    return 2;
  }
  const startsAt = Date.parse(`${starts}T00:00:00Z`);
  const s = seasonSchedule(startsAt);
  console.log(`[season-start] ${id} "${name}": starts ${new Date(startsAt).toISOString()}, roster lock ${new Date(s.rosterLockAt).toISOString()}, ends ${new Date(s.endsAt).toISOString()}`);
  if (process.argv.includes("--dry-run")) return 0;
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("[season-start] DATABASE_URL is not set");
    return 3;
  }
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    const db = drizzle(pool, { schema });
    const r = await startSeason(db, { id, name, startsAt, freeze: process.argv.includes("--freeze") });
    console.log(`[season-start] ${r.status}${r.closed.length ? `; ended: ${r.closed.join(", ")}` : ""}`);
    return 0;
  } finally {
    await pool.end();
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`[season-start] failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(3);
  },
);
