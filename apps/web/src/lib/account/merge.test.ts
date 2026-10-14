/**
 * Account link codes and merge against an isolated test database (see inventory/test-db.ts).
 * Run: TEST_DATABASE_URL=postgresql://localhost:5432/extract_test_link \
 *   apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/account/merge.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  accountLinkCodes,
  creditLedger,
  friendships,
  itemEvents,
  items,
  listings,
  moneyLedger,
  parties,
  partyMembers,
  passUnlocks,
  stashStacks,
  users,
} from "../../db/schema";
import { closeTestDb, lockTestDb, makeItem, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { CHECKS, checkInvariants } from "../admin/invariants";

/** Every invariant but closed_states: the fixture keeps a CR lot from before loot v2 (migration 033 closes them in prod). */
const LIVE_CHECKS = CHECKS.filter((c) => c.key !== "closed_states");
import { CODE_TTL_MS, consumeLinkCode, findLinkCode, issueLinkCode } from "./link";
import { MergeRefused, executeMerge, previewMerge } from "./merge";
import { isMergedAccount, noteMergedAccount, resetMergedCache, resolveAccount } from "./merged";
import { redeemLinkCode } from "./redeem";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  resetMergedCache();
});

async function setUser(id: string, v: Partial<typeof users.$inferInsert>) {
  await db.update(users).set(v).where(eq(users.id, id));
}

/** CR the way the game does it: balance and its ledger row together. */
async function grantCr(userId: string, delta: number) {
  await db.transaction(async (tx) => {
    const [u] = await tx.update(users).set({ credits: sql`${users.credits} + ${delta}` }).where(eq(users.id, userId)).returning({ c: users.credits });
    await tx.insert(creditLedger).values({ userId, delta, reason: "admin", refId: randomUUID(), balanceAfter: u!.c });
  });
}

async function topUp(userId: string, minor: bigint) {
  await db.transaction(async (tx) => {
    await tx.update(users).set({ balanceCents: sql`${users.balanceCents} + ${minor}` }).where(eq(users.id, userId));
    await tx.insert(moneyLedger).values({ account: userId, deltaMinor: minor, reason: "dev_topup", refId: randomUUID() });
  });
}

/** A stash item with its journal row (item_journal invariant). */
async function stashItem(ownerId: string, def = "pistol") {
  const id = await makeItem(db, { def, ownerId });
  await db.insert(itemEvents).values({ itemId: id, fromState: null, toState: "in_stash", toOwner: ownerId, reason: "grant", refId: randomUUID() });
  return id;
}

/** A CR lot from before loot v2 (a database migration 033 has not closed yet): merge still cancels it. */
async function listedItem(ownerId: string) {
  const id = await stashItem(ownerId, "rifle");
  const [l] = await db
    .insert(listings)
    .values({ itemId: id, sellerId: ownerId, template: "rifle", priceMinor: 500n, status: "active", expiresAt: new Date(Date.now() + 86_400_000) })
    .returning({ id: listings.id });
  await db.update(items).set({ state: "listed" }).where(eq(items.id, id));
  await db.insert(itemEvents).values({ itemId: id, fromState: "in_stash", toState: "listed", fromOwner: ownerId, toOwner: ownerId, reason: "list", refId: l!.id });
  return { itemId: id, listingId: l!.id };
}

function pair(a: string, b: string) {
  return a < b ? { userLo: a, userHi: b } : { userLo: b, userHi: a };
}

