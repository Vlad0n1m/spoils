/**
 * Wallet sign-in routes end to end (POST /api/auth/wallet/nonce, /api/auth/wallet, /api/auth/wallet/nickname,
 * DELETE /api/wallet/link, POST /api/account/email), each run in Next's request scope (integrity/route-harness.ts)
 * against the test database; sessions travel as Bearer seals so the test can read what a route saved.
 * Run: TEST_DATABASE_URL=postgresql://localhost:5432/extract_test_walletauth \
 *   apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/wallet/login-routes.test.ts
 */
import "../integrity/route-harness";
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import bs58 from "bs58";
import { eq } from "drizzle-orm";
import { users } from "../../db/schema";
import { TEST_DATABASE_URL, closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { callRoute, seal, unseal } from "../integrity/route-harness";
import { resetSessionGate } from "../integrity/session-gate";
import { buildSiwsMessage, type SiwsChallenge } from "./siws";

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.SESSION_SECRET ??= "wallet-login-routes-test-session-secret-0123";
delete process.env.SIWS_ALLOWED_HOSTS;
delete process.env.IDOS_TITLE_IDS;

type H = (req: Request, ctx: never) => Promise<Response>;
const R: Record<string, H> = {};

const { db, pool } = openTestDb();
before(async () => {
  await lockTestDb(pool);
  // Imported only now: db/client.ts builds its pool from DATABASE_URL at import time.
  R.nonce = (await import("../../app/api/auth/wallet/nonce/route")).POST as H;
  R.signIn = (await import("../../app/api/auth/wallet/route")).POST as H;
  R.nick = (await import("../../app/api/auth/wallet/nickname/route")).POST as H;
  R.unlink = (await import("../../app/api/wallet/link/route")).DELETE as H;
  R.email = (await import("../../app/api/account/email/route")).POST as H;
});
after(async () => {
  const appPool = (globalThis as { pool?: { end(): Promise<void> } }).pool;
  await appPool?.end();
  await closeTestDb(pool);
});
beforeEach(async () => {
  await resetDb(db);
  resetSessionGate();
});

let ipN = 0;
/** Each flow from its own address: new accounts share the email sign-up's per-IP budget. */
const ip = () => ({ "x-real-ip": `203.0.113.${++ipN}` });

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const address = bs58.encode(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"));
  return { address, sign: (m: Uint8Array) => new Uint8Array(sign(null, m, privateKey)) };
}

async function proofBody(kp: ReturnType<typeof keypair>, headers: Record<string, string>) {
  const r = await callRoute(R.nonce!, "/api/auth/wallet/nonce", { body: {}, headers });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ch = r.body.challenge as SiwsChallenge;
  const message = new TextEncoder().encode(buildSiwsMessage({ ...ch, address: kp.address }));
  return { address: kp.address, message: Buffer.from(message).toString("base64"), signature: Buffer.from(kp.sign(message)).toString("base64") };
}

async function walletSignIn(kp: ReturnType<typeof keypair>, token = "none", headers = ip()) {
  const body = await proofBody(kp, headers);
  return { body, r: await callRoute(R.signIn!, "/api/auth/wallet", { token, body, headers }) };
}

describe("POST /api/auth/wallet/nonce", () => {
  test("names only our own host: localhost while SIWS_ALLOWED_HOSTS is unset, never a forged Host", async () => {
    const ok = await callRoute(R.nonce!, "/api/auth/wallet/nonce", { body: {}, headers: ip() });
    assert.equal(ok.status, 200);
    const ch = ok.body.challenge as SiwsChallenge;
    assert.equal(ch.domain, "localhost");
    assert.equal(ch.uri, "http://localhost");
    assert.equal(ch.statement, "Sign in to SPOILS with this wallet");
    const forged = await callRoute(R.nonce!, "/api/auth/wallet/nonce", { body: {}, headers: { ...ip(), host: "evil.example" } });
    assert.equal(forged.status, 400);
    assert.equal(forged.body.error, "bad_host");
  });
});

describe("POST /api/auth/wallet", () => {
  test("a new wallet: account created, session signed in and stamped; the next sign-in is the same account", async () => {
    const kp = keypair();
    const t0 = Date.now();
    const { r } = await walletSignIn(kp);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, "created");
    assert.ok((r.body.nicknamePick as { until: string }).until);
    const user = r.body.user as { id: string; email: string; isGuest: boolean; nickname: string };
    assert.equal(user.isGuest, false);
    assert.match(user.email, /@wallet\.invalid$/);
    const s = await unseal(r.body.token as string);
    assert.equal(s.userId, user.id);
    assert.equal(s.guest, false);
    assert.equal(s.nickname, user.nickname);
    assert.ok(s.authAt! >= t0, "a wallet signature counts as a sign-in (re-auth clock)");

    const again = await walletSignIn(kp);
    assert.equal(again.r.body.status, "signed_in");
    assert.equal((again.r.body.user as { id: string }).id, user.id);
    assert.equal(again.r.body.nicknamePick, undefined);
  });

  test("a guest session signs up with the guest's nickname; a registered session is refused", async () => {
    const guest = await seal({ userId: randomUUID(), nickname: "SlyBadger07", guest: true });
    const { r } = await walletSignIn(keypair(), guest);
    assert.equal(r.body.status, "created", JSON.stringify(r.body));
    assert.equal((r.body.user as { nickname: string }).nickname, "SlyBadger07");

    const uid = await makeUser(db, "member");
    const registered = await seal({ userId: uid, nickname: "member", epoch: 0 });
    const refused = await walletSignIn(keypair(), registered);
    assert.equal(refused.r.status, 400);
    assert.equal(refused.r.body.error, "already_logged_in");
  });

  test("a replayed proof is refused (nonce_used), a tampered one too (bad_signature)", async () => {
    const kp = keypair();
    const headers = ip();
    const { body, r } = await walletSignIn(kp, "none", headers);
    assert.equal(r.status, 200);
    const replay = await callRoute(R.signIn!, "/api/auth/wallet", { token: "none", body, headers });
    assert.equal(replay.status, 400);
    assert.equal(replay.body.error, "nonce_used");

    const fresh = await proofBody(kp, headers);
    const sig = Buffer.from(fresh.signature, "base64");
    sig[5] = sig[5]! ^ 1;
    const bad = await callRoute(R.signIn!, "/api/auth/wallet", { token: "none", body: { ...fresh, signature: sig.toString("base64") }, headers });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, "bad_signature");
  });
});

