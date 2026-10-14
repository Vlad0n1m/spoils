/**
 * `migrate` without --force (scripts/db-migrate.ts, WP-17): the statement classifier, the no-op
 * SET DEFAULT filter, the unknown-object check, and — on a throw-away local database — that migrate
 * refuses a destructive diff and applies an additive one.
 *
 *   cd apps/web && ../game-server/node_modules/.bin/tsx --test scripts/db-migrate.test.ts
 *
 * The DB part runs on the infra test database (scripts/infra-test-db.ts: the package's own
 * DATABASE_URL when it names a local test database, else extract_test_infra) and empties its `public`
 * schema first; without Postgres it is skipped locally and fails in CI (INFRA_PG_REQUIRED=1).
 */
import { before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXIT,
  classifyStatement,
  hasUnknown,
  isNoopSetDefault,
  missingObjects,
  normalizeDefault,
  parseArgs,
  parseSetDefault,
  rollbackBlockers,
  unknownObjects,
} from "./db-migrate-lib";
import { DEFAULT_INFRA_DB, assertReachable, infraTestDb, isLocalTestDb, pgReachable, pgSkip, query, resetInfraDb } from "./infra-test-db";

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
    // A required column that fills itself, and a ';' inside a literal or an identifier.
    `ALTER TABLE "raids" ADD COLUMN "seq" bigserial NOT NULL;`,
    `ALTER TABLE "raids" ADD COLUMN "n" integer GENERATED ALWAYS AS IDENTITY NOT NULL;`,
    `ALTER TABLE "raids" ADD COLUMN "note" text DEFAULT 'a;b' NOT NULL;`,
    `CREATE TABLE "semi;colon" ("a" integer);`,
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
    // Review: a NOT NULL column without a default breaks the running build's INSERTs.
    [`ALTER TABLE "raids" ADD COLUMN "host_path" text NOT NULL;`, /NOT NULL column without a default/],
    [`ALTER TABLE "raids" ADD COLUMN "a" text DEFAULT 'x', ADD COLUMN "b" text NOT NULL;`, /NOT NULL column without a default/],
    [`ALTER TABLE "raids" ADD COLUMN "k" uuid PRIMARY KEY;`, /NOT NULL column without a default/],
    // Review: only the first statement of a string would be judged.
    [`CREATE TABLE "x" ("a" integer); DROP TABLE "users";`, /several statements/],
    [`ALTER TABLE "raids" ADD COLUMN "x" text;\nTRUNCATE "users";`, /several statements/],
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

describe("missingObjects (rollback mode)", () => {
  const snapshot = {
    tables: {
      "public.users": { name: "users", schema: "", columns: { id: { name: "id" }, nickname: { name: "nickname" } } },
      "public.raids": { name: "raids", schema: "public", columns: { match_id: { name: "match_id" } } },
    },
    enums: { "public.raid_status": { name: "raid_status", schema: "public", values: ["running", "settled"] } },
  };
  test("a newer database (extra tables, columns, enum values) is compatible with an older schema", () => {
    const m = missingObjects(snapshot, {
      tables: { users: ["id", "nickname", "world_server"], raids: ["match_id", "tile_key"], world_tiles: ["tile_key"] },
      enums: { raid_status: ["running", "settled", "transferred"], hop_state: ["reserved"] },
    });
    assert.equal(hasUnknown(m), false);
  });
  test("whatever the older build reads and the database lacks", () => {
    const m = missingObjects(snapshot, { tables: { users: ["id"] }, enums: { raid_status: ["running"] } });
    assert.deepEqual(m, { tables: ["raids"], columns: ["users.nickname"], enums: [], enumValues: ["raid_status.settled"] });
    const noEnum = missingObjects(snapshot, { tables: { users: ["id", "nickname"], raids: ["match_id"] }, enums: {} });
    assert.deepEqual(noEnum.enums, ["raid_status"]);
  });
});

describe("rollbackBlockers (review)", () => {
  test("a newer NOT NULL column without a default on a table the older build writes refuses the rollback", () => {
    const newer = { tables: ["wp17_new"], columns: ["raids.host_path", "raids.note"], enums: [], enumValues: [] };
    const db = { tables: {}, enums: {}, required: ["raids.host_path", "raids.id", "wp17_new.id"] };
    assert.deepEqual(rollbackBlockers(newer, db), ["raids.host_path"]);
    assert.deepEqual(rollbackBlockers(newer, { tables: {}, enums: {} }), []);
  });
});

describe("parseArgs", () => {
  test("additive by default, MIGRATE_MODE and flags override", () => {
    assert.deepEqual(parseArgs([], {}), { mode: "additive", schemaPath: null, json: false });
    assert.equal(parseArgs([], { MIGRATE_MODE: "check" }).mode, "check");
    assert.equal(parseArgs([], { MIGRATE_MODE: "rollback" }).mode, "rollback");
    assert.equal(parseArgs(["--mode", "rollback"], {}).mode, "rollback");
    assert.equal(parseArgs(["--check"], { MIGRATE_MODE: "additive" }).mode, "check");
    assert.deepEqual(parseArgs(["--mode", "additive", "--schema", "x.ts", "--json"], {}), {
      mode: "additive",
      schemaPath: "x.ts",
      json: true,
    });
  });
  test("there is no force mode", () => {
    assert.throws(() => parseArgs(["--mode", "force"], {}), /check, additive or rollback/);
    assert.throws(() => parseArgs(["--force"], {}), /unknown argument/);
    assert.throws(() => parseArgs([], { MIGRATE_MODE: "force" }), /check, additive or rollback/);
  });
});

