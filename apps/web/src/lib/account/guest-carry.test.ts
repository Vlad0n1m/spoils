/**
 * Guest carry-over (lib/inventory/raids.ts carryGuestExtract) against an isolated test database
 * (see inventory/test-db.ts).
 * Run: TEST_DATABASE_URL=postgresql://localhost:5432/extract_test \
 *   apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/account/guest-carry.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  FREE_KIT,
  WORLD,
  dogTagCr,
  levelForXp,
  xpForExit,
  type EntryRequest,
  type PlayerExitReport,
  type ShardOpenRequest,
} from "@extract/shared";
import { creditLedger, itemEvents, items, raidExits, stashStacks, users } from "../../db/schema";
import { checkInvariants } from "../admin/invariants";
import { PARAM, setParam } from "../economy/params";
import { lockLoadout } from "../inventory/loadout";
import { GUEST_CARRY_WINDOW_MS, applyExit, carryGuestExtract } from "../inventory/raids";
import { addStack, applyMove, lockItem } from "../inventory/transition";
import { enterRaid, openShard } from "../inventory/world";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { meWorld } from "../world/me";
import { carryGuestOnSignUp } from "./guest-carry";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  await setParam(db, PARAM.AUTOSELL_MULT, 1);
});

const W_CYCLE = 640_200;
/** Wall clock of the carry (mid-day UTC, so "the exit's UTC day" never straddles midnight). */
const NOW = new Date("2026-10-11T12:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000);

function shard(i: number): ShardOpenRequest {
  const startsAt = (W_CYCLE + i) * WORLD.CYCLE_MS;
  return {
    matchId: randomUUID(),
    cycleId: W_CYCLE + i,
    shard: 0,
    roomId: `room${i}`,
    mode: "live",
    mapId: "steppe",
    matchSeed: 7,
    startsAt,
    entryClosesAt: startsAt + WORLD.CYCLE_MS - WORLD.ENTRY_CLOSE_MS,
    endsAt: startsAt + WORLD.CYCLE_MS,
    boss: null,
    nextBoss: null,
    serverId: "eu-1",
    instanceId: "inst-1",
  };
}

async function enter(matchId: string, userId: string, loadoutId = ""): Promise<{ e: EntryRequest; released: Array<{ uid: string; def: string; rarity: number; dur: number }> }> {
  const e: EntryRequest = { matchId, entryId: randomUUID(), userId, loadoutId, atMs: 60_000, targets: 30, bossAlive: true };
  const r = await enterRaid(db, e);
  assert.equal(r.status, "accepted", r.reason);
  return { e, released: r.pool };
}

/** Exit report of an entry `onMapMin` minutes after its admission. */
function exitOf(e: EntryRequest, onMapMin: number, over: Partial<PlayerExitReport> = {}): PlayerExitReport {
  return {
    matchId: e.matchId,
    userId: e.userId,
    entryId: e.entryId,
    enteredAtMs: e.atMs,
    exit: "extract",
    atMs: e.atMs + onMapMin * 60_000,
    kills: 0,
    level: 1,
    extracted: [],
    lost: [],
    destroyed: [],
    stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 },
    ...over,
  };
}

/** A registered player with a rifle, armor and a backpack locked in a loadout (the pool releases for their risk). */
async function geared() {
  const userId = await makeUser(db);
  const rifle = await makeItem(db, { def: "rifle", rarity: 1, ownerId: userId });
  const armor = await makeItem(db, { def: "armor_2", rarity: 1, dur: 50, ownerId: userId });
  const bp = await makeItem(db, { def: "backpack_1", ownerId: userId });
  await db.transaction((tx) => addStack(tx, userId, "ammo_light", 60));
  const lock = await lockLoadout(db, userId, [
    { key: "w1", itemId: rifle, def: "rifle", qty: 1 },
    { key: "armor", itemId: armor, def: "armor_2", qty: 1 },
    { key: "bp", itemId: bp, def: "backpack_1", qty: 1 },
    { key: "p0", def: "ammo_light", qty: 60 },
  ]);
  assert.ok(lock.ok, JSON.stringify(lock));
  return { userId, rifle, armor, bp, loadoutId: lock.loadoutId };
}

