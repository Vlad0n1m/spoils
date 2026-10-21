import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";
import { resetSeasonCache } from "../season/config";
import { Pool } from "pg";
import * as schema from "../../db/schema";
import { items, users, type ItemState } from "../../db/schema";
import type { Db } from "./db";

/**
 * Test harness for the DB services. Uses an isolated database and refuses to run against one whose
 * name lacks "test" (the dev database `extract`): resetDb() truncates every economy table. Which one:
 *   1. TEST_DATABASE_URL, when set;
 *   2. else DATABASE_URL, when it names a local test database — a database on this machine (localhost,
 *      127.0.0.1, ::1 or a socket) whose name has "test" as a word (`extract_test_wp_1_preseason`,
 *      `test-db`; not `latest` or `contest`): the URL a package's own database was set up with
 *      (`DATABASE_URL=… db:push`), so the tests use that same database instead of truncating the shared
 *      `extract_test` under another agent (plan §0.4). A DATABASE_URL of the dev database, of another
 *      host (a staging `spoils_test` must never be truncated by an exported env) or of any other name is
 *      ignored here;
 *   3. else `extract_test`.
 * Schema setup: `DATABASE_URL=postgresql://localhost:5432/extract_test pnpm --filter web db:push:ci`; the views of
 * the SQL migrations (drizzle-kit leaves them alone) each DB test file makes itself in lockTestDb (migrationViews).
 */
export function testDatabaseUrl(env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (env.TEST_DATABASE_URL) return env.TEST_DATABASE_URL;
  if (env.DATABASE_URL && isLocalTestDb(env.DATABASE_URL)) return env.DATABASE_URL;
  return "postgresql://localhost:5432/extract_test";
}
function dbName(url: string): string {
  try {
    return new URL(url).pathname.replace(/^\//, "");
  } catch {
    return "";
  }
}
const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1"]);
function isLocalTestDb(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return false;
  }
  return LOCAL_HOSTS.has(host) && /(^|[_-])test([_-]|$)/i.test(dbName(url));
}
export const TEST_DATABASE_URL = testDatabaseUrl();

export function openTestDb(): { db: Db; pool: Pool } {
  const name = dbName(TEST_DATABASE_URL);
  if (!/test/i.test(name)) throw new Error(`refusing to run DB tests against "${name}" (name must contain "test")`);
  const pool = new Pool({ connectionString: TEST_DATABASE_URL, max: 8 });
  return { db: drizzle(pool, { schema }), pool };
}

/**
 * node --test runs every test file in its own process at the same time, and every DB test file
 * truncates the same database in beforeEach — two files interleaving deadlock or wipe each other's
 * rows. Each file therefore holds a session advisory lock for its whole run (call in `before`), so
 * DB files run one after another while the pure tests stay parallel.
 */
const TEST_DB_LOCK_KEY = 727_001;
let lockClient: import("pg").PoolClient | null = null;
let lockPending: Promise<void> | null = null;

export function lockTestDb(pool: Pool): Promise<void> {
  lockPending = (async () => {
    const client = await pool.connect();
    await client.query("select pg_advisory_lock($1)", [TEST_DB_LOCK_KEY]);
    lockClient = client;
    await ensureMigrationViews(client);
  })();
  return lockPending;
}

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../migrations");

/**
 * The views the SQL migrations define (`create or replace view <name> as … ;`, e.g. 036's resource_stash_v), in
 * migration order (a later file's redefinition wins). drizzle-kit push builds the tables from schema.ts but leaves an
 * `.existing()` view alone, so a test database set up the documented way (`DATABASE_URL=… db:push --force`) has none
 * of them; the migration stays their one source. A view statement ends at the first `;` that closes a line.
 */
export function migrationViews(dir = MIGRATIONS_DIR): Array<{ name: string; sql: string }> {
  const out: Array<{ name: string; sql: string }> = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) {
    for (const m of readFileSync(join(dir, f), "utf8").matchAll(/^create\s+or\s+replace\s+view\s+([\w."]+)\s+as\b[\s\S]*?;[ \t]*$/gim)) {
      out.push({ name: m[1]!, sql: m[0] });
    }
  }
  return out;
}

/**
 * Creates the migrations' views on the test database (once per DB test file, under its file lock): `create or
 * replace` is idempotent; a view whose columns changed since it was made is dropped and made again.
 */
async function ensureMigrationViews(client: import("pg").PoolClient): Promise<void> {
  for (const v of migrationViews()) {
    try {
      await client.query(v.sql);
    } catch {
      await client.query(`drop view if exists ${v.name} cascade`);
      await client.query(v.sql);
    }
  }
}

/**
 * Releases the file lock and closes the pool; use as the file's `after` hook.
 * When --test-name-pattern matches no test of a file, node:test runs `after` without awaiting the
 * async `before`: the lock is still being taken here. Wait for it first, or the late client keeps
 * the process alive forever while holding the advisory lock (every other DB test file then hangs).
 */
export async function closeTestDb(pool: Pool): Promise<void> {
  await lockPending?.catch(() => undefined);
  lockPending = null;
  if (lockClient) {
    await lockClient.query("select pg_advisory_unlock($1)", [TEST_DB_LOCK_KEY]).catch(() => undefined);
    lockClient.release();
    lockClient = null;
  }
  await pool.end();
}

export async function resetDb(db: Db): Promise<void> {
  await db.execute(sql`truncate table
    users, items, item_events, stash_stacks, loadouts, loadout_drafts, raids, raid_exits, raid_entries, pvp_kills,
    seasons, season_rules_changelog, season_week_digests, season_user_weeks, season_claims, season_rosters, season_results,
    season_board_daily, season_point_marks,
    season_payouts, season_nft_mints, season_manifests,
    credit_ledger, dog_tag_payouts, economy_params, economy_daily, listings, trades, money_ledger,
    match_results, deposits, withdrawals, chain_events, onchain_ops, economy_param_log, spoils_price_samples,
    guild_bases, guild_base_store, guild_donations, guild_base_log, guild_rations, guild_storage, guild_member_history,
    guild_pending_actions, guild_tag_holds, guild_designs, guild_slots, guild_cosmetic_orders, guild_top10_marks,
    world_servers, world_tiles, world_tile_open, room_heartbeats, seat_claims, tile_evac_uses, world_fill_samples, world_metrics,
    raid_hops, raid_legs, raid_kills, raid_boss_hits,
    world_events, world_event_participants, resource_units, resource_unit_events, resource_listings, wallet_login_nonces
    restart identity cascade`);
  // WP-11: the seasons a test wrote are gone — drop the process cache of lib/season/config.ts too.
  resetSeasonCache();
}

export async function makeUser(db: Db, nick = `u${randomUUID().slice(0, 8)}`): Promise<string> {
  const [u] = await db
    .insert(users)
    .values({ email: `${nick}@test.local`, passwordHash: "x", nickname: nick, depositAddress: `dep-${nick}` })
    .returning({ id: users.id });
  return u!.id;
}

export async function makeItem(
  db: Db,
  v: { def: string; rarity?: number; dur?: number; state?: ItemState; ownerId?: string | null; lockRaids?: number; bound?: boolean },
): Promise<string> {
  const [r] = await db
    .insert(items)
    .values({
      defId: v.def,
      rarity: v.rarity ?? 0,
      durability: v.dur ?? 100,
      state: v.state ?? "in_stash",
      ownerId: v.ownerId ?? null,
      origin: "seed",
      lockRaids: v.lockRaids ?? 0,
      bound: v.bound ?? false,
    })
    .returning({ id: items.id });
  return r!.id;
}
