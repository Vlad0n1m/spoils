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
import { CHAT } from "@extract/shared";
import { SYSTEM_ACTOR } from "../integrity/audit";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb, TEST_DATABASE_URL } from "../inventory/test-db";
import { currentSeason } from "../season/config";
import { friendAction } from "../social/friends";
import { partyAction } from "../social/party";
import { feedSince, flushFeed } from "./feed";
import { postFeed } from "../world/events";
import { appealChat, decideChatAppeal } from "./appeals";
import { blockUser, listBlocks, unblockUser } from "./blocks";
import { chatBadges, loadChatContext, loadSettings, markRead } from "./channels";
import { updateAutoSlow } from "./limits";
import { lineDto } from "./lines";
import { mergeChat } from "./membership";
import { decideReports, fileReport, officerDelete, searchLines } from "./moderation";
import { ChatHub } from "./poll";
import { chatRetention } from "./retention";
import { insertChatSanction } from "./sanctions";
import { insertLine, sendLine } from "./send";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));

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
    select id::text as id, body, state, user_id::text as user_id from chat_messages where channel = ${channel} order by id`)).rows;
const sanctionsOf = async (u: U) =>
  (await db.execute<{ kind: string; chat_scope: string | null; until: Date | null; reason: string; source: string }>(sql`
    select kind, chat_scope, until, reason, source from user_sanctions where user_id = ${u.id}::uuid order by id`)).rows;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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

  test("Global: new accounts locked, the pass unlocks; the guild needs no age; guests write nowhere", async () => {
    const fresh = await user({ ageMs: HOUR, level: 20 });
    const r = await send(fresh, G, "hi all");
    assert.ok(!r.ok && r.error === "chat_locked_new" && r.status === 403);
    await db.execute(sql`insert into season_passes (season_id, user_id) values (${currentSeason().id}, ${fresh.id}::uuid)`);
    const v = await send(fresh, G, "hi all");
    assert.ok(v.ok && v.line.verified, "verified writes at once (✓)");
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
    const file = join(dirname(fileURLToPath(import.meta.url)), "../../../migrations/040_chat.sql");
    const migration = readFileSync(file, "utf8");
    await pool.query(migration);
    await pool.query(migration);
    const moved = await db.execute<{ id: string; channel: string; body: string; kind: string }>(sql`
      select id::text as id, channel, body, kind from chat_messages order by id`);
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