/** `n` lost-pool items, journaled like seeded ones (the invariants check every item's journal). */
async function bulkPool(n: number) {
  const rows = await db
    .insert(items)
    .values(Array.from({ length: n }, (_, i) => ({ defId: i % 2 ? "rifle" : "armor_1", rarity: i % 4, durability: 80, state: "lost_pool" as const, origin: "seed" as const })))
    .returning({ id: items.id });
  await db.insert(itemEvents).values(rows.map((r) => ({ itemId: r.id, toState: "lost_pool" as const, reason: "seed", refId: "test", durability: 80 })));
}

/** An account registered from guest session `guestId` (api/auth/register sets users.guest_origin). */
async function registeredFrom(guestId: string): Promise<string> {
  const id = await makeUser(db);
  await db.update(users).set({ guestOrigin: guestId }).where(eq(users.id, id));
  return id;
}

async function item(id: string) {
  return (await db.select().from(items).where(eq(items.id, id)))[0]!;
}
async function user(id: string) {
  return (await db.select().from(users).where(eq(users.id, id)))[0]!;
}
async function stack(userId: string, def: string) {
  const r = await db.select().from(stashStacks).where(and(eq(stashStacks.userId, userId), eq(stashStacks.defId, def)));
  return r[0]?.qty ?? 0;
}
async function exitRow(entryId: string) {
  return (await db.select().from(raidExits).where(eq(raidExits.entryId, entryId)))[0]!;
}
async function assertInvariants() {
  const run = await checkInvariants(db);
  assert.deepEqual(run.checks.filter((c) => c.status !== "ok").map((c) => `${c.key}: ${c.count} ${c.sample.join(",")} ${c.detail ?? ""}`), []);
}

/** xpForExit of a first extract of the day with only the given fields set. */
function xpOf(over: Partial<Parameters<typeof xpForExit>[0]>) {
  return xpForExit({ exit: "extract", onMapMs: 0, haulCr: 0, containers: 0, marauders: 0, guards: 0, bosses: 0, rankedPvp: 0, grindToday: 0, firstExtractToday: true, ...over });
}

