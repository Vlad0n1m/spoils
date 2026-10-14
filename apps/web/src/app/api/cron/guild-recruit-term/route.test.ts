/**
 * The guild cron routes of WP-12 (docs/GUILD_SEASON_RULES.md M-2, M-5, M-6) against the package's test
 * database: guild-recruit-term (daily 00:15 UTC: recruits past BASE.RECRUIT_TERM_DAYS leave as kicked, then
 * due delayed actions) and guild-pending (every 5 minutes: due delayed actions, the top-10 marks, the officer cap,
 * dead design / print orders). Both answer 401 without
 * `Authorization: Bearer <CRON_SECRET>` before any database work; an authorized call reports its counts and
 * a second one finds nothing left. The sweeps themselves: lib/guild/guild-base.test.ts.
 * The routes read the app's `db` (db/client.ts, DATABASE_URL): the test points it at TEST_DATABASE_URL
 * before importing them and checks the pool's target before the authorized calls.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_12_guild_base \
 *   ../game-server/node_modules/.bin/tsx --test src/app/api/cron/guild-recruit-term/route.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { BASE } from "@extract/shared";
import { TEST_DATABASE_URL, closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../../../../lib/inventory/test-db";
import { foundGuild } from "../../../../lib/guild/guild";

const SECRET = "guild-cron-route-test-secret";
// No season end: no roster lock, no board reads — the sweeps only.
process.env.SPOILS_SEASON_ID = "tseason";
process.env.SPOILS_PRESEASON = "0";
delete process.env.SPOILS_SEASON_END;
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.CRON_SECRET = SECRET;
process.env.GAME_SERVER_HMAC_SECRET ??= "guild-cron-test-secret-0123456789abcdef";
process.env.SESSION_SECRET ??= "guild-cron-test-session-secret-0123456789";

type Route = { GET: (req: Request) => Promise<Response> };
let recruitTerm: Route["GET"];
let pending: Route["GET"];

const { db, pool } = openTestDb();
before(async () => {
  await lockTestDb(pool);
  // Imported only now: db/client.ts builds its pool from DATABASE_URL at import time.
  ({ GET: recruitTerm } = await import("./route"));
  ({ GET: pending } = await import("../guild-pending/route"));
});
after(async () => {
  const appPool = (globalThis as { pool?: { end(): Promise<void> } }).pool;
  await appPool?.end();
  await closeTestDb(pool);
});
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table guilds restart identity cascade`);
});

const H = 3_600_000;
const DAY = 24 * H;
const call = (route: Route["GET"], path: string, authorization?: string) =>
  route(new Request(`http://localhost/api/cron/${path}`, { headers: authorization ? { authorization } : {} }));

/** A guild founded a month ago by a fresh leader; `member` joins it `joinedAgo` ms ago (a recruit seat when `recruit`). */
async function guildWith(o: { recruit?: boolean; joinedAgo: number }): Promise<{ guildId: string; leader: string; member: string }> {
  const now = Date.now();
  const leader = (await makeUser(db)).toLowerCase();
  const member = (await makeUser(db)).toLowerCase();
  const tag = `C${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
  const g = await db.transaction((tx) => foundGuild(tx, leader, `Crew ${tag}`, tag, now - 30 * DAY));
  const at = new Date(now - o.joinedAgo);
  await db.execute(sql`
    insert into guild_members (user_id, guild_id, role, joined_at, chat_seen_id, recruit_since)
    values (${member}::uuid, ${g.id}::uuid, 'member', ${at}, 0, ${o.recruit ? at : null})`);
  await db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at) values (${member}::uuid, ${g.id}::uuid, ${at})`);
  return { guildId: g.id.toLowerCase(), leader, member };
}

const memberOf = async (userId: string) =>
  (await db.execute<{ guild_id: string }>(sql`select guild_id::text as guild_id from guild_members where user_id = ${userId}::uuid`)).rows[0]?.guild_id ?? null;
const ended = async (userId: string) =>
  (await db.execute<{ end: string; reason: string | null }>(sql`select "end", reason from guild_member_history where user_id = ${userId}::uuid and ended_at is not null`)).rows;

