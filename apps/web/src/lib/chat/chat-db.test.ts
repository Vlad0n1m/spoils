/**
 * The chat against the package's test database (WP-14, docs/HEX_WORLD.md §11; lib/inventory/test-db.ts):
 * send limits in the database, the Global rule for new accounts, sanctions on send (Global-only mute, ban,
 * shadow, auto hide), strikes and their escalation, the spam wave, Global's auto slow mode, LISTEN between two
 * hubs (= two web processes: a line reaches both, a poll supersedes the other process's), the ring (gap,
 * catch-up after LISTEN broke), reports and the auto action (guildless one group, a cluster one reporter, hide
 * against mute, once per day, report abusers), appeals, blocks, the feed (gaps, merges, queue, hide my name,
 * feedSince), badges, officer deletes, retention, the 040 move of the guild chat, account merges.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_14_chat_web \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/chat/chat-db.test.ts
 */
process.env.GAME_SERVER_HMAC_SECRET ??= "chat-test-secret-0123456789abcdef";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.SESSION_SECRET ??= "chat-test-session-secret-0123456789";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { CHAT, chatBadgeText } from "@extract/shared";
import { SYSTEM_ACTOR } from "../integrity/audit";
import { fileAppeal } from "../integrity/sanctions";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb, TEST_DATABASE_URL } from "../inventory/test-db";
import { currentSeason } from "../season/config";
import { friendAction } from "../social/friends";
import { partyAction } from "../social/party";
import { executeMerge } from "../account/merge";
import { feedSince, flushFeed } from "./feed";
import { postFeed } from "../world/events";
import { upgradeBase } from "../guild/base";
import { addMember, removeMember } from "../guild/members";
import { appealChat, decideChatAppeal } from "./appeals";
import { blockUser, listBlocks, unblockUser } from "./blocks";
import { chatBadges, loadChatContext, loadSettings, markRead } from "./channels";
import { updateAutoSlow } from "./limits";
import { LINE_SELECT, lineDto, lineFromNotify, lineFromRow, notifyPayload, type LineRow } from "./lines";
import { dropGuildChat, mergeChat } from "./membership";
import { adminLines, decideReports, deleteLine, fileReport, flaggedNames, officerDelete, resetName, searchLines, setChannel } from "./moderation";
import { ChatHub } from "./poll";
import { chatRetention } from "./retention";
import { insertChatSanction } from "./sanctions";
import { CHANNEL_LOCK_CLASS, contextOf, insertLine, sendLine } from "./send";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));

const MIGRATION_040 = join(dirname(fileURLToPath(import.meta.url)), "../../../migrations/040_chat.sql");
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const G = "g:eu1";

beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table chat_messages, chat_cursors, user_blocks, chat_reports, chat_channel_settings,
    user_sanctions, sanction_appeals, admin_audit, account_links, season_passes, guilds, parties restart identity cascade`);
});

type U = { id: string; nick: string };
let seq = 0;
async function user(o: { level?: number; ageMs?: number; admin?: boolean; nick?: string } = {}): Promise<U> {
  const nick = o.nick ?? `p${Date.now().toString(36).slice(-4)}${seq++}`;
  const id = (await makeUser(db, nick)).toLowerCase();
  await db.execute(sql`update users set level = ${o.level ?? 10}, created_at = ${new Date(Date.now() - (o.ageMs ?? 30 * DAY))},
    role = ${o.admin ? "admin" : null} where id = ${id}::uuid`);
  return { id, nick };
}
async function guild(tag: string, ...members: Array<[U, "leader" | "officer" | "member"]>): Promise<string> {
  const r = await db.execute<{ id: string }>(sql`insert into guilds (name, tag) values (${`Guild ${tag}`}, ${tag}) returning id::text as id`);
  const gid = r.rows[0]!.id;
  for (const [u, role] of members) await db.execute(sql`insert into guild_members (user_id, guild_id, role) values (${u.id}::uuid, ${gid}::uuid, ${role})`);
  return gid;
}
const ctxOf = (u: U, now = Date.now()) => loadChatContext(db, { userId: u.id, nickname: u.nick, guest: false }, now);
async function send(u: U, channel: string, text: string, now = Date.now()) {
  return sendLine(db, await ctxOf(u, now), channel, text, await loadSettings(db, channel), now);
}
const rowsOf = async (channel: string) =>
  (await db.execute<{ id: string; body: string; state: string; user_id: string | null }>(sql`
    select id::text as id, body, state, user_id::text as user_id from chat_messages where channel = ${channel} order by chat_messages.id`)).rows;
const sanctionsOf = async (u: U) =>
  (await db.execute<{ kind: string; chat_scope: string | null; until: Date | null; reason: string; source: string }>(sql`
    select kind, chat_scope, until, reason, source from user_sanctions where user_id = ${u.id}::uuid order by id`)).rows;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rowsOfLine = async (id: number) => {
  const r = await db.execute<LineRow>(sql`${LINE_SELECT} where m.id = ${id}`);
  return r.rows[0] ? lineFromRow(r.rows[0]) : null;
};
async function until(cond: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(25);
  }
}

describe("send (HW §11.3–§11.4)", () => {
  test("limits live in the database: the gap, lines a minute (Retry-After), the repeat; admins have none", async () => {
    const a = await user();
    const T = Date.now();
    assert.ok((await send(a, G, "hello there", T)).ok);
    const slow = await send(a, G, "second", T + 1_000);
    assert.ok(!slow.ok && slow.error === "chat_slow" && slow.status === 429 && slow.retryAfterMs === CHAT.CHANNELS.global.gapMs - 1_000);
    const rep = await send(a, G, "HELLO THERE", T + CHAT.CHANNELS.global.gapMs);
    assert.ok(!rep.ok && rep.error === "chat_repeat", "the same text as a recent own line");
    let t = T;
    for (let i = 1; i < CHAT.CHANNELS.global.perMin; i++) {
      t += CHAT.CHANNELS.global.gapMs;
      const r = await send(a, G, `line number ${i}`, t);
      assert.ok(r.ok, JSON.stringify(r));
    }
    const over = await send(a, G, "one more", t + CHAT.CHANNELS.global.gapMs);
    assert.ok(!over.ok && over.error === "chat_slow", "perMin lines a minute");
    const admin = await user({ admin: true });
    assert.ok((await send(admin, G, "staff one", T)).ok);
    const s2 = await send(admin, G, "staff two", T + 1);
    assert.ok(s2.ok && s2.line.staff, "no limits for admins, the STAFF badge by role");
  });

  test("Global: new accounts locked (an old season pass no longer unlocks it); the guild needs no age; guests write nowhere", async () => {
    const fresh = await user({ ageMs: HOUR, level: 20 });
    const r = await send(fresh, G, "hi all");
    assert.ok(!r.ok && r.error === "chat_locked_new" && r.status === 403);
    await db.execute(sql`insert into season_passes (season_id, user_id) values (${currentSeason().id}, ${fresh.id}::uuid)`);
    const v = await send(fresh, G, "hi all");
    assert.ok(!v.ok && v.error === "chat_locked_new", "the pass gives nothing since the 21.10 pivot");
    const low = await user({ level: CHAT.GLOBAL_WRITE.MIN_LEVEL - 1 });
    const g = await guild("LOW", [low, "member"]);
    assert.ok(!(await send(low, G, "hi")).ok);
    assert.ok((await send(low, `guild:${g}`, "hi guild")).ok);
    const guest = await loadChatContext(db, { userId: "00000000-0000-4000-8000-000000000001", nickname: "Guest1", guest: true }, Date.now());
    const gr = await sendLine(db, guest, G, "hi", await loadSettings(db, G), Date.now());
    assert.ok(!gr.ok && gr.error === "guest");
    const feed = await send(fresh, "sys:eu1", "nope");
    assert.ok(!feed.ok && feed.error === "no_channel");
  });

  test("sanctions on every send: a Global-only mute, a ban everywhere, shadow seen by the author only, the auto hide", async () => {
    const [a, b] = [await user(), await user()];
    const gid = await guild("SAN", [a, "member"], [b, "member"]);
    const now = new Date();
    const muteId = await insertChatSanction(db, SYSTEM_ACTOR, { userId: a.id, kind: "chat_mute", reason: "test", until: new Date(now.getTime() + HOUR), chatScope: "g" }, now);
    const m = await send(a, G, "can I talk");
    assert.ok(!m.ok && m.error === "chat_muted" && m.sanctionId === muteId && m.until === now.getTime() + HOUR);
    assert.ok((await send(a, `guild:${gid}`, "guild still works")).ok);
    await insertChatSanction(db, SYSTEM_ACTOR, { userId: b.id, kind: "chat_shadow", reason: "test", until: null }, now);
    const sh = await send(b, G, "shadowed words");
    assert.ok(sh.ok);
    const raw = sh.ok ? sh.raw : null;
    assert.equal(raw?.state, "shadow");
    assert.ok(lineDto(raw!, { userId: b.id, admin: false, blocked: new Set() }), "the author sees it");
    assert.equal(lineDto(raw!, { userId: a.id, admin: false, blocked: new Set() }), null, "nobody else");
    const c = await user();
    await insertChatSanction(db, SYSTEM_ACTOR, { userId: c.id, kind: "chat_hide", reason: "reports", until: new Date(now.getTime() + CHAT.AUTO.HIDE_MS) }, now);
    const h = await send(c, G, "after the hide");
    assert.ok(h.ok && h.raw.state === "hidden" && h.line.text === "after the hide", "hidden pending review; its author reads it");
    await insertChatSanction(db, SYSTEM_ACTOR, { userId: c.id, kind: "chat_ban", reason: "test", until: null }, now);
    const ban = await send(c, `guild:${gid}`, "x");
    assert.ok(!ban.ok && ban.error === "no_channel" || (!ban.ok && ban.error === "chat_muted"));
  });

  test("hard words: a strike each, the third in a day mutes Global; the next mute escalates", async () => {
    const a = await user();
    const T = Date.now();
    for (let i = 0; i < CHAT.STRIKE.COUNT - 1; i++) {
      const r = await send(a, G, "you n1gger", T + i * 10_000);
      assert.ok(!r.ok && r.error === "chat_blocked");
    }
    const third = await send(a, G, "you n1gger", T + 30_000);
    assert.ok(!third.ok && third.error === "chat_muted" && third.until === T + 30_000 + CHAT.STRIKE.MUTES_MS[0]!);
    let s = await sanctionsOf(a);
    assert.equal(s.filter((x) => x.kind === "strike").length, CHAT.STRIKE.COUNT);
    assert.deepEqual(s.filter((x) => x.kind === "chat_mute").map((x) => [x.chat_scope, x.reason, x.source]), [["g", "strikes", "auto"]]);
    // After the mute: strikes before it do not count again; three new ones → the next step.
    const later = T + 30_000 + CHAT.STRIKE.MUTES_MS[0]! + 1_000;
    assert.ok(!(await send(a, G, "you n1gger", later)).ok);
    s = await sanctionsOf(a);
    assert.equal(s.filter((x) => x.kind === "chat_mute").length, 1, "one fresh strike is no mute");
    await send(a, G, "you n1gger", later + 10_000);
    const again = await send(a, G, "you n1gger", later + 20_000);
    assert.ok(!again.ok && again.error === "chat_muted" && again.until === later + 20_000 + CHAT.STRIKE.MUTES_MS[1]!);
  });

  test("a spam wave: the same long text from a third account is shadowed with an automatic spam report", async () => {
    const [a, b, c] = [await user(), await user(), await user()];
    const text = "join our crew for free loot every raid";
    const T = Date.now();
    assert.equal((await send(a, G, text, T)).ok && "ok", "ok");
    const rb = await send(b, G, text, T + 1);
    assert.ok(rb.ok && rb.raw.state === "ok");
    const rc = await send(c, G, text, T + 2);
    assert.ok(rc.ok && rc.raw.state === "shadow");
    const rep = await db.execute<{ reason: string; auto: boolean; author_id: string; context: unknown[] }>(sql`
      select reason, auto, author_id::text as author_id, context from chat_reports`);
    assert.equal(rep.rows.length, 1);
    assert.equal(rep.rows[0]!.reason, "spam");
    assert.equal(rep.rows[0]!.auto, true);
    assert.equal(rep.rows[0]!.author_id, c.id);
    assert.ok(rep.rows[0]!.context.length >= 3, "the context is copied");
    const short = await send(a, G, "gg", T + 10_000);
    assert.ok(short.ok);
  });

  test("the spam wave runs in Guild and Party too (filter step 9 is not Global-only)", async () => {
    const [a, b, c] = [await user(), await user(), await user()];
    const gid = await guild("WAV", [a, "leader"], [b, "member"], [c, "member"]);
    const pr = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${a.id}::uuid) returning id::text as id`);
    const pid = pr.rows[0]!.id;
    for (const u of [a, b, c]) await db.execute(sql`insert into party_members (user_id, party_id, joined_at) values (${u.id}::uuid, ${pid}::uuid, now())`);
    const text = "free loot at the north gate, come now";
    const T = Date.now();
    for (const ch of [`guild:${gid}`, `party:${pid}`]) {
      const ra = await send(a, ch, text, T);
      const rb = await send(b, ch, text, T + 1);
      const rc = await send(c, ch, text, T + 2);
      assert.ok(ra.ok && ra.raw.state === "ok" && rb.ok && rb.raw.state === "ok", ch);
      assert.ok(rc.ok && rc.raw.state === "shadow", `${ch}: the third account is shadowed`);
    }
    const rep = await db.execute<{ channel: string; reason: string; auto: boolean; author_id: string }>(sql`
      select channel, reason, auto, author_id::text as author_id from chat_reports order by chat_reports.id`);
    assert.deepEqual(rep.rows.map((r) => [r.channel.split(":")[0], r.reason, r.auto, r.author_id]), [
      ["guild", "spam", true, c.id],
      ["party", "spam", true, c.id],
    ]);
  });

  test("Global's auto slow mode steps up with traffic and wears off only after the hold", async () => {
    const T = Date.now();
    const [steps] = [CHAT.SLOW.STEPS];
    const a = await user();
    const n = steps[0]![0];
    await db.execute(sql`
      insert into chat_messages (channel, ckind, user_id, nickname, kind, body, created_at)
      select ${G}, 'g', ${a.id}::uuid, ${a.nick}, 'msg', 'l' || i, ${new Date(T - 1_000)} from generate_series(1, ${n}) i`);
    assert.equal(await db.transaction((tx) => updateAutoSlow(tx, G, T)), steps[0]![1]);
    assert.equal((await loadSettings(db, G)).autoSlowMs, steps[0]![1]);
    // A minute later the lines are out of the window: quiet starts, the mode holds.
    assert.equal(await db.transaction((tx) => updateAutoSlow(tx, G, T + MIN)), null);
    assert.equal((await loadSettings(db, G)).autoSlowMs, steps[0]![1]);
    assert.equal(await db.transaction((tx) => updateAutoSlow(tx, G, T + MIN + CHAT.SLOW.RELEASE_HOLD_MS)), 0);
    // While it is on, a send waits for the slow gap.
    await db.execute(sql`update chat_channel_settings set auto_slow_ms = ${steps[1]![1]} where channel = ${G}`);
    const b = await user();
    assert.ok((await send(b, G, "first", T)).ok);
    const r = await send(b, G, "second", T + CHAT.CHANNELS.global.gapMs + 1);
    assert.ok(!r.ok && r.error === "chat_slow");
  });
});