describe("guest carry-over", () => {
  test("the guest's newest extraction moves into the account registered from it, once: finds, pool loot, supplies, junk CR and XP; free kit and deaths stay out", async () => {
    await bulkPool(30);
    const victim = await geared();
    const guest = randomUUID();
    const s1 = shard(1);
    await openShard(db, s1);
    const { e: ev, released } = await enter(s1.matchId, victim.userId, victim.loadoutId);
    assert.ok(released.length > 0, "the geared entry released pool loot");
    const { e: eg } = await enter(s1.matchId, guest);
    // The victim dies (armor and backpack break into the pool); the guest picks up their rifle and a
    // pool item from a container.
    await applyExit(
      db,
      exitOf(ev, 4, {
        exit: "dead",
        lost: [
          { uid: victim.armor, def: "armor_2", qty: 1, rarity: 1, dur: 10 },
          { uid: victim.bp, def: "backpack_1", qty: 1, rarity: 0, dur: 100 },
        ],
      }),
      ago(70),
    );
    const smg = randomUUID();
    const starter = randomUUID();
    const loot = released[0]!;
    const g = await applyExit(
      db,
      exitOf(eg, 9, {
        extracted: [
          { uid: smg, def: "smg", qty: 1, rarity: 2, dur: 90 },
          { uid: starter, def: "rifle", qty: 1, rarity: 1, dur: 100 },
          { uid: loot.uid, def: loot.def, qty: 1, rarity: loot.rarity, dur: loot.dur },
          { uid: victim.rifle, def: "rifle", qty: 1, rarity: 1, dur: 70 },
          // How the free kit's pistol would look in a report (FREE gear has no uid; the server never reports it).
          { uid: "", def: FREE_KIT.WEAPON, qty: 1, rarity: 0, dur: 100 },
          { uid: "", def: "ammo_light", qty: 30, rarity: 0, dur: 0 },
          { uid: "", def: "bandage", qty: 2, rarity: 0, dur: 0 },
          { uid: "", def: "junk_gpu", qty: 1, rarity: 3, dur: 0 },
          { uid: "", def: "junk_dogtag", qty: 1, rarity: 1, dur: 0, label: "victim", lvl: 3, victim: victim.userId, by: guest },
        ],
        alphaFound: [smg],
        firstRaidFound: [starter],
        stats: { shotsFired: 40, dmgDealt: 300, containersSearched: 4, corpsesSearched: 1, bossKills: 0, npcKills: 2 },
      }),
      ago(60),
    );
    assert.deepEqual([g.guest, g.credits, g.xp], [true, 0, 0], "the guest itself keeps nothing");
    assert.equal((await item(loot.uid)).state, "lost_pool");
    // An older extraction and a later death of the same guest.
    const s0 = shard(0);
    await openShard(db, s0);
    const { e: eOld } = await enter(s0.matchId, guest);
    await applyExit(db, exitOf(eOld, 9, { extracted: [{ uid: "", def: "junk_apple", qty: 2, rarity: 0, dur: 0 }] }), ago(180));
    const s2 = shard(2);
    await openShard(db, s2);
    const { e: eDead } = await enter(s2.matchId, guest);
    await applyExit(db, exitOf(eDead, 3, { exit: "dead" }), ago(30));

    const account = await registeredFrom(guest);
    const r = await carryGuestExtract(db, guest, account, NOW);
    assert.ok(r);
    assert.equal(r.entryId, eg.entryId, "the newest extraction, not the later death or the older one");

    // Items: the alpha find is created, the first raid's starter gun bound, the pool loot (released into
    // that match, no risk) arrives bound, the dead player's rifle unbound; the free kit pistol never
    // becomes an item.
    const found = await item(smg);
    assert.deepEqual([found.state, found.ownerId, found.origin, found.bound, found.durability], ["in_stash", account, "alpha", false, 90]);
    const gun = await item(starter);
    assert.deepEqual([gun.state, gun.ownerId, gun.origin, gun.bound], ["in_stash", account, "alpha", true]);
    const l = await item(loot.uid);
    assert.deepEqual([l.state, l.ownerId, l.matchId, l.bound], ["in_stash", account, null, true]);
    const rifle = await item(victim.rifle);
    assert.deepEqual([rifle.state, rifle.ownerId, rifle.bound, rifle.durability], ["in_stash", account, false, 70]);
    const owned = await db.select().from(items).where(eq(items.ownerId, account));
    assert.equal(owned.length, 4);
    assert.equal(r.items, 4);
    for (const id of [smg, starter, loot.uid, victim.rifle]) {
      const ev = await db.select().from(itemEvents).where(and(eq(itemEvents.itemId, id), eq(itemEvents.reason, "guest_carry")));
      assert.deepEqual(ev.map((x) => [x.refId, x.toOwner, x.toState]), [[eg.entryId, account, "in_stash"]], id);
    }
    // Supplies.
    assert.equal(await stack(account, "ammo_light"), 30);
    assert.equal(await stack(account, "bandage"), 2);
    assert.equal(r.stackQty, 32);
    // CR: junk at the free-kit multiplier, the guest's own dog tag at full price (a kill of the account).
    const cr = Math.floor(1500 * FREE_KIT.AUTOSELL_MULT) + dogTagCr(3);
    assert.equal(r.credits, cr);
    const u = await user(account);
    assert.equal(u.credits, 1000 + cr);
    const ledger = await db.select().from(creditLedger).where(eq(creditLedger.userId, account));
    assert.deepEqual(ledger.map((x) => [x.reason, x.refId, x.delta]), [["autosell", `exit:${eg.entryId}`, cr]]);
    // XP as that raid would have paid the account.
    const want = xpOf({ onMapMs: 9 * 60_000, haulCr: Math.floor(1500 * FREE_KIT.AUTOSELL_MULT), containers: 4, marauders: 2 });
    assert.equal(r.xp, want.total);
    assert.deepEqual([u.xp, u.level, u.matchesPlayed], [want.total, levelForXp(want.total), 1]);
    // The exit row now belongs to the account; the older one stays the guest's.
    const row = await exitRow(eg.entryId);
    assert.deepEqual([row.userId, row.guest, row.carriedFrom, row.credits, row.xp], [account, false, guest, cr, want.total]);
    assert.deepEqual(row.xpLines, want.lines);
    assert.ok(row.carriedAt);
    const old = await exitRow(eOld.entryId);
    assert.deepEqual([old.userId, old.guest, old.carriedFrom], [guest, true, null]);
    // The lobby's last-raid card shows it with the CR and XP.
    const me = await meWorld(db, account, NOW.getTime());
    assert.deepEqual([me.lastRaid?.entryId, me.lastRaid?.credits, me.lastRaid?.xp], [eg.entryId, cr, want.total]);
    await assertInvariants();

    // Once per guest: again, into another account registered from it, or the older extraction through a replayed cookie.
    assert.equal(await carryGuestExtract(db, guest, account, NOW), null);
    assert.equal(await carryGuestExtract(db, guest, await registeredFrom(guest), NOW), null);
    assert.equal((await user(account)).credits, 1000 + cr);
    assert.equal((await exitRow(eOld.entryId)).guest, true);
    await assertInvariants();
  });

  test("two sign-ups racing with one guest cookie: one of them carries, the other gets nothing", async () => {
    const guest = randomUUID();
    const s1 = shard(1);
    await openShard(db, s1);
    for (const [min, at] of [[9, 90], [10, 60]] as const) {
      const { e } = await enter(s1.matchId, guest);
      await applyExit(db, exitOf(e, min, { extracted: [{ uid: "", def: "junk_gpu", qty: 1, rarity: 3, dur: 0 }] }), ago(at));
    }
    const [a, b] = [await registeredFrom(guest), await registeredFrom(guest)];
    const res = await Promise.all([carryGuestExtract(db, guest, a, NOW), carryGuestExtract(db, guest, b, NOW)]);
    assert.equal(res.filter((r) => r !== null).length, 1, JSON.stringify(res));
    const rows = await db.execute<{ n: number }>(sql`select count(*)::int as n from raid_exits where carried_from = ${guest}`);
    assert.equal(Number(rows.rows[0]!.n), 1);
    await assertInvariants();
  });

  test("nothing for a death or MIA, an extraction past the window, a registered id or the account itself", async () => {
    const dead = randomUUID();
    const s1 = shard(1);
    await openShard(db, s1);
    const { e: e1 } = await enter(s1.matchId, dead);
    await applyExit(db, exitOf(e1, 9, { exit: "dead", extracted: [] }), ago(20));
    const { e: e2 } = await enter(s1.matchId, dead);
    await applyExit(db, exitOf(e2, 9, { exit: "mia" }), ago(10));
    const a1 = await registeredFrom(dead);
    assert.equal(await carryGuestExtract(db, dead, a1, NOW), null);

    const stale = randomUUID();
    const { e: e3 } = await enter(s1.matchId, stale);
    await applyExit(db, exitOf(e3, 9, { extracted: [{ uid: "", def: "junk_gpu", qty: 1, rarity: 3, dur: 0 }] }), new Date(NOW.getTime() - GUEST_CARRY_WINDOW_MS - 60_000));
    const a2 = await registeredFrom(stale);
    assert.equal(await carryGuestExtract(db, stale, a2, NOW), null);

    const registered = await makeUser(db);
    const { e: e4 } = await enter(s1.matchId, registered);
    await applyExit(db, exitOf(e4, 9, { extracted: [{ uid: "", def: "junk_gpu", qty: 1, rarity: 3, dur: 0 }] }), ago(5));
    const a3 = await registeredFrom(registered);
    assert.equal(await carryGuestExtract(db, registered, a3, NOW), null, "a registered player's raid is theirs");
    assert.equal(await carryGuestExtract(db, a3, a3, NOW), null);
    assert.equal(await carryGuestExtract(db, "not-a-uuid", a3, NOW), null);

    for (const a of [a1, a2, a3]) {
      const u = await user(a);
      assert.deepEqual([u.credits, u.xp, u.matchesPlayed], [1000, 0, 0]);
    }
    const rows = await db.execute<{ n: number }>(sql`select count(*)::int as n from raid_exits where carried_from is not null`);
    assert.equal(Number(rows.rows[0]!.n), 0);
    await assertInvariants();
  });

  test("only the account registered from the guest: signing in to an older account or a second guest into one account carries nothing", async () => {
    const older = await makeUser(db);
    const guest = randomUUID();
    const s1 = shard(1);
    await openShard(db, s1);
    const junk = [{ uid: "", def: "junk_gpu", qty: 1, rarity: 3, dur: 0 }];
    const { e: eo } = await enter(s1.matchId, older);
    const own = await applyExit(db, exitOf(eo, 12, { extracted: junk }), ago(120));
    const { e: eg } = await enter(s1.matchId, guest);
    await applyExit(db, exitOf(eg, 10, { extracted: junk }), ago(60));

    // A sign-in to an account that existed before (the login and link routes never call it either).
    assert.equal(await carryGuestExtract(db, guest, older, NOW), null);
    const o = await user(older);
    assert.deepEqual([o.credits, o.xp, o.matchesPlayed], [1000 + own.credits, own.xp, 1]);
    assert.equal((await exitRow(eg.entryId)).guest, true, "the raid stays the guest's");

    // The account registered from the guest gets it; a second guest's raid never follows into it.
    const account = await registeredFrom(guest);
    assert.ok(await carryGuestOnSignUp(db, guest, account, NOW));
    const other = randomUUID();
    const { e: e2 } = await enter(s1.matchId, other);
    await applyExit(db, exitOf(e2, 10, { extracted: junk }), ago(30));
    assert.equal(await carryGuestExtract(db, other, account, NOW), null, "once per account");
    assert.equal((await exitRow(e2.entryId)).guest, true);
    await assertInvariants();
  });

  test("a sign-up carries what is still where the guest's exit left it: loot taxed out of the pool since stays in the treasury", async () => {
    await bulkPool(30);
    const other = await geared();
    const guest = randomUUID();
    const s1 = shard(1);
    await openShard(db, s1);
    const { released } = await enter(s1.matchId, other.userId, other.loadoutId);
    // The guest extracts a pool item, which is then taxed out of the pool before the sign-up.
    const { e: eg } = await enter(s1.matchId, guest);
    const loot = released[0]!;
    await applyExit(
      db,
      exitOf(eg, 10, {
        extracted: [
          { uid: loot.uid, def: loot.def, qty: 1, rarity: loot.rarity, dur: loot.dur },
          { uid: "", def: "junk_gpu", qty: 1, rarity: 3, dur: 0 },
        ],
      }),
      ago(60),
    );
    await db.transaction(async (tx) => {
      const it = await lockItem(tx, loot.uid);
      assert.equal(it?.state, "lost_pool");
      await applyMove(tx, it!, { state: "treasury" }, { reason: "tax", refId: "test" });
    });

    const account = await registeredFrom(guest);
    const r = await carryGuestOnSignUp(db, guest, account, NOW);
    assert.ok(r, "carried");
    assert.equal((await item(loot.uid)).state, "treasury", "not taken back from the treasury");
    const haul = Math.floor(1500 * FREE_KIT.AUTOSELL_MULT);
    const want = xpOf({ onMapMs: 10 * 60_000, haulCr: haul });
    assert.deepEqual(r, { items: 0, supplies: 0, credits: haul, xp: want.total });
    const u = await user(account);
    assert.deepEqual([u.credits, u.xp, u.matchesPlayed], [1000 + haul, want.total, 1]);
    assert.equal((await exitRow(eg.entryId)).userId, account);
    await assertInvariants();
  });
});