describe("link codes", () => {
  test("issue, lenient lookup, single use, expiry, reissue invalidates", async () => {
    const u = await makeUser(db, "codeowner");
    const now = new Date();
    const first = await issueLinkCode(db, u, now);
    assert.match(first.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal(first.expiresAt.getTime(), now.getTime() + CODE_TTL_MS);
    const loose = ` ${first.code.replace("-", "").toLowerCase()} `;
    const hit = await findLinkCode(db, loose, now);
    assert.equal(hit?.userId, u);
    // Only the hash is stored.
    const stored = await db.select().from(accountLinkCodes);
    assert.equal(stored.length, 1);
    assert.notEqual(stored[0]!.codeHash, first.code.replace("-", ""));

    assert.equal(await findLinkCode(db, first.code, new Date(now.getTime() + CODE_TTL_MS + 1)), null, "expired");

    const second = await issueLinkCode(db, u, now);
    assert.equal(await findLinkCode(db, first.code, now), null, "a new code invalidates the old one");
    const h = await findLinkCode(db, second.code, now);
    assert.ok(h);
    assert.equal(await consumeLinkCode(db, h.codeHash, now), true);
    assert.equal(await consumeLinkCode(db, h.codeHash, now), false, "single use");
    assert.equal(await findLinkCode(db, second.code, now), null);
  });

  test("old rows are pruned on issue", async () => {
    const u = await makeUser(db, "pruner");
    const old = new Date(Date.now() - 3 * 86_400_000);
    await issueLinkCode(db, u, old);
    const c = await issueLinkCode(db, u);
    const h = await findLinkCode(db, c.code);
    await consumeLinkCode(db, h!.codeHash);
    await issueLinkCode(db, await makeUser(db, "other"));
    const rows = await db.select().from(accountLinkCodes);
    assert.equal(rows.length, 2, "the used code stays (younger than a day), the 3-day-old one is gone");
  });

  test("guest / anon sign in via code; reuse fails", async () => {
    const u = await makeUser(db, "signme");
    const { code } = await issueLinkCode(db, u);
    const r = await redeemLinkCode(db, { kind: "guest" }, code, false);
    assert.deepEqual(r, { status: "signed_in", session: { userId: u, nickname: "signme" } });
    const again = await redeemLinkCode(db, { kind: "anon" }, code, false);
    assert.equal(again.status, "error");
    assert.equal(again.status === "error" && again.error, "invalid_code");
    const bad = await redeemLinkCode(db, { kind: "anon" }, "ZZZZ-ZZZZ", false);
    assert.equal(bad.status === "error" && bad.http, 404);
  });

  test("same account → same_account; code not consumed by preview", async () => {
    const a = await makeUser(db, "pa");
    const b = await makeUser(db, "pb");
    const { code } = await issueLinkCode(db, a);
    const same = await redeemLinkCode(db, { kind: "user", userId: a }, code, false);
    assert.equal(same.status === "error" && same.error, "same_account");
    const p = await redeemLinkCode(db, { kind: "user", userId: b }, code, false);
    assert.equal(p.status, "preview");
    assert.ok(await findLinkCode(db, code), "preview leaves the code live");
  });
});

describe("preview", () => {
  test("primary = more XP; tie → older account", async () => {
    const a = await makeUser(db, "xa");
    const b = await makeUser(db, "xb");
    await setUser(a, { xp: 100, level: 2 });
    await setUser(b, { xp: 900, level: 5, walletPubkey: "WalletB", idosUserId: "T/1" });
    await stashItem(b);
    await stashItem(b);
    const p = await previewMerge(db, a, b);
    assert.ok(p.ok);
    assert.equal(p.callerIs, "secondary");
    assert.equal(p.primary.nickname, "xb");
    assert.deepEqual(p.primary, { nickname: "xb", level: 5, xp: 900, credits: 1000, items: 2, wallet: "WalletB", idos: true, emailLogin: true });

    await setUser(a, { xp: 900, createdAt: new Date("2026-01-01") });
    await setUser(b, { createdAt: new Date("2026-03-01") });
    const t = await previewMerge(db, b, a);
    assert.ok(t.ok);
    assert.equal(t.primary.nickname, "xa");
    assert.equal(t.callerIs, "secondary");
  });
});

describe("merge", () => {
  test("moves everything, keeps invariants green", async () => {
    // A: iDos-made account (placeholder email, no password), more XP → primary.
    const a = await makeUser(db, "prim");
    const b = await makeUser(db, "seco");
    const c = await makeUser(db, "third");
    const d = await makeUser(db, "fourth");
    await setUser(a, { xp: 5000, level: 8, email: "abc@idos.invalid", passwordHash: "!idos:xyz", idosUserId: "TITLE/42" });
    await setUser(b, { xp: 300, level: 3, email: "real@example.com", passwordHash: "$2a$12$realhash", walletPubkey: "WalletOfB", walletLinkedAt: new Date(), matchesPlayed: 4 });
    await setUser(a, { matchesPlayed: 6 });
    await grantCr(a, 250);
    await grantCr(b, 400);
    await topUp(a, 1_000n);
    await topUp(b, 2_500n);
    const aItem = await stashItem(a);
    const bItem = await stashItem(b, "vest");
    const lot = await listedItem(b);
    await db.insert(stashStacks).values([
      { userId: a, defId: "ammo_9", qty: 10 },
      { userId: b, defId: "ammo_9", qty: 5 },
      { userId: b, defId: "medkit", qty: 2 },
    ]);
    await db.insert(passUnlocks).values([
      { userId: a, rewardId: "t1", source: "pass" },
      { userId: b, rewardId: "t1", source: "pass" },
      { userId: b, rewardId: "t2", source: "trophy" },
    ]);
    // Friends: B–C accepted, A–C pending (A asked) → A–C accepted; A–B dropped; B–D pending (D asked).
    await db.insert(friendships).values([
      { ...pair(b, c), requestedBy: b, status: "accepted", acceptedAt: new Date() },
      { ...pair(a, c), requestedBy: a, status: "pending" },
      { ...pair(a, b), requestedBy: a, status: "accepted", acceptedAt: new Date() },
      { ...pair(b, d), requestedBy: d, status: "pending" },
    ]);
    // Party led by B with C and D: leadership passes to C (longest member after B).
    const [party] = await db.insert(parties).values({ leaderId: b }).returning({ id: parties.id });
    await db.insert(partyMembers).values([
      { userId: b, partyId: party!.id, joinedAt: new Date(Date.now() - 3000) },
      { userId: c, partyId: party!.id, joinedAt: new Date(Date.now() - 2000) },
      { userId: d, partyId: party!.id, joinedAt: new Date(Date.now() - 1000) },
    ]);
    await issueLinkCode(db, b);
    // A SPOILS task grant of B's iDos account (lib/idos/spoils-grants): it follows the iDos account.
    await db.execute(sql`
      insert into spoils_grants (grant_id, user_id, idos_user_id, quest_slot, task_slot, day, metric, quest_id, amount_hint)
      values (${`2026-10-10:1:${b}`}, ${b}, 'TITLE/42', 1, 0, '2026-10-10', 'spoils_slot1', 'extract_twice', 100)`);

    const pre = await checkInvariants(db, LIVE_CHECKS);
    assert.ok(pre.ok, JSON.stringify(pre.checks.filter((x) => x.status !== "ok")));

    const r = await executeMerge(db, b, a);
    assert.deepEqual(r, { primaryId: a, secondaryId: b, nickname: "prim" });

    const [ua] = await db.select().from(users).where(eq(users.id, a));
    const [ub] = await db.select().from(users).where(eq(users.id, b));
    assert.equal(ua!.credits, 1250 + 1400);
    assert.equal(ub!.credits, 0);
    assert.equal(ua!.balanceCents, 3_500n);
    assert.equal(ub!.balanceCents, 0n);
    assert.equal(ua!.xp, 5000);
    assert.equal(ua!.matchesPlayed, 10);
    assert.equal(ua!.walletPubkey, "WalletOfB");
    assert.equal(ub!.walletPubkey, null);
    assert.equal(ua!.idosUserId, "TITLE/42");
    // Credentials moved: A had only a placeholder.
    assert.equal(ua!.email, "real@example.com");
    assert.equal(ua!.passwordHash, "$2a$12$realhash");
    assert.equal(ub!.email, `merged-${b}@merged.invalid`);
    assert.ok(ub!.passwordHash.startsWith("!merged:"));
    assert.equal(ub!.mergedInto, a);

    const owned = await db.select({ id: items.id, state: items.state }).from(items).where(eq(items.ownerId, a));
    assert.deepEqual(new Set(owned.map((x) => x.id)), new Set([aItem, bItem, lot.itemId]));
    assert.ok(owned.every((x) => x.state === "in_stash"), "the listed item came back to the stash");
    const [l] = await db.select().from(listings).where(eq(listings.id, lot.listingId));
    assert.equal(l!.status, "cancelled");
    assert.equal(l!.sellerId, a);
    const ev = await db.select().from(itemEvents).where(sql`${itemEvents.reason} = 'merge' and ${itemEvents.refId} = ${b}`);
    assert.equal(ev.length, 2, "the two items of the secondary");
    const sg = await db.execute<{ user_id: string }>(sql`select user_id from spoils_grants where grant_id = ${`2026-10-10:1:${b}`}`);
    assert.equal(sg.rows[0]!.user_id, a, "the SPOILS grant moved to the primary, grant id unchanged");

    const stacks = await db.select().from(stashStacks).orderBy(stashStacks.defId);
    assert.deepEqual(stacks.map((s) => [s.userId, s.defId, s.qty]), [[a, "ammo_9", 15], [a, "medkit", 2]]);
    const unl = await db.select().from(passUnlocks).orderBy(passUnlocks.rewardId);
    assert.deepEqual(unl.map((u) => [u.userId, u.rewardId]), [[a, "t1"], [a, "t2"]]);

    const fr = await db.select().from(friendships);
    const norm = fr.map((f) => [f.userLo === a ? f.userHi : f.userLo, f.status, f.requestedBy]).sort();
    assert.deepEqual(norm, [[c, "accepted", a], [d, "pending", d]].sort());
    assert.ok(fr.every((f) => f.userLo === a || f.userHi === a));

    const [pp] = await db.select().from(parties).where(eq(parties.id, party!.id));
    assert.equal(pp!.leaderId, c);
    const pm = await db.select().from(partyMembers);
    assert.deepEqual(new Set(pm.map((m) => m.userId)), new Set([c, d]));

    const codes = await db.select().from(accountLinkCodes).where(eq(accountLinkCodes.userId, b));
    assert.equal(codes.length, 0, "the secondary's unused codes are gone");
    const ml = await db.select().from(moneyLedger).where(eq(moneyLedger.account, b));
    assert.equal(ml.length, 0);

    const post = await checkInvariants(db, LIVE_CHECKS);
    assert.ok(post.ok, JSON.stringify(post.checks.filter((x) => x.status !== "ok")));

    // Sign-ins of the merged account land on the primary.
    assert.deepEqual(await resolveAccount(db, b), { id: a, nickname: "prim" });
    assert.equal(await isMergedAccount(db, b), true);
    assert.equal(await isMergedAccount(db, a), false);
  });

  test("social tasks: completions and the Telegram binding move to the primary; the primary's own rows win", async () => {
    const a = await makeUser(db, "sa");
    const b = await makeUser(db, "sb");
    await setUser(a, { xp: 5000 });
    await setUser(b, { xp: 300, idosUserId: "TITLE/77" });
    const T = new Date("2026-10-10T12:00:00Z");
    await db.execute(sql`
      insert into social_task_progress (user_id, task_id, status, started_at, done_at, proof, x_status_id, x_author) values
        (${a}, 'social_idos_like', 'started', ${T}, null, null, null, null),
        (${a}, 'social_x_follow', 'done', ${T}, ${T}, null, null, null),
        (${b}, 'social_idos_like', 'done', ${T}, ${T}, null, null, null),
        (${b}, 'social_x_follow', 'started', ${T}, null, null, null, null),
        (${b}, 'social_x_post', 'done', ${T}, ${T}, 'https://twitter.com/r/status/9', '9', 'x.com/r')`);
    await db.execute(sql`insert into social_tg_links (user_id, code, tg_user_id, bound_at) values (${a}, 'CODEA111', null, null), (${b}, 'CODEB222', 4242, ${T})`);
    await db.execute(sql`
      insert into spoils_grants (grant_id, user_id, idos_user_id, quest_slot, task_slot, day, metric, quest_id, amount_hint)
      values (${`social:social_x_post:${b}`}, ${b}, 'TITLE/77', 0, -1, '2026-10-10', 'social_x_post', 'social_x_post', 300)`);

    await executeMerge(db, b, a);

    const p = await db.execute<{ user_id: string; task_id: string; status: string }>(sql`select user_id, task_id, status from social_task_progress order by task_id`);
    assert.deepEqual(
      p.rows.map((r) => [r.user_id, r.task_id, r.status]),
      [
        [a, "social_idos_like", "done"],
        [a, "social_x_follow", "done"],
        [a, "social_x_post", "done"],
      ],
    );
    const tg = await db.execute<{ user_id: string; tg_user_id: string }>(sql`select user_id, tg_user_id::text as tg_user_id from social_tg_links`);
    assert.deepEqual(tg.rows, [{ user_id: a, tg_user_id: "4242" }], "the bound link beats the primary's unbound one");
    const g = await db.execute<{ user_id: string }>(sql`select user_id from spoils_grants where grant_id = ${`social:social_x_post:${b}`}`);
    assert.equal(g.rows[0]!.user_id, a);
  });

  test("both real logins: the secondary keeps email + hash, resolves to the primary", async () => {
    const a = await makeUser(db, "la");
    const b = await makeUser(db, "lb");
    await setUser(a, { xp: 50, email: "a@example.com", passwordHash: "$2a$12$aaa" });
    await setUser(b, { xp: 10, email: "b@example.com", passwordHash: "$2a$12$bbb" });
    const { code } = await issueLinkCode(db, b);
    const r = await redeemLinkCode(db, { kind: "user", userId: a }, code, true);
    assert.deepEqual(r, { status: "merged", session: { userId: a, nickname: "la" }, secondaryId: b });
    const [ub] = await db.select().from(users).where(eq(users.id, b));
    assert.equal(ub!.email, "b@example.com");
    assert.equal(ub!.passwordHash, "$2a$12$bbb");
    // Login route: a password match on a row with merged_into → resolveAccount.
    const [byEmail] = await db.select().from(users).where(eq(users.email, "b@example.com"));
    assert.equal(byEmail!.mergedInto, a);
    assert.deepEqual(await resolveAccount(db, byEmail!.id), { id: a, nickname: "la" });
    // The merging process knows at once (noteMergedAccount), no refresh needed.
    assert.equal(await isMergedAccount(db, b), true);
    // The code is used up; a third account merged into the secondary's chain also resolves.
    const again = await redeemLinkCode(db, { kind: "user", userId: a }, code, true);
    assert.equal(again.status === "error" && again.error, "invalid_code");
    // A guest using a fresh code of the primary signs in as it.
    const fresh = await issueLinkCode(db, a);
    const g = await redeemLinkCode(db, { kind: "anon" }, fresh.code, false);
    assert.deepEqual(g, { status: "signed_in", session: { userId: a, nickname: "la" } });
    // Already merged → refusal.
    const c = await makeUser(db, "lc");
    const p = await previewMerge(db, c, b);
    assert.equal(!p.ok && p.error, "already_merged");
  });

  test("merged-id cache: refresh picks up merges from other processes", async () => {
    const a = await makeUser(db, "ca");
    const b = await makeUser(db, "cb");
    assert.equal(await isMergedAccount(db, b), false);
    await setUser(b, { mergedInto: a });
    // Within the refresh window the cached answer stands …
    assert.equal(await isMergedAccount(db, b), false);
    // … a later check reloads it.
    assert.equal(await isMergedAccount(db, b, Date.now() + 60_000), true);
    noteMergedAccount(a);
    assert.equal(await isMergedAccount(db, a), true);
  });

  test("refusals: wallet_conflict, idos_conflict, in_raid, pending_onchain; nothing written", async () => {
    const a = await makeUser(db, "ra");
    const b = await makeUser(db, "rb");
    await stashItem(b);
    await setUser(a, { walletPubkey: "W1" });
    await setUser(b, { walletPubkey: "W2" });
    const p = await previewMerge(db, a, b);
    assert.equal(!p.ok && p.error, "wallet_conflict");
    await assert.rejects(executeMerge(db, a, b), (e: unknown) => e instanceof MergeRefused && e.code === "wallet_conflict");

    await setUser(b, { walletPubkey: null, idosUserId: "T/1" });
    await setUser(a, { idosUserId: "T/2" });
    const { code } = await issueLinkCode(db, b);
    const r = await redeemLinkCode(db, { kind: "user", userId: a }, code, true);
    assert.equal(r.status === "error" && r.http, 409);
    assert.equal(r.status === "error" && r.error, "idos_conflict");
    assert.ok(await findLinkCode(db, code), "a refused merge does not use up the code");

    await setUser(a, { idosUserId: null });
    await db.execute(sql`insert into raid_entries (entry_id, match_id, cycle_id, user_id, status) values (${randomUUID()}, ${randomUUID()}, 1, ${a}, 'active')`);
    const q = await previewMerge(db, a, b);
    assert.equal(!q.ok && q.error, "in_raid");
    await db.execute(sql`update raid_entries set status = 'exited'`);

    await db.execute(sql`insert into onchain_ops (user_id, wallet, action, message, status, last_valid_block_height) values (${b}, 'W', 'import', 'm', 'sent', 1)`);
    const s = await previewMerge(db, a, b);
    assert.equal(!s.ok && s.error, "pending_onchain");
    await db.execute(sql`update onchain_ops set status = 'done'`);

    const ok = await previewMerge(db, a, b);
    assert.ok(ok.ok);
    const [ub] = await db.select().from(users).where(eq(users.id, b));
    assert.equal(ub!.mergedInto, null);
    assert.equal((await db.select().from(items).where(eq(items.ownerId, b))).length, 1);
  });
});
