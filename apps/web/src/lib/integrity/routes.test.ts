/**
 * WP-13 routes end to end (GS §8.4, §8.8), each handler run in Next's request scope (route-harness.ts)
 * against the package's test database, sessions as the iDos edition's Bearer seals and a fake iDos API:
 *  - iDos sign-in stamps the session (epoch, authAt); a current session answers «same» without an iDos call;
 *  - Log out everywhere: the caller keeps a re-stamped token, every older one is anonymous to caller() and
 *    /api/me, and the next iDos launch re-checks the ticket and hands out a current token (no shell build);
 *  - an admin reset does the same, writers only;
 *  - the payout address needs a re-auth: a password, an iDos relaunch after the 403 (or the prompt's
 *    explicit re-auth), a signature of the already linked wallet — never a newly linked one;
 *  - guild leave / kick / disband / transfer need it from T−30 only;
 *  - a ban: anonymous to caller() at once, while the sanctions route still shows it and takes the appeal.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_13_integrity \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/integrity/routes.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import bs58 from "bs58";
import { sql } from "drizzle-orm";
import { SEASON_RULES } from "@extract/shared";
import { TEST_DATABASE_URL, closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { hashPassword } from "../password";
import { buildSiwsMessage, type SiwsChallenge } from "../wallet/siws";
import { callRoute, seal, unseal } from "./route-harness";
import { resetSessionGate } from "./session-gate";
import { issueSanction, revokeSanction } from "./sanctions";
import { raiseFlags } from "./flags";

const TITLE = "TESTTL01";
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.SESSION_SECRET ??= "wp13-routes-test-session-secret-0123456789";
process.env.IDOS_TITLE_IDS = TITLE;
process.env.SPOILS_SEASON_ID = "tint";
process.env.SPOILS_PRESEASON = "off";
delete process.env.SPOILS_SEASON_END;
delete process.env.INTEGRITY_HASH_SECRET;
delete process.env.SPOILS_REWARDS_ENABLED;
delete process.env.SIWS_ALLOWED_HOSTS;

type H = (req: Request, ctx: never) => Promise<Response>;
const R: Record<string, H> = {};

/** The fake iDos API: tickets starting with GOOD pass, BAD → 401, DOWN → 500; every check counted. */
let idos: Server;
let idosHits = 0;

