/**
 * WP-14 routes end to end, each handler run in Next's request scope (lib/integrity/route-harness.ts) against the
 * package's test database, sessions as Bearer seals and a fake iDos API:
 *  - the nickname filter (HW §11.3 «Ники», name_filtered) on every naming path: registration, guest sign-in
 *    with a chosen name (also a returning guest's rename), the guest rename, the iDos sign-in (→ raider…);
 *  - blocks through the routes: /api/chat/block, /api/chat/blocks, /api/chat/unblock, and the poll cutting the
 *    blocked author's lines until the unblock;
 *  - send and poll: a guest gets 403 «Register to chat» on send and reads Global and the feed; 429 chat_slow with
 *    Retry-After; `seen` moves the read cursor of a channel the account reads (never another's, never a guest's);
 *  - /api/chat/appeal: an unknown or hidden sanction is `no_sanction` (not the nickname text of `not_found`);
 *  - /api/admin/moderation: every admin reads, only INTEGRITY_WRITERS write (GS §8.6), each write journaled.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_14_chat_web \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/chat/chat-routes.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { CHAT } from "@extract/shared";
import { TEST_DATABASE_URL, closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { nicknameBase } from "../idos/bridge-protocol";
import { callRoute, seal, unseal } from "../integrity/route-harness";
import { resetSessionGate } from "../integrity/session-gate";
import type { ChatHub } from "./poll";

const TITLE = "TESTTL14";
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.SESSION_SECRET ??= "wp14-routes-test-session-secret-0123456789";
process.env.GAME_SERVER_HMAC_SECRET ??= "chat-test-secret-0123456789abcdef";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.IDOS_TITLE_IDS = TITLE;
process.env.GUEST_PLAY_ENABLED = "true";
delete process.env.INTEGRITY_WRITERS;

type H = (req: Request, ctx: never) => Promise<Response>;
const R: Record<string, H> = {};

/** The fake iDos API: every ticket passes. */
let idos: Server;

