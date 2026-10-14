/**
 * Hand-run end-to-end check of the iDos import against two LOCAL scratch databases (names must
 * contain "test"; both need the schema: `DATABASE_URL=<db> node_modules/.bin/drizzle-kit push --force`
 * in apps/web). It wipes both, seeds an iDos-like source through the real services and a main with a
 * clashing nickname and an already-imported iDos account, runs the CLI with --dry-run, then the
 * import twice, and checks the invariants of both databases.
 *   SRC_TEST_URL=postgresql://localhost:5432/spoils_mig_src_test DST_TEST_URL=postgresql://localhost:5432/spoils_mig_dst_test \
 *     apps/game-server/node_modules/.bin/tsx apps/web/scripts/migrate-idos-db/e2e.ts
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { WORLD, type ShardOpenRequest } from "@extract/shared";
import * as schema from "../../src/db/schema";
import { itemEvents, items, users } from "../../src/db/schema";
import { lockLoadout, saveDraft } from "../../src/lib/inventory/loadout";
import { enterRaid, openShard } from "../../src/lib/inventory/world";
import { checkInvariants } from "../../src/lib/admin/invariants";
import { deriveDepositPubkey } from "../../src/lib/keypair";
import type { Db } from "../../src/lib/inventory/db";
import { formatSummary, runImport } from "./run";

const SRC = process.env.SRC_TEST_URL ?? "postgresql://localhost:5432/spoils_mig_src_test";
const DST = process.env.DST_TEST_URL ?? "postgresql://localhost:5432/spoils_mig_dst_test";
for (const u of [SRC, DST]) {
  const name = new URL(u).pathname.slice(1);
  const host = new URL(u).hostname;
  if (!/test/i.test(name) || !["localhost", "127.0.0.1", ""].includes(host)) throw new Error(`refusing: ${name}@${host} is not a local *test* db`);
}
process.env.MASTER_SEED_HEX = randomBytes(32).toString("hex");

const srcPool = new pg.Pool({ connectionString: SRC });
const dstPool = new pg.Pool({ connectionString: DST });
const sdb: Db = drizzle(srcPool, { schema });
const ddb: Db = drizzle(dstPool, { schema });

async function wipe(db: Db) {
  const t = await db.execute<{ t: string }>(sql`select string_agg(quote_ident(tablename), ', ') as t from pg_tables where schemaname = 'public'`);
  await db.execute(sql.raw(`truncate table ${t.rows[0]!.t} restart identity cascade`));
}

/**
 * A pistol and an Armor Lv 1 in `userId`'s stash, journaled (the item_journal invariant). Stands in for the paid
 * starter kit this script used before loot v2 removed it (WP-3); the import treats them like any stash item.
 */
async function giveKit(db: Db, userId: string) {
  const rows = await db
    .insert(items)
    .values(["pistol", "armor_1"].map((def) => ({ defId: def, rarity: 0, state: "in_stash" as const, ownerId: userId, origin: "seed" as const })))
    .returning({ id: items.id });
  await db.insert(itemEvents).values(rows.map((r) => ({ itemId: r.id, toState: "in_stash" as const, toOwner: userId, reason: "grant", refId: `e2e-kit:${userId}` })));
}

async function addUser(db: Db, nick: string, idos: string | null, id: string = randomUUID()) {
  await db.insert(users).values({
    id,
    email: idos ? `${id}@idos.invalid` : `${nick}@main.test`,
    passwordHash: idos ? `!idos:${randomBytes(4).toString("hex")}` : "x",
    nickname: nick,
    depositAddress: `dep-${id}`,
    idosUserId: idos,
  });
  return id;
}

async function grantCr(db: Db, userId: string, delta: number, ref: string) {
  const r = await db.execute<{ credits: string }>(sql`update users set credits = credits + ${delta} where id = ${userId} returning credits`);
  await db.execute(sql`insert into credit_ledger (user_id, delta, reason, ref_id, balance_after) values (${userId}, ${delta}, 'admin', ${ref}, ${r.rows[0]!.credits})`);
}

const counts = async (db: Db) => {
  const r = await db.execute<{ t: string; n: number }>(sql`
    select 'users' t, count(*)::int n from users union all select 'items', count(*)::int from items
    union all select 'item_events', count(*)::int from item_events union all select 'credit_ledger', count(*)::int from credit_ledger
    union all select 'friendships', count(*)::int from friendships union all select 'quest_log', count(*)::int from quest_log`);
  return Object.fromEntries(r.rows.map((x) => [x.t, Number(x.n)]));
};

/** `preV2`: the source is an iDos database from before loot v2 (an open CR lot on purpose): closed_states may fail there. */
const assertInvariants = async (db: Db, label: string, preV2 = false) => {
  const run = await checkInvariants(db);
  const bad = run.checks.filter((c) => c.status !== "ok" && !(preV2 && c.key === "closed_states"));
  console.log(`[e2e] invariants ${label}: ${bad.length === 0 ? "ALL OK" : "FAIL"} (${run.checks.map((c) => `${c.key}=${c.status}`).join(" ")})`);
  assert.equal(bad.length, 0, JSON.stringify(bad, null, 1));
};

