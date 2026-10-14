/**
 * Which database the DB tests use (test-db.ts testDatabaseUrl, plan §0.4): TEST_DATABASE_URL, else a
 * DATABASE_URL naming a test database (a package's own one), else the shared `extract_test` — never
 * the dev database. Pure: no connection. Run (from apps/web):
 * ../game-server/node_modules/.bin/tsx --test src/lib/inventory/test-db.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { testDatabaseUrl } from "./test-db";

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