describe("after a wallet sign-up", () => {
  test("the nickname pick, the unlink guard, and adding an email lifts the guard", async () => {
    const { r } = await walletSignIn(keypair());
    const token = r.body.token as string;
    const id = (r.body.user as { id: string }).id;

    const picked = await callRoute(R.nick!, "/api/auth/wallet/nickname", { token, body: { nickname: "SeedVaulter" }, headers: ip() });
    assert.equal(picked.status, 200, JSON.stringify(picked.body));
    const [u] = await db.select({ nick: users.nickname, until: users.nicknamePickUntil }).from(users).where(eq(users.id, id));
    assert.equal(u!.nick, "SeedVaulter");
    assert.equal(u!.until, null);
    const twice = await callRoute(R.nick!, "/api/auth/wallet/nickname", { token, body: { nickname: "Other" }, headers: ip() });
    assert.equal(twice.status, 409);
    assert.equal(twice.body.error, "pick_closed");

    const locked = await callRoute(R.unlink!, "/api/wallet/link", { token, method: "DELETE" });
    assert.equal(locked.status, 409);
    assert.equal(locked.body.error, "only_login");

    const email = await callRoute(R.email!, "/api/account/email", { token, body: { email: "seeker@example.com", password: "correct horse battery" }, headers: ip() });
    assert.equal(email.status, 200, JSON.stringify(email.body));
    const unlinked = await callRoute(R.unlink!, "/api/wallet/link", { token, method: "DELETE" });
    assert.equal(unlinked.status, 200, JSON.stringify(unlinked.body));
  });
});