try {
  await wipe(sdb);
  await wipe(ddb);

  // ------------------------------------------------------------- source: an iDos-like world
  const A = await addUser(sdb, "Raider", "T/1");
  const B = await addUser(sdb, "bob", "T/2");
  const C = await addUser(sdb, "carol", "T/3"); // already in main under another id
  const D = await addUser(sdb, "dave", "T/4");
  await sdb.update(users).set({ xp: 1234, level: 5, matchesPlayed: 7, title: "t_rookie", skin: "s1" }).where(eq(users.id, A));
  for (const u of [A, B, C]) await giveKit(sdb, u);
  await grantCr(sdb, A, 500, "g1");
  await grantCr(sdb, B, -200, "g2");
  // A lists an item (listing row + list event: a CR lot from before loot v2 the import unlists).
  const [aItem] = await sdb.select().from(items).where(sql`${items.ownerId} = ${A} and not ${items.bound}`).limit(1);
  await sdb.execute(sql`update items set state = 'listed', version = version + 1 where id = ${aItem!.id}`);
  const lid = randomUUID();
  await sdb.execute(sql`insert into listings (id, item_id, seller_id, template, price_minor, status, expires_at)
    values (${lid}, ${aItem!.id}, ${A}, ${aItem!.defId}, 500, 'active', now() + interval '1 day')`);
  await sdb.execute(sql`insert into item_events (item_id, from_state, to_state, from_owner, to_owner, reason, ref_id)
    values (${aItem!.id}, 'in_stash', 'listed', ${A}, ${A}, 'list', ${lid})`);
  // B enters a world shard with a pistol: own gear in_raid (loot v2 releases nothing).
  const [pistol] = await sdb.select().from(items).where(sql`${items.ownerId} = ${B} and ${items.defId} = 'pistol'`).limit(1);
  const lock = await lockLoadout(sdb, B, [{ key: "w1", itemId: pistol!.id, def: "pistol", qty: 1 }]);
  assert.ok(lock.ok, JSON.stringify(lock));
  const startsAt = Date.now();
  const shard: ShardOpenRequest = {
    matchId: randomUUID(), cycleId: 640_300, shard: 0, roomId: "r", mode: "live", mapId: "steppe", matchSeed: 7, startsAt,
    entryClosesAt: startsAt + WORLD.CYCLE_MS - WORLD.ENTRY_CLOSE_MS, endsAt: startsAt + WORLD.CYCLE_MS, boss: null, nextBoss: null,
    serverId: "s", instanceId: "i",
  };
  await openShard(sdb, shard);
  const entry = await enterRaid(sdb, { matchId: shard.matchId, entryId: randomUUID(), userId: B, loadoutId: lock.ok ? lock.loadoutId : "", atMs: 60_000, targets: 30, bossAlive: true });
  assert.equal(entry.status, "accepted", entry.reason);
  // D had SOL balance (must be reported, not moved).
  await sdb.execute(sql`update users set balance_cents = 250 where id = ${D}`);
  await sdb.execute(sql`insert into money_ledger (account, delta_minor, reason, ref_id) values (${D}, 250, 'topup', 'x1')`);
  // Social / quests / pass / misc.
  const lo = (x: string, y: string) => (x < y ? [x, y] : [y, x]);
  for (const [x, y] of [[A, B], [A, C], [B, D]]) {
    const [l, h] = lo(x!, y!);
    await sdb.execute(sql`insert into friendships (user_lo, user_hi, requested_by, status, accepted_at) values (${l}, ${h}, ${x}, 'accepted', now())`);
  }
  await sdb.execute(sql`insert into quest_slots (user_id, slot, quest_id, need, xp, progress, issued_day) values (${A}, 0, 'q_kill', 5, 50, 2, '2026-10-01'), (${A}, 1, 'q_extract', 1, 40, 1, '2026-10-01')`);
  await sdb.execute(sql`insert into quest_log (user_id, day, slot, quest_id, xp) values (${A}, '2026-10-01', 1, 'q_extract', 40), (${B}, '2026-10-02', 0, 'q_kill', 50)`);
  await sdb.execute(sql`insert into pass_unlocks (user_id, reward_id, source) values (${A}, 'trophy_alpha', 'trophy'), (${B}, 'supporter', 'donation')`);
  await sdb.execute(sql`insert into pass_ap_log (user_id, source, task, period, ap, ref) values (${A}, 'daily', 'd0', '2026-10-01', 10, 'e1')`);
  await sdb.execute(sql`insert into pass_weekly (user_id, slot, week, quest_id, need, progress) values (${A}, 0, '2026-09-28', 'w_kill', 20, 3)`);
  await sdb.execute(sql`insert into alpha_survey (user_id, answers) values (${A}, ${JSON.stringify({ fun: "5" })}::jsonb)`);
  await sdb.execute(sql`insert into bug_reports (user_id, text) values (${B}, 'stuck on wall')`);
  await sdb.execute(sql`insert into idos_orders (user_id, product, request_id, usd_cents, spoils_quoted, status, detail) values (${A}, 'supporter', 'r1', 500, 1000, 'delivered', ${JSON.stringify({ k: [1, 2] })}::jsonb)`);
  await saveDraft(sdb, A, [{ key: "w1", itemId: aItem!.id, def: aItem!.defId, qty: 1 }]);
  await assertInvariants(sdb, "source (before)", true);

  // ------------------------------------------------------------- main: clashing nick + carol already there
  const mainRaider = await addUser(ddb, "RAIDER", null);
  await giveKit(ddb, mainRaider);
  const mainCarol = await addUser(ddb, "carol_main", "T/3");
  await assertInvariants(ddb, "main (before)");
  const before = await counts(ddb);

  // ------------------------------------------------------------- CLI dry run: prints, writes nothing
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cli = spawnSync(process.execPath, [...process.execArgv, path.resolve(here, "../migrate-idos-db.ts"), "--dry-run"], {
    env: { ...process.env, SOURCE_DATABASE_URL: SRC, DATABASE_URL: DST },
    encoding: "utf8",
  });
  console.log(cli.stdout, cli.stderr);
  assert.equal(cli.status, 0);
  assert.match(cli.stdout, /DRY RUN/);
  assert.ok(!cli.stdout.includes(process.env.MASTER_SEED_HEX!), "seed never printed");
  assert.deepEqual(await counts(ddb), before, "dry run wrote nothing");
  // Same URL → refused.
  const same = spawnSync(process.execPath, [...process.execArgv, path.resolve(here, "../migrate-idos-db.ts"), "--dry-run"], {
    env: { ...process.env, SOURCE_DATABASE_URL: DST, DATABASE_URL: DST.replace("localhost", "127.0.0.1") },
    encoding: "utf8",
  });
  assert.notEqual(same.status, 0);
  assert.match(same.stderr, /same database/);

  // ------------------------------------------------------------- real run
  const s1 = await runImport({ sourceUrl: SRC, targetUrl: DST, dryRun: false, deriveDeposit: deriveDepositPubkey });
  console.log(formatSummary(s1));
  assert.equal(s1.imported.users, 3);
  assert.deepEqual(s1.skipped.map((k) => [k.id, k.reason, k.mainId]), [[C, "idos_user_taken", mainCarol]]);
  assert.deepEqual(s1.renamed.map((r) => r.to), ["Raider_idos"]);
  assert.equal(s1.itemsReturnedFromRaid, 1);
  assert.equal(s1.itemsUnlisted, 1);
  assert.deepEqual(s1.moneyDropped.map((m) => m.id), [D]);
  assert.equal(s1.imported.friendships, 2); // A-C dropped (C skipped)
  const after = await counts(ddb);
  assert.equal(after.users, before.users + 3);
  const [ua] = await ddb.select().from(users).where(eq(users.id, A));
  assert.equal(ua!.nickname, "Raider_idos");
  assert.equal(ua!.credits, 1500);
  assert.equal(ua!.xp, 1234);
  assert.equal(ua!.depositAddress, deriveDepositPubkey(A));
  const [ud] = await ddb.select().from(users).where(eq(users.id, D));
  assert.equal(ud!.balanceCents, 0n);
  const [p] = await ddb.select().from(items).where(eq(items.id, pistol!.id));
  assert.ok(p && p.state === "in_stash" && p.ownerId === B && p.loadoutId === null && p.matchId === null);
  const [li] = await ddb.select().from(items).where(eq(items.id, aItem!.id));
  assert.equal(li!.state, "in_stash");
  const draft = await ddb.execute<{ entries: unknown }>(sql`select entries from loadout_drafts where user_id = ${A}`);
  assert.ok(Array.isArray(draft.rows[0]!.entries));
  const qs = await ddb.execute<{ d: string }>(sql`select issued_day::text as d from quest_slots where user_id = ${A} limit 1`);
  assert.equal(qs.rows[0]!.d, "2026-10-01");
  await assertInvariants(ddb, "main (after import)");

  // ------------------------------------------------------------- re-run: nothing more
  const s2 = await runImport({ sourceUrl: SRC, targetUrl: DST, dryRun: false, deriveDeposit: deriveDepositPubkey });
  console.log(formatSummary(s2));
  assert.equal(s2.imported.users ?? 0, 0);
  assert.equal(s2.imported.items ?? 0, 0);
  assert.equal(s2.skipped.length, 4);
  assert.deepEqual(await counts(ddb), after, "re-run wrote nothing");
  await assertInvariants(ddb, "main (after re-run)");
  console.log("[e2e] PASS");
} finally {
  await Promise.all([srcPool.end(), dstPool.end()]);
}