describe("LISTEN, two processes, the ring (HW §11.2)", () => {
  test("a line reaches waiting polls of both hubs; a new poll supersedes the other hub's", async () => {
    const hubA = new ChatHub(db);
    const hubB = new ChatHub(db);
    hubA.start(TEST_DATABASE_URL);
    hubB.start(TEST_DATABASE_URL);
    try {
      await until(() => hubA.listening && hubB.listening);
      const [x, y, z] = [await user(), await user(), await user()];
      const who = (u: U) => ({ userId: u.id, nickname: u.nick, guest: false });
      const first = await hubA.poll(who(x), new Map(), 0);
      const cursors = new Map(Object.entries(first.channels).map(([k, p]) => [k, p.cursor]));
      const firstY = await hubB.poll(who(y), new Map(), 0);
      const cursorsY = new Map(Object.entries(firstY.channels).map(([k, p]) => [k, p.cursor]));
      const waitA = hubA.poll(who(x), cursors, 10_000);
      const waitB = hubB.poll(who(y), cursorsY, 10_000);
      await sleep(100);
      const t0 = Date.now();
      assert.ok((await send(z, G, "hello both", t0)).ok);
      const [ra, rb] = await Promise.all([waitA, waitB]);
      const dt = Date.now() - t0;
      assert.deepEqual(ra.channels[G]?.lines.map((l) => l.text), ["hello both"]);
      assert.deepEqual(rb.channels[G]?.lines.map((l) => l.text), ["hello both"]);
      assert.ok(dt < 1_500, `delivered in ${dt} ms`);
      // Supersede across processes: x waits on A, then polls on B.
      const cur2 = new Map(Object.entries(ra.channels).map(([k, p]) => [k, p.cursor]));
      const oldPoll = hubA.poll(who(x), cur2, 10_000);
      await sleep(100);
      const newPoll = hubB.poll(who(x), cur2, 1_000);
      const r = await oldPoll;
      assert.equal(r.superseded, true);
      assert.equal((await newPoll).superseded, undefined);
    } finally {
      await hubA.stop();
      await hubB.stop();
    }
  });

  test("a cursor older than the ring reads the database; more than DB_LIMIT missed → the newest GAP_NEWEST and gap", async () => {
    const hub = new ChatHub(db);
    const a = await user();
    const T = Date.now();
    const firstLine = await db.transaction((tx) => insertLine(tx, { channel: G, userId: a.id, nickname: a.nick, tag: null, kind: "msg", body: "first" }, T));
    await db.execute(sql`
      insert into chat_messages (channel, ckind, user_id, nickname, kind, body, created_at)
      select ${G}, 'g', ${a.id}::uuid, ${a.nick}, 'msg', 'bulk ' || i, ${new Date(T)} from generate_series(1, ${CHAT.POLL.DB_LIMIT + 20}) i`);
    const got = await hub.linesAfter(G, firstLine.rev);
    assert.equal(got.gap, true);
    assert.equal(got.lines.length, CHAT.POLL.GAP_NEWEST);
    assert.equal(got.lines.at(-1)?.body, `bulk ${CHAT.POLL.DB_LIMIT + 20}`);
    const near = await hub.linesAfter(G, got.top - 3);
    assert.deepEqual([near.gap, near.lines.length], [false, 3]);
    await hub.stop();
  });

  test("a process holding maxWaiters waiting polls answers the next one retryInMs (CHAT.POLL.MAX_WAITERS)", async () => {
    const hub = new ChatHub(db, Date.now, { maxWaiters: 1 });
    assert.equal(new ChatHub(db).maxWaiters, CHAT.POLL.MAX_WAITERS);
    const [x, y] = [await user(), await user()];
    const who = (u: U) => ({ userId: u.id, nickname: u.nick, guest: false });
    const cur = async (u: U) => new Map(Object.entries((await hub.poll(who(u), new Map(), 0)).channels).map(([k, p]) => [k, p.cursor]));
    const [cx, cy] = [await cur(x), await cur(y)];
    const waiting = hub.poll(who(x), cx, 5_000);
    await until(() => hub.waiting === 1);
    const full = await hub.poll(who(y), cy, 5_000);
    assert.equal(full.retryInMs, CHAT.POLL.RETRY_IN_MS);
    assert.deepEqual(full.channels, {});
    // x's own new poll replaces its waiting one instead of being refused.
    const again = hub.poll(who(x), cx, 50);
    assert.equal((await waiting).superseded, true);
    assert.equal((await again).retryInMs, undefined);
    await hub.stop();
  });

  test("LISTEN breaks: rings go stale, polls read the database; back up, the rings catch up what they missed", async () => {
    const hub = new ChatHub(db);
    hub.start(TEST_DATABASE_URL);
    try {
      await until(() => hub.listening);
      const a = await user();
      const me = { userId: a.id, nickname: a.nick, guest: false };
      assert.ok((await send(a, G, "before the drop")).ok);
      const first = await hub.poll(me, new Map(), 0);
      const cursor = first.channels[G]!.cursor;
      await until(() => (hub.rings.peek(G)?.after(cursor - 1)?.length ?? 0) === 1);
      await hub.dropListen();
      assert.equal(hub.listening, false);
      const b = await user();
      const sent = [];
      for (let i = 0; i < 3; i++) {
        const r = await send(b, G, `while down ${i}`, Date.now() + i * CHAT.CHANNELS.global.gapMs);
        assert.ok(r.ok);
        sent.push(r.ok ? r.raw.rev : 0);
      }
      // Stale: answered from the database at once.
      const during = await hub.poll(me, new Map([[G, cursor]]), 5_000);
      assert.deepEqual(during.channels[G]?.lines.map((l) => l.text), ["while down 0", "while down 1", "while down 2"]);
      // The bus reconnects (backoff from CHAT.POLL.LISTEN_BACKOFF_MS) and the ring catches up without NOTIFY.
      await until(() => hub.listening, CHAT.POLL.LISTEN_BACKOFF_MS[0] + 8_000);
      const ring = hub.rings.peek(G)!;
      assert.deepEqual(ring.after(cursor)?.map((l) => l.body), ["while down 0", "while down 1", "while down 2"]);
    } finally {
      await hub.stop();
    }
  });
});

