/**
 * The retry-grants cron route (WP-1, docs/HEX_WORLD_PLAN.md gap 10) against the isolated test database
 * (lib/inventory/test-db.ts): 401 without `Authorization: Bearer <CRON_SECRET>` (and with a wrong one)
 * before any database work, and `{ ok: true, granted }` from an authorized call — a paid-but-stuck
 * store purchase (a name colour) granted by the first call, 0 from the next. (It was a season pass until the
 * pivot of 21.10 removed the pass.) retryGrants itself (idempotent, least
 * recently tried first, overlapping runs): lib/season/preseason.test.ts.
 * The route reads the app's `db` (db/client.ts, DATABASE_URL): the test points it at TEST_DATABASE_URL
 * before importing the route and checks the pool's target before the authorized call.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/app/api/cron/retry-grants/route.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { TEST_DATABASE_URL, closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../../../../lib/inventory/test-db";
import type { payLegs } from "../../../../lib/idos/store-pay";
import { payIntentWithIdos } from "../../../../lib/spoils-pay/ledger";
import { startStorePurchase } from "../../../../lib/store/store";

const SECRET = "retry-grants-route-test-secret";
process.env.SPOILS_SEASON_ID = "tseason";
delete process.env.SPOILS_SEASON_END;
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.CRON_SECRET = SECRET;
process.env.GAME_SERVER_HMAC_SECRET ??= "season-test-secret-0123456789abcdef";
process.env.SESSION_SECRET ??= "season-test-session-secret-0123456789";

type Route = typeof import("./route");
let GET: Route["GET"];

const { db, pool } = openTestDb();
before(async () => {
  await lockTestDb(pool);
  // Imported only now: db/client.ts builds its pool from DATABASE_URL at import time.
  ({ GET } = await import("./route"));
});
after(async () => {
  const appPool = (globalThis as { pool?: { end(): Promise<void> } }).pool;
  await appPool?.end();
  await closeTestDb(pool);
});
beforeEach(async () => {
  await resetDb(db);
});

/** The account owns the store name colour (pass_unlocks, source `store`). */
const owns = async (u: string) =>
  (await db.execute(sql`select 1 from pass_unlocks where user_id = ${u}::uuid and reward_id = 'c-store-teal'`)).rows.length > 0;

const call = (authorization?: string) =>
  GET(new Request("http://localhost/api/cron/retry-grants", { headers: authorization ? { authorization } : {} }));

/** A store cosmetic paid in SPOILS whose grant threw (a deploy mid-payment): paid, not granted. */
async function stuckStore(): Promise<string> {
  const u = await makeUser(db);
  const price = async () => ({ usd: 0.00001, at: Date.now() });
  const paid = (async (_p, _orderId, legs) => {
    const total = legs.reduce((a, l) => a + l.spoils, 0);
    return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
  }) as typeof payLegs;
  const r = await startStorePurchase(db, u, "c_store_teal", randomUUID(), { price, samples: null });
  assert.ok(r.ok);
  if (!r.ok) throw new Error("no intent");
  const failing = { store: async () => { throw new Error("deploy in progress"); } };
  const first = await payIntentWithIdos(db, u, { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) }, r.intent.id, { pay: paid, handlers: failing });
  assert.equal(first.status, "paid");
  return u;
}

describe("GET /api/cron/retry-grants (gap 10)", () => {
  test("401 without the CRON_SECRET bearer or with a wrong one; nothing is granted", async () => {
    const u = await stuckStore();
    for (const auth of [undefined, SECRET, "Bearer wrong-secret-value", `Basic ${SECRET}`, `Bearer ${SECRET}x`]) {
      const res = await call(auth);
      assert.equal(res.status, 401, String(auth));
      assert.deepEqual(await res.json(), { error: "unauthorized" });
    }
    assert.equal(await owns(u), false);
  });

  test("an authorized call answers { ok, granted }: the stuck purchase once, then 0", async () => {
    // Safety: the route's pool must be the isolated test database before it may grant anything.
    const appPool = (globalThis as { pool?: { options?: { connectionString?: string } } }).pool;
    assert.equal(appPool?.options?.connectionString, TEST_DATABASE_URL);
    const u = await stuckStore();
    const first = await call(`Bearer ${SECRET}`);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, granted: 1 });
    assert.equal(await owns(u), true);
    const again = await call(`Bearer ${SECRET}`);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { ok: true, granted: 0 });
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from pass_unlocks where user_id = ${u}::uuid and reward_id = 'c-store-teal'`);
    assert.equal(n.rows[0]!.n, 1);
  });
});