describe("GET /api/cron/guild-recruit-term and /api/cron/guild-pending (WP-12)", () => {
  test("401 without the CRON_SECRET bearer or with a wrong one; nothing changes", async () => {
    const r = await guildWith({ recruit: true, joinedAgo: (BASE.RECRUIT_TERM_DAYS + 1) * DAY });
    for (const [route, path] of [[recruitTerm, "guild-recruit-term"], [pending, "guild-pending"]] as const) {
      for (const auth of [undefined, SECRET, "Bearer wrong-secret-value", `Bearer ${SECRET}x`]) {
        const res = await call(route, path, auth);
        assert.equal(res.status, 401, `${path} ${String(auth)}`);
        assert.deepEqual(await res.json(), { error: "unauthorized" });
      }
    }
    assert.equal(await memberOf(r.member), r.guildId);
  });

  test("guild-recruit-term: a recruit past the term leaves as kicked (reason recruit_term), a younger one stays; then nothing", async () => {
    const appPool = (globalThis as { pool?: { options?: { connectionString?: string } } }).pool;
    assert.equal(appPool?.options?.connectionString, TEST_DATABASE_URL);
    const old = await guildWith({ recruit: true, joinedAgo: BASE.RECRUIT_TERM_DAYS * DAY + H });
    const young = await guildWith({ recruit: true, joinedAgo: BASE.RECRUIT_TERM_DAYS * DAY - H });
    const first = await call(recruitTerm, "guild-recruit-term", `Bearer ${SECRET}`);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, recruits: 1, pending: 0 });
    assert.equal(await memberOf(old.member), null);
    assert.deepEqual(await ended(old.member), [{ end: "kicked", reason: "recruit_term" }]);
    assert.equal(await memberOf(young.member), young.guildId);
    const again = await call(recruitTerm, "guild-recruit-term", `Bearer ${SECRET}`);
    assert.deepEqual(await again.json(), { ok: true, recruits: 0, pending: 0 });
  });

  test("guild-pending: a due kick runs (as kicked), one not yet due waits; then nothing", async () => {
    const appPool = (globalThis as { pool?: { options?: { connectionString?: string } } }).pool;
    assert.equal(appPool?.options?.connectionString, TEST_DATABASE_URL);
    const now = Date.now();
    const due = await guildWith({ joinedAgo: 10 * DAY });
    const later = await guildWith({ joinedAgo: 10 * DAY });
    for (const [x, runAt] of [[due, now - H], [later, now + H]] as const) {
      await db.execute(sql`
        insert into guild_pending_actions (guild_id, kind, target_id, actor_id, created_at, run_at)
        values (${x.guildId}::uuid, 'kick', ${x.member}::uuid, ${x.leader}::uuid, ${new Date(runAt - BASE.BIG_KICK_DELAY_MS)}, ${new Date(runAt)})`);
    }
    const first = await call(pending, "guild-pending", `Bearer ${SECRET}`);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, pending: 1, top10: 0, officers: 0, orders: 0 });
    assert.equal(await memberOf(due.member), null);
    assert.deepEqual((await ended(due.member)).map((x) => x.end), ["kicked"]);
    assert.equal(await memberOf(later.member), later.guildId);
    const again = await call(pending, "guild-pending", `Bearer ${SECRET}`);
    assert.deepEqual(await again.json(), { ok: true, pending: 0, top10: 0, officers: 0, orders: 0 });
  });

  test("guild-pending: officers past the base level's cap step down (GS §4.2), once", async () => {
    const x = await guildWith({ joinedAgo: 10 * DAY });
    const extra = [];
    for (let i = 0; i < 4; i++) {
      const u = (await makeUser(db)).toLowerCase();
      await db.execute(sql`
        insert into guild_members (user_id, guild_id, role, joined_at, chat_seen_id) values (${u}::uuid, ${x.guildId}::uuid, 'officer', ${new Date(Date.now() - (9 - i) * DAY)}, 0)`);
      extra.push(u);
    }
    const first = await call(pending, "guild-pending", `Bearer ${SECRET}`);
    assert.deepEqual(await first.json(), { ok: true, pending: 0, top10: 0, officers: 1, orders: 0 });
    const role = await db.execute<{ role: string }>(sql`select role from guild_members where user_id = ${extra[3]!}::uuid`);
    assert.equal(role.rows[0]!.role, "member", "the newest officer steps down");
    const again = await call(pending, "guild-pending", `Bearer ${SECRET}`);
    assert.deepEqual(await again.json(), { ok: true, pending: 0, top10: 0, officers: 0, orders: 0 });
  });
});
