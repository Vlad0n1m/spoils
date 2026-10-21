/**
 * Wallet sign-in / sign-up (lib/wallet/login.ts) against an isolated test database (lib/inventory/test-db.ts):
 * SIWS checks (wrong domain, expired nonce, replayed signature, bad signature, a link proof used as a
 * sign-in), create vs sign in, one wallet = one account, the nickname pick, merge interplay.
 * Run: TEST_DATABASE_URL=postgresql://localhost:5432/extract_test_walletauth \
 *   apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/wallet/login.test.ts
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { eq } from "drizzle-orm";
import bs58 from "bs58";
import { users, walletLoginNonces } from "../../db/schema";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { executeMerge } from "../account/merge";
import { resetMergedCache } from "../account/merged";
import { isPlaceholderEmail, isWalletAccountEmail } from "../edition";
import { issueLinkChallenge, linkWallet, type ChallengeContext } from "./link";
import {
  LOGIN_NONCE_TTL_MS,
  NICKNAME_PICK_MS,
  chooseWalletNickname,
  issueLoginChallenge,
  walletAccountEmail,
  walletIsOnlyLogin,
  walletSignIn,
  type WalletSignInOpts,
} from "./login";
import { buildSiwsMessage, type SiwsChallenge } from "./siws";
import type { LinkProof } from "./verify";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  resetMergedCache();
});

const CTX: ChallengeContext = { domain: "spoils.example", uri: "https://spoils.example", chainId: "devnet" };
const T0 = new Date("2026-10-21T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const OPTS: WalletSignInOpts = { now: T0, depositOf: (id) => `dep-${id}` };

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  return { address: bs58.encode(raw), sign: (m: Uint8Array) => new Uint8Array(sign(null, m, privateKey)) };
}
type Keypair = ReturnType<typeof keypair>;

function signed(kp: Keypair, ch: SiwsChallenge, over: Partial<SiwsChallenge> = {}): LinkProof {
  const message = new TextEncoder().encode(buildSiwsMessage({ ...ch, ...over, address: kp.address }));
  return { address: kp.address, message, signature: kp.sign(message) };
}

async function signInWith(kp: Keypair, opts: Partial<WalletSignInOpts> = {}, now = T0) {
  const ch = await issueLoginChallenge(db, CTX, now);
  return walletSignIn(db, signed(kp, ch), { ...OPTS, now, ...opts });
}

async function userRow(id: string) {
  const [u] = await db.select().from(users).where(eq(users.id, id));
  return u!;
}

describe("issueLoginChallenge", () => {
  it("stores a 10-minute nonce with the request's domain, URI and chain, and the sign-in statement", async () => {
    const ch = await issueLoginChallenge(db, CTX, T0);
    assert.match(ch.nonce, /^[0-9a-f]{32}$/);
    assert.equal(ch.statement, "Sign in to SPOILS with this wallet");
    assert.equal(ch.domain, "spoils.example");
    assert.equal(ch.expirationTime, at(LOGIN_NONCE_TTL_MS).toISOString());
    const [row] = await db.select().from(walletLoginNonces).where(eq(walletLoginNonces.nonce, ch.nonce));
    assert.equal(row!.domain, "spoils.example");
    assert.equal(row!.usedAt, null);
  });
});

describe("SIWS verification of the sign-in", () => {
  it("refuses a message signed for another domain (and burns the nonce)", async () => {
    const kp = keypair();
    const ch = await issueLoginChallenge(db, CTX, T0);
    const r = await walletSignIn(db, signed(kp, ch, { domain: "evil.example" }), OPTS);
    assert.deepEqual(r, { ok: false, error: "wrong_domain" });
    const again = await walletSignIn(db, signed(kp, ch), OPTS);
    assert.deepEqual(again, { ok: false, error: "nonce_used" });
    assert.equal((await db.select().from(users)).length, 0);
  });

  it("refuses an expired nonce", async () => {
    const kp = keypair();
    const ch = await issueLoginChallenge(db, CTX, T0);
    const r = await walletSignIn(db, signed(kp, ch), { ...OPTS, now: at(LOGIN_NONCE_TTL_MS + 1) });
    assert.deepEqual(r, { ok: false, error: "expired" });
  });

  it("refuses a replayed signature: the nonce answers once", async () => {
    const kp = keypair();
    const ch = await issueLoginChallenge(db, CTX, T0);
    const proof = signed(kp, ch);
    const first = await walletSignIn(db, proof, OPTS);
    assert.equal(first.ok && first.status, "created");
    const replay = await walletSignIn(db, proof, { ...OPTS, now: at(1000) });
    assert.deepEqual(replay, { ok: false, error: "nonce_used" });
  });

  it("refuses a bad signature, another key's signature and an unknown nonce", async () => {
    const kp = keypair();
    const other = keypair();
    const ch1 = await issueLoginChallenge(db, CTX, T0);
    const p1 = signed(kp, ch1);
    const flipped = new Uint8Array(p1.signature);
    flipped[0] = flipped[0]! ^ 0xff;
    assert.deepEqual(await walletSignIn(db, { ...p1, signature: flipped }, OPTS), { ok: false, error: "bad_signature" });

    const ch2 = await issueLoginChallenge(db, CTX, T0);
    const p2 = signed(kp, ch2);
    assert.deepEqual(await walletSignIn(db, { ...p2, signature: other.sign(p2.message) }, OPTS), { ok: false, error: "bad_signature" });

    const fake = { ...(await issueLoginChallenge(db, CTX, T0)), nonce: "0123456789abcdef0123456789abcdef" };
    assert.deepEqual(await walletSignIn(db, signed(kp, fake), OPTS), { ok: false, error: "wrong_nonce" });
    assert.equal((await db.select().from(users)).length, 0);
  });

  it("a wallet-link proof never passes as a sign-in (other statement, other nonce table)", async () => {
    const kp = keypair();
    const uid = await makeUser(db);
    const link = await issueLinkChallenge(db, uid, CTX, T0);
    assert.ok(link.ok);
    // The link nonce is unknown to the sign-in.
    assert.deepEqual(await walletSignIn(db, signed(kp, link.challenge), OPTS), { ok: false, error: "wrong_nonce" });
    // A login nonce signed with the link statement.
    const ch = await issueLoginChallenge(db, CTX, T0);
    assert.deepEqual(await walletSignIn(db, signed(kp, ch, { statement: link.challenge.statement }), OPTS), { ok: false, error: "wrong_statement" });
    // And a sign-in proof does not link a wallet.
    const ch2 = await issueLoginChallenge(db, CTX, T0);
    assert.deepEqual(await linkWallet(db, uid, signed(kp, ch2), T0), { ok: false, error: "wrong_nonce" });
  });
});

describe("create vs sign in", () => {
  it("a new wallet makes an account with the wallet linked; the next sign-in lands on it", async () => {
    const kp = keypair();
    const r = await signInWith(kp);
    assert.ok(r.ok && r.status === "created");
    const u = await userRow(r.userId);
    assert.equal(u.walletPubkey, kp.address);
    assert.equal(u.walletLinkedAt?.toISOString(), T0.toISOString());
    assert.equal(u.email, walletAccountEmail(kp.address));
    assert.ok(isWalletAccountEmail(u.email) && isPlaceholderEmail(u.email));
    assert.ok(u.passwordHash.startsWith("!wallet:"), "no usable password");
    assert.equal(u.nickname, r.nickname);
    assert.match(u.nickname, /^[A-Za-z0-9_]{2,16}$/);
    assert.equal(u.nicknamePickUntil?.toISOString(), at(NICKNAME_PICK_MS).toISOString());
    assert.equal(u.guestOrigin, null);
    assert.equal(r.carried, null);
    assert.equal(await walletIsOnlyLogin(db, r.userId), true);

    const again = await signInWith(kp, {}, at(60_000));
    assert.ok(again.ok);
    assert.equal(again.status, "signed_in");
    assert.equal(again.userId, r.userId);
    assert.equal((await db.select().from(users)).length, 1);
  });

  it("a guest's sign-up keeps the guest's nickname and records the guest origin", async () => {
    const kp = keypair();
    const guestId = randomUUID();
    const r = await signInWith(kp, { guest: { id: guestId, nickname: "DustyFox42" } });
    assert.ok(r.ok && r.status === "created");
    assert.equal(r.nickname, "DustyFox42");
    assert.equal((await userRow(r.userId)).guestOrigin, guestId);
  });

  it("a guest nickname a registered player has (any case) is not reused", async () => {
    await makeUser(db, "dustyfox42");
    const r = await signInWith(keypair(), { guest: { id: randomUUID(), nickname: "DustyFox42" } });
    assert.ok(r.ok && r.status === "created");
    assert.notEqual(r.nickname.toLowerCase(), "dustyfox42");
  });

  it("the sign-up throttle refuses a new account but never a sign-in", async () => {
    const kp = keypair();
    const refused = await signInWith(kp, { mayCreate: () => false });
    assert.deepEqual(refused, { ok: false, error: "rate_limited" });
    assert.equal((await db.select().from(users)).length, 0);
    const made = await signInWith(kp);
    assert.ok(made.ok && made.status === "created");
    const back = await signInWith(kp, { mayCreate: () => false });
    assert.ok(back.ok && back.status === "signed_in");
  });
});

describe("one wallet = one account", () => {
  it("a wallet linked to an email account signs in to that account (no new one)", async () => {
    const kp = keypair();
    const uid = await makeUser(db, "emailer");
    const link = await issueLinkChallenge(db, uid, CTX, T0);
    assert.ok(link.ok);
    assert.ok((await linkWallet(db, uid, signed(kp, link.challenge), T0)).ok);
    const r = await signInWith(kp);
    assert.ok(r.ok && r.status === "signed_in");
    assert.equal(r.userId, uid);
    assert.equal(r.nickname, "emailer");
    assert.equal((await db.select().from(users)).length, 1);
    assert.equal(await walletIsOnlyLogin(db, uid), false);
  });

  it("another account cannot link a wallet that made its own account", async () => {
    const kp = keypair();
    const r = await signInWith(kp);
    assert.ok(r.ok);
    const uid = await makeUser(db);
    const link = await issueLinkChallenge(db, uid, CTX, T0);
    assert.ok(link.ok);
    assert.deepEqual(await linkWallet(db, uid, signed(kp, link.challenge), T0), { ok: false, error: "address_taken" });
  });

  it("two sign-ups of one wallet at once make one account; both land on it", async () => {
    const kp = keypair();
    const [c1, c2] = await Promise.all([issueLoginChallenge(db, CTX, T0), issueLoginChallenge(db, CTX, T0)]);
    const [a, b] = await Promise.all([walletSignIn(db, signed(kp, c1), OPTS), walletSignIn(db, signed(kp, c2), OPTS)]);
    assert.ok(a.ok && b.ok);
    assert.equal(a.userId, b.userId);
    assert.deepEqual([a.status, b.status].sort(), ["created", "signed_in"]);
    assert.equal((await db.select().from(users).where(eq(users.walletPubkey, kp.address))).length, 1);
  });
});

describe("nickname pick after a wallet sign-up", () => {
  it("picks once; the name rules hold; the pick closes", async () => {
    const r = await signInWith(keypair());
    assert.ok(r.ok && r.status === "created");
    await makeUser(db, "TakenName");
    assert.deepEqual(await chooseWalletNickname(db, r.userId, "a", T0), { ok: false, error: "bad_nickname" });
    assert.deepEqual(await chooseWalletNickname(db, r.userId, "takenname", T0), { ok: false, error: "nickname_taken" });
    assert.deepEqual(await chooseWalletNickname(db, r.userId, "admin", T0), { ok: false, error: "name_filtered" });
    assert.deepEqual(await chooseWalletNickname(db, r.userId, "SeedRaider", T0), { ok: true, nickname: "SeedRaider" });
    const u = await userRow(r.userId);
    assert.equal(u.nickname, "SeedRaider");
    assert.equal(u.nicknamePickUntil, null);
    assert.deepEqual(await chooseWalletNickname(db, r.userId, "Another", T0), { ok: false, error: "pick_closed" });
  });

  it("keeping the generated name closes the pick; it expires; email accounts never have one", async () => {
    const a = await signInWith(keypair());
    assert.ok(a.ok && a.status === "created");
    assert.deepEqual(await chooseWalletNickname(db, a.userId, a.nickname, T0), { ok: true, nickname: a.nickname });
    assert.equal((await userRow(a.userId)).nicknamePickUntil, null);

    const b = await signInWith(keypair());
    assert.ok(b.ok && b.status === "created");
    assert.deepEqual(await chooseWalletNickname(db, b.userId, "LateName", at(NICKNAME_PICK_MS)), { ok: false, error: "pick_closed" });

    const email = await makeUser(db);
    assert.deepEqual(await chooseWalletNickname(db, email, "Renamed", T0), { ok: false, error: "pick_closed" });
  });
});

describe("merge interplay", () => {
  it("wallet account merged into an older email account: the wallet moves, sign-in lands on the primary", async () => {
    const kp = keypair();
    const w = await signInWith(kp);
    assert.ok(w.ok);
    const email = await makeUser(db, "veteran");
    await db.update(users).set({ xp: 900, level: 5 }).where(eq(users.id, email));
    const m = await executeMerge(db, email, w.userId, T0);
    assert.equal(m.primaryId, email);
    assert.equal((await userRow(email)).walletPubkey, kp.address);
    assert.equal((await userRow(w.userId)).walletPubkey, null);
    const r = await signInWith(kp, {}, at(60_000));
    assert.ok(r.ok && r.status === "signed_in");
    assert.equal(r.userId, email);
    assert.equal(await walletIsOnlyLogin(db, email), false);
  });

  it("email account merged into a wallet account: the email login moves in, the wallet keeps signing in to it", async () => {
    const kp = keypair();
    const w = await signInWith(kp);
    assert.ok(w.ok);
    await db.update(users).set({ xp: 900, level: 5 }).where(eq(users.id, w.userId));
    const email = await makeUser(db, "newbie");
    await db.update(users).set({ email: "real@example.com", passwordHash: "$2a$12$realhash" }).where(eq(users.id, email));
    const m = await executeMerge(db, email, w.userId, T0);
    assert.equal(m.primaryId, w.userId);
    const p = await userRow(w.userId);
    assert.equal(p.email, "real@example.com");
    assert.equal(p.walletPubkey, kp.address);
    assert.equal(await walletIsOnlyLogin(db, w.userId), false, "it has an email login now");
    const r = await signInWith(kp, {}, at(60_000));
    assert.ok(r.ok && r.status === "signed_in");
    assert.equal(r.userId, w.userId);
  });

  it("a wallet still on a merged row resolves to the end of the chain", async () => {
    const kp = keypair();
    const w = await signInWith(kp);
    assert.ok(w.ok);
    const primary = await makeUser(db, "primary");
    await db.update(users).set({ mergedInto: primary }).where(eq(users.id, w.userId));
    const r = await signInWith(kp, {}, at(60_000));
    assert.ok(r.ok && r.status === "signed_in");
    assert.equal(r.userId, primary);
    assert.equal(r.nickname, "primary");
  });
});