describe("reports and the auto action (HW §11.5)", () => {
  async function scene() {
    const author = await user();
    const T = Date.now();
    const l1 = await send(author, G, "first rude line", T - 60_000);
    const l2 = await send(author, G, "second rude line", T - 50_000);
    assert.ok(l1.ok && l2.ok);
    return { author, ids: [l1.ok ? l1.line.id : 0, l2.ok ? l2.line.id : 0], T };
  }
  const report = async (u: U, id: number, reason = "Abuse", now = Date.now()) => fileReport(db, await ctxOf(u, now), id, reason, now);

  test("filing: one per line, not your own or a system line, PER_HOUR an hour, the context copied", async () => {
    const { author, ids } = await scene();
    const r = await user();
    assert.deepEqual(await report(author, ids[0]!), { ok: false, error: "self" });
    assert.ok((await report(r, ids[0]!)).ok);
    assert.deepEqual(await report(r, ids[0]!), { ok: false, error: "already_reported" });
    assert.deepEqual(await report(r, ids[1]!, "Insult"), { ok: false, error: "bad_reason" });
    const sys = await db.transaction((tx) => insertLine(tx, { channel: G, userId: null, nickname: "", tag: null, kind: "system", body: "server note" }, Date.now()));
    assert.deepEqual(await report(r, sys.id), { ok: false, error: "system" });
    const ctx = await db.execute<{ context: Array<{ text: string }> }>(sql`select context from chat_reports limit 1`);
    assert.ok(ctx.rows[0]!.context.some((c) => c.text === "second rude line"));
    // The hourly cap.
    const many = await user();
    for (let i = 0; i < CHAT.REPORT.PER_HOUR; i++) {
      const l = await db.transaction((tx) => insertLine(tx, { channel: G, userId: author.id, nickname: author.nick, tag: null, kind: "msg", body: `spam ${i}` }, Date.now()));
      assert.ok((await report(many, l.id, "Spam")).ok);
    }
    assert.deepEqual(await report(many, ids[1]!), { ok: false, error: "report_limit" });
  });

  test("three groups hide the author's lines; all guildless reporters are one group; a cluster is one reporter", async () => {
    const { author, ids } = await scene();
    const [n1, n2, g1, g2] = [await user(), await user(), await user(), await user()];
    await guild("GRA", [g1, "member"]);
    await guild("GRB", [g2, "member"]);
    // g2 is a direct alt of n1: it counts as n1 (one reporter), so two groups only.
    const [lo, hi] = [n1.id, g2.id].sort();
    await db.execute(sql`insert into account_links (user_lo, user_hi, weight, linked) values (${lo}::uuid, ${hi}::uuid, 3, true)`);
    assert.equal((await report(n1, ids[0]!)).ok && "ok", "ok");
    const r2 = await report(n2, ids[0]!);
    assert.ok(r2.ok && r2.auto === "none", "two guildless reporters are one group");
    const r3 = await report(g1, ids[1]!);
    assert.ok(r3.ok && r3.auto === "none", "two groups");
    const r4 = await report(g2, ids[1]!);
    assert.ok(r4.ok && r4.auto === "none", "the alt of a counted reporter does not add its guild");
    await db.execute(sql`delete from account_links`);
    const g3 = await user();
    await guild("GRC", [g3, "member"]);
    const r5 = await report(g3, ids[0]!);
    assert.ok(r5.ok && r5.auto === "hide", "a third group: hide");
    assert.deepEqual((await rowsOf(G)).filter((x) => x.user_id === author.id).map((x) => x.state), ["hidden", "hidden"]);
    const s = await sanctionsOf(author);
    assert.deepEqual(s.map((x) => [x.kind, x.source, x.reason]), [["chat_hide", "auto", "reports"]], "hide, not mute");
    const prio = await db.execute<{ p: number }>(sql`select min(priority)::int as p from chat_reports where author_id = ${author.id}::uuid`);
    assert.equal(prio.rows[0]!.p, 1, "the group goes to the top of the queue");
    // Once a day: more reports from new groups change nothing.
    const g4 = await user();
    await guild("GRD", [g4, "member"]);
    const r6 = await report(g4, ids[0]!);
    assert.ok(r6.ok && r6.auto === "none");
    // Young or low-level reporters never count.
    const young = await user({ ageMs: HOUR });
    const yr = await report(young, ids[1]!);
    assert.ok(yr.ok);
    const counts = await db.execute<{ counts: boolean }>(sql`select counts from chat_reports where reporter_id = ${young.id}::uuid`);
    assert.equal(counts.rows[0]!.counts, false);
  });

  test("a Global mute only when ≥ TRUSTED_NEEDED reporters are trusted; rejections unhide and make report abusers", async () => {
    const { author, ids } = await scene();
    const [t1, t2, t3] = [await user(), await user(), await user()];
    await guild("TRA", [t2, "member"]);
    await guild("TRB", [t3, "member"]);
    for (const t of [t1, t2]) {
      for (let i = 0; i < CHAT.AUTO.TRUSTED_CONFIRMED; i++) {
        await db.execute(sql`insert into chat_reports (message_id, channel, reporter_id, body, reason, status, decided_at)
          values (${900_000 + i}, ${G}, ${t.id}::uuid, 'old', 'spam', 'confirmed', ${new Date()})`);
      }
    }
    await report(t1, ids[0]!);
    await report(t2, ids[0]!);
    const r = await report(t3, ids[1]!);
    assert.ok(r.ok && r.auto === "hide_mute");
    const s = await sanctionsOf(author);
    assert.deepEqual(s.map((x) => [x.kind, x.chat_scope]).sort(), [["chat_hide", null], ["chat_mute", "g"]]);
    // The admin rejects every report: the lines come back.
    const admin = await user({ admin: true });
    const repIds = (await db.execute<{ id: string }>(sql`select id::text as id from chat_reports where author_id = ${author.id}::uuid`)).rows.map((x) => Number(x.id));
    const d = await decideReports(db, { id: admin.id, nickname: admin.nick }, repIds, "rejected");
    assert.ok(d.ok);
    assert.deepEqual((await rowsOf(G)).filter((x) => x.user_id === author.id).map((x) => x.state), ["ok", "ok"]);
    // A reporter with ABUSER.REJECTED rejected reports in a week is ignored from now on.
    const abuser = await user();
    const mine: number[] = [];
    for (let i = 0; i < CHAT.ABUSER.REJECTED; i++) {
      const l = await db.transaction((tx) => insertLine(tx, { channel: G, userId: author.id, nickname: author.nick, tag: null, kind: "msg", body: `fine ${i}` }, Date.now()));
      const rr = await report(abuser, l.id, "Spam");
      assert.ok(rr.ok);
      mine.push(rr.ok ? rr.reportId : 0);
    }
    const dd = await decideReports(db, { id: admin.id, nickname: admin.nick }, mine, "rejected");
    assert.ok(dd.ok && dd.ignored.includes(abuser.id));
    assert.ok((await ctxOf(abuser)).restrictions.reportsIgnored);
    const audit = await db.execute<{ n: number }>(sql`select count(*)::int as n from admin_audit where action = 'chat_reports_decide'`);
    assert.equal(audit.rows[0]!.n, 2);
  });
});

describe("appeals, blocks, deletes (HW §11.5)", () => {
  test("an appeal per chat sanction; the decision is a system line only its author sees; granted lifts it", async () => {
    const [a, b] = [await user(), await user()];
    const admin = await user({ admin: true });
    const id = (await insertChatSanction(db, SYSTEM_ACTOR, { userId: a.id, kind: "chat_mute", reason: "reports", until: new Date(Date.now() + HOUR), chatScope: "g" }, new Date()))!;
    assert.deepEqual(await appealChat(db, b.id, id, "not me", Date.now()), { ok: false, error: "not_yours" });
    const ap = await appealChat(db, a.id, id, "I was quoting someone", Date.now());
    assert.ok(ap.ok);
    assert.deepEqual(await appealChat(db, a.id, id, "again", Date.now()), { ok: false, error: "already_appealed" });
    const season = (await insertChatSanction(db, SYSTEM_ACTOR, { userId: a.id, kind: "no_points", reason: "x", until: null }, new Date()))!;
    assert.deepEqual(await appealChat(db, a.id, season, "pls", Date.now()), { ok: false, error: "not_chat" });
    assert.ok((await decideChatAppeal(db, { id: admin.id, nickname: admin.nick }, ap.ok ? ap.appeal.id : 0, "granted", null)).ok);
    assert.equal((await ctxOf(a)).restrictions.mutes.length, 0, "lifted");
    const lines = await db.execute<{ id: string; body: string; to_user: string; kind: string }>(sql`
      select id::text as id, body, to_user::text as to_user, kind from chat_messages where channel = ${G}`);
    assert.deepEqual(lines.rows.map((x) => [x.body, x.to_user, x.kind]), [[CHAT.APPEAL_DECIDED.granted, a.id, "system"]]);
    const hub = new ChatHub(db);
    const seenByB = await hub.poll({ userId: b.id, nickname: b.nick, guest: false }, new Map(), 0);
    assert.equal(seenByB.channels[G]?.lines.length, 0, "nobody else sees it");
    const seenByA = await hub.poll({ userId: a.id, nickname: a.nick, guest: false }, new Map(), 0);
    assert.equal(seenByA.channels[G]?.lines[0]?.text, CHAT.APPEAL_DECIDED.granted);
    await hub.stop();
  });

  test("a block cuts their lines and refuses party invites and friend requests both ways", async () => {
    const [a, b] = [await user(), await user()];
    assert.ok((await send(b, G, "hello from b")).ok);
    assert.ok((await blockUser(db, a.id, b.nick, Date.now())).ok);
    assert.deepEqual(await blockUser(db, a.id, a.nick, Date.now()), { ok: false, error: "self" });
    assert.deepEqual((await listBlocks(db, a.id)).map((x) => x.nickname), [b.nick]);
    const hub = new ChatHub(db);
    const seen = await hub.poll({ userId: a.id, nickname: a.nick, guest: false }, new Map(), 0);
    assert.equal(seen.channels[G]?.lines.length, 0);
    assert.deepEqual(await friendAction(db, a.id, "request", b.nick, Date.now()), { ok: false, code: "blocked" });
    assert.deepEqual(await friendAction(db, b.id, "request", a.nick, Date.now()), { ok: false, code: "blocked" });
    assert.deepEqual(await partyAction(db, b.id, "invite", { nickname: a.nick }, Date.now()), { ok: false, code: "blocked" });
    assert.ok((await unblockUser(db, a.id, b.nick)).ok);
    hub.dropContext(a.id);
    const again = await hub.poll({ userId: a.id, nickname: a.nick, guest: false }, new Map(), 0);
    assert.equal(again.channels[G]?.lines.length, 1);
    await hub.stop();
  });

  test("an officer deletes a guild line: members see who removed it, admins keep the text; retention drops it later", async () => {
    const [lead, mem, other] = [await user(), await user(), await user()];
    const gid = await guild("DEL", [lead, "leader"], [mem, "member"], [other, "member"]);
    const ch = `guild:${gid}`;
    const l = await send(mem, ch, "oops");
    assert.ok(l.ok);
    const id = l.ok ? l.line.id : 0;
    assert.deepEqual(await officerDelete(db, await ctxOf(other), id, Date.now()), { ok: false, error: "not_officer" });
    assert.ok((await officerDelete(db, await ctxOf(lead), id, Date.now())).ok);
    const hub = new ChatHub(db);
    const seen = await hub.poll({ userId: other.id, nickname: other.nick, guest: false }, new Map(), 0);
    const dto = seen.channels[ch]!.lines.find((x) => x.id === id)!;
    assert.deepEqual([dto.state, dto.text, dto.by], ["deleted", `Removed by officer ${lead.nick}`, lead.nick]);
    assert.equal((await rowsOf(ch)).find((x) => Number(x.id) === id)?.body, "oops");
    const audit = await db.execute<{ action: string }>(sql`select action from admin_audit`);
    assert.deepEqual(audit.rows.map((x) => x.action), ["chat_officer_delete"]);
    await chatRetention(db, Date.now() + CHAT.CHANNELS.guild.deletedKeepMs + DAY);
    assert.equal((await rowsOf(ch)).some((x) => Number(x.id) === id), false);
    await hub.stop();
  });

  test("a disbanded guild: its lines, cursors and settings go, a deleted line stays for the admins until deletedKeepMs", async () => {
    const [lead, mem, admin] = [await user(), await user(), await user({ admin: true })];
    const gid = await guild("DIS", [lead, "leader"], [mem, "member"]);
    const ch = `guild:${gid}`;
    const t0 = Date.now() - 10 * MIN;
    const bad = await send(mem, ch, "something the officer removed", t0);
    const own = await send(mem, ch, "something I took back", t0 + 5_000);
    assert.ok(bad.ok && own.ok && (await send(mem, ch, "an ordinary line", t0 + 10_000)).ok);
    assert.ok((await officerDelete(db, await ctxOf(lead), bad.ok ? bad.line.id : 0, Date.now())).ok);
    assert.ok((await deleteLine(db, await ctxOf(mem), own.ok ? own.line.id : 0, Date.now())).ok);
    await markRead(db, mem.id, ch, own.ok ? own.line.id : 0, Date.now());
    await setChannel(db, { id: admin.id, nickname: admin.nick }, ch, { slowMs: 5_000 }, Date.now());
    await db.transaction((tx) => dropGuildChat(tx, gid));
    assert.deepEqual((await rowsOf(ch)).map((x) => [x.body, x.state]), [
      ["something the officer removed", "deleted"],
      ["something I took back", "deleted"],
    ]);
    const left = await db.execute(sql`select 1 from chat_cursors where channel = ${ch} union all select 1 from chat_channel_settings where channel = ${ch}`);
    assert.equal(left.rows.length, 0, "cursors and settings go");
    const found = await searchLines(db, { id: admin.id, nickname: admin.nick }, mem.nick);
    assert.ok(found?.lines.some((x) => x.text === "something the officer removed" && x.state === "deleted"), "the admins still read it");
    await chatRetention(db, Date.now() + CHAT.CHANNELS.guild.deletedKeepMs - HOUR);
    assert.equal((await rowsOf(ch)).length, 2, "kept until deletedKeepMs");
    await chatRetention(db, Date.now() + CHAT.CHANNELS.guild.deletedKeepMs + HOUR);
    assert.equal((await rowsOf(ch)).length, 0, "then retention drops them");
  });

  test("admin search of a player's lines is journaled every time", async () => {
    const [a, admin] = [await user(), await user({ admin: true })];
    assert.ok((await send(a, G, "searchable")).ok);
    const r = await searchLines(db, { id: admin.id, nickname: admin.nick }, a.nick);
    assert.deepEqual(r?.lines.map((x) => x.text), ["searchable"]);
    await searchLines(db, { id: admin.id, nickname: admin.nick }, a.id);
    const audit = await db.execute<{ n: number }>(sql`select count(*)::int as n from admin_audit where action = 'chat_search'`);
    assert.equal(audit.rows[0]!.n, 2);
  });
});

