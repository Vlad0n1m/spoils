/**
 * Backfill of the player analytics tables (migration 027) from raid_entries / raid_exits / users
 * history (src/lib/analytics/backfill.ts). Idempotent: re-running changes nothing.
 *
 *   DATABASE_URL=<db> apps/game-server/node_modules/.bin/tsx apps/web/scripts/backfill-player-analytics.ts --dry-run
 *   (same without --dry-run to write; apply apps/web/migrations/027_player_analytics.sql first)
 *
 * --dry-run only reads (plain selects) and prints the plan's aggregates: people, platforms, DAU of the
 * last 7 days, D1 / D7, funnel steps. No ids are printed.
 *
 * --sources-json=<file>: plan from a JSON dump instead of a connection (always a dry run), e.g. made
 * read-only on the server:
 *   psql -At -c "SET default_transaction_read_only=on" -c "select json_build_object(
 *     'users', (select coalesce(json_agg(json_build_object('id', u.id, 'merged_into', u.merged_into,
 *        'guest_origin', u.guest_origin, 'created_at', extract(epoch from u.created_at) * 1000,
 *        'idos', u.idos_user_id is not null, 'staff', u.role is not null,
 *        'seeker', exists (select 1 from seeker_checks s where s.wallet = u.wallet_pubkey and s.sgt_mint is not null))), '[]') from users u),
 *     'entries', (select coalesce(json_agg(json_build_object('user_id', user_id, 'guest', guest, 'at', extract(epoch from created_at) * 1000)), '[]') from raid_entries),
 *     'exits', (select coalesce(json_agg(json_build_object('user_id', user_id, 'guest', guest, 'at', extract(epoch from at) * 1000, 'exit', exit)), '[]') from raid_exits))"
 *   (add 'excluded', the analytics_exclude ids, once migration 026 is applied there)
 *
 * DATABASE_URL may also come from the repo-root / apps/web .env files. Secrets are never printed.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "../src/db/schema";
import {
  formatBackfillReport,
  loadBackfillSources,
  planBackfill,
  reportBackfill,
  sourcesFromRows,
  writeBackfill,
  type BackfillSources,
} from "../src/lib/analytics/backfill";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..");
const repoRoot = path.resolve(webRoot, "../..");
for (const f of [path.join(repoRoot, ".env"), path.join(repoRoot, ".env.local"), path.join(webRoot, ".env"), path.join(webRoot, ".env.local")]) {
  loadEnv({ path: f, quiet: true });
}

const jsonArg = process.argv.find((a) => a.startsWith("--sources-json="))?.slice("--sources-json=".length);
const dryRun = process.argv.includes("--dry-run") || !!jsonArg;

function fail(msg: string): never {
  console.error(`[backfill-player-analytics] ${msg}`);
  process.exit(1);
}

let sources: BackfillSources;
let pool: Pool | null = null;
if (jsonArg) {
  sources = sourcesFromRows(JSON.parse(readFileSync(jsonArg, "utf8")));
  console.log(`[backfill-player-analytics] sources: ${jsonArg} (dry run)`);
} else {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) fail("DATABASE_URL is empty");
  pool = new Pool({ connectionString: url, max: 4 });
  console.log(`[backfill-player-analytics] mode: ${dryRun ? "dry run (read only)" : "WRITE"}`);
  sources = await loadBackfillSources(drizzle(pool, { schema }));
}

try {
  const plan = planBackfill(sources);
  console.log(formatBackfillReport(reportBackfill(sources, plan, Date.now())));
  if (!dryRun && pool) {
    await writeBackfill(drizzle(pool, { schema }), plan);
    console.log("[backfill-player-analytics] written");
  }
} catch (e) {
  fail(`failed, nothing written: ${e instanceof Error ? e.message : String(e)}`);
} finally {
  await pool?.end();
}
