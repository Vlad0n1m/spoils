/**
 * The open level of a hex world server from a shell (HW §4.2 «Ручная правка», WP-7): the same change as
 * POST /api/admin/world/level (a world_tile_open row, source 'override', the public changelog), for a
 * local world (a new server starts at L0 'init'; a one-host L1 world needs L1) and for the operator.
 *
 *   DATABASE_URL=postgresql://localhost:5432/<db> apps/game-server/node_modules/.bin/tsx apps/web/scripts/world-level.ts
 *     → lists the servers, their level and last changes
 *   … world-level.ts <serverId> <level 0-3> "<reason>" [--by <name>]
 *     → sets the level from now (each tile follows at its next wipe)
 *
 * Refused in the last OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS of the season (SPOILS_SEASON_END). DATABASE_URL may
 * also come from the repo-root / apps/web .env files; it is never printed.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "../src/db/schema";
import { parseWorldLevelBody, setWorldLevel, worldLevels } from "../src/lib/admin/world-level";
import { worldNow } from "../src/lib/world/clock";

const here = path.dirname(fileURLToPath(import.meta.url));
loadEnv({ path: path.join(here, "../.env") });
loadEnv({ path: path.join(here, "../../../.env") });

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(2);
}
const args = process.argv.slice(2);
const byAt = args.indexOf("--by");
const by = byAt >= 0 ? (args[byAt + 1] ?? "cli") : (process.env.USER ?? "cli");
const pos = byAt >= 0 ? args.filter((_, i) => i !== byAt && i !== byAt + 1) : args;

const pool = new Pool({ connectionString: url, max: 1 });
const db = drizzle(pool, { schema });
try {
  const now = worldNow();
  if (pos.length > 0) {
    const body = parseWorldLevelBody({ serverId: pos[0], level: pos[1], reason: pos.slice(2).join(" ") });
    if (!body) {
      console.error('usage: world-level.ts <serverId> <level 0-3> "<reason>" [--by <name>]');
      process.exitCode = 2;
    } else {
      // world_tile_open.by is a user id: the CLI leaves it empty and names its operator in the reason.
      const r = await setWorldLevel(db, { ...body, reason: `${body.reason} (cli: ${by})`.slice(0, 200), by: null, now });
      if (r.ok) console.log(`${r.serverId}: L${r.from} -> L${r.to} from now (each tile at its next wipe)`);
      else {
        console.error(`${body.serverId}: ${r.error}`);
        process.exitCode = 1;
      }
    }
  }
  for (const s of await worldLevels(db, now, 5)) {
    console.log(`${s.serverId} (${s.name}, ${s.status}): L${s.level}`);
    for (const c of s.changes) console.log(`  ${new Date(c.at).toISOString()}  L${c.prev ?? "-"} -> L${c.level}  ${c.source}${c.reason ? ` · ${c.reason}` : ""}${c.by ? ` · ${c.by}` : ""}`);
  }
} finally {
  await pool.end();
}