describe("deletes, admin lines, channels, names (HW §11.5–§11.6)", () => {
  const adminOf = (u: U) => ({ id: u.id, nickname: u.nick });
  const auditActions = async () => (await db.execute<{ action: string }>(sql`select action from admin_audit order by admin_audit.id`)).rows.map((r) => r.action);

  test("an author deletes their own line in any channel (gone for everyone, no officer label); not others' outside the guild", async () => {
    const [a, b] = [await user(), await user()];
    const gid = await guild("OWN", [a, "member"], [b, "member"]);
    const g1 = await send(a, G, "my global line");
    const g2 = await send(b, G, "b's global line");
    const m1 = await send(a, `guild:${gid}`, "my guild line");
    assert.ok(g1.ok && g2.ok && m1.ok);
    assert.deepEqual(await deleteLine(db, await ctxOf(a), g1.line.id, Date.now()), { ok: true });
    assert.deepEqual(await deleteLine(db, await ctxOf(a), m1.line.id, Date.now()), { ok: true });
    const rows = await db.execute<{ id: string; state: string; deleted_by: string | null }>(sql`
      select id::text as id, state, deleted_by::text as deleted_by from chat_messages where id in (${g1.line.id}, ${m1.line.id})`);
    assert.deepEqual(rows.rows.map((r) => [r.state, r.deleted_by]), [["deleted", null], ["deleted", null]]);
    assert.equal((await auditActions()).length, 0, "an author's own delete is no officer action");
    const hub = new ChatHub(db);
    const seen = await hub.poll({ userId: b.id, nickname: b.nick, guest: false }, new Map(), 0);
    const dto = seen.channels[`guild:${gid}`]!.lines.find((l) => l.id === m1.line.id);
    assert.equal(dto?.state, "deleted");
    assert.equal(dto?.by, undefined, "no officer label: the client drops it");
    await hub.stop();
    assert.deepEqual(await deleteLine(db, await ctxOf(a), g2.line.id, Date.now()), { ok: false, error: "not_officer" });
    assert.deepEqual(await deleteLine(db, await ctxOf(a), g1.line.id, Date.now()), { ok: false, error: "no_message" }, "already deleted");
    const guest = await loadChatContext(db, { userId: "00000000-0000-4000-8000-000000000002", nickname: "Guest2", guest: true }, Date.now());
    assert.deepEqual(await deleteLine(db, guest, g2.line.id, Date.now()), { ok: false, error: "no_message" });
  });

  test("the admin hides, unhides and deletes lines; each change is journaled with the texts", async () => {
    const [a, b, admin] = [await user(), await user(), await user({ admin: true })];
    const l = await send(a, G, "borderline");
    assert.ok(l.ok);
    const id = l.line.id;
    assert.equal(await adminLines(db, adminOf(admin), [id], "hide", "check"), 1);
    const viewB = lineDto((await rowsOfLine(id))!, { userId: b.id, admin: false, blocked: new Set() });
    assert.deepEqual([viewB?.state, viewB?.text], ["hidden", CHAT.HIDDEN_LABEL]);
    const viewA = lineDto((await rowsOfLine(id))!, { userId: a.id, admin: false, blocked: new Set() });
    assert.equal(viewA?.text, "borderline", "the author still sees it");
    assert.equal(await adminLines(db, adminOf(admin), [id], "hide", null), 0, "already hidden: nothing changes, no row");
    assert.equal(await adminLines(db, adminOf(admin), [id], "unhide", null), 1);
    assert.equal((await rowsOfLine(id))!.state, "ok");
    assert.equal(await adminLines(db, adminOf(admin), [id, 999_999], "delete", "rule 3"), 1);
    const row = await db.execute<{ state: string; deleted_by: string }>(sql`select state, deleted_by::text as deleted_by from chat_messages where id = ${id}`);
    assert.deepEqual(row.rows[0], { state: "deleted", deleted_by: admin.id });
    assert.deepEqual(await auditActions(), ["chat_line_hide", "chat_line_unhide", "chat_line_delete"]);
    const audit = await db.execute<{ old_value: Array<{ body: string }>; note: string | null }>(sql`
      select old_value, note from admin_audit where action = 'chat_line_delete'`);
    assert.deepEqual([audit.rows[0]!.old_value[0]!.body, audit.rows[0]!.note], ["borderline", "rule 3"]);
  });

  test("the admin locks a channel (chat_locked) and sets a manual slow mode (clamped to MANUAL_MAX_MS); journaled", async () => {
    const [a, admin] = [await user(), await user({ admin: true })];
    const gid = await guild("SLO", [a, "member"]);
    const T = Date.now();
    assert.deepEqual(await setChannel(db, adminOf(admin), G, { locked: true }, T), { slowMs: 0, locked: true });
    const locked = await send(a, G, "anyone here", T);
    assert.ok(!locked.ok && locked.error === "chat_locked" && locked.status === 403);
    const hub = new ChatHub(db);
    const info = (await hub.poll({ userId: a.id, nickname: a.nick, guest: false }, new Map(), 0)).info!.channels.find((c) => c.key === G)!;
    assert.deepEqual(info.write, { ok: false, why: "locked" });
    await hub.stop();
    const slow = 30_000;
    assert.deepEqual(await setChannel(db, adminOf(admin), G, { locked: false, slowMs: slow }, T), { slowMs: slow, locked: false });
    assert.ok((await send(a, G, "first after unlock", T)).ok);
    const r = await send(a, G, "second", T + CHAT.CHANNELS.global.gapMs);
    assert.ok(!r.ok && r.error === "chat_slow" && r.retryAfterMs === slow - CHAT.CHANNELS.global.gapMs, JSON.stringify(r));
    assert.ok((await send(a, G, "third", T + slow)).ok);
    // Guild channels take a manual slow mode too; the value is clamped.
    const set = await setChannel(db, adminOf(admin), `guild:${gid}`, { slowMs: CHAT.SLOW.MANUAL_MAX_MS * 3 }, T);
    assert.equal(set.slowMs, CHAT.SLOW.MANUAL_MAX_MS);
    assert.ok((await send(a, `guild:${gid}`, "guild one", T)).ok);
    const g2 = await send(a, `guild:${gid}`, "guild two", T + CHAT.CHANNELS.guild.gapMs);
    assert.ok(!g2.ok && g2.error === "chat_slow");
    assert.deepEqual(await auditActions(), ["chat_channel", "chat_channel", "chat_channel"]);
  });

  test("Names: flaggedNames lists nicknames the filter refuses; resetName gives a free raider_ name, a sanction, a journal row and ends the sessions", async () => {
    const admin = await user({ admin: true });
    const bad = await user({ nick: `AdminBob${seq++}` });
    const fine = await user({ nick: `Modest${seq++}` });
    const flagged = (await flaggedNames(db)).map((x) => x.userId);
    assert.ok(flagged.includes(bad.id) && !flagged.includes(fine.id), JSON.stringify(flagged));
    const epoch = async (u: U) => Number((await db.execute<{ e: number }>(sql`select session_epoch as e from users where id = ${u.id}::uuid`)).rows[0]!.e);
    const before = await epoch(bad);
    const r = await resetName(db, adminOf(admin), bad.id);
    assert.ok(r.ok && /^raider_[0-9a-f]{6}$/.test(r.nickname), JSON.stringify(r));
    const now = await db.execute<{ nickname: string }>(sql`select nickname from users where id = ${bad.id}::uuid`);
    assert.equal(now.rows[0]!.nickname, r.ok ? r.nickname : "");
    assert.equal(await epoch(bad), before + 1, "every session of the account ends");
    assert.deepEqual((await sanctionsOf(bad)).map((x) => [x.kind, x.reason]), [["name_reset", `name: ${bad.nick}`]]);
    assert.deepEqual(await auditActions(), ["sanction_issue", "name_reset"]);
    assert.equal((await flaggedNames(db)).some((x) => x.userId === bad.id), false);
    assert.deepEqual(await resetName(db, adminOf(admin), "00000000-0000-4000-8000-0000000000aa"), { ok: false, error: "not_found" });
  });

  test("ids and revisions past a digit boundary keep numeric order: search, a report's context, the feed queue, feedSince", async () => {
    const [a, admin] = [await user(), await user({ admin: true })];
    // Lines 85..120 in Global: a text sort would put "100" before "99".
    await db.execute(sql`select setval('chat_messages_id_seq', 84)`);
    await db.execute(sql`
      insert into chat_messages (channel, ckind, user_id, nickname, kind, body, created_at)
      select ${G}, 'g', ${a.id}::uuid, ${a.nick}, 'msg', 'n' || i, now() from generate_series(85, 120) i`);
    const found = await searchLines(db, adminOf(admin), a.nick);
    assert.deepEqual(found!.lines.slice(0, 3).map((l) => l.id), [120, 119, 118]);
    const ctx = await contextOf(db, G, 105);
    const n = CHAT.REPORT.CONTEXT_LINES;
    assert.deepEqual(ctx.map((c) => c.id), Array.from({ length: 2 * n + 1 }, (_, i) => 105 - n + i));
    // The feed: queued lines publish oldest first; feedSince pages in revision order across a power of ten.
    await db.execute(sql`truncate table chat_messages restart identity`);
    const top = Number((await db.execute<{ v: string }>(sql`select last_value::text as v from chat_rev_seq`)).rows[0]!.v);
    const p10 = 10 ** String(top + 10).length;
    await db.execute(sql`select setval('chat_messages_id_seq', 200)`);
    const T = Date.now();
    await db.execute(sql`
      insert into chat_messages (id, channel, ckind, user_id, nickname, kind, body, meta, state, created_at)
      select i, 'sys:eu1', 'sys', null, '', 'feed', 'q' || i, jsonb_build_object('feed', 'base_level', 'base', 'q' || i, 'count', 1), 'queued', ${new Date(T)}
      from generate_series(98, 101) i`);
    // Published lines take revisions p10 - 2 … p10 + 1.
    await db.execute(sql`select setval('chat_rev_seq', ${p10 - 3})`);
    for (let i = 0; i < 4; i++) assert.equal(await flushFeed(db, "sys:eu1", T + i * CHAT.FEED_GAP_MS), 1);
    const page = await feedSince(db, "eu1", p10 - 3, T + 4 * CHAT.FEED_GAP_MS);
    assert.deepEqual(page.lines.map((l) => l.text), ["q98", "q99", "q100", "q101"], "the oldest waiting line goes first");
    assert.ok(page.lines.every((l, i) => i === 0 || l.rev > page.lines[i - 1]!.rev), "feedSince pages in revision order");
    assert.ok(page.lines.some((l) => l.rev >= p10) && page.lines.some((l) => l.rev < p10), "the revisions crossed the power of ten");
    assert.equal(page.cursor, page.lines.at(-1)!.rev);
  });
});

