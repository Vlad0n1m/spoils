// scripts/db/schema-drift.sh (HEX_WORLD_PLAN §0.2, WP-17): the repository has no drift, and the check
// catches the synthetic cases of the plan — an index only in SQL (A) and a schema.ts change without a
// migration (B). Throw-away databases `${DRIFT_DB_PREFIX:-schema_drift_test}_<pid>_{a,b}` on
// DRIFT_PG_URL (default postgresql://localhost:5432); skipped when no server answers.
//
//   apps/game-server/node_modules/.bin/tsx --test scripts/db/schema-drift.test.mjs
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const script = path.join(here, "schema-drift.sh");
const PG_URL = (process.env.DRIFT_PG_URL || "postgresql://localhost:5432").replace(/\/+$/, "");
const reachable = spawnSync("psql", ["-X", "-q", "-c", "select 1", `${PG_URL}/postgres`], { encoding: "utf8" }).status === 0;

function drift(...args) {
  const r = spawnSync("bash", [script, ...args], { encoding: "utf8", env: { ...process.env }, timeout: 300_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const tmp = mkdtempSync(path.join(os.tmpdir(), "spoils-drift-"));
// A schema copy must sit under apps/web so drizzle-orm resolves from its node_modules.
const schemaDir = mkdtempSync(path.join(root, "apps/web/.schema-drift-tmp.test-"));
after(() => rmSync(schemaDir, { recursive: true, force: true }));

describe("schema-drift.sh", { skip: reachable ? false : `no Postgres at ${PG_URL}` }, () => {
  test("the repository: every SQL object is in schema.ts and the base schema + new SQL = schema.ts", () => {
    // Base: the commit before 032 (WP-1) — B replays 032 on that schema and must land on schema.ts.
    const base = spawnSync("git", ["-C", root, "log", "--format=%H", "--diff-filter=A", "-1", "--", "apps/web/migrations/032_preseason.sql"], {
      encoding: "utf8",
    }).stdout.trim();
    const r = drift("--base", base ? `${base}^` : "none");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /A: ok/);
    if (base) assert.match(r.out, /B: \+ 032_preseason\.sql[\s\S]*B: ok/);
    assert.match(r.out, /no schema drift/);
  });

  test("A catches an index that exists only in SQL", () => {
    const f = path.join(tmp, "999_drift_probe.sql");
    writeFileSync(f, "set lock_timeout = '2s';\ncreate index if not exists drift_probe_idx on users (created_at);\n");
    const r = drift("--base", "none", "--extra-sql", f);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /DROP INDEX IF EXISTS "drift_probe_idx"/);
    assert.match(r.out, /A: DRIFT/);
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