describe("infra test database (scripts/infra-test-db.ts)", () => {
  const PKG = "postgresql://localhost:5432/extract_test_wp_17_infra_prep";
  test("the package's own DATABASE_URL; never the shared extract_test, the dev database or another host", () => {
    assert.equal(infraTestDb({ DATABASE_URL: PKG }).name, "extract_test_wp_17_infra_prep");
    assert.equal(infraTestDb({ DATABASE_URL: PKG }).server, "postgresql://localhost:5432");
    assert.equal(infraTestDb({ TEST_DATABASE_URL: "postgresql://localhost:5432/extract_test", DATABASE_URL: PKG }).name, "extract_test_wp_17_infra_prep");
    for (const url of ["postgresql://localhost:5432/extract", "postgresql://localhost:5432/extract_test", "postgresql://db.example:5432/spoils_test", "postgresql://localhost:5432/latest"]) {
      assert.equal(infraTestDb({ DATABASE_URL: url }).name, DEFAULT_INFRA_DB, url);
    }
    assert.equal(infraTestDb({ DRIFT_PG_URL: "postgresql://postgres:pw@localhost:5432/" }).url, `postgresql://postgres:pw@localhost:5432/${DEFAULT_INFRA_DB}`);
    assert.equal(infraTestDb({ INFRA_TEST_DATABASE_URL: "postgresql://127.0.0.1/infra_test_x", DATABASE_URL: PKG }).name, "infra_test_x");
    assert.throws(() => infraTestDb({ INFRA_TEST_DATABASE_URL: "postgresql://localhost:5432/extract_test" }), /other than extract_test/);
    assert.throws(() => infraTestDb({ INFRA_TEST_DATABASE_URL: "postgresql://localhost:5432/extract" }), /local test database/);
    assert.equal(isLocalTestDb("postgresql://[::1]:5432/a_test"), true);
  });
  test("unreachable Postgres: skipped locally, a failure in CI", () => {
    const db = infraTestDb({});
    assert.equal(pgSkip(true, db, {}), false);
    assert.match(String(pgSkip(false, db, {})), /no Postgres at postgresql:\/\/localhost:5432/);
    assert.equal(pgSkip(false, db, { CI: "true" }), false);
    assert.equal(pgSkip(false, db, { INFRA_PG_REQUIRED: "1" }), false);
    assert.throws(() => assertReachable(false, db), /Postgres is required/);
  });
});

// ------------------------------------------------------------------ against a real database

const DB = infraTestDb();
const TSX = path.join(web, "node_modules/.bin/tsx");
const reachable = await pgReachable(DB);

function migrate(...args: string[]): { code: number; out: string } {
  const r = spawnSync(TSX, [path.join(here, "db-migrate.ts"), ...args], {
    cwd: web,
    env: { ...process.env, DATABASE_URL: DB.url, MIGRATE_MODE: "" },
    encoding: "utf8",
    timeout: 120_000,
  });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}
const sql = (q: string) => query(DB.url, q);

describe(`migrate on a database (${DB.name})`, { skip: pgSkip(reachable, DB) }, () => {
  before(async () => {
    assertReachable(reachable, DB);
    await resetInfraDb(DB);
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

  test("rollback mode: an older build on a newer database passes, nothing applied; a missing column refuses", async () => {
    // Newer, additive migrations (a table, a column, an enum value) that this schema.ts does not know.
    await sql(`create table wp17_newer (id int primary key)`);
    await sql(`alter table raids add column wp17_newer_col text`);
    const r = migrate("--mode", "rollback");
    assert.equal(r.code, EXIT.OK, r.out);
    assert.match(r.out, /newer object\(s\) kept, nothing applied/);
    assert.equal(migrate().code, EXIT.DESTRUCTIVE, "additive mode still refuses the unknown objects");
    // A column this build reads is gone: the rolled-back web would fail on it.
    await sql(`alter table raids drop column boss_bag_filled`);
    const bad = migrate("--mode", "rollback");
    assert.equal(bad.code, EXIT.DESTRUCTIVE, bad.out);
    assert.match(bad.out, /column raids\.boss_bag_filled/);
    await sql(`drop table wp17_newer`);
    await sql(`alter table raids drop column wp17_newer_col`);
    // Review: a newer NOT NULL column without a default — the rolled-back web's INSERTs into raids fail.
    await sql(`alter table raids add column boss_bag_filled boolean default false not null`);
    await sql(`alter table raids add column wp17_required int not null default 0`);
    await sql(`alter table raids alter column wp17_required drop default`);
    const req = migrate("--mode", "rollback");
    assert.equal(req.code, EXIT.DESTRUCTIVE, req.out);
    assert.match(req.out, /column raids\.wp17_required/);
    assert.match(req.out, /INSERTs/);
    await sql(`alter table raids alter column wp17_required set default 0`);
    assert.equal(migrate("--mode", "rollback").code, EXIT.OK, "with a default the older build's INSERTs work");
    await sql(`alter table raids drop column wp17_required`);
    await sql(`alter table raids drop column boss_bag_filled`);
    assert.equal(migrate().code, EXIT.OK, "additive restores the column");
    assert.equal(migrate("--check").code, EXIT.OK);
  });
});
