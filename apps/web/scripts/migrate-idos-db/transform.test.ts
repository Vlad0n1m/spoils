/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/scripts/migrate-idos-db/transform.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  NICK_MAX,
  creditEntry,
  dbKey,
  keepFriendships,
  maskUrl,
  pickNickname,
  planItem,
  planUsers,
  type MainUserRef,
  type SrcItem,
  type SrcUser,
} from "./transform";

const main = (id: string, nickname: string, extra: Partial<MainUserRef> = {}): MainUserRef => ({
  id,
  nickname,
  email: `${nickname}@x`,
  idos_user_id: null,
  wallet_pubkey: null,
  ...extra,
});
const src = (id: string, nickname: string, extra: Partial<SrcUser> = {}): SrcUser => ({
  id,
  email: `${id}@idos.invalid`,
  nickname,
  idos_user_id: `T/${id}`,
  wallet_pubkey: null,
  balance_cents: "0",
  credits: "1000",
  ...extra,
});

describe("nicknames", () => {
  test("free nick kept, clash → _idos → _2 → _3, case-insensitive", () => {
    assert.equal(pickNickname("Bob", new Set(["alice"])), "Bob");
    assert.equal(pickNickname("Bob", new Set(["bob"])), "Bob_idos");
    assert.equal(pickNickname("Bob", new Set(["bob", "bob_idos"])), "Bob_2");
    assert.equal(pickNickname("Bob", new Set(["bob", "bob_idos", "bob_2"])), "Bob_3");
  });
  test("long nick is cut so the suffix fits in 16", () => {
    const n = pickNickname("abcdefghijklmnop", new Set(["abcdefghijklmnop"]));
    assert.equal(n, "abcdefghijk_idos");
    assert.ok(n.length <= NICK_MAX);
    const m = pickNickname("abcdefghijklmnop", new Set(["abcdefghijklmnop", "abcdefghijk_idos"]));
    assert.equal(m, "abcdefghijklmn_2");
  });
});

describe("planUsers", () => {
  test("skips same id / same idos id / same email, renames clashes, also among imported ones", () => {
    const plan = planUsers(
      [
        src("u1", "Raider"),
        src("u2", "dup"),
        src("u3", "x", { idos_user_id: "T/taken" }),
        src("u4", "y", { email: "y@x" }),
        src("u5", "raider"),
        src("u6", "fresh", { balance_cents: "250", wallet_pubkey: "W1" }),
      ],
      [main("m1", "RAIDER"), main("u2", "dup"), main("m3", "z", { idos_user_id: "T/taken", wallet_pubkey: "W1" }), main("m4", "y")],
    );
    assert.deepEqual(
      plan.skipped.map((k) => [k.id, k.reason, k.mainId]),
      [
        ["u2", "already_imported", "u2"],
        ["u3", "idos_user_taken", "m3"],
        ["u4", "email_taken", "m4"],
      ],
    );
    assert.deepEqual(
      plan.import.map((p) => [p.src.id, p.nickname, p.renamedFrom ?? null]),
      [
        ["u1", "Raider_idos", "Raider"],
        ["u5", "raider_2", "raider"],
        ["u6", "fresh", null],
      ],
    );
    const u6 = plan.import[2]!;
    assert.equal(u6.moneyDroppedCents, "250");
    assert.equal(u6.walletDropped, true);
    assert.equal(plan.import[0]!.moneyDroppedCents, null);
  });
  test("a re-run against main that already has them imports nothing", () => {
    const users = [src("a", "A"), src("b", "B")];
    const plan = planUsers(users, users.map((u) => main(u.id, u.nickname, { idos_user_id: u.idos_user_id, email: u.email })));
    assert.equal(plan.import.length, 0);
    assert.equal(plan.skipped.length, 2);
  });
});

describe("items", () => {
  const it = (state: string, owner: string | null, extra: Partial<SrcItem> = {}): SrcItem => ({
    id: "i",
    state,
    owner_id: owner,
    match_id: null,
    loadout_id: null,
    chain_asset: null,
    version: 0,
    ...extra,
  });
  const imp = new Set(["u"]);
  test("stash, listed and own in-raid gear come over as the owner's stash", () => {
    assert.deepEqual(planItem(it("in_stash", "u"), imp), {
      action: "import", fromState: "in_stash", fromOwner: "u", ownerId: "u", returnedFromRaid: false, unlisted: false, chainAssetDropped: false,
    });
    const listed = planItem(it("listed", "u"), imp);
    assert.ok(listed.action === "import" && listed.unlisted && !listed.returnedFromRaid);
    const raid = planItem(it("in_raid", "u", { loadout_id: "l", match_id: "m", chain_asset: "A" }), imp);
    assert.ok(raid.action === "import" && raid.returnedFromRaid && raid.chainAssetDropped);
  });
  test("pool / treasury / destroyed / onchain / other owners are dropped", () => {
    assert.deepEqual(planItem(it("lost_pool", null), imp), { action: "drop", reason: "lost_pool_unowned" });
    assert.deepEqual(planItem(it("in_raid", null, { match_id: "m" }), imp), { action: "drop", reason: "in_raid_unowned" });
    assert.deepEqual(planItem(it("treasury", null), imp), { action: "drop", reason: "treasury_unowned" });
    assert.deepEqual(planItem(it("onchain", "u"), imp), { action: "drop", reason: "onchain" });
    assert.deepEqual(planItem(it("in_stash", "other"), imp), { action: "drop", reason: "owner_not_imported" });
  });
});

test("credit entry keeps credits = START + Σ ledger", () => {
  assert.equal(creditEntry(1000, 1000), null);
  assert.deepEqual(creditEntry(1450, 1000), { delta: 450, balanceAfter: 1450 });
  assert.deepEqual(creditEntry(300, 1000), { delta: -700, balanceAfter: 300 });
});

test("friendships only between imported players", () => {
  const rows = [
    { user_lo: "a", user_hi: "b" },
    { user_lo: "a", user_hi: "z" },
  ];
  assert.deepEqual(keepFriendships(rows, new Set(["a", "b"])), [rows[0]]);
});

test("urls: masked password, same-db key", () => {
  assert.equal(maskUrl("postgresql://u:secret@h:5432/db"), "postgresql://u:***@h:5432/db");
  assert.ok(!maskUrl("postgresql://u:secret@h/db").includes("secret"));
  assert.equal(dbKey("postgresql://a:p@127.0.0.1/db"), dbKey("postgres://b@localhost:5432/db?sslmode=require"));
  assert.notEqual(dbKey("postgresql://localhost/a"), dbKey("postgresql://localhost/b"));
});
