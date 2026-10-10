/**
 * The cached SPOILS balance (lib/idos/spoils-balance.ts, migration 023) against the isolated
 * `extract_test` database: never read → nulls, a write is read back, an older read finishing late does
 * not overwrite a newer one, bad amounts are ignored.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/idos/spoils-balance-db.test.ts
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { readCachedSpoilsBalance, saveSpoilsBalance } from "./spoils-balance";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(() => resetDb(db));

const T1 = new Date("2026-10-10T12:00:00Z");
const T2 = new Date("2026-10-10T12:05:00Z");

test("an account never read has no cached balance", async () => {
  const id = await makeUser(db);
  assert.deepEqual(await readCachedSpoilsBalance(db, id), { spoils: null, at: null });
});

test("a live read is stored and read back, fractions kept", async () => {
  const id = await makeUser(db);
  await saveSpoilsBalance(db, id, 12_345.5, T1);
  assert.deepEqual(await readCachedSpoilsBalance(db, id), { spoils: 12_345.5, at: T1.getTime() });
  await saveSpoilsBalance(db, id, 0, T2);
  assert.deepEqual(await readCachedSpoilsBalance(db, id), { spoils: 0, at: T2.getTime() });
});

test("an older read does not overwrite a newer one", async () => {
  const id = await makeUser(db);
  await saveSpoilsBalance(db, id, 500, T2);
  await saveSpoilsBalance(db, id, 100, T1);
  assert.deepEqual(await readCachedSpoilsBalance(db, id), { spoils: 500, at: T2.getTime() });
});

test("negative or non-finite amounts are ignored; other accounts untouched", async () => {
  const a = await makeUser(db);
  const b = await makeUser(db);
  await saveSpoilsBalance(db, a, 42, T1);
  await saveSpoilsBalance(db, a, -1, T2);
  await saveSpoilsBalance(db, a, Number.NaN, T2);
  assert.deepEqual(await readCachedSpoilsBalance(db, a), { spoils: 42, at: T1.getTime() });
  assert.deepEqual(await readCachedSpoilsBalance(db, b), { spoils: null, at: null });
});
