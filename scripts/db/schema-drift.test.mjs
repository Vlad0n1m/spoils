// scripts/db/schema-drift.sh (HEX_WORLD_PLAN §0.2, WP-17): the repository has no drift, and the check
// catches the synthetic cases of the plan — an index only in SQL (A) and a schema.ts change without a
// migration (B). The check's two throw-away databases are named after the infra test database
// (apps/web/scripts/infra-test-db.ts: `<package db>_drift_<pid>_{a,b}`, e.g.
// extract_test_wp_17_infra_prep_drift_123_a) on its server, and dropped by the check. Without Postgres
// it is skipped locally and fails in CI (INFRA_PG_REQUIRED=1).
//
//   apps/game-server/node_modules/.bin/tsx --test scripts/db/schema-drift.test.mjs
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertReachable, infraTestDb, pgReachable, pgSkip } from "../../apps/web/scripts/infra-test-db.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const script = path.join(here, "schema-drift.sh");
const DB = infraTestDb();
const reachable = await pgReachable(DB);

function drift(...args) {
  const r = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, DRIFT_PG_URL: DB.server, DRIFT_DB_PREFIX: `${DB.name}_drift` },
    timeout: 300_000,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "spoils-drift-"));
// A schema copy must sit under apps/web so drizzle-orm resolves from its node_modules.
const schemaDir = mkdtempSync(path.join(root, "apps/web/.schema-drift-tmp.test-"));
after(() => rmSync(schemaDir, { recursive: true, force: true }));

describe(`schema-drift.sh (${DB.name}_drift_*)`, { skip: pgSkip(reachable, DB) }, () => {
  before(() => assertReachable(reachable, DB));
  test("the repository: every SQL object is in schema.ts and the base schema + new SQL = schema.ts", () => {
    // Base: the commit before 032 (WP-1) — B replays 032 on that schema and must land on schema.ts.
    const base = spawnSync("git", ["-C", root, "log", "--format=%H", "--diff-filter=A", "-1", "--", "apps/web/migrations/032_preseason.sql"], {
      encoding: "utf8",
    }).stdout.trim();
    const r = drift("--base", base ? `${base}^` : "none");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /A: ok/);
    if (base) assert.match(r.out, /B: \+ 032_preseason\.sql[\s\S]*B: ok/);
    assert.match(r.out, /OK: no drift/);
  });

  test("A catches an index that exists only in SQL", () => {
    const f = path.join(tmp, "999_drift_probe.sql");
    writeFileSync(f, "set lock_timeout = '2s';\ncreate index if not exists drift_probe_idx on users (created_at);\n");
    const r = drift("--base", "none", "--extra-sql", f);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /DROP INDEX IF EXISTS "drift_probe_idx"/);
    assert.match(r.out, /A: DRIFT/);
  });

  test("B runs every new migration twice: a non-idempotent one fails (migrate.sh may rerun it)", () => {
    // Untracked, as a package's migration is before its first commit; removed whatever happens.
    const f = path.join(root, "apps/web/migrations/998_drift_probe_not_idempotent.sql");
    writeFileSync(f, "set lock_timeout = '2s';\ncreate table drift_probe_ni (id integer);\n");
    try {
      const r = drift("--base", "HEAD");
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /B: \+ 998_drift_probe_not_idempotent\.sql \(twice\)/);
      assert.match(r.out, /998_drift_probe_not_idempotent\.sql is not idempotent/);
    } finally {
      rmSync(f, { force: true });
    }
  });

  test("B catches a schema.ts change without a SQL migration", () => {
    const schema = readFileSync(path.join(root, "apps/web/src/db/schema.ts"), "utf8");
    const f = path.join(schemaDir, "schema.ts");
    writeFileSync(f, `${schema}\nexport const driftProbe = pgTable("drift_probe", { id: integer("id").primaryKey() });\n`);
    const r = drift("--base", "HEAD", "--schema", f);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /A: ok/);
    assert.match(r.out, /CREATE TABLE IF NOT EXISTS "drift_probe"/);
    assert.match(r.out, /B: DRIFT/);
  });
});