describe("the world feed (HW §11.1)", () => {
  test("≤ 1 line per FEED_GAP_MS per server, same events merge, Global ≤ 1 per GLOBAL_SYS_GAP_MS, the queue and its TTL", async () => {
    const T = Date.now();
    const boss = { kind: "boss_killed" as const, world: "eu1", fields: { nick: "Rook", boss: "Warden", tile: "Ridgeback", tier: "T2" }, tag: "ABC" };
    const p1 = await postFeed(db, boss, T);
    assert.deepEqual(p1.channels, ["sys:eu1", "g:eu1"]);
    assert.equal(p1.published, 2);
    const feed = async (ch: string) => (await rowsOf(ch)).map((x) => [x.body, x.state]);
    assert.deepEqual(await feed("sys:eu1"), [["[ABC] Rook killed the Warden on Ridgeback (T2)", "ok"]]);
    // The same event inside the gap merges into the line.
    const p2 = await postFeed(db, boss, T + 1_000);
    assert.deepEqual(p2.outcome, { "sys:eu1": "merged", "g:eu1": "merged" });
    assert.deepEqual(await feed("sys:eu1"), [["[ABC] Rook killed the Warden on Ridgeback (T2) ×2", "ok"]]);
    // Another event waits for the gap.
    const p3 = await postFeed(db, { kind: "base_level", world: "eu1", fields: { level: 3 }, tag: "XYZ" }, T + 2_000);
    assert.equal(p3.published, 0);
    assert.deepEqual((await feed("sys:eu1")).at(-1), ["[XYZ] base reached level 3", "queued"]);
    assert.equal(await flushFeed(db, "sys:eu1", T + CHAT.FEED_GAP_MS - 1), 0);
    assert.equal(await flushFeed(db, "sys:eu1", T + CHAT.FEED_GAP_MS), 1);
    assert.deepEqual((await feed("sys:eu1")).at(-1), ["[XYZ] base reached level 3", "ok"]);
    assert.equal(await flushFeed(db, G, T + CHAT.FEED_GAP_MS), 0, "Global keeps its longer gap");
    assert.equal(await flushFeed(db, G, T + CHAT.GLOBAL_SYS_GAP_MS), 1);
    // A line waiting longer than its TTL is dropped (late news is no news).
    await postFeed(db, { kind: "event_announced", world: "eu1", fields: { event: "Oil pump", tile: "Red Mesa", tier: "T3", time: "5:00" } }, T + CHAT.FEED_GAP_MS + 1);
    assert.equal(await flushFeed(db, "sys:eu1", T + CHAT.FEED_GAP_MS + 1 + CHAT.FEED_QUEUE.TTL_MS + 1), 0);
    assert.equal((await feed("sys:eu1")).some(([b]) => b!.startsWith("Oil pump")), false);
    // server_opened goes to every server's feed and Global.
    const so = await postFeed(db, { kind: "server_opened", world: "eu2", fields: { server: "EU-2" }, worlds: ["eu1", "eu2"] }, T + HOUR);
    assert.deepEqual(so.channels.sort(), ["g:eu1", "g:eu2", "sys:eu1", "sys:eu2"]);
  });

  test("Hide my name in the world feed; feedSince gives hosts the new lines above their cursor", async () => {
    const a = await user();
    await db.execute(sql`update users set feed_hide_name = true where id = ${a.id}::uuid`);
    const start = await feedSince(db, "eu1", -1, Date.now());
    assert.deepEqual(start.lines, [], "a starting host gets no backlog");
    await postFeed(db, { kind: "legendary_extracted", world: "eu1", fields: { nick: a.nick, item: "rifle" }, userId: a.id }, Date.now());
    const next = await feedSince(db, "eu1", start.cursor, Date.now());
    assert.deepEqual(next.lines.map((l) => [l.kind, l.text]), [["legendary_extracted", `${CHAT.HIDE_NAME_AS} extracted a legendary rifle`]]);
    assert.equal((await feedSince(db, "eu1", next.cursor, Date.now())).lines.length, 0);
  });

  test("feedSince: a merged revision's time is the merge, so a merge late in the gap still reaches the raid ticker (WP-14 client review)", async () => {
    // W merges into a line up to FEED_GAP_MS after its publication; the hosts poll every few seconds and relay only news
    // younger than CHAT.TICKER.DROP_OLDER_MS by `at` (game-server world/feed-relay.ts). With the first event's time the
    // revision of a late merge would already be stale by the next poll — the «×2» lost.
    const world = "mg1";
    const T = Date.now();
    const boss = { kind: "boss_killed" as const, world, fields: { nick: "Rook", boss: "Warden", tile: "Ridgeback", tier: "T2" }, tag: "ABC" };
    const start = await feedSince(db, world, -1, T);
    await postFeed(db, boss, T);
    const first = await feedSince(db, world, start.cursor, T + 1);
    assert.equal(first.lines.length, 1);
    assert.equal(first.lines[0]!.at, T, "a new line: its publication");
    const mergeAt = T + CHAT.FEED_GAP_MS - 500;
    assert.deepEqual((await postFeed(db, boss, mergeAt)).outcome[`sys:${world}`], "merged");
    const poll = mergeAt + 2_000;
    const next = await feedSince(db, world, first.cursor, poll);
    assert.deepEqual(next.lines.map((l) => [l.id, l.text, l.at]), [[first.lines[0]!.id, `${first.lines[0]!.text} ×2`, mergeAt]]);
    assert.ok(poll - next.lines[0]!.at <= CHAT.TICKER.DROP_OLDER_MS, "fresh for the host's relay");
    assert.ok(poll - T > CHAT.TICKER.DROP_OLDER_MS, "the first event's time would have been stale");
    // A waiting twin merged before its publication: the line's time is its publication (the later of the two).
    await postFeed(db, { kind: "base_level", world, fields: { level: 3 }, tag: "XYZ" }, mergeAt + 1);
    await postFeed(db, { kind: "base_level", world, fields: { level: 3 }, tag: "XYZ" }, mergeAt + 2);
    const pub = T + 3 * CHAT.FEED_GAP_MS;
    assert.equal(await flushFeed(db, `sys:${world}`, pub), 1);
    const last = await feedSince(db, world, next.cursor, pub + 1);
    assert.deepEqual(last.lines.map((l) => [l.text, l.at]), [["[XYZ] base reached level 3 ×2", pub]]);
  });

  test("a producer: the guild base upgrade (WP-12) posts base_level to the feed and Global; a failed one posts nothing", async () => {
    const [lead, mem] = [await user(), await user()];
    const gid = await guild("LVL", [lead, "leader"], [mem, "member"]);
    const long = new Date(Date.now() - 400 * DAY).toISOString();
    await db.execute(sql`insert into economy_params (key, value) values ('released_resources', ${JSON.stringify({ oil: long, water: long })}::jsonb)
      on conflict (key) do update set value = excluded.value`);
    try {
      await db.execute(sql`insert into guild_base_store (guild_id, resource, bp) values (${gid}::uuid, 'oil', 1000), (${gid}::uuid, 'water', 5000)`);
      assert.deepEqual(await upgradeBase(db, mem.id, 2, Date.now()), { ok: false, code: "not_officer" });
      assert.deepEqual(await rowsOf("sys:eu1"), [], "no line for a refused upgrade");
      const r = await upgradeBase(db, lead.id, 2, Date.now());
      assert.ok(r.ok, JSON.stringify(r));
      for (const ch of ["sys:eu1", G]) assert.deepEqual((await rowsOf(ch)).map((x) => [x.body, x.state]), [["[LVL] base reached level 2", "ok"]], ch);
      const meta = await db.execute<{ kind: string; feed: string; guild: string; tag: string }>(sql`
        select kind, meta->>'feed' as feed, meta->>'guildId' as guild, meta->>'tag' as tag from chat_messages where channel = 'sys:eu1'`);
      assert.deepEqual(meta.rows.map((x) => [x.kind, x.feed, x.guild, x.tag]), [["feed", "base_level", gid, "LVL"]]);
    } finally {
      await db.execute(sql`delete from economy_params where key = 'released_resources'`);
    }
  });
});

