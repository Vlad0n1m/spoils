/**
 * The database of the DB-backed infra tests (WP-17: deploy/scripts/deploy-db.test.mjs,
 * scripts/db-migrate.test.ts, scripts/db/schema-drift.test.mjs). Never the shared `extract_test` of the
 * web suites, never the dev database `extract` (HEX_WORLD_PLAN §0.4: each package tests on its own
 * database). Which one:
 *   1. INFRA_TEST_DATABASE_URL, when set (it must still name a local test database);
 *   2. else TEST_DATABASE_URL, then DATABASE_URL, the first that names a local test database other
 *      than the shared extract_test — the package's own database (`extract_test_wp_17_infra_prep`);
 *   3. else `extract_test_infra` on DRIFT_PG_URL (default postgresql://localhost:5432): CI.
 * "Local test database" = host localhost / 127.0.0.1 / ::1 / a socket and "test" as a word of the name
 * (the rule of lib/inventory/test-db.ts). The tests wipe its `public` schema. The two extra databases
 * the drift check needs are named after it (`<name>_drift_<pid>_{a,b}`) and dropped by the check.
 *
 * Postgres unreachable: the suites are skipped locally with a reason, and FAIL when CI=true or
 * INFRA_PG_REQUIRED=1 (scripts/ci.sh sets it): CI never goes green without them.
 */
import pg from "pg";

type Env = Readonly<Record<string, string | undefined>>;

const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1", "[::1]"]);
const SHARED = new Set(["extract", "extract_test"]);
export const DEFAULT_INFRA_DB = "extract_test_infra";

function parse(url: string): { server: string; name: string; host: string } | null {
  try {
    const u = new URL(url);
    const name = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
    const host = u.hostname;
    u.pathname = "";
    u.search = "";
    return { server: u.toString().replace(/\/+$/, ""), name, host };
  } catch {
    return null;
  }
}

/** A database on this machine whose name has "test" as a word (`extract_test_wp_17_infra_prep`). */
export function isLocalTestDb(url: string): boolean {
  const p = parse(url);
  return p != null && LOCAL_HOSTS.has(p.host) && /(^|[_-])test([_-]|$)/i.test(p.name) && /^[a-z0-9_]+$/i.test(p.name);
}

export interface InfraTestDb {
  /** Full URL of the test database. */
  url: string;
  /** Server URL without a database name (admin connections go to `${server}/postgres`). */
  server: string;
  /** Database name ([A-Za-z0-9_] only). */
  name: string;
}

export function infraTestDb(env: Env = process.env): InfraTestDb {
  const explicit = env.INFRA_TEST_DATABASE_URL?.trim();
  if (explicit) {
    const p = parse(explicit);
    if (!p || !isLocalTestDb(explicit) || SHARED.has(p.name)) {
      throw new Error(`INFRA_TEST_DATABASE_URL must name a local test database other than extract_test (got "${p?.name ?? "?"}")`);
    }
    return { url: explicit, server: p.server, name: p.name };
  }
  for (const key of ["TEST_DATABASE_URL", "DATABASE_URL"] as const) {
    const v = env[key]?.trim();
    if (!v || !isLocalTestDb(v)) continue;
    const p = parse(v)!;
    if (SHARED.has(p.name)) continue;
    return { url: v, server: p.server, name: p.name };
  }
  const server = (env.DRIFT_PG_URL?.trim() || "postgresql://localhost:5432").replace(/\/+$/, "");
  return { url: `${server}/${DEFAULT_INFRA_DB}`, server, name: DEFAULT_INFRA_DB };
}

/** CI must run the DB suites: unreachable Postgres fails instead of skipping. */
export function pgRequired(env: Env = process.env): boolean {
  return env.CI === "true" || env.INFRA_PG_REQUIRED === "1";
}

export async function query(url: string, text: string, params?: unknown[]): Promise<pg.QueryResult> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await c.query(text, params);
  } finally {
    await c.end();
  }
}

export async function pgReachable(db: InfraTestDb): Promise<boolean> {
  try {
    await query(`${db.server}/postgres`, "select 1");
    return true;
  } catch {
    return false;
  }
}

/**
 * The `skip` option of a DB suite: false when Postgres answers or is required (the suite then fails
 * in its `before` through assertReachable), else the reason.
 */
export function pgSkip(reachable: boolean, db: InfraTestDb, env: Env = process.env): false | string {
  if (reachable || pgRequired(env)) return false;
  return `no Postgres at ${db.server} (set INFRA_PG_REQUIRED=1 to fail instead)`;
}

export function assertReachable(reachable: boolean, db: InfraTestDb): void {
  if (!reachable) throw new Error(`Postgres is required (CI / INFRA_PG_REQUIRED=1) but ${db.server} does not answer`);
}

/** Creates the test database when missing and empties its `public` schema. */
export async function resetInfraDb(db: InfraTestDb): Promise<void> {
  if (!/^[A-Za-z0-9_]+$/.test(db.name) || SHARED.has(db.name)) throw new Error(`refusing to reset "${db.name}"`);
  const exists = await query(`${db.server}/postgres`, "select 1 from pg_database where datname = $1", [db.name]);
  if (exists.rowCount === 0) await query(`${db.server}/postgres`, `create database ${db.name}`);
  await query(db.url, "drop schema if exists public cascade; create schema public");
}
