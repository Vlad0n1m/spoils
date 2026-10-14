// WP-17 on a real (local, throw-away) database: deploy/scripts/migrate.sh applies SQL with psql and
// refuses destructive files and a schema drift; maintenance.sh stores and removes the window with an
// audit row. Creates `${DRIFT_DB_PREFIX:-schema_drift_test}_ops_<pid>` on DRIFT_PG_URL (default
// postgresql://localhost:5432) and drops it; skipped when no server answers.
//
//   apps/game-server/node_modules/.bin/tsx --test deploy/scripts/deploy-db.test.mjs
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const pg = createRequire(path.join(root, "apps/web/package.json"))("pg");

const PG_URL = (process.env.DRIFT_PG_URL || "postgresql://localhost:5432").replace(/\/+$/, "");
const DB = `${process.env.DRIFT_DB_PREFIX || "schema_drift_test"}_ops_${process.pid}`;
const URL_DB = `${PG_URL}/${DB}`;

async function q(url, sql, params) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return await c.query(sql, params);
  } finally {
    await c.end();
  }
}
let reachable = true;
try {
  await q(`${PG_URL}/postgres`, "select 1");
} catch {
  reachable = false;
}

function sh(script, ...args) {
  const r = spawnSync("bash", [path.join(here, script), ...args], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: URL_DB, MIGRATE_MODE: "" },
    timeout: 180_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const tmp = mkdtempSync(path.join(os.tmpdir(), "spoils-mig-"));
function sqlFile(name, body) {
  const f = path.join(tmp, name);
  writeFileSync(f, body);
  return f;
}

describe("migrate.sh and maintenance.sh on a database", { skip: reachable ? false : `no Postgres at ${PG_URL}` }, () => {
  before(async () => {
    await q(`${PG_URL}/postgres`, `drop database if exists ${DB}`);
    await q(`${PG_URL}/postgres`, `create database ${DB}`);
    // The schema of this checkout, as the migrate service builds a fresh database.
    const r = spawnSync(path.join(root, "apps/web/node_modules/.bin/tsx"), ["scripts/db-migrate.ts"], {
      cwd: path.join(root, "apps/web"),
      env: { ...process.env, DATABASE_URL: URL_DB, MIGRATE_MODE: "" },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  });
  after(async () => {
    await q(`${PG_URL}/postgres`, `drop database if exists ${DB}`);
  });

  test("an applied repo migration (idempotent re-run) leaves the database in sync", () => {
    const r = sh("migrate.sh", "032");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /applying 032_preseason\.sql/);
    assert.match(r.out, /database in sync with schema\.ts/);
  });

  test("a destructive file is refused before anything runs", async () => {
    const ok = sqlFile("950_ok.sql", "create table if not exists wp17_probe (id int);\n");
    const bad = sqlFile("951_bad.sql", "-- drops a column\nalter table users drop column nickname;\n");
    const r = sh("migrate.sh", "--no-check", ok, bad);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /951_bad\.sql: destructive statements/);
    const t = await q(URL_DB, "select to_regclass('public.wp17_probe') as t");
    assert.equal(t.rows[0].t, null, "the additive file before it was not applied either");
    const col = await q(URL_DB, "select 1 from information_schema.columns where table_name = 'users' and column_name = 'nickname'");
    assert.equal(col.rowCount, 1);
  });

  test("a file marked destructive-ok passes the lint (reviewed migration)", () => {
    const f = sqlFile("952_marked.sql", "-- migrate: destructive-ok drops a probe table created by this test\ndrop table if exists wp17_never;\n");
    const r = sh("migrate.sh", "--dry-run", f);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /destructive statements allowed \(file marker\)/);
  });

  test("SQL that schema.ts does not mirror: applied, then the check stops the deploy", async () => {
    const f = sqlFile("953_index_only_in_sql.sql", "set lock_timeout = '2s';\ncreate index if not exists wp17_probe_idx on users (created_at);\n");
    const r = sh("migrate.sh", f);
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /DROP INDEX IF EXISTS "wp17_probe_idx"/);
    assert.match(r.out, /do NOT deploy this web/);
    await q(URL_DB, "drop index wp17_probe_idx");
    assert.equal(sh("migrate.sh", "--check-only").code, 0);
  });

  test("a failing file stops the run; later files are not applied", async () => {
    const broken = sqlFile("954_broken.sql", "alter table no_such_table add column x int;\n");
    const later = sqlFile("955_later.sql", "create table if not exists wp17_later (id int);\n");
    const r = sh("migrate.sh", "--no-check", broken, later);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /954_broken\.sql failed/);
    const t = await q(URL_DB, "select to_regclass('public.wp17_later') as t");
    assert.equal(t.rows[0].t, null);
  });

  test("maintenance window: schedule stores the timeline and an audit row; cancel removes it", async () => {
    const at = new Date(Date.now() + 3 * 86_400_000);
    at.setUTCSeconds(0, 0);
    const iso = at.toISOString().replace(".000Z", "Z");
    const r = sh("maintenance.sh", "schedule", iso, "--note", "S1 launch: hex world");
    assert.equal(r.code, 0, r.out);
    const row = await q(URL_DB, "select value from economy_params where key = 'maintenance'");
    assert.deepEqual(row.rows[0].value, {
      at: at.toISOString(),
      bannerFrom: new Date(at.getTime() - 86_400_000).toISOString(),
      lobbyCloseAt: new Date(at.getTime() - 55 * 60_000).toISOString(),
      note: "S1 launch: hex world",
    });
    const st = sh("maintenance.sh", "status");
    assert.equal(st.code, 0, st.out);
    assert.match(st.out, /players in a raid: 0/);
    const c = sh("maintenance.sh", "cancel");
    assert.equal(c.code, 0, c.out);
    assert.equal((await q(URL_DB, "select 1 from economy_params where key = 'maintenance'")).rowCount, 0);
    const audit = await q(URL_DB, "select action, note, old_value is null as no_old, new_value is null as no_new from admin_audit order by id");
    assert.deepEqual(audit.rows, [
      { action: "maintenance.schedule", note: "S1 launch: hex world", no_old: true, no_new: false },
      { action: "maintenance.cancel", note: null, no_old: false, no_new: true },
    ]);
  });
});