describe("badges, retention, migration, merge", () => {
  test("unread guild and party lines and mentions after the cursors", async () => {
    const [a, b] = [await user(), await user()];
    const gid = await guild("BAD", [a, "member"], [b, "member"]);
    const pr = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${a.id}::uuid) returning id::text as id`);
    const pid = pr.rows[0]!.id;
    await db.execute(sql`insert into party_members (user_id, party_id, joined_at) values (${a.id}::uuid, ${pid}::uuid, ${new Date(Date.now() - HOUR)}), (${b.id}::uuid, ${pid}::uuid, ${new Date(Date.now() - HOUR)})`);
    const T = Date.now();
    assert.ok((await send(b, `guild:${gid}`, "guild one", T)).ok);
    assert.ok((await send(b, `guild:${gid}`, "guild two", T + CHAT.CHANNELS.guild.gapMs)).ok);
    assert.ok((await send(b, `party:${pid}`, "party one", T)).ok);
    const m = await send(b, G, `hey @${a.nick}`, T);
    assert.ok(m.ok && m.line.text.includes(a.nick));
    assert.deepEqual(await chatBadges(db, a.id, T), { guild: 2, party: 1, mentions: 1 });
    assert.deepEqual(await chatBadges(db, b.id, T), { guild: 0, party: 0, mentions: 0 }, "own lines are read");
    await markRead(db, a.id, `guild:${gid}`, Number((await rowsOf(`guild:${gid}`)).at(-1)!.id), T);
    await markRead(db, a.id, G, m.ok ? m.line.id : 0, T);
    assert.deepEqual(await chatBadges(db, a.id, T), { guild: 0, party: 1, mentions: 0 });
  });

  test("mentions count only in the channels the account reads now; a count stops at BADGE_CAP + 1 (99+)", async () => {
    const [a, b] = [await user(), await user()];
    const gid = await guild("LFT", [a, "member"], [b, "member"]);
    const pr = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${b.id}::uuid) returning id::text as id`);
    const pid = pr.rows[0]!.id;
    await db.execute(sql`insert into party_members (user_id, party_id, joined_at) values (${a.id}::uuid, ${pid}::uuid, ${new Date(Date.now() - HOUR)}), (${b.id}::uuid, ${pid}::uuid, ${new Date(Date.now() - HOUR)})`);
    const T = Date.now();
    assert.ok((await send(b, `guild:${gid}`, `guild @${a.nick}`, T)).ok);
    assert.ok((await send(b, `party:${pid}`, `party @${a.nick}`, T)).ok);
    assert.equal((await chatBadges(db, a.id, T)).mentions, 2);
    await db.execute(sql`delete from party_members where user_id = ${a.id}::uuid`);
    assert.equal((await chatBadges(db, a.id, T)).mentions, 1, "left the party: its mention can never be read");
    await db.execute(sql`delete from guild_members where user_id = ${a.id}::uuid`);
    assert.deepEqual(await chatBadges(db, a.id, T), { guild: 0, party: 0, mentions: 0 }, "left the guild too");
    // Back in the same guild: lines from before the new join stay out (chat_seen_id), like the guild badge.
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, chat_seen_id)
      select ${a.id}::uuid, ${gid}::uuid, 'member', coalesce(max(id), 0) from chat_messages where channel = ${`guild:${gid}`}`);
    assert.equal((await chatBadges(db, a.id, T)).mentions, 0, "rejoined: the old mention is from before");
    // Another server's Global is not read either.
    await db.execute(sql`insert into chat_messages (channel, ckind, user_id, nickname, kind, body, mentions, created_at)
      values ('g:us1', 'g', ${b.id}::uuid, ${b.nick}, 'msg', 'elsewhere', ${`{${a.id}}`}::uuid[], ${new Date(T)})`);
    assert.equal((await chatBadges(db, a.id, T)).mentions, 0, "another server's Global");

    const [c, d] = [await user(), await user()];
    const pr2 = await db.execute<{ id: string }>(sql`insert into parties (leader_id) values (${d.id}::uuid) returning id::text as id`);
    const pid2 = pr2.rows[0]!.id;
    await db.execute(sql`insert into party_members (user_id, party_id, joined_at) values (${c.id}::uuid, ${pid2}::uuid, ${new Date(T - HOUR)}), (${d.id}::uuid, ${pid2}::uuid, ${new Date(T - HOUR)})`);
    await db.execute(sql`insert into chat_messages (channel, ckind, user_id, nickname, kind, body, created_at)
      select ${`party:${pid2}`}, 'party', ${d.id}::uuid, ${d.nick}, 'msg', 'line ' || i, ${new Date(T)} from generate_series(1, ${CHAT.UI.BADGE_CAP + 5}) i`);
    const badges = await chatBadges(db, c.id, T);
    assert.equal(badges.party, CHAT.UI.BADGE_CAP + 1);
    assert.equal(chatBadgeText(badges.party), `${CHAT.UI.BADGE_CAP}+`, "the badge reads 99+, not 99");
  });

  test("retention by kind: Global, Party and the feed by age, a guild's newest keepRows", async () => {
    const a = await user();
    const now = Date.now();
    const old = (keep: number) => new Date(now - keep - MIN);
    await db.execute(sql`insert into chat_messages (channel, ckind, user_id, nickname, kind, body, created_at) values
      (${G}, 'g', ${a.id}::uuid, 'a', 'msg', 'old global', ${old(CHAT.CHANNELS.global.keepMs)}),
      (${G}, 'g', ${a.id}::uuid, 'a', 'msg', 'new global', ${new Date(now)}),
      ('party:p1', 'party', ${a.id}::uuid, 'a', 'msg', 'old party', ${old(CHAT.CHANNELS.party.keepMs)}),
      ('sys:eu1', 'sys', null, '', 'feed', 'old feed', ${old(CHAT.CHANNELS.feed.keepMs)}),
      ('sys:eu1', 'sys', null, '', 'feed', 'week feed', ${old(CHAT.CHANNELS.global.keepMs)})`);
    const r = await chatRetention(db, now);
    assert.deepEqual([r.global, r.party, r.feed], [1, 1, 1]);
    const left = await db.execute<{ body: string }>(sql`select body from chat_messages order by id`);
    assert.deepEqual(left.rows.map((x) => x.body), ["new global", "week feed"]);
  });

  test("migration 040 moves the guild chat with its ids, reports and cursors at the newest line; twice changes nothing", async () => {
    const [a, b] = [await user(), await user()];
    const gid = await guild("MIG", [a, "leader"], [b, "member"]);
    await db.execute(sql`truncate table guild_chat, guild_chat_reports restart identity`);
    await db.execute(sql`insert into guild_chat (id, guild_id, user_id, nickname, kind, body, created_at) values
      (41, ${gid}::uuid, null, '', 'system', 'b joined', ${new Date(Date.now() - 2 * MIN)}),
      (42, ${gid}::uuid, ${b.id}::uuid, ${b.nick}, 'msg', 'old hello', ${new Date(Date.now() - MIN)})`);
    await db.execute(sql`insert into guild_chat_reports (message_id, guild_id, reporter_id, author_id, author_nickname, body)
      values (42, ${gid}::uuid, ${a.id}::uuid, ${b.id}::uuid, ${b.nick}, 'old hello')`);
    const migration = readFileSync(MIGRATION_040, "utf8");
    await pool.query(migration);
    await pool.query(migration);
    const moved = await db.execute<{ id: string; channel: string; body: string; kind: string }>(sql`
      select id::text as id, channel, body, kind from chat_messages order by chat_messages.id`);
    assert.deepEqual(moved.rows.map((x) => [Number(x.id), x.channel, x.body, x.kind]), [
      [41, `guild:${gid}`, "b joined", "system"],
      [42, `guild:${gid}`, "old hello", "msg"],
    ]);
    const rep = await db.execute<{ message_id: string; reason: string; channel: string }>(sql`select message_id::text as message_id, reason, channel from chat_reports`);
    assert.deepEqual(rep.rows, [{ message_id: "42", reason: "other", channel: `guild:${gid}` }]);
    const cur = await db.execute<{ user_id: string; last_read_id: string }>(sql`select user_id::text as user_id, last_read_id::text as last_read_id from chat_cursors order by user_id`);
    assert.deepEqual(cur.rows.map((x) => x.last_read_id), ["42", "42"]);
    // New lines start past the old ids; the old shell's ?after=42 still reads them.
    const l = await send(a, `guild:${gid}`, "new line");
    assert.ok(l.ok && l.line.id > 42 + 1_000);
  });

  test("040 run again after the web deploy: only what the old web wrote since; no trimmed line, disbanded guild or cursor comes back; rings re-read", async () => {
    const [a, b, c] = [await user(), await user(), await user()];
    const gid = await guild("RUN", [a, "leader"], [b, "member"]);
    const gone = await guild("GON", [c, "leader"]);
    await db.execute(sql`truncate table guild_chat, guild_chat_reports restart identity`);
    await db.execute(sql`insert into guild_chat (id, guild_id, user_id, nickname, kind, body, created_at) values
      (41, ${gid}::uuid, ${b.id}::uuid, ${b.nick}, 'msg', 'trimmed later', ${new Date(Date.now() - 3 * MIN)}),
      (42, ${gid}::uuid, ${b.id}::uuid, ${b.nick}, 'msg', 'kept', ${new Date(Date.now() - 2 * MIN)}),
      (50, ${gone}::uuid, ${c.id}::uuid, ${c.nick}, 'msg', 'in a guild disbanded later', ${new Date(Date.now() - 2 * MIN)})`);
    const migration = readFileSync(MIGRATION_040, "utf8");
    assert.ok(migration.includes(`pg_advisory_xact_lock(${CHANNEL_LOCK_CLASS}, hashtext(ch))`), "040 locks channels like lockChannels");
    await pool.query(migration);
    // The new web is live: it writes a guild line, retention drops line 41, a member reads only up to 41, the other
    // guild disbands (dropGuildChat) — and the old web, still serving a few requests, writes line 43.
    const hub = new ChatHub(db);
    hub.start(TEST_DATABASE_URL);
    try {
      await until(() => hub.listening);
      const fresh = await send(a, `guild:${gid}`, "from the new web");
      assert.ok(fresh.ok);
      await db.execute(sql`delete from chat_messages where id = 41`);
      await markRead(db, b.id, `guild:${gid}`, 41, Date.now());
      await db.execute(sql`update chat_cursors set last_read_id = 41 where user_id = ${b.id}::uuid and channel = ${`guild:${gid}`}`);
      await db.transaction(async (tx) => {
        await dropGuildChat(tx, gone);
        await tx.execute(sql`update guilds set disbanded_at = now() where id = ${gone}::uuid`);
      });
      await db.execute(sql`insert into guild_chat (id, guild_id, user_id, nickname, kind, body, created_at)
        values (43, ${gid}::uuid, ${b.id}::uuid, ${b.nick}, 'msg', 'old web, after the first run', now())`);
      await hub.poll({ userId: a.id, nickname: a.nick, guest: false }, new Map(), 0);
      assert.ok(hub.rings.peek(`guild:${gid}`)?.primed, "the ring of the guild is primed");
      await pool.query(migration);
      await until(() => hub.rings.peek(`guild:${gid}`) === undefined);
    } finally {
      await hub.stop();
    }
    const rows = await db.execute<{ body: string; rev: string }>(sql`
      select body, rev::text as rev from chat_messages where channel = ${`guild:${gid}`} order by chat_messages.id`);
    assert.deepEqual(rows.rows.map((x) => x.body), ["kept", "old web, after the first run", "from the new web"]);
    const revOf = (body: string) => Number(rows.rows.find((x) => x.body === body)!.rev);
    assert.ok(revOf("old web, after the first run") > revOf("from the new web"), "a copied line reaches clients like a new one");
    const goneRows = await db.execute(sql`select 1 from chat_messages where channel = ${`guild:${gone}`}`);
    assert.equal(goneRows.rows.length, 0, "the disbanded guild stays gone");
    const cur = await db.execute<{ last_read_id: string }>(sql`
      select last_read_id::text as last_read_id from chat_cursors where user_id = ${b.id}::uuid and channel = ${`guild:${gid}`}`);
    assert.equal(cur.rows[0]?.last_read_id, "41", "a later run moves no cursor");
    const before = await db.execute<{ n: number }>(sql`select count(*)::int as n from chat_messages`);
    await pool.query(migration);
    const after2 = await db.execute<{ n: number }>(sql`select count(*)::int as n from chat_messages`);
    assert.equal(after2.rows[0]!.n, before.rows[0]!.n, "a third run copies nothing");
  });

  test("an account merge moves lines, blocks (both ways), cursors and reports", async () => {
    const [p, s, x] = [await user(), await user(), await user()];
    assert.ok((await send(s, G, "from the secondary")).ok);
    await blockUser(db, s.id, x.nick, Date.now());
    await blockUser(db, x.id, s.nick, Date.now());
    await markRead(db, s.id, G, 99, Date.now());
    await db.transaction((tx) => mergeChat(tx, p.id, s.id));
    assert.deepEqual((await rowsOf(G)).map((r) => r.user_id), [p.id]);
    const blocks = await db.execute<{ user_id: string; blocked_id: string }>(sql`select user_id::text as user_id, blocked_id::text as blocked_id from user_blocks order by user_id`);
    assert.deepEqual(blocks.rows.map((b) => [b.user_id, b.blocked_id]).sort(), [[p.id, x.id], [x.id, p.id]].sort());
    const cur = await db.execute<{ user_id: string }>(sql`select user_id::text as user_id from chat_cursors`);
    assert.deepEqual(cur.rows.map((c) => c.user_id), [p.id]);
  });
});

describe("races, long lines and lifted auto actions (WP-14 review)", () => {
  const who = (u: U) => ({ userId: u.id, nickname: u.nick, guest: false });
  const cursorsOf = (r: { channels: Record<string, { cursor: number }> }) => new Map(Object.entries(r.channels).map(([k, p]) => [k, p.cursor]));

  test("a line LISTEN brings while a poll's first read runs still wakes that poll (no 25 s wait)", async () => {
    const hub = new ChatHub(db);
    hub.stale = false; // as if LISTEN were live: lines are pushed by hand
    const [a, b] = [await user(), await user()];
    const cursors = cursorsOf(await hub.poll(who(a), new Map(), 0));
    // The line commits and reaches the hub right after the poll read Global, before it starts to wait.
    const read = hub.collect.bind(hub);
    let once = false;
    hub.collect = async (ctx, after) => {
      const r = await read(ctx, after);
      if (!once) {
        once = true;
        const sent = await send(b, G, "between the read and the wait");
        assert.ok(sent.ok);
        hub.pushLine(sent.raw);
      }
      return r;
    };
    const t0 = Date.now();
    const r = await hub.poll(who(a), cursors, 5_000);
    assert.deepEqual(r.channels[G]?.lines.map((l) => l.text), ["between the read and the wait"]);
    assert.ok(Date.now() - t0 < 2_000, `answered in ${Date.now() - t0} ms`);
    await hub.stop();
  });

  test("a line too long for the NOTIFY payload: the ring reads the database again, a later line never skips it", async () => {
    const hub = new ChatHub(db);
    hub.stale = false;
    const [a, b] = [await user(), await user()];
    const gid = await guild("BIG", [a, "member"], [b, "member"]);
    const ch = `guild:${gid}`;
    const cursor = (await hub.poll(who(a), new Map(), 0)).channels[ch]!.cursor;
    const T = Date.now();
    const big = await db.transaction((tx) => insertLine(tx, { channel: ch, userId: b.id, nickname: b.nick, tag: null, kind: "msg", body: "ж".repeat(500) }, T));
    assert.ok("stub" in lineFromNotify(notifyPayload(big))!, "a stub, not the line");
    const small = await db.transaction((tx) => insertLine(tx, { channel: ch, userId: b.id, nickname: b.nick, tag: null, kind: "msg", body: "short" }, T + 1));
    // LISTEN delivers in commit order: the stub, then the short line; a poll comes at once.
    hub.handlers().onLine(notifyPayload(big));
    hub.handlers().onLine(notifyPayload(small));
    const got = await hub.linesAfter(ch, cursor);
    assert.deepEqual(got.lines.map((l) => l.body.slice(0, 5)), ["жжжжж", "short"]);
    await hub.stop();
  });

  test("a ring's first read that spans a LISTEN drop is not trusted: a line that committed unheard is never skipped", async () => {
    const a = await user();
    let during: (() => Promise<void>) | null = null;
    // The hub's database: the ring's read runs, then (before its answer is used) LISTEN drops, a line commits unheard
    // and LISTEN is back — its catch-up had no primed ring to bring up to date.
    const proxied = new Proxy(db, {
      get(t, k) {
        if (k === "execute") {
          return async (q: Parameters<typeof db.execute>[0]) => {
            const res = await t.execute(q);
            const f = during;
            if (f) {
              during = null;
              await f();
            }
            return res;
          };
        }
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    }) as typeof db;
    const hub = new ChatHub(proxied);
    hub.stale = false;
    const line = (body: string) => db.transaction((tx) => insertLine(tx, { channel: G, userId: a.id, nickname: a.nick, tag: null, kind: "msg", body }, Date.now()));
    await line("before");
    during = async () => {
      hub.handlers().onDown();
      await line("while down");
      await hub.catchUp();
    };
    const first = await hub.linesAfter(G, -1);
    const later = await line("after");
    hub.pushLine(later);
    const next = await hub.linesAfter(G, first.top);
    assert.deepEqual([...first.lines, ...next.lines].map((l) => l.body), ["before", "while down", "after"]);
    await hub.stop();
  });

  test("two sends of one account at once: the limits see each other (one line); a refused send never waits for the channel's lock", async () => {
    const a = await user();
    const T = Date.now();
    const both = await Promise.all([send(a, G, "same moment one", T), send(a, G, "same moment two", T)]);
    assert.deepEqual(both.map((r) => (r.ok ? "ok" : r.error)).sort(), ["chat_slow", "ok"]);
    // Another writer holds Global's lock: a send over the gap is refused at once, not queued behind it.
    const holder = await pool.connect();
    try {
      await holder.query("begin");
      await holder.query(`select pg_advisory_xact_lock(${CHANNEL_LOCK_CLASS}, hashtext('${G}'))`);
      const t0 = Date.now();
      const r = await Promise.race([send(a, G, "too soon", T + 1_000), sleep(3_000).then(() => "blocked" as const)]);
      assert.ok(r !== "blocked" && !r.ok && r.error === "chat_slow", JSON.stringify(r));
      assert.ok(Date.now() - t0 < 2_000);
    } finally {
      await holder.query("rollback");
      holder.release();
    }
  });

  test("hard words at once count each other: the third strike mutes Global even in parallel", async () => {
    const a = await user();
    const T = Date.now();
    await Promise.all([0, 1, 2].map((i) => send(a, G, "you n1gger", T + i)));
    const s = await sanctionsOf(a);
    assert.equal(s.filter((x) => x.kind === "strike").length, CHAT.STRIKE.COUNT);
    assert.deepEqual(s.filter((x) => x.kind === "chat_mute").map((x) => [x.chat_scope, x.reason]), [["g", "strikes"]]);
  });

  test("rejecting every report lifts the auto action: its hide and Global mute revoked, every line it hid back", async () => {
    const author = await user();
    const gid = await guild("AUT", [author, "member"]);
    const T = Date.now();
    const lines: number[] = [];
    for (const [i, text] of ["first rude line", "second rude line", "third line nobody reported"].entries()) {
      const r = await send(author, G, text, T - 60_000 + i * 10_000);
      assert.ok(r.ok);
      lines.push(r.ok ? r.line.id : 0);
    }
    const [t1, t2, t3] = [await user(), await user(), await user()];
    await guild("LFA", [t2, "member"]);
    await guild("LFB", [t3, "member"]);
    for (const t of [t1, t2]) {
      for (let i = 0; i < CHAT.AUTO.TRUSTED_CONFIRMED; i++) {
        await db.execute(sql`insert into chat_reports (message_id, channel, reporter_id, body, reason, status, decided_at)
          values (${800_000 + i}, ${G}, ${t.id}::uuid, 'old', 'spam', 'confirmed', ${new Date()})`);
      }
    }
    const report = async (u: U, id: number) => fileReport(db, await ctxOf(u), id, "Abuse", Date.now());
    assert.ok((await report(t1, lines[0]!)).ok);
    assert.ok((await report(t2, lines[0]!)).ok);
    const r3 = await report(t3, lines[1]!);
    assert.ok(r3.ok && r3.auto === "hide_mute");
    // While the hide runs, the author's new guild line is hidden too.
    const during = await send(author, `guild:${gid}`, "said while hidden");
    assert.ok(during.ok && during.line.state === "hidden");
    assert.deepEqual((await rowsOf(G)).map((x) => x.state), ["hidden", "hidden", "hidden"]);
    const admin = await user({ admin: true });
    const reps = async (u: U) => (await db.execute<{ id: string }>(sql`
      select id::text as id from chat_reports where reporter_id = ${u.id}::uuid and author_id = ${author.id}::uuid`)).rows.map((x) => Number(x.id));
    // One report still open: nothing is lifted yet (the admin has not cleared the action).
    assert.ok((await decideReports(db, { id: admin.id, nickname: admin.nick }, [...(await reps(t1)), ...(await reps(t2))], "rejected")).ok);
    let c = await ctxOf(author);
    assert.ok(c.restrictions.hide && c.restrictions.mutes.length === 1, "still in force");
    assert.deepEqual((await rowsOf(G)).map((x) => x.state), ["ok", "hidden", "hidden"], "its own reports rejected, that line is back; the rest wait");
    // The last one rejected: the action had no standing.
    const d = await decideReports(db, { id: admin.id, nickname: admin.nick }, await reps(t3), "rejected");
    assert.ok(d.ok);
    c = await ctxOf(author);
    assert.ok(!c.restrictions.hide && c.restrictions.mutes.length === 0, "the hide and the Global mute are revoked");
    assert.deepEqual((await rowsOf(G)).map((x) => x.state), ["ok", "ok", "ok"], "the unreported line comes back too");
    assert.equal((await rowsOf(`guild:${gid}`)).find((x) => x.body === "said while hidden")?.state, "ok", "and the line said during the hide");
    const rv = await db.execute<{ kind: string; revoked_by: string }>(sql`
      select kind, revoked_by::text as revoked_by from user_sanctions where user_id = ${author.id}::uuid and revoked_at is not null order by kind`);
    assert.deepEqual(rv.rows.map((x) => [x.kind, x.revoked_by]), [["chat_hide", admin.id], ["chat_mute", admin.id]]);
    const audit = await db.execute<{ n: number }>(sql`select count(*)::int as n from admin_audit where action = 'sanction_revoke' and note = 'reports rejected'`);
    assert.equal(audit.rows[0]!.n, 2);
    assert.ok((await send(author, G, "free to talk again", Date.now())).ok, "Global is open again");
  });

  test("a confirmed report keeps the auto action; a granted appeal of the hide brings its lines back", async () => {
    const author = await user();
    const T = Date.now();
    const sent = await send(author, G, "a line under review", T - 30_000);
    assert.ok(sent.ok);
    const lineId = sent.ok ? sent.line.id : 0;
    const [n1, g1, g2] = [await user(), await user(), await user()];
    await guild("CFA", [g1, "member"]);
    await guild("CFB", [g2, "member"]);
    for (const u of [n1, g1, g2]) assert.ok((await fileReport(db, await ctxOf(u), lineId, "Spam", Date.now())).ok);
    assert.equal((await rowsOf(G))[0]!.state, "hidden");
    const admin = await user({ admin: true });
    const all = (await db.execute<{ id: string }>(sql`select id::text as id from chat_reports order by id`)).rows.map((x) => Number(x.id));
    assert.ok((await decideReports(db, { id: admin.id, nickname: admin.nick }, all.slice(0, 1), "confirmed")).ok);
    assert.ok((await decideReports(db, { id: admin.id, nickname: admin.nick }, all.slice(1), "rejected")).ok);
    assert.ok((await ctxOf(author)).restrictions.hide, "a confirmed report: the action stands");
    assert.equal((await rowsOf(G))[0]!.state, "hidden");
    // The author appeals the hide and the admin grants it: the restriction goes, and so does the hiding.
    const hide = await db.execute<{ id: string }>(sql`select id::text as id from user_sanctions where user_id = ${author.id}::uuid and kind = 'chat_hide'`);
    const ap = await appealChat(db, author.id, Number(hide.rows[0]!.id), "it was a joke between friends", Date.now());
    assert.ok(ap.ok);
    await db.execute(sql`update chat_reports set status = 'rejected' where status = 'confirmed'`);
    assert.ok((await decideChatAppeal(db, { id: admin.id, nickname: admin.nick }, ap.ok ? ap.appeal.id : 0, "granted", null)).ok);
    assert.ok(!(await ctxOf(author)).restrictions.hide);
    assert.equal((await rowsOf(G)).find((x) => Number(x.id) === lineId)?.state, "ok");
  });

  test("/admin/moderation decides only chat appeals: a season sanction's appeal is not found there", async () => {
    const [a, admin] = [await user(), await user({ admin: true })];
    const season = (await insertChatSanction(db, SYSTEM_ACTOR, { userId: a.id, kind: "no_points", reason: "x", until: null }, new Date()))!;
    const ap = await fileAppeal(db, a.id, season, "I did nothing wrong", new Date());
    assert.ok(ap.ok);
    assert.deepEqual(await decideChatAppeal(db, { id: admin.id, nickname: admin.nick }, ap.ok ? ap.appeal.id : 0, "granted", null), { ok: false, error: "not_found" });
    const st = await db.execute<{ status: string }>(sql`select status from sanction_appeals`);
    assert.equal(st.rows[0]!.status, "open", "left to /admin/integrity");
    assert.equal((await db.execute(sql`select 1 from chat_messages`)).rows.length, 0, "no system line");
    // Another player's sanction: whose it is comes before what it is.
    const b = await user();
    assert.deepEqual(await appealChat(db, b.id, season, "pls", Date.now()), { ok: false, error: "not_yours" });
  });

  test("admin search: a uuid-looking query that is no uuid is a nickname search, not a database error", async () => {
    const admin = await user({ admin: true });
    assert.equal(await searchLines(db, { id: admin.id, nickname: admin.nick }, "-".repeat(36)), null);
  });
});

describe("the Guild panel's chat after joining (WP-14 client review)", () => {
  const who = (u: U) => ({ userId: u.id, nickname: u.nick, guest: false });
  const cursorsOf = (r: { channels: Record<string, { cursor: number }> }) => new Map(Object.entries(r.channels).map(([k, p]) => [k, p.cursor]));

  test("joining or leaving a guild answers the account's waiting poll at once with the new channel list ({ctx} NOTIFY)", async () => {
    const hub = new ChatHub(db);
    hub.start(TEST_DATABASE_URL);
    try {
      await until(() => hub.listening);
      const [a, lead] = [await user(), await user()];
      const gid = await guild("JNX", [lead, "leader"]);
      const key = `guild:${gid}`;
      const first = await hub.poll(who(a), new Map(), 0);
      assert.ok(!(key in first.channels));
      // `a` waits with a cached context of no guild (CHAT.CACHE.CHANNELS_MS); the waiting poll listens to no guild channel.
      const waiting = hub.poll(who(a), cursorsOf(first), 10_000);
      await sleep(100);
      const t0 = Date.now();
      assert.ok(await db.transaction((tx) => addMember(tx, gid, a.id, "member", a.nick, t0)));
      const r = await waiting;
      assert.ok(Date.now() - t0 < 2_000, `answered in ${Date.now() - t0} ms`);
      assert.ok(r.info?.channels.some((c) => c.key === key && c.kind === "guild"), "the new channel list");
      assert.deepEqual(r.channels[key]?.lines.map((l) => l.text), [`${a.nick} joined`], "with the guild's first page");
      // Leaving: answered at once too, without the guild.
      const waiting2 = hub.poll(who(a), cursorsOf(r), 10_000);
      await sleep(100);
      const t1 = Date.now();
      const left = await db.transaction((tx) => removeMember(tx, gid, a.id, "left", t1));
      assert.ok(left.removed);
      const r2 = await waiting2;
      assert.ok(Date.now() - t1 < 2_000, `answered in ${Date.now() - t1} ms`);
      assert.ok(r2.info && !r2.info.channels.some((c) => c.key === key));
      // A context change that moves no channel (a sanction, say) wakes the poll without answering it.
      const waiting3 = hub.poll(who(a), cursorsOf(r2), 1_500);
      await sleep(100);
      hub.contextChanged(a.id);
      const t2 = Date.now();
      const r3 = await waiting3;
      assert.ok(Date.now() - t2 > 800, "it kept waiting");
      assert.equal(Object.values(r3.channels).reduce((n, p) => n + p.lines.length, 0), 0);
    } finally {
      await hub.stop();
    }
  });

  test("the Party channel the same way: inviting (a new party), accepting, leaving, kicking, disbanding and admitting an ask answer the waiting polls at once", async () => {
    const hub = new ChatHub(db);
    hub.start(TEST_DATABASE_URL);
    try {
      await until(() => hub.listening);
      const [a, b, c] = [await user(), await user(), await user()];
      await guild("PTY", [a, "leader"], [b, "member"], [c, "member"]);
      const party = (r: { info?: { channels: Array<{ key: string; kind: string }> } }) => r.info?.channels.find((c) => c.kind === "party")?.key ?? null;
      const last = new Map<string, Awaited<ReturnType<typeof hub.poll>>>();
      for (const u of [a, b]) last.set(u.id, await hub.poll(who(u), new Map(), 0));
      assert.equal(party(last.get(a.id)!), null);
      /** `u` waits (its context cached), `act` runs; the poll must answer at once with the new list. */
      const answered = async (us: U[], act: () => Promise<unknown>, what: string) => {
        const waits = us.map((u) => hub.poll(who(u), cursorsOf(last.get(u.id)!), 10_000));
        await sleep(100);
        const t0 = Date.now();
        await act();
        const rs = await Promise.all(waits);
        for (const [i, u] of us.entries()) {
          assert.ok(Date.now() - t0 < 2_000, `${what}: ${u.nick} answered in ${Date.now() - t0} ms`);
          last.set(u.id, rs[i]!);
        }
        return rs;
      };
      // Inviting without a party makes one for the inviter: its channel comes at once.
      let pid = "";
      await answered([a], async () => {
        const r = await partyAction(db, a.id, "invite", { nickname: b.nick }, Date.now());
        assert.ok(r.ok, JSON.stringify(r));
        pid = r.partyId!;
      }, "invite");
      assert.equal(party(last.get(a.id)!), `party:${pid}`);
      // Accepting: the new member's channel at once.
      await answered([b], async () => assert.ok((await partyAction(db, b.id, "accept", { partyId: pid }, Date.now())).ok), "accept");
      assert.equal(party(last.get(b.id)!), `party:${pid}`);
      // Kicked: the channel goes at once — for the kicked one and, the party dissolved (one left), for the leader.
      await answered([a, b], async () => assert.ok((await partyAction(db, a.id, "kick", { nickname: b.nick }, Date.now())).ok), "kick");
      assert.equal(party(last.get(a.id)!), null);
      assert.equal(party(last.get(b.id)!), null);
      // Again, then leaving: the one who left and the one left behind (dissolved).
      const again = await partyAction(db, a.id, "invite", { nickname: b.nick }, Date.now());
      assert.ok((await partyAction(db, b.id, "accept", { partyId: again.ok ? again.partyId! : "" }, Date.now())).ok);
      for (const u of [a, b]) last.set(u.id, await hub.poll(who(u), cursorsOf(last.get(u.id)!), 0));
      assert.ok(party(last.get(a.id)!) && party(last.get(b.id)!));
      await answered([a, b], async () => assert.ok((await partyAction(db, b.id, "leave", {}, Date.now())).ok), "leave");
      assert.equal(party(last.get(a.id)!), null);
      assert.equal(party(last.get(b.id)!), null);
      // Disbanding: everyone's channel at once.
      const third = await partyAction(db, a.id, "invite", { nickname: b.nick }, Date.now());
      assert.ok((await partyAction(db, b.id, "accept", { partyId: third.ok ? third.partyId! : "" }, Date.now())).ok);
      for (const u of [a, b]) last.set(u.id, await hub.poll(who(u), cursorsOf(last.get(u.id)!), 0));
      await answered([a, b], async () => assert.ok((await partyAction(db, a.id, "disband", {}, Date.now())).ok), "disband");
      assert.equal(party(last.get(a.id)!), null);
      assert.equal(party(last.get(b.id)!), null);
      // "Ask to join" -> Admit: the admitted one's channel at once (the ask alone gives none).
      const fourth = await partyAction(db, a.id, "invite", { nickname: c.nick }, Date.now());
      const pid4 = fourth.ok ? fourth.partyId! : "";
      assert.ok((await partyAction(db, c.id, "accept", { partyId: pid4 }, Date.now())).ok);
      assert.ok((await partyAction(db, b.id, "ask", { nickname: a.nick }, Date.now())).ok);
      last.set(b.id, await hub.poll(who(b), cursorsOf(last.get(b.id)!), 0));
      assert.equal(party(last.get(b.id)!), null, "asking is not joining");
      await answered([b], async () => assert.ok((await partyAction(db, a.id, "admit", { nickname: b.nick }, Date.now())).ok), "admit");
      assert.equal(party(last.get(b.id)!), `party:${pid4}`);
    } finally {
      await hub.stop();
    }
  });

  test("an account merge the same way: the party it leaves too small goes at once for the one left, the guild it hands the primary comes at once", async () => {
    const hub = new ChatHub(db);
    hub.start(TEST_DATABASE_URL);
    try {
      await until(() => hub.listening);
      const [p, s, c, lead] = [await user(), await user(), await user(), await user()];
      // p is the primary (more XP, lib/account/merge.ts choosePrimary) with no guild; s is in a guild and leads a party of two.
      await db.execute(sql`update users set xp = case when id = ${p.id}::uuid then 5000 else 100 end where id in (${p.id}::uuid, ${s.id}::uuid)`);
      const gid = await guild("MRG", [lead, "leader"], [s, "member"], [c, "member"]);
      const inv = await partyAction(db, s.id, "invite", { nickname: c.nick }, Date.now());
      assert.ok(inv.ok, JSON.stringify(inv));
      const pid = inv.partyId!;
      assert.ok((await partyAction(db, c.id, "accept", { partyId: pid }, Date.now())).ok);
      const firstC = await hub.poll(who(c), new Map(), 0);
      const firstP = await hub.poll(who(p), new Map(), 0);
      assert.ok(firstC.info?.channels.some((x) => x.key === `party:${pid}`));
      assert.ok(!firstP.info?.channels.some((x) => x.key === `guild:${gid}`));
      // Both wait with cached contexts; the merge must answer both at once (not after CHAT.CACHE.CHANNELS_MS).
      const waitC = hub.poll(who(c), cursorsOf(firstC), 10_000);
      const waitP = hub.poll(who(p), cursorsOf(firstP), 10_000);
      await sleep(100);
      const t0 = Date.now();
      const m = await executeMerge(db, p.id, s.id);
      assert.deepEqual([m.primaryId, m.secondaryId], [p.id, s.id]);
      const [rc, rp] = await Promise.all([waitC, waitP]);
      assert.ok(Date.now() - t0 < 2_000, `answered in ${Date.now() - t0} ms`);
      assert.ok(rc.info && !rc.info.channels.some((x) => x.kind === "party"), "the dissolved party's channel is gone");
      assert.ok(rp.info?.channels.some((x) => x.key === `guild:${gid}` && x.kind === "guild"), "the primary has the guild's channel");
    } finally {
      await hub.stop();
    }
  });

  /** A hub whose context loads (loadChatContext as is) stop after reading the database while `hold` is set. */
  const gatedHub = () => {
    const g: { hold: Promise<void> | null; read: (() => void) | null } = { hold: null, read: null };
    const hub = new ChatHub(db, Date.now, {
      loadContext: async (q, w, now, world) => {
        const c = await loadChatContext(q, w, now, world);
        if (g.hold) {
          g.read?.();
          await g.hold;
        }
        return c;
      },
    });
    /** Holds the next loads; resolves once one has read the database, with the release. */
    const holdNext = () => {
      let release!: () => void;
      g.hold = new Promise<void>((r) => (release = r));
      const read = new Promise<void>((r) => (g.read = r));
      return { read, release: () => ((g.hold = null), release()) };
    };
    return { hub, holdNext };
  };

  test("a context load that read the database before a guild join committed is not cached (CHAT.CACHE.CHANNELS_MS would hide the guild)", async () => {
    // No LISTEN here: the `{ctx}` is handed over by hand, so nothing but the cache rule decides.
    const { hub, holdNext } = gatedHub();
    const [a, lead] = [await user(), await user()];
    const gid = await guild("CCH", [lead, "leader"]);
    const h = holdNext();
    const loading = hub.context(who(a));
    await h.read;
    assert.ok(await db.transaction((tx) => addMember(tx, gid, a.id, "member", a.nick, Date.now())));
    hub.contextChanged(a.id); // the commit's {ctx} NOTIFY, delivered while the old read is still on its way
    h.release();
    assert.equal((await loading).channels.guild, null, "the overlapping load read the old state");
    assert.equal((await hub.context(who(a))).channels.guild, `guild:${gid}`, "the next one reads again, not the stale cache");
  });

  test("a poll whose first read overlapped the join's {ctx} (no waiter of it yet to wake) reads again once it waits, and answers at once", async () => {
    const { hub, holdNext } = gatedHub();
    hub.start(TEST_DATABASE_URL);
    try {
      await until(() => hub.listening);
      const [a, lead] = [await user(), await user()];
      const gid = await guild("CPL", [lead, "leader"]);
      const key = `guild:${gid}`;
      const first = await hub.poll(who(a), new Map(), 0);
      assert.ok(!(key in first.channels));
      let ctxSeen = false;
      const orig = hub.contextChanged.bind(hub);
      hub.contextChanged = (id: string) => {
        orig(id);
        if (id.toLowerCase() === a.id) ctxSeen = true;
      };
      hub.dropContext(a.id); // the next poll loads its context (and is held after reading the old state)
      const h = holdNext();
      const waiting = hub.poll(who(a), cursorsOf(first), 4_000);
      await h.read;
      const t0 = Date.now();
      assert.ok(await db.transaction((tx) => addMember(tx, gid, a.id, "member", a.nick, t0)));
      await until(() => ctxSeen, 3_000);
      h.release();
      const r = await waiting;
      assert.ok(Date.now() - t0 < 2_000, `answered in ${Date.now() - t0} ms, not at the 4 s deadline`);
      assert.ok(r.info?.channels.some((c) => c.key === key), "with the guild's channel");
      assert.deepEqual(r.channels[key]?.lines.map((l) => l.text), [`${a.nick} joined`]);
    } finally {
      await hub.stop();
    }
  });
});
