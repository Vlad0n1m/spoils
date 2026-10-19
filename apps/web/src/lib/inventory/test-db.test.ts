/**
 * Which database the DB tests use (test-db.ts testDatabaseUrl, plan §0.4): TEST_DATABASE_URL, else a
 * DATABASE_URL naming a test database (a package's own one), else the shared `extract_test` — never
 * the dev database. Pure: no connection. Run (from apps/web):
 * ../game-server/node_modules/.bin/tsx --test src/lib/inventory/test-db.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { migrationViews, testDatabaseUrl } from "./test-db";

const OWN = "postgresql://localhost:5432/extract_test_wp_1_preseason";
const SHARED = "postgresql://localhost:5432/extract_test";

test("TEST_DATABASE_URL first, then a test DATABASE_URL, then the shared extract_test", () => {
  assert.equal(testDatabaseUrl({ TEST_DATABASE_URL: OWN, DATABASE_URL: "postgresql://localhost:5432/other_test" }), OWN);
  assert.equal(testDatabaseUrl({ DATABASE_URL: OWN }), OWN);
  assert.equal(testDatabaseUrl({}), SHARED);
});

test("a DATABASE_URL of the dev database (or anything without 'test' in its name) is ignored", () => {
  assert.equal(testDatabaseUrl({ DATABASE_URL: "postgresql://localhost:5432/extract" }), SHARED);
  assert.equal(testDatabaseUrl({ DATABASE_URL: "postgresql://db.example:5432/spoils?sslmode=require" }), SHARED);
  assert.equal(testDatabaseUrl({ DATABASE_URL: "not a url" }), SHARED);
});

test("only a local database with 'test' as a word: never another host's, never `latest` or `contest` (resetDb truncates)", () => {
  // Another host: an exported staging URL must not be truncated by a local test run.
  assert.equal(testDatabaseUrl({ DATABASE_URL: "postgresql://u:p@staging.example:5432/spoils_test" }), SHARED);
  assert.equal(testDatabaseUrl({ DATABASE_URL: "postgresql://10.0.0.5:5432/extract_test_wp_1" }), SHARED);
  // A name that merely contains the letters.
  assert.equal(testDatabaseUrl({ DATABASE_URL: "postgresql://localhost:5432/spoils_latest" }), SHARED);
  assert.equal(testDatabaseUrl({ DATABASE_URL: "postgresql://localhost:5432/contest" }), SHARED);
  // Local forms that do count.
  for (const url of [
    "postgresql://127.0.0.1:5432/extract_test",
    "postgresql://[::1]:5432/test-db",
    "postgresql://u:p@localhost/extract_test_wp_2_rules",
    "postgresql:///extract_test_link?host=/tmp",
  ]) {
    assert.equal(testDatabaseUrl({ DATABASE_URL: url }), url, url);
  }
});

test("the migrations' views a db:push database lacks: 036's resource_stash_v, whole statements, in migration order", () => {
  const views = migrationViews();
  const stash = views.find((v) => v.name === "resource_stash_v");
  assert.ok(stash, "036_world_events.sql defines resource_stash_v (drizzle-kit leaves `.existing()` views alone)");
  for (const v of views) {
    assert.match(v.sql, /^create\s+or\s+replace\s+view\s/i, v.name);
    assert.match(v.sql, /;\s*$/, `${v.name}: the statement reaches its closing ;`);
    assert.equal(v.sql.split(";").length, 2, `${v.name}: one statement`);
  }
  assert.match(stash.sql, /group by owner, def, state, own, deadline_at;$/);
});