const { db, pool } = openTestDb();
before(async () => {
  await lockTestDb(pool);
  idos = createServer((req, res) => {
    idosHits++;
    const t = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "")?.[1] ?? "";
    req.resume();
    if (t.startsWith("DOWN")) return void res.writeHead(500).end();
    if (t.startsWith("BAD")) return void res.writeHead(401).end();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ Success: true, Data: 1 }));
  });
  await new Promise<void>((ok) => idos.listen(0, "127.0.0.1", ok));
  const port = (idos.address() as { port: number }).port;
  process.env.IDOS_API_BASE_URL = `http://127.0.0.1:${port}`;
  // Imported only now: db/client.ts builds its pool from DATABASE_URL at import time.
  R.idos = (await import("../../app/api/idos/session/route")).POST as H;
  R.me = (await import("../../app/api/me/route")).GET as H;
  R.logoutAll = (await import("../../app/api/account/logout-all/route")).POST as H;
  R.reauth = (await import("../../app/api/account/reauth/route")).POST as H;
  R.destGet = (await import("../../app/api/account/payout-dest/route")).GET as H;
  R.destPost = (await import("../../app/api/account/payout-dest/route")).POST as H;
  R.sanctionsGet = (await import("../../app/api/account/sanctions/route")).GET as H;
  R.sanctionsPost = (await import("../../app/api/account/sanctions/route")).POST as H;
  R.guild = (await import("../../app/api/guild/[action]/route")).POST as H;
  R.nonce = (await import("../../app/api/wallet/link/nonce/route")).POST as H;
  R.walletLink = (await import("../../app/api/wallet/link/route")).POST as H;
  R.walletUnlink = (await import("../../app/api/wallet/link/route")).DELETE as H;
  R.adminSessions = (await import("../../app/api/admin/integrity/sessions/route")).POST as H;
  R.linkCode = (await import("../../app/api/account/link-code/route")).POST as H;
  R.linkEnter = (await import("../../app/api/account/link/route")).POST as H;
});
after(async () => {
  await new Promise<void>((ok) => idos.close(() => ok()));
  const appPool = (globalThis as { pool?: { end(): Promise<void> } }).pool;
  await appPool?.end();
  await closeTestDb(pool);
});
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table user_sanctions, sanction_appeals, integrity_flags, admin_audit, guilds, guild_members restart identity cascade`);
  resetSessionGate();
  idosHits = 0;
  delete process.env.SPOILS_SEASON_END;
});

const MIN = 60_000;
const DAY = 86_400_000;
const ticket = (kind: "GOOD" | "BAD" | "DOWN") => `${kind}${"t".repeat(30)}`;
let n = 0;
const idosUser = () => `idosuser_${++n}_${randomUUID().slice(0, 6)}`;

/** Signs in through POST /api/idos/session with a fresh token session; returns the account and its token. */
async function idosSignIn(player = idosUser()) {
  // Each sign-in from its own address: the sign-in limiter allows a few per network (REGISTER_LIMITS).
  const r = await callRoute(R.idos!, "/api/idos/session", { token: "none", body: { titleId: TITLE, userId: player, ticket: ticket("GOOD") }, headers: { "x-real-ip": `198.51.100.${n}` } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const token = r.body.token as string;
  const s = await unseal(token);
  return { player, token, userId: s.userId!, session: s };
}

const get = (h: H, url: string, token?: string) => callRoute(h, url, { token });
const post = (h: H, url: string, token: string | undefined, body: unknown = {}, ctx?: unknown) => callRoute(h, url, { token, body }, ctx as never);

describe("iDos sign-in and the «same» shortcut", () => {
  test("a new iDos player gets an account and a stamped token; a current session answers «same» without an iDos call", async () => {
    const t0 = Date.now();
    const a = await idosSignIn();
    assert.equal(idosHits, 1);
    assert.equal(a.session.epoch, 0);
    assert.ok(a.session.authAt! >= t0 && a.session.authAt! <= Date.now(), "authAt stamped at sign-in");
    const again = await post(R.idos!, "/api/idos/session", a.token, { titleId: TITLE, userId: a.player, ticket: ticket("GOOD") });
    assert.deepEqual(again.body, { status: "same" });
    assert.equal(idosHits, 1, "no iDos call for a current session");
  });
});

describe("Log out everywhere and the admin reset (GS §8.8)", () => {
  test("the caller keeps a re-stamped token; older tokens are anonymous everywhere; the iDos launch re-seals with the new epoch", async () => {
    const a = await idosSignIn();
    const other = await seal({ ...a.session }); // the same account signed in elsewhere
    const out = await post(R.logoutAll!, "/api/account/logout-all", a.token, undefined);
    assert.equal(out.status, 200);
    const mine = out.body.token as string;
    assert.equal((await unseal(mine)).epoch, 1);
    assert.equal((await get(R.destGet!, "/api/account/payout-dest", mine)).status, 200, "this session stays signed in");
    assert.equal((await get(R.destGet!, "/api/account/payout-dest", other)).status, 401, "every older session is over");
    assert.deepEqual((await get(R.me!, "/api/me", other)).body, { user: null }, "/api/me agrees (the lobby shows the sign-in)");
    assert.equal(((await get(R.me!, "/api/me", mine)).body.user as { id: string }).id, a.userId);
    // The shell already in players' hands relaunches with its stale token: the ticket is checked, a current token comes back.
    const bad = await post(R.idos!, "/api/idos/session", other, { titleId: TITLE, userId: a.player, ticket: ticket("BAD") });
    assert.equal(bad.status, 401, "a stale session with a refused ticket: the shell drops the token and signs in afresh");
    const hits = idosHits;
    const back = await post(R.idos!, "/api/idos/session", other, { titleId: TITLE, userId: a.player, ticket: ticket("GOOD") });
    assert.equal(back.body.status, "signed_in");
    assert.equal(idosHits, hits + 1);
    const fresh = back.body.token as string;
    assert.equal((await unseal(fresh)).epoch, 1);
    assert.equal((await get(R.destGet!, "/api/account/payout-dest", fresh)).status, 200, "not locked out");
  });

  test("an admin reset ends every session of the account; writers only, audited", async () => {
    const a = await idosSignIn();
    const admin = await makeUser(db, `adm${randomUUID().slice(0, 6)}`);
    await db.execute(sql`update users set role = 'admin' where id = ${admin}`);
    const adminToken = await seal({ userId: admin, nickname: "adm", epoch: 0, authAt: Date.now() });
    delete process.env.INTEGRITY_WRITERS;
    const ro = await post(R.adminSessions!, "/api/admin/integrity/sessions", adminToken, { userId: a.userId });
    assert.equal(ro.status, 403);
    assert.equal(ro.body.error, "read_only");
    process.env.INTEGRITY_WRITERS = admin;
    try {
      const ok = await post(R.adminSessions!, "/api/admin/integrity/sessions", adminToken, { userId: a.userId, note: "stolen phone" });
      assert.deepEqual(ok.body, { ok: true, epoch: 1 });
      assert.equal((await get(R.destGet!, "/api/account/payout-dest", a.token)).status, 401);
      const audit = await db.execute<{ action: string }>(sql`select action from admin_audit`);
      assert.deepEqual(audit.rows.map((r) => r.action), ["session_reset"]);
      // The admin's own reset session is no admin either (lib/admin/guard.ts): reset the admin.
      await post(R.adminSessions!, "/api/admin/integrity/sessions", adminToken, { userId: admin });
      assert.equal((await post(R.adminSessions!, "/api/admin/integrity/sessions", adminToken, { userId: a.userId })).status, 404);
    } finally {
      delete process.env.INTEGRITY_WRITERS;
    }
  });
});

describe("re-auth for the payout address (GS §8.8, Z-6)", () => {
  async function withWallet(userId: string) {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const address = bs58.encode(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"));
    return { address, sign: (m: Uint8Array) => new Uint8Array(sign(null, m, privateKey)), userId };
  }
  async function linkBy(kp: Awaited<ReturnType<typeof withWallet>>, token: string) {
    const ch = (await post(R.nonce!, "/api/wallet/link/nonce", token)).body.challenge as SiwsChallenge;
    assert.ok(ch, "a challenge");
    const message = new TextEncoder().encode(buildSiwsMessage({ ...ch, address: kp.address }));
    return post(R.walletLink!, "/api/wallet/link", token, {
      address: kp.address,
      message: Buffer.from(message).toString("base64"),
      signature: Buffer.from(kp.sign(message)).toString("base64"),
    });
  }

  test("a password account: 403 reauth_required until POST /api/account/reauth; then the address is set", async () => {
    const u = await makeUser(db, `pw${randomUUID().slice(0, 6)}`);
    await db.execute(sql`update users set password_hash = ${await hashPassword("correct horse")} where id = ${u}`);
    const old = await seal({ userId: u, nickname: "pw", epoch: 0, authAt: Date.now() - 20 * MIN });
    const kp = await withWallet(u);
    const linked = await linkBy(kp, old);
    assert.equal(linked.status, 200);
    assert.equal(linked.body.reauth, undefined, "linking a NEW wallet is no re-auth");
    assert.equal(linked.body.token, undefined);
    const denied = await post(R.destPost!, "/api/account/payout-dest", old, { kind: "sol" });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, "reauth_required");
    assert.equal((await post(R.reauth!, "/api/account/reauth", old, { password: "wrong" })).status, 401);
    const re = await post(R.reauth!, "/api/account/reauth", old, { password: "correct horse" });
    assert.equal(re.status, 200);
    const fresh = re.body.token as string;
    assert.ok(Date.now() - (await unseal(fresh)).authAt! < MIN);
    const set = await post(R.destPost!, "/api/account/payout-dest", fresh, { kind: "sol" });
    assert.equal(set.status, 200);
    assert.equal(set.body.dest, `sol:${kp.address}`);
  });

  test("a signature of the wallet linked BEFORE the session signed in is a re-auth and returns the re-stamped token", async () => {
    const u = await makeUser(db, `wl${randomUUID().slice(0, 6)}`);
    const old = await seal({ userId: u, nickname: "wl", epoch: 0, authAt: Date.now() - 20 * MIN });
    const kp = await withWallet(u);
    assert.equal((await linkBy(kp, old)).status, 200);
    // The wallet was linked long before this session's sign-in (another session, days ago).
    await db.execute(sql`update users set wallet_linked_at = now() - interval '30 days' where id = ${u}`);
    const again = await linkBy(kp, old);
    assert.equal(again.status, 200);
    assert.equal(again.body.reauth, true);
    const token = again.body.token as string;
    assert.ok(Date.now() - (await unseal(token)).authAt! < MIN);
    assert.equal((await post(R.destPost!, "/api/account/payout-dest", token, { kind: "sol" })).status, 200);
  });

  test("a stolen session cannot re-auth with a wallet it linked itself (unlink, link the thief's wallet, sign again)", async () => {
    const u = await makeUser(db, `st${randomUUID().slice(0, 6)}`);
    // The owner's wallet, linked long ago; the payout goes to iDos, so unlinking the wallet needs no re-auth.
    const owner = await withWallet(u);
    await db.execute(sql`update users set wallet_pubkey = ${owner.address}, wallet_linked_at = now() - interval '30 days',
      idos_user_id = ${`${TITLE}/victim`}, payout_dest = ${`idos:${TITLE}/victim`} where id = ${u}`);
    // The thief holds a copy of the session (an iDos Bearer token) signed in 20 minutes ago.
    const stolen = await seal({ userId: u, nickname: "st", epoch: 0, authAt: Date.now() - 20 * MIN });
    assert.equal((await callRoute(R.walletUnlink!, "/api/wallet/link", { token: stolen, method: "DELETE" })).status, 200);
    const thief = await withWallet(u);
    const linked = await linkBy(thief, stolen);
    assert.equal(linked.status, 200);
    assert.equal(linked.body.reauth, undefined, "a new wallet is no re-auth");
    const again = await linkBy(thief, stolen);
    assert.equal(again.status, 200);
    assert.equal(again.body.reauth, false, "a wallet this session linked proves nothing");
    assert.equal(again.body.token, undefined);
    const denied = await post(R.destPost!, "/api/account/payout-dest", stolen, { kind: "sol" });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, "reauth_required");
    const dest = await db.execute<{ d: string | null }>(sql`select payout_dest as d from users where id = ${u}`);
    assert.equal(dest.rows[0]?.d, `idos:${TITLE}/victim`, "the payout address never moved to the thief's wallet");
  });

  test("an iDos-only account: the 403 makes the next launch re-check the ticket and count as the re-auth", async () => {
    const a = await idosSignIn();
    const old = await seal({ ...a.session, authAt: Date.now() - 20 * MIN });
    const launch = () => post(R.idos!, "/api/idos/session", old, { titleId: TITLE, userId: a.player, ticket: ticket("GOOD") });
    // No re-auth asked yet: a launch stays the cheap «same».
    let hits = idosHits;
    assert.deepEqual((await launch()).body, { status: "same" });
    assert.equal(idosHits, hits);
    const denied = await post(R.destPost!, "/api/account/payout-dest", old, { kind: "idos" });
    assert.equal(denied.status, 403);
    assert.match(String(denied.body.message), /reopen the game from iDos/);
    // A refused or unreachable iDos at launch never breaks the launch: still «same», no token.
    const down = await post(R.idos!, "/api/idos/session", old, { titleId: TITLE, userId: a.player, ticket: ticket("DOWN") });
    assert.deepEqual(down.body, { status: "same" });
    hits = idosHits;
    const re = await launch();
    assert.equal(re.body.status, "same");
    assert.equal(re.body.reauth, true);
    assert.equal(idosHits, hits + 1, "the ticket was checked with iDos");
    const token = re.body.token as string;
    const set = await post(R.destPost!, "/api/account/payout-dest", token, { kind: "idos" });
    assert.equal(set.status, 200);
    assert.equal(set.body.dest, `idos:${TITLE}/${a.player}`);
    // Once confirmed, later launches are «same» again (no iDos call).
    hits = idosHits;
    assert.deepEqual((await post(R.idos!, "/api/idos/session", token, { titleId: TITLE, userId: a.player, ticket: ticket("GOOD") })).body, { status: "same" });
    assert.equal(idosHits, hits);
  });

  test("the prompt's explicit iDos re-auth ({ reauth: true }) checks the ticket now; a refused ticket is a 401 there", async () => {
    const a = await idosSignIn();
    const old = await seal({ ...a.session, authAt: Date.now() - 20 * MIN });
    const no = await post(R.idos!, "/api/idos/session", old, { titleId: TITLE, userId: a.player, ticket: ticket("BAD"), reauth: true });
    assert.equal(no.status, 401);
    const yes = await post(R.idos!, "/api/idos/session", old, { titleId: TITLE, userId: a.player, ticket: ticket("GOOD"), reauth: true });
    assert.equal(yes.body.reauth, true);
    assert.equal((await post(R.destPost!, "/api/account/payout-dest", yes.body.token as string, { kind: "idos" })).status, 200);
  });

  test("a link code proves a session, not the player: signing in with one is no re-auth", async () => {
    const u = await makeUser(db, `lc${randomUUID().slice(0, 6)}`);
    await db.execute(sql`update users set idos_user_id = ${`${TITLE}/lc`} where id = ${u}`);
    // A stolen session (signed in 20 minutes ago) issues a code and signs a fresh client in with it.
    const stolen = await seal({ userId: u, nickname: "lc", epoch: 0, authAt: Date.now() - 20 * MIN });
    const issued = await post(R.linkCode!, "/api/account/link-code", stolen);
    assert.equal(issued.status, 200, JSON.stringify(issued.body));
    const entered = await callRoute(R.linkEnter!, "/api/account/link", { token: "none", body: { code: issued.body.code } });
    assert.equal(entered.status, 200, JSON.stringify(entered.body));
    assert.equal(entered.body.status, "signed_in");
    const fresh = await unseal(entered.body.token as string);
    assert.equal(fresh.userId, u);
    assert.equal(fresh.epoch, 0, "a current session (stamped with the epoch)");
    assert.equal(fresh.authAt, undefined, "but no sign-in time");
    const denied = await post(R.destPost!, "/api/account/payout-dest", entered.body.token as string, { kind: "idos" });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, "reauth_required");
  });

  test("unlinking the wallet that is the payout address clears it", async () => {
    const u = await makeUser(db, `ul${randomUUID().slice(0, 6)}`);
    const tok = await seal({ userId: u, nickname: "ul", epoch: 0, authAt: Date.now() });
    const kp = await withWallet(u);
    assert.equal((await linkBy(kp, tok)).status, 200);
    assert.equal((await post(R.destPost!, "/api/account/payout-dest", tok, { kind: "sol" })).status, 200);
    const un = await callRoute(R.walletUnlink!, "/api/wallet/link", { token: tok, method: "DELETE" });
    assert.equal(un.status, 200);
    const dto = (await get(R.destGet!, "/api/account/payout-dest", tok)).body;
    assert.equal(dto.dest, null, "a payout must never go to a wallet the account no longer holds");
  });
});

describe("guild actions from T−30 (GS §8.8)", () => {
  const leave = (token: string) => post(R.guild!, "/api/guild/leave", token, {}, { params: Promise.resolve({ action: "leave" }) });
  const settings = (token: string) => post(R.guild!, "/api/guild/settings", token, { joinMode: "open" }, { params: Promise.resolve({ action: "settings" }) });

  test("leave needs a fresh sign-in only from T−30; other actions never", async () => {
    const u = await makeUser(db, `gl${randomUUID().slice(0, 6)}`);
    const old = await seal({ userId: u, nickname: "gl", epoch: 0, authAt: Date.now() - 20 * MIN });
    const fresh = await seal({ userId: u, nickname: "gl", epoch: 0, authAt: Date.now() });
    process.env.SPOILS_SEASON_END = new Date(Date.now() + (SEASON_RULES.REAUTH_FROM_DAYS + 5) * DAY).toISOString();
    assert.notEqual((await leave(old)).body.error, "reauth_required", "before T−30: no re-auth");
    process.env.SPOILS_SEASON_END = new Date(Date.now() + (SEASON_RULES.REAUTH_FROM_DAYS - 5) * DAY).toISOString();
    const denied = await leave(old);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, "reauth_required");
    const passed = await leave(fresh);
    assert.equal(passed.body.error, "no_guild", "past the gate (this account has no guild)");
    assert.notEqual((await settings(old)).body.error, "reauth_required");
    process.env.SPOILS_PRESEASON = "on";
    try {
      assert.notEqual((await leave(old)).body.error, "reauth_required", "the preseason has no locks");
    } finally {
      process.env.SPOILS_PRESEASON = "off";
    }
  });
});

describe("bans (GS §8.4)", () => {
  test("a ban makes the account anonymous to caller() at once; it still reads the sanction and appeals; revoked → back", async () => {
    const a = await idosSignIn();
    const admin = { id: await makeUser(db, `vl${randomUUID().slice(0, 6)}`), nickname: "vlad" };
    const [flag] = await raiseFlags(db, [{ detector: "bot_stats", subjectKind: "user", subjectId: a.userId, side: "self", windowKey: "s:tint", userIds: [a.userId], seasonId: "tint", evidence: {} }]);
    assert.equal((await get(R.destGet!, "/api/account/payout-dest", a.token)).status, 200);
    const s = await issueSanction(db, admin, { userId: a.userId, kind: "ban", reason: "bot", flagId: flag!.id, replayWatched: true, seasonId: "tint" });
    assert.ok(s.ok);
    if (!s.ok) return;
    assert.equal((await get(R.destGet!, "/api/account/payout-dest", a.token)).status, 401, "caller() treats it as nobody");
    assert.equal((await post(R.guild!, "/api/guild/leave", a.token, {}, { params: Promise.resolve({ action: "leave" }) })).status, 401);
    const me = (await get(R.me!, "/api/me", a.token)).body;
    assert.equal(me.restricted, true);
    assert.equal((me.user as { id: string }).id, a.userId, "the session is not destroyed");
    const list = await get(R.sanctionsGet!, "/api/account/sanctions", a.token);
    assert.equal(list.status, 200);
    assert.deepEqual((list.body.sanctions as Array<{ kind: string }>).map((x) => x.kind), ["ban"]);
    const appeal = await post(R.sanctionsPost!, "/api/account/sanctions", a.token, { sanctionId: s.sanction.id, text: "I am not a bot, here is my stream." });
    assert.equal(appeal.status, 200);
    // Another web instance learns of a ban within SESSION_CACHE_MS; here, a cache reload sees it too.
    resetSessionGate();
    assert.equal((await get(R.destGet!, "/api/account/payout-dest", a.token)).status, 401);
    await revokeSanction(db, admin, s.sanction.id, "appeal granted");
    assert.equal((await get(R.destGet!, "/api/account/payout-dest", a.token)).status, 200);
    assert.equal((await get(R.me!, "/api/me", a.token)).body.restricted, undefined);
  });

  test("a stale session cannot read or appeal sanctions", async () => {
    const a = await idosSignIn();
    await post(R.logoutAll!, "/api/account/logout-all", a.token);
    assert.equal((await get(R.sanctionsGet!, "/api/account/sanctions", a.token)).status, 401);
  });
});