const { db, pool } = openTestDb();
before(async () => {
  await lockTestDb(pool);
  idos = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ Success: true, Data: 1 }));
  });
  await new Promise<void>((ok) => idos.listen(0, "127.0.0.1", ok));
  process.env.IDOS_API_BASE_URL = `http://127.0.0.1:${(idos.address() as { port: number }).port}`;
  // Imported only now: db/client.ts builds its pool from DATABASE_URL at import time.
  R.register = (await import("../../app/api/auth/register/route")).POST as H;
  R.guest = (await import("../../app/api/auth/guest/route")).POST as H;
  R.guestName = (await import("../../app/api/auth/guest/nickname/route")).POST as H;
  R.idos = (await import("../../app/api/idos/session/route")).POST as H;
  R.block = (await import("../../app/api/chat/block/route")).POST as H;
  R.unblock = (await import("../../app/api/chat/unblock/route")).POST as H;
  R.blocks = (await import("../../app/api/chat/blocks/route")).GET as H;
  R.send = (await import("../../app/api/chat/send/route")).POST as H;
  R.poll = (await import("../../app/api/chat/poll/route")).GET as H;
  R.appeal = (await import("../../app/api/chat/appeal/route")).POST as H;
  R.modGet = (await import("../../app/api/admin/moderation/route")).GET as H;
  R.modPost = (await import("../../app/api/admin/moderation/route")).POST as H;
});
after(async () => {
  await new Promise<void>((ok) => idos.close(() => ok()));
  await (globalThis as { __spoilsChatHub?: ChatHub }).__spoilsChatHub?.stop();
  const appPool = (globalThis as { pool?: { end(): Promise<void> } }).pool;
  await appPool?.end();
  await closeTestDb(pool);
});
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table chat_messages, chat_cursors, user_blocks, chat_reports, chat_channel_settings,
    user_sanctions, sanction_appeals, admin_audit, guilds, guild_members restart identity cascade`);
  resetSessionGate();
});

const DAY = 86_400_000;
let n = 0;
/** Each auth call from its own address: the per-IP limiters (register, guest) allow a few. */
const ip = () => ({ "x-real-ip": `203.0.113.${(++n % 250) + 1}` });
const get = (h: H, url: string, token?: string) => callRoute(h, url, { token });
const post = (h: H, url: string, token: string | undefined, body: unknown = {}) => callRoute(h, url, { token, body, headers: ip() });

async function account(o: { nick?: string; admin?: boolean } = {}) {
  const nick = o.nick ?? `r${randomUUID().slice(0, 8)}`;
  const id = (await makeUser(db, nick)).toLowerCase();
  await db.execute(sql`update users set level = 10, created_at = ${new Date(Date.now() - 30 * DAY)}, role = ${o.admin ? "admin" : null} where id = ${id}::uuid`);
  return { id, nick, token: await seal({ userId: id, nickname: nick, epoch: 0, authAt: Date.now() }) };
}

describe("the nickname filter on every naming path (HW §11.3)", () => {
  test("registration refuses a reserved or profane nickname; a clean one signs up", async () => {
    for (const nickname of ["AdminBob", "SpoilsTeam", "4dm1n", "Mod_Rook"]) {
      const r = await post(R.register!, "/api/auth/register", "none", { email: `${randomUUID().slice(0, 8)}@test.local`, nickname, password: "correct horse 1" });
      assert.deepEqual([r.status, r.body.error], [400, "name_filtered"], nickname);
    }
    const ok = await post(R.register!, "/api/auth/register", "none", { email: `${randomUUID().slice(0, 8)}@test.local`, nickname: "Modest_Rook", password: "correct horse 1" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  test("guest sign-in with a chosen name: filtered, also for a returning guest (a rename); no name — the server picks", async () => {
    const bad = await post(R.guest!, "/api/auth/guest", "none", { nickname: "admin" });
    assert.deepEqual([bad.status, bad.body.error], [400, "name_filtered"]);
    const first = await post(R.guest!, "/api/auth/guest", "none", {});
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const user = first.body.user as { id: string; nickname: string };
    const guestToken = await seal({ userId: user.id, nickname: user.nickname, guest: true });
    const again = await post(R.guest!, "/api/auth/guest", guestToken, { nickname: "Staff_Guy" });
    assert.deepEqual([again.status, again.body.error], [400, "name_filtered"], "a returning guest cannot rename into a reserved name");
    const fine = await post(R.guest!, "/api/auth/guest", guestToken, { nickname: `Rook${n}` });
    assert.equal(fine.status, 200, JSON.stringify(fine.body));
  });

  test("the guest rename refuses a filtered name and keeps the old one", async () => {
    const id = randomUUID();
    const token = await seal({ userId: id, nickname: "Guest_one", guest: true });
    const r = await post(R.guestName!, "/api/auth/guest/nickname", token, { nickname: "SupportDesk" });
    assert.deepEqual([r.status, r.body.error], [400, "name_filtered"]);
    const ok = await post(R.guestName!, "/api/auth/guest/nickname", token, { nickname: "Guest_two" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });

  test("an iDos name the filter refuses becomes raider… (nicknameBase), silently", async () => {
    assert.equal(nicknameBase("admin"), "raider");
    assert.equal(nicknameBase("xX_Official_Xx"), "raider");
    assert.equal(nicknameBase("Mod"), "raider");
    assert.equal(nicknameBase("Modest Rook"), "ModestRook");
    const r = await callRoute(R.idos!, "/api/idos/session", {
      token: "none",
      body: { titleId: TITLE, userId: `idos_${randomUUID().slice(0, 8)}`, ticket: `GOOD${"t".repeat(30)}`, nickname: "SPOILS_admin" },
      headers: ip(),
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const s = await unseal(r.body.token as string);
    assert.match(s.nickname ?? "", /^raider(_\d+)?$/);
  });
});

describe("blocks through the routes (HW §11.5)", () => {
  test("block, the list, the poll cuts their lines; unblock brings them back", async () => {
    const [a, b] = [await account(), await account()];
    const sent = await post(R.send!, "/api/chat/send", b.token, { channel: "g:eu1", text: "hello from b" });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const blk = await post(R.block!, "/api/chat/block", a.token, { nickname: b.nick });
    assert.equal(blk.status, 200);
    assert.match(String(blk.body.message), /Unblock in chat settings/);
    const list = await get(R.blocks!, "/api/chat/blocks", a.token);
    assert.deepEqual([(list.body.blocks as Array<{ nickname: string }>).map((x) => x.nickname), list.body.max], [[b.nick], CHAT.BLOCK_MAX]);
    const cut = await get(R.poll!, "/api/chat/poll?wait=0", a.token);
    assert.deepEqual((cut.body.channels as Record<string, { lines: unknown[] }>)["g:eu1"]!.lines, []);
    const un = await post(R.unblock!, "/api/chat/unblock", a.token, { nickname: b.nick });
    assert.equal(un.status, 200);
    assert.deepEqual((await get(R.blocks!, "/api/chat/blocks", a.token)).body.blocks, []);
    const back = await get(R.poll!, "/api/chat/poll?wait=0", a.token);
    assert.deepEqual((back.body.channels as Record<string, { lines: Array<{ text: string }> }>)["g:eu1"]!.lines.map((l) => l.text), ["hello from b"]);
    assert.equal((await post(R.unblock!, "/api/chat/unblock", a.token, { nickname: b.nick })).status, 404, "not blocked any more");
    const guest = await seal({ userId: randomUUID(), nickname: "Guest_x", guest: true });
    assert.equal((await get(R.blocks!, "/api/chat/blocks", guest)).status, 403, "guests have no blocks");
  });
});

describe("send and poll through the routes (HW §11.2–§11.4)", () => {
  type Page = { lines: Array<{ text: string; id: number }>; cursor: number };
  const pages = (r: { body: Record<string, unknown> }) => r.body.channels as Record<string, Page>;

  test("a guest gets 403 «Register to chat» on send, and reads Global and the feed through the poll", async () => {
    const a = await account();
    assert.equal((await post(R.send!, "/api/chat/send", a.token, { channel: "g:eu1", text: "hello guests" })).status, 200);
    const { postFeed } = await import("../world/events");
    await postFeed(db, { kind: "base_level", world: "eu1", fields: { level: 2 }, tag: "GST" });
    const guest = await seal({ userId: randomUUID(), nickname: "Guest_reader", guest: true });
    const sent = await post(R.send!, "/api/chat/send", guest, { channel: "g:eu1", text: "can I?" });
    assert.deepEqual([sent.status, sent.body.error, sent.body.message], [403, "guest", CHAT.GUEST_LABEL]);
    const r = await get(R.poll!, "/api/chat/poll?wait=0", guest);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(Object.keys(pages(r)).sort(), ["g:eu1", "sys:eu1"], "Global and the feed, nothing else");
    assert.deepEqual(pages(r)["g:eu1"]!.lines.map((l) => l.text), ["hello guests", "[GST] base reached level 2"]);
    assert.deepEqual(pages(r)["sys:eu1"]!.lines.map((l) => l.text), ["[GST] base reached level 2"]);
    const info = r.body.info as { guest: boolean; channels: Array<{ key: string; write: { ok: boolean; why?: string } }> };
    assert.equal(info.guest, true);
    assert.deepEqual(info.channels.map((c) => [c.key, c.write.ok, c.write.why]), [["g:eu1", false, "guest"], ["sys:eu1", false, "guest"]]);
    assert.equal((await get(R.poll!, "/api/chat/poll?wait=0")).status, 401, "no session at all: 401 (the dock shows signed out)");
  });

  test("send over the gap: 429 chat_slow with Retry-After in seconds (the body says the same)", async () => {
    const a = await account();
    assert.equal((await post(R.send!, "/api/chat/send", a.token, { channel: "g:eu1", text: "first" })).status, 200);
    const r = await post(R.send!, "/api/chat/send", a.token, { channel: "g:eu1", text: "second, too soon" });
    assert.deepEqual([r.status, r.body.error], [429, "chat_slow"]);
    const after = Number(r.res.headers.get("Retry-After"));
    assert.ok(after >= 1 && after <= Math.ceil(CHAT.CHANNELS.global.gapMs / 1000), `Retry-After ${r.res.headers.get("Retry-After")}`);
    assert.equal(r.body.retryAfterSec, after);
  });

  test("`seen` moves the read cursor of a channel the account reads, never of another; a guest's is ignored", async () => {
    const [a, b, c] = [await account(), await account(), await account()];
    const g = await db.execute<{ id: string }>(sql`insert into guilds (name, tag) values ('Seen crew', 'SEE'), ('Other crew', 'OTH') returning id::text as id`);
    const [mine, other] = g.rows.map((x) => x.id);
    await db.execute(sql`insert into guild_members (user_id, guild_id, role) values
      (${a.id}::uuid, ${mine}::uuid, 'leader'), (${b.id}::uuid, ${mine}::uuid, 'member'), (${c.id}::uuid, ${other}::uuid, 'leader')`);
    const sent = await post(R.send!, "/api/chat/send", b.token, { channel: `guild:${mine}`, text: "read me" });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    const id = (sent.body.line as { id: number }).id;
    const cursor = async (u: { id: string }, ch: string) =>
      (await db.execute<{ id: string }>(sql`select last_read_id::text as id from chat_cursors where user_id = ${u.id}::uuid and channel = ${ch}`)).rows[0]?.id ?? null;
    const { chatBadges } = await import("./channels");
    assert.equal((await chatBadges(db, a.id, Date.now())).guild, 1, "unread before");
    const first = await get(R.poll!, "/api/chat/poll?wait=0", a.token);
    assert.deepEqual(pages(first)[`guild:${mine}`]!.lines.map((l) => l.text), ["read me"]);
    assert.equal(await cursor(a, `guild:${mine}`), null, "reading alone moves nothing");
    const seen = encodeURIComponent(`guild:${mine}@${id},guild:${other}@${id}`);
    assert.equal((await get(R.poll!, `/api/chat/poll?wait=0&seen=${seen}`, a.token)).status, 200);
    assert.equal(await cursor(a, `guild:${mine}`), String(id));
    assert.equal(await cursor(a, `guild:${other}`), null, "not a channel the account reads");
    assert.equal((await chatBadges(db, a.id, Date.now())).guild, 0, "the badge clears");
    const guestId = randomUUID();
    const guest = await seal({ userId: guestId, nickname: "Guest_seen", guest: true });
    assert.equal((await get(R.poll!, `/api/chat/poll?wait=0&seen=${encodeURIComponent(`g:eu1@${id}`)}`, guest)).status, 200);
    const gk = await db.execute(sql`select 1 from chat_cursors where user_id = ${guestId}::uuid`);
    assert.equal(gk.rows.length, 0, "guests keep no cursors");
  });
});

describe("/api/chat/appeal (HW §11.5)", () => {
  test("the owner appeals once; an unknown or hidden sanction is no_sanction with its own text; another's is not_yours", async () => {
    const [a, b] = [await account(), await account()];
    const { insertChatSanction } = await import("./sanctions");
    const { SYSTEM_ACTOR } = await import("../integrity/audit");
    const now = new Date();
    const mute = await insertChatSanction(db, SYSTEM_ACTOR, { userId: a.id, kind: "chat_mute", reason: "test", until: new Date(now.getTime() + DAY), chatScope: "g" }, now);
    const shadow = await insertChatSanction(db, SYSTEM_ACTOR, { userId: a.id, kind: "chat_shadow", reason: "test", until: null }, now);
    for (const sanctionId of [999_999, 0, "x", shadow]) {
      const r = await post(R.appeal!, "/api/chat/appeal", a.token, { sanctionId, text: "please" });
      assert.deepEqual([r.status, r.body.error, r.body.message], [404, "no_sanction", "That restriction can't be found."], String(sanctionId));
    }
    const other = await post(R.appeal!, "/api/chat/appeal", b.token, { sanctionId: mute, text: "not mine" });
    assert.deepEqual([other.status, other.body.error], [403, "not_yours"]);
    const ok = await post(R.appeal!, "/api/chat/appeal", a.token, { sanctionId: mute, text: "I was quoting someone" });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const again = await post(R.appeal!, "/api/chat/appeal", a.token, { sanctionId: mute, text: "again" });
    assert.deepEqual([again.status, again.body.error], [409, "already_appealed"]);
  });
});

describe("/api/admin/moderation (HW §11.5, GS §8.6)", () => {
  test("every admin reads; only INTEGRITY_WRITERS write, each write journaled; players get nothing", async () => {
    const [reader, writer, player] = [await account({ admin: true }), await account({ admin: true }), await account()];
    for (const tab of ["reports", "appeals", "sanctions", "channels", "names", "stats"]) {
      assert.equal((await get(R.modGet!, `/api/admin/moderation?tab=${tab}`, reader.token)).status, 200, tab);
    }
    assert.notEqual((await get(R.modGet!, "/api/admin/moderation?tab=stats", player.token)).status, 200);
    const lock = { action: "channel", channel: "g:eu1", locked: true };
    process.env.INTEGRITY_WRITERS = writer.id;
    try {
      const ro = await post(R.modPost!, "/api/admin/moderation", reader.token, lock);
      assert.deepEqual([ro.status, ro.body.error], [403, "read_only"]);
      for (const body of [
        { action: "lines", ids: [1], op: "hide" },
        { action: "sanction", userId: player.id, kind: "chat_mute", reason: "x", minutes: 10 },
        { action: "name_reset", userId: player.id },
      ]) {
        assert.equal((await post(R.modPost!, "/api/admin/moderation", reader.token, body)).status, 403, body.action);
      }
      assert.notEqual((await post(R.modPost!, "/api/admin/moderation", player.token, lock)).status, 200);
      const ok = await post(R.modPost!, "/api/admin/moderation", writer.token, lock);
      assert.deepEqual([ok.status, ok.body.settings], [200, { slowMs: 0, locked: true }]);
      const bad = await post(R.modPost!, "/api/admin/moderation", writer.token, { action: "channel", channel: "g:eu1", slowMs: CHAT.SLOW.MANUAL_MAX_MS + 1 });
      assert.deepEqual([bad.status, bad.body.error], [400, "bad_slow"]);
      const audit = await db.execute<{ action: string; admin_id: string }>(sql`select action, admin_id::text as admin_id from admin_audit`);
      assert.deepEqual(audit.rows.map((x) => [x.action, x.admin_id]), [["chat_channel", writer.id]]);
      // Every process drops its cached settings on the NOTIFY {cfg}: the hub of this process sees the lock.
      const hub = (globalThis as { __spoilsChatHub?: ChatHub }).__spoilsChatHub!;
      for (let i = 0; i < 100 && !(await hub.settings("g:eu1")).locked; i++) await new Promise((r) => setTimeout(r, 20));
      const sent = await post(R.send!, "/api/chat/send", player.token, { channel: "g:eu1", text: "hello?" });
      assert.deepEqual([sent.status, sent.body.error], [403, "chat_locked"]);
    } finally {
      delete process.env.INTEGRITY_WRITERS;
    }
  });

  test("writes stay in the chat: a season sanction is neither revoked nor its appeal decided here; malformed ids are 400, not 500", async () => {
    const [writer, player] = [await account({ admin: true }), await account()];
    const { insertChatSanction } = await import("./sanctions");
    const { SYSTEM_ACTOR } = await import("../integrity/audit");
    const { fileAppeal } = await import("../integrity/sanctions");
    const ban = (await insertChatSanction(db, SYSTEM_ACTOR, { userId: player.id, kind: "no_prize", reason: "flag 7", until: null }, new Date()))!;
    const mute = (await insertChatSanction(db, SYSTEM_ACTOR, { userId: player.id, kind: "chat_mute", reason: "x", until: new Date(Date.now() + DAY), chatScope: "g" }, new Date()))!;
    const ap = await fileAppeal(db, player.id, ban, "not me", new Date());
    assert.ok(ap.ok);
    process.env.INTEGRITY_WRITERS = writer.id;
    try {
      const rv = await post(R.modPost!, "/api/admin/moderation", writer.token, { action: "revoke", id: ban });
      assert.deepEqual([rv.status, rv.body.error], [409, "not_chat"]);
      const live = await db.execute(sql`select 1 from user_sanctions where id = ${ban} and revoked_at is null`);
      assert.equal(live.rows.length, 1, "the season sanction stands");
      const decided = await post(R.modPost!, "/api/admin/moderation", writer.token, { action: "appeal", appealId: ap.ok ? ap.appeal.id : 0, status: "granted" });
      assert.equal(decided.status, 404);
      const ok = await post(R.modPost!, "/api/admin/moderation", writer.token, { action: "revoke", id: mute });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      for (const body of [
        { action: "sanction", userId: "not-a-uuid", kind: "chat_mute", reason: "x", minutes: 10 },
        { action: "name_reset", userId: "x".repeat(36) },
      ]) {
        assert.equal((await post(R.modPost!, "/api/admin/moderation", writer.token, body)).status, 400, body.action);
      }
      const search = await get(R.modGet!, `/api/admin/moderation?tab=search&q=${"-".repeat(36)}`, writer.token);
      assert.deepEqual([search.status, search.body.result], [200, null]);
    } finally {
      delete process.env.INTEGRITY_WRITERS;
    }
  });
});

describe("the send flood guard (CHAT.SEND_FLOOD)", () => {
  test("a script hammering /api/chat/send gets 429 rate_limited before the database limits", async () => {
    const a = await account();
    // The process's hub may still cache Global as locked by the admin test above (its table is truncated since).
    (globalThis as { __spoilsChatHub?: ChatHub }).__spoilsChatHub?.dropSettings("g:eu1");
    const codes: string[] = [];
    for (let i = 0; i < CHAT.SEND_FLOOD.BURST + 2; i++) {
      const r = await post(R.send!, "/api/chat/send", a.token, { channel: "g:eu1", text: `flood ${i}` });
      codes.push(r.status === 200 ? "ok" : String(r.body.error));
    }
    assert.equal(codes[0], "ok");
    assert.ok(codes.slice(1, CHAT.SEND_FLOOD.BURST).every((c) => c === "chat_slow"), codes.join(","));
    assert.equal(codes.at(-1), "rate_limited");
  });
});
