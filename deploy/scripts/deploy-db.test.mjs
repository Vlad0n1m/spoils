// WP-17 on a real local database: deploy/scripts/migrate.sh applies SQL with psql and refuses
// destructive files and a schema drift; maintenance.sh stores and removes the window with an audit
// row; what it stored reads as the right phases by the reference reading (maintenance-plan.mjs) and by
// the web's reader where one exists (see READER). Runs on the
// infra test database (apps/web/scripts/infra-test-db.ts: the package's own DATABASE_URL when it names
// a local test database, else extract_test_infra) after emptying its `public` schema; without Postgres
// it is skipped locally and fails in CI (INFRA_PG_REQUIRED=1).
//
//   apps/game-server/node_modules/.bin/tsx --test deploy/scripts/deploy-db.test.mjs
import { before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertReachable, infraTestDb, pgReachable, pgSkip, query as q, resetInfraDb } from "../../apps/web/scripts/infra-test-db.ts";
import { parseWindow, phaseAt } from "./maintenance-plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
// The web's reader of the window is NOT on hex-world or main: it is a proposal waiting for Vlad
// (HEX_WORLD_PLAN §5 п. 111), kept on the local branch wp-17-maintenance-web (off main). The round trip
// against it runs with the file in this checkout (once the reader lands) or, until then, with the file
// of that local branch (git show into apps/web/node_modules/.cache, where its drizzle-orm import
// resolves); in CI, where neither exists, it is skipped and the reference reading below still runs.
const READER_PATH = "apps/web/src/lib/maintenance/window.ts";
const READER_BRANCH = "wp-17-maintenance-web";
async function loadReader() {
  const inTree = path.join(root, READER_PATH);
  if (existsSync(inTree)) return { mod: await import(inTree), from: READER_PATH };
  const g = spawnSync("git", ["-C", root, "show", `${READER_BRANCH}:${READER_PATH}`], { encoding: "utf8" });
  if (g.status !== 0) return null;
  const dir = path.join(root, "apps/web/node_modules/.cache/spoils-maintenance-reader");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "window.ts");
  writeFileSync(file, g.stdout);
  return { mod: await import(file), from: `${READER_BRANCH}:${READER_PATH}` };
}
const reader = await loadReader();

const DB = infraTestDb();
const URL_DB = DB.url;
const reachable = await pgReachable(DB);

function sh(script, ...args) {
  const r = spawnSync("bash", [path.join(here, script), ...args], {
    encoding: "utf8",
    env: { ...process.env, DATABASE_URL: URL_DB, MIGRATE_MODE: "", MAINTENANCE_READER_URL: "-" },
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

describe(`migrate.sh and maintenance.sh on a database (${DB.name})`, { skip: pgSkip(reachable, DB) }, () => {
  before(async () => {
    assertReachable(reachable, DB);
    await resetInfraDb(DB);
    // The schema of this checkout, as the migrate service builds a fresh database.
    const r = spawnSync(path.join(root, "apps/web/node_modules/.bin/tsx"), ["scripts/db-migrate.ts"], {
      cwd: path.join(root, "apps/web"),
      env: { ...process.env, DATABASE_URL: URL_DB, MIGRATE_MODE: "", MAINTENANCE_READER_URL: "-" },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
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
    assert.match(st.out, /players in a raid \+ hops in flight: 0/);
    const c = sh("maintenance.sh", "cancel");
    assert.equal(c.code, 0, c.out);
    assert.equal((await q(URL_DB, "select 1 from economy_params where key = 'maintenance'")).rowCount, 0);
    const audit = await q(URL_DB, "select action, note, old_value is null as no_old, new_value is null as no_new from admin_audit order by id");
    assert.deepEqual(audit.rows, [
      { action: "maintenance.schedule", note: "S1 launch: hex world", no_old: true, no_new: false },
      { action: "maintenance.cancel", note: null, no_old: false, no_new: true },
    ]);
  });

  /** schedule → the stored value → cancel. */
  async function scheduleAndRead(at) {
    const r = sh("maintenance.sh", "schedule", at.toISOString().replace(".000Z", "Z"));
    assert.equal(r.code, 0, r.out);
    const row = await q(URL_DB, "select value from economy_params where key = 'maintenance'");
    assert.equal(sh("maintenance.sh", "cancel").code, 0);
    return row.rows[0].value;
  }
  /** The instants around each boundary of a window at `at` and the phase there. */
  const boundaries = (at) => [
    [at - 86_400_000 - 1, "none"],
    [at - 86_400_000, "announced"],
    [at - 55 * 60_000 - 1, "announced"],
    [at - 55 * 60_000, "closing"],
    [at - 1, "closing"],
    [at, "deploying"],
    [at + 3_600_000, "deploying"],
  ];

  test("what schedule stored reads as the window's phases (the reference reading of economy_params.maintenance)", async () => {
    const at = new Date(Date.now() + 2 * 86_400_000);
    at.setUTCSeconds(0, 0);
    const value = await scheduleAndRead(at);
    const w = parseWindow(value);
    assert.ok(w, `parseWindow accepts ${JSON.stringify(value)}`);
    assert.equal(w.at, at.getTime());
    for (const [t, phase] of boundaries(at.getTime())) assert.equal(phaseAt(w, t), phase, new Date(t).toISOString());
    // What status prints for it (the same reference, through the script).
    const cli = spawnSync(process.execPath, [path.join(here, "maintenance-plan.mjs"), "--phase", JSON.stringify(value), "--now", new Date(at.getTime() - 30 * 60_000).toISOString()], { encoding: "utf8" });
    assert.equal(cli.stdout.trim(), "closing");
    // A value the web would not read is malformed, never a window.
    for (const bad of [null, [], { at: value.at }, { ...value, lobbyCloseAt: value.at, at: value.lobbyCloseAt }, { ...value, at: "tomorrow" }]) {
      assert.equal(parseWindow(bad), null, JSON.stringify(bad));
    }
  });

  test(
    "the web's reader reads what schedule stored exactly as the reference does (the economy_params.maintenance contract)",
    { skip: reader ? false : `no web reader here: not in this checkout, no local branch ${READER_BRANCH} (HEX_WORLD_PLAN §5 п. 111)` },
    async () => {
      const at = new Date(Date.now() + 2 * 86_400_000);
      at.setUTCSeconds(0, 0);
      const value = await scheduleAndRead(at);
      const w = reader.mod.parseMaintenanceWindow(value);
      assert.ok(w, `${reader.from}: parseMaintenanceWindow accepts the stored value`);
      assert.deepEqual(w, parseWindow(value), reader.from);
      for (const [t, phase] of boundaries(at.getTime())) {
        assert.equal(reader.mod.maintenancePhase(w, t), phase, `${reader.from} at ${new Date(t).toISOString()}`);
      }
      for (const bad of [null, [], { at: value.at }, { ...value, lobbyCloseAt: value.at, at: value.lobbyCloseAt }]) {
        assert.equal(reader.mod.parseMaintenanceWindow(bad), null, `${reader.from}: ${JSON.stringify(bad)}`);
      }
    },
  );
});
