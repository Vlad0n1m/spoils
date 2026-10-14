/**
 * `migrate` without --force (scripts/db-migrate.ts, WP-17): the statement classifier, the no-op
 * SET DEFAULT filter, the unknown-object check, and — on a throw-away local database — that migrate
 * refuses a destructive diff and applies an additive one.
 *
 *   cd apps/web && ../game-server/node_modules/.bin/tsx --test scripts/db-migrate.test.ts
 *
 * The DB part creates and drops its own database `${DRIFT_DB_PREFIX:-schema_drift_test}_mig_<pid>`
 * on DRIFT_PG_URL (default postgresql://localhost:5432); it is skipped when that server is unreachable.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import {
  EXIT,
  classifyStatement,
  hasUnknown,
  isNoopSetDefault,
  normalizeDefault,
  parseArgs,
  parseSetDefault,
  unknownObjects,
} from "./db-migrate-lib";

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, "..");

describe("classifyStatement", () => {
  const additive = [
    `CREATE TABLE IF NOT EXISTS "world_tiles" (\n\t"tile_key" text PRIMARY KEY NOT NULL\n);`,
    `CREATE TABLE "x" ("a" integer);`,
    `CREATE INDEX IF NOT EXISTS "raids_status_ends_idx" ON "raids" USING btree ("status","ends_at");`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "raids_tile_cycle" ON "raids" USING btree ("world_id","tile_key") WHERE reopen = 0;`,
    `CREATE TYPE "public"."hop_state" AS ENUM('reserved', 'committed');`,
    `ALTER TYPE "public"."raid_status" ADD VALUE 'paused';`,
    `ALTER TABLE "raids" ADD COLUMN "host_path" text;`,
    `ALTER TABLE "raids" ADD COLUMN "reopen" smallint DEFAULT 0 NOT NULL;`,
    `ALTER TABLE "season_points" ADD CONSTRAINT "season_points_sign" CHECK (points >= 0);`,
    `ALTER TABLE "users" ALTER COLUMN "balance_cents" SET DEFAULT 0;`,
    `DO $$ BEGIN\n ALTER TABLE "raid_hops" ADD CONSTRAINT "raid_hops_user_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;\nEXCEPTION\n WHEN duplicate_object THEN null;\nEND $$;`,
    `CREATE SEQUENCE IF NOT EXISTS "public"."s" INCREMENT BY 1;`,
  ];
  for (const sql of additive) {
    test(`additive: ${sql.slice(0, 60)}`, () => assert.equal(classifyStatement(sql).kind, "additive"));
  }
  const destructive: [string, RegExp][] = [
    [`DROP TABLE "guild_chat" CASCADE;`, /drops/],
    [`ALTER TABLE "users" DROP COLUMN IF EXISTS "probe";`, /drops/],
    [`DROP INDEX IF EXISTS "drift_probe_idx";`, /index or a constraint/],
    [`ALTER TABLE "pass_unlocks" DROP CONSTRAINT "pass_unlocks_source";`, /index or a constraint/],
    [`ALTER TABLE "raids" ALTER COLUMN "reopen" SET DATA TYPE integer;`, /type/],
    [`ALTER TABLE "raids" ALTER COLUMN "host_path" SET NOT NULL;`, /NOT NULL/],
    [`ALTER TABLE "raids" ALTER COLUMN "host_path" DROP NOT NULL;`, /NOT NULL/],
    [`ALTER TABLE "raids" ALTER COLUMN "reopen" DROP DEFAULT;`, /default/],
    [`ALTER TABLE "users" RENAME COLUMN "a" TO "b";`, /renames/],
    [`ALTER TABLE "a" RENAME TO "b";`, /renames/],
    [`truncate table "users" cascade;`, /truncates/],
    [`DELETE FROM "users";`, /deletes/],
    [`ALTER TABLE "raids" ADD COLUMN "x" text, DROP COLUMN "y";`, /drops/],
    [`ALTER TABLE "raids" DISABLE ROW LEVEL SECURITY;`, /allowlist/],
  ];
  for (const [sql, reason] of destructive) {
    test(`destructive: ${sql.slice(0, 60)}`, () => {
      const c = classifyStatement(sql);
      assert.equal(c.kind, "destructive");
      assert.match(c.reason, reason);
    });
  }
});

describe("no-op SET DEFAULT", () => {
  test("parses table, column and expression", () => {
    assert.deepEqual(parseSetDefault(`ALTER TABLE "users" ALTER COLUMN "balance_cents" SET DEFAULT 0;`), {
      table: "users",
      column: "balance_cents",
      expr: "0",
    });
    assert.equal(parseSetDefault(`ALTER TABLE "users" ADD COLUMN "x" text;`), null);
  });
  test("normalizes casts, parentheses, quoted numbers; keeps quoted text as is", () => {
    assert.equal(normalizeDefault("'0'::bigint"), "0");
    assert.equal(normalizeDefault("(0)"), "0");
    assert.equal(normalizeDefault("NOW()"), "now()");
    assert.equal(normalizeDefault("'Active'::text"), "'Active'");
  });
  test("the same value is a no-op, another value or no default is not", () => {
    const s = `ALTER TABLE "users" ALTER COLUMN "balance_cents" SET DEFAULT 0;`;
    assert.equal(isNoopSetDefault(s, "0"), true);
    assert.equal(isNoopSetDefault(s, "'0'::bigint"), true);
    assert.equal(isNoopSetDefault(s, "1"), false);
    assert.equal(isNoopSetDefault(s, null), false);
    assert.equal(isNoopSetDefault(`ALTER TABLE "t" ALTER COLUMN "c" SET DEFAULT 'a';`, "'A'::text"), false);
  });
});

describe("unknownObjects", () => {
  const snapshot = {
    tables: {
      "public.users": { name: "users", schema: "", columns: { id: { name: "id" }, nickname: { name: "nickname" } } },
    },
    enums: { "public.raid_status": { name: "raid_status", schema: "public", values: ["running", "settled"] } },
  };
  test("nothing unknown when the database matches", () => {
    const u = unknownObjects(snapshot, { tables: { users: ["id", "nickname"] }, enums: { raid_status: ["running"] } });
    assert.equal(hasUnknown(u), false);
  });
  test("tables, columns, enums and enum values the schema lacks", () => {
    const u = unknownObjects(snapshot, {
      tables: { users: ["id", "nickname", "legacy"], old_table: ["id"] },
      enums: { raid_status: ["running", "settled", "paused"], old_enum: ["a"] },
    });
    assert.deepEqual(u, { tables: ["old_table"], columns: ["users.legacy"], enums: ["old_enum"], enumValues: ["raid_status.paused"] });
    assert.equal(hasUnknown(u), true);
  });
});

describe("parseArgs", () => {
  test("additive by default, MIGRATE_MODE and flags override", () => {
    assert.deepEqual(parseArgs([], {}), { mode: "additive", schemaPath: null, json: false });
    assert.equal(parseArgs([], { MIGRATE_MODE: "check" }).mode, "check");
    assert.equal(parseArgs(["--check"], { MIGRATE_MODE: "additive" }).mode, "check");
    assert.deepEqual(parseArgs(["--mode", "additive", "--schema", "x.ts", "--json"], {}), {
      mode: "additive",
      schemaPath: "x.ts",
      json: true,
    });
  });
  test("there is no force mode", () => {
    assert.throws(() => parseArgs(["--mode", "force"], {}), /check or additive/);
    assert.throws(() => parseArgs(["--force"], {}), /unknown argument/);
    assert.throws(() => parseArgs([], { MIGRATE_MODE: "force" }), /check or additive/);
  });
});

// ------------------------------------------------------------------ against a real database

const PG_URL = (process.env.DRIFT_PG_URL || "postgresql://localhost:5432").replace(/\/+$/, "");
const DB = `${process.env.DRIFT_DB_PREFIX || "schema_drift_test"}_mig_${process.pid}`;
const TSX = path.join(web, "node_modules/.bin/tsx");

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: `${PG_URL}/postgres` });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}
let reachable = false;
try {
  await admin(async () => undefined);
  reachable = true;
} catch {
  reachable = false;
}

function migrate(...args: string[]): { code: number; out: string } {
  const r = spawnSync(TSX, [path.join(here, "db-migrate.ts"), ...args], {
    cwd: web,
    env: { ...process.env, DATABASE_URL: `${PG_URL}/${DB}`, MIGRATE_MODE: "" },
    encoding: "utf8",
    timeout: 120_000,
  });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}
async function sql(q: string): Promise<pg.QueryResult> {
  const c = new pg.Client({ connectionString: `${PG_URL}/${DB}` });
  await c.connect();
  try {
    return await c.query(q);
  } finally {
    await c.end();
  }
}

describe("migrate on a database", { skip: reachable ? false : `no Postgres at ${PG_URL}` }, () => {
  before(async () => {
    await admin(async (c) => {
      await c.query(`drop database if exists ${DB}`);
      await c.query(`create database ${DB}`);
    });
  });
  after(async () => {
    await admin((c) => c.query(`drop database if exists ${DB}`));
  });

  test("a clean database: check reports drift, additive builds the schema, then check is empty", () => {
    const check = migrate("--check");
    assert.equal(check.code, EXIT.DRIFT, check.out);
    const push = migrate();
    assert.equal(push.code, EXIT.OK, push.out);
    assert.match(push.out, /applied/);
    const again = migrate("--check");
    assert.equal(again.code, EXIT.OK, again.out);
    assert.match(again.out, /empty diff/);
  });

  test("an index only in SQL: migrate refuses to drop it and applies nothing", async () => {
    await sql(`create index drift_probe_idx on users (created_at)`);
    // An additive change waits in the same diff: refused together, nothing applied.
    await sql(`drop index raids_status_ends_idx`);
    const r = migrate();
    assert.equal(r.code, EXIT.DESTRUCTIVE, r.out);
    assert.match(r.out, /DROP INDEX IF EXISTS "drift_probe_idx"/);
    assert.match(r.out, /nothing applied/);
    const idx = await sql(`select indexname from pg_indexes where indexname in ('drift_probe_idx', 'raids_status_ends_idx')`);
    assert.deepEqual(idx.rows.map((x) => x.indexname), ["drift_probe_idx"]);
    assert.equal(migrate("--check").code, EXIT.DRIFT);
    await sql(`drop index drift_probe_idx`);
  });

  test("a column the schema lacks: refused before the diff (no rename prompt), data kept", async () => {
    await sql(`alter table users add column legacy_note text`);
    const r = migrate();
    assert.equal(r.code, EXIT.DESTRUCTIVE, r.out);
    assert.match(r.out, /column users\.legacy_note/);
    const col = await sql(`select 1 from information_schema.columns where table_name = 'users' and column_name = 'legacy_note'`);
    assert.equal(col.rowCount, 1);
    await sql(`alter table users drop column legacy_note`);
  });

  test("an additive diff is applied in additive mode and the database is in sync again", async () => {
    const r = migrate();
    assert.equal(r.code, EXIT.OK, r.out);
    assert.match(r.out, /CREATE INDEX IF NOT EXISTS "raids_status_ends_idx"/);
    const idx = await sql(`select 1 from pg_indexes where indexname = 'raids_status_ends_idx'`);
    assert.equal(idx.rowCount, 1);
    assert.equal(migrate("--check").code, EXIT.OK);
  });
});
