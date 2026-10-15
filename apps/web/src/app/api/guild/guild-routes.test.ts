/**
 * The WP-12 HTTP routes against the package's test database, called as Next calls them (lib/test/next-request.ts:
 * the request scope, a Bearer session sealed with the app's password — the real getSession, caller, throttle and
 * guards run): GET /api/guild/base; POST /api/guild/base/upgrade, base/ration, storage/deposit, storage/withdraw;
 * the delayed actions of POST /api/guild/<action> (kick and transfer answers with the rule-book labels, kick-cancel,
 * transfer-cancel, disband with confirmTag parsing, disband-cancel); the B-7 / workshop routes (design/buy,
 * design/equip, workshop/print); the admin's guild exit of an account deletion. Each: the status, the body's
 * error code or message, and what changed in the database. The lib functions behind them have their own tests
 * (lib/guild/guild-base.test.ts, cosmetics.test.ts).
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_12_guild_base \
 *   ../game-server/node_modules/.bin/tsx --test src/app/api/guild/guild-routes.test.ts
 */
import { bearerFor, inRequest, jsonRequest } from "../../../lib/test/next-request";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { BASE, SEASON_RULES, bigKickLabel, disbandScheduledLabel, top10DelayLabel } from "@extract/shared";
import { TEST_DATABASE_URL, closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../../../lib/inventory/test-db";
import { foundGuild } from "../../../lib/guild/guild";

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.SESSION_COOKIE_SECURE = "false";
process.env.SPOILS_SEASON_ID = "s1";
process.env.SPOILS_PRESEASON = "0";
process.env.GAME_SERVER_HMAC_SECRET ??= "guild-routes-test-secret-0123456789abcdef";
process.env.SESSION_SECRET ??= "guild-routes-test-session-secret-0123456789";

/** A route's GET / POST; the context (dynamic segments) differs per route, so it is passed untyped. */
type Handler = (req: Request, ctx: never) => Promise<Response>;
const routes: Record<string, { GET?: Handler; POST?: Handler }> = {};
const { db, pool } = openTestDb();
const ENV = { end: process.env.SPOILS_SEASON_END, writers: process.env.INTEGRITY_WRITERS };

before(async () => {
  await lockTestDb(pool);
  // Imported only now: db/client.ts builds its pool from DATABASE_URL at import time.
  routes.base = await import("./base/route");
  routes.upgrade = await import("./base/upgrade/route");
  routes.ration = await import("./base/ration/route");
  routes.deposit = await import("./storage/deposit/route");
  routes.withdraw = await import("./storage/withdraw/route");
  routes.action = await import("./[action]/route");
  routes.buy = await import("./design/buy/route");
  routes.equip = await import("./design/equip/route");
  routes.print = await import("./workshop/print/route");
  routes.exit = await import("../admin/players/[id]/guild-exit/route");
});
after(async () => {
  for (const [k, v] of [["SPOILS_SEASON_END", ENV.end], ["INTEGRITY_WRITERS", ENV.writers]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const appPool = (globalThis as { pool?: { end(): Promise<void> } }).pool;
  await appPool?.end();
  await closeTestDb(pool);
});
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table guilds, season_points, season_guild_weeks, user_sanctions restart identity cascade`);
  seasonEnds(60);
});
afterEach(() => {
  delete process.env.INTEGRITY_WRITERS;
});

const H = 3_600_000;
const DAY = 24 * H;
/** The season ends `days` from the wall clock (the routes read worldNow and the season from the env). */
function seasonEnds(days: number) {
  process.env.SPOILS_SEASON_END = new Date(Date.now() + days * DAY).toISOString();
}

interface U {
  id: string;
  nick: string;
  auth: string;
}
async function user(o: { guest?: boolean } = {}): Promise<U> {
  const nick = `r${randomUUID().slice(0, 8)}`;
  const id = (await makeUser(db, nick)).toLowerCase();
  await db.execute(sql`update users set level = 12, created_at = ${new Date(Date.now() - 30 * DAY)} where id = ${id}::uuid`);
  return { id, nick, auth: await bearerFor({ userId: id, nickname: nick, authAt: Date.now(), ...(o.guest ? { guest: true } : {}) }) };
}

/** Tags unique within the file (a prefix and a base-36 counter): three random hex digits collided now and then
 * (4 096 tags, a dozen guilds per test) and failed a founding with tag_taken. */
let tagSeq = 0;
const nextTag = (prefix: string): string => `${prefix}${(tagSeq++).toString(36).toUpperCase().padStart(3, "0")}`;

/** A guild founded a month ago by `leader`, `members` joined then (main seats, 30 days of tenure). */
async function guild(leader: U, members: U[] = []): Promise<{ id: string; tag: string }> {
  const tag = nextTag("R");
  const at = Date.now() - 30 * DAY;
  const g = await db.transaction((tx) => foundGuild(tx, leader.id, `Crew ${tag}`, tag, at));
  for (const m of members) {
    await db.execute(sql`insert into guild_members (user_id, guild_id, role, joined_at, chat_seen_id) values (${m.id}::uuid, ${g.id}::uuid, 'member', ${new Date(at)}, 0)`);
    await db.execute(sql`insert into guild_member_history (user_id, guild_id, joined_at) values (${m.id}::uuid, ${g.id}::uuid, ${new Date(at)})`);
  }
  return { id: g.id.toLowerCase(), tag };
}
const store = (guildId: string, bp: Partial<Record<string, number>>) =>
  Promise.all(Object.entries(bp).map(([r, v]) => db.execute(sql`
    insert into guild_base_store (guild_id, resource, bp) values (${guildId}::uuid, ${r}, ${v})
    on conflict (guild_id, resource) do update set bp = excluded.bp`)));
const points = (guildId: string, u: U, pts: number) =>
  db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
    values ('s1', ${guildId}::uuid, ${u.id}::uuid, 'extract', ${randomUUID()}, ${pts}, ${pts}, '2026-11-23', ${new Date(Date.now() - DAY)})`);
/**
 * Ten guilds with 5 000 points each: the v1 board ranks every guild with points (WP-11), so a test guild with fewer
 * is off the top 10 (M-6) — as a guild with points was off the v0 board without a week cache row.
 */
async function strongerTen(): Promise<void> {
  for (let i = 0; i < SEASON_RULES.TOP_PLACES; i++) {
    const l = await user();
    await points((await guild(l)).id, l, 5_000);
  }
}
const roleOf = async (u: U) => (await db.execute<{ role: string }>(sql`select role from guild_members where user_id = ${u.id}::uuid`)).rows[0]?.role ?? null;
const pendingOf = async (guildId: string) =>
  (await db.execute<{ kind: string; status: string }>(sql`select kind, status from guild_pending_actions where guild_id = ${guildId}::uuid order by id`)).rows.map((x) => [x.kind, x.status]);

/** Calls a route: `name` of `routes`, the URL path, the body (undefined = GET), the caller, the dynamic segments. */
async function call(name: string, path: string, body?: unknown, who?: U | string, params?: Record<string, string>): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }> {
  const req = jsonRequest(path, body, typeof who === "string" ? who : who?.auth);
  const route = routes[name]!;
  const h = (body === undefined ? route.GET : route.POST)!;
  const res = await inRequest(req, () => h(req, (params ? { params: Promise.resolve(params) } : undefined) as never));
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, headers: res.headers };
}
const action = (a: string, body: unknown, who: U) => call("action", `/api/guild/${a}`, body, who, { action: a });

describe("GET /api/guild/base", () => {
  test("401 signed out, 403 for a guest, no_guild without one; a member gets the Base tab, no-store", async () => {
    assert.equal((await call("base", "/api/guild/base")).status, 401);
    const guest = await user({ guest: true });
    const g = await call("base", "/api/guild/base", undefined, guest);
    assert.deepEqual([g.status, g.body.error], [403, "guest"]);
    const loner = await user();
    const n = await call("base", "/api/guild/base", undefined, loner);
    assert.deepEqual([n.status, n.body.error], [409, "no_guild"]);
    const a = await user();
    const gd = await guild(a);
    const r = await call("base", "/api/guild/base", undefined, a);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.body.tag, gd.tag);
    assert.equal(r.body.levelLabel, "Lv 1 · Tent");
    const cos = r.body.cosmetics as { slots: unknown[]; workshop: { label: string } };
    assert.equal(cos.slots.length, Object.keys(BASE.SLOT_UNLOCK).length);
    assert.equal(cos.workshop.label, "Workshop opens at Lv 4 · Depot");
    // The tab's 15 s poll: the same tab without the cosmetics and the deposit list.
    const p = await call("base", "/api/guild/base?poll=1", undefined, a);
    assert.equal(p.status, 200);
    assert.equal(p.headers.get("cache-control"), "no-store");
    assert.equal(p.body.cosmetics, null);
    assert.equal((p.body.storage as { mine: unknown }).mine, null);
    assert.deepEqual([p.body.tag, p.body.level, p.body.store], [r.body.tag, r.body.level, r.body.store]);
  });
});

describe("POST /api/guild/base/upgrade, base/ration, storage/deposit, storage/withdraw", () => {
  test("upgrade: a bad body, a member, then the leader once (a second click answers level_changed)", async () => {
    const a = await user();
    const m = await user();
    const g = await guild(a, [m]);
    await store(g.id, { scrap: 1_500, oil: 100 });
    const bad = await call("upgrade", "/api/guild/base/upgrade", { to: "two" }, a);
    assert.deepEqual([bad.status, bad.body.error], [400, "bad_body"]);
    const mem = await call("upgrade", "/api/guild/base/upgrade", { to: 2 }, m);
    assert.deepEqual([mem.status, mem.body.error], [403, "not_officer"]);
    const ok = await call("upgrade", "/api/guild/base/upgrade", { to: 2 }, a);
    assert.deepEqual([ok.status, ok.body.message], [200, "The base is now Lv 2 · Camp."]);
    const again = await call("upgrade", "/api/guild/base/upgrade", { to: 2 }, a);
    assert.deepEqual([again.status, again.body.error], [409, "level_changed"]);
    assert.equal(Number((await db.execute<{ level: number }>(sql`select level from guild_bases where guild_id = ${g.id}::uuid`)).rows[0]!.level), 2);
  });

  test("ration: a bad kit, then today's ration as bound stacks, then ration_claimed", async () => {
    const a = await user();
    const g = await guild(a);
    await store(g.id, { oil: 50 });
    await db.execute(sql`insert into raid_exits (match_id, user_id, exit, report, on_map_ms, at)
      values (${randomUUID()}::uuid, ${a.id}::uuid, 'extract', '{}'::jsonb, ${BASE.RATION.SESSION_MIN_MS}, ${new Date(Date.now() - H)})`);
    const bad = await call("ration", "/api/guild/base/ration", { ammo: "laser" }, a);
    assert.deepEqual([bad.status, bad.body.error], [400, "bad_kit"]);
    const ok = await call("ration", "/api/guild/base/ration", { ammo: "light" }, a);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.match(String(ok.body.message), /^Ration in your stash: /);
    const st = await db.execute<{ def_id: string }>(sql`select def_id from stash_stacks where user_id = ${a.id}::uuid order by def_id`);
    assert.ok(st.rows.length > 0 && st.rows.every((x) => x.def_id.startsWith("ration_")));
    const twice = await call("ration", "/api/guild/base/ration", { ammo: "light" }, a);
    assert.deepEqual([twice.status, twice.body.error], [409, "ration_claimed"]);
  });

  test("storage: bad bodies, a stack in, a ration refused, a member's take", async () => {
    const a = await user();
    const m = await user();
    const g = await guild(a, [m]);
    await db.execute(sql`insert into stash_stacks (user_id, def_id, qty) values (${a.id}::uuid, 'ammo_light', 90), (${a.id}::uuid, 'ration_ammo_light', 60)`);
    const bad = await call("deposit", "/api/guild/storage/deposit", { def: "ammo_light", qty: "lots" }, a);
    assert.deepEqual([bad.status, bad.body.error], [400, "bad_body"]);
    const bound = await call("deposit", "/api/guild/storage/deposit", { def: "ration_ammo_light", qty: 60 }, a);
    assert.deepEqual([bound.status, bound.body.error], [409, "storage_bound"]);
    const ok = await call("deposit", "/api/guild/storage/deposit", { def: "ammo_light", qty: 30 }, a);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.match(String(ok.body.message), /is in the guild storage\.$/);
    const row = await db.execute<{ id: number }>(sql`select id from guild_storage where guild_id = ${g.id}::uuid`);
    const id = Number(row.rows[0]!.id);
    const badTake = await call("withdraw", "/api/guild/storage/withdraw", { id: "x" }, m);
    assert.deepEqual([badTake.status, badTake.body.error], [400, "bad_body"]);
    const take = await call("withdraw", "/api/guild/storage/withdraw", { id }, m);
    assert.equal(take.status, 200, JSON.stringify(take.body));
    assert.match(String(take.body.message), /is in your stash\.$/);
    const gone = await call("withdraw", "/api/guild/storage/withdraw", { id }, m);
    assert.deepEqual([gone.status, gone.body.error], [404, "storage_gone"]);
  });
});

describe("POST /api/guild/<action>: delayed actions and their cancels (M-5, M-6, the top-10 delay)", () => {
  test("a big kick answers bigKickLabel with runAt; kick-cancel by an officer; a second cancel finds nothing", async () => {
    const a = await user();
    const o = await user();
    const k = await user();
    const g = await guild(a, [o, k]);
    await db.execute(sql`update guild_members set role = 'officer' where user_id = ${o.id}::uuid`);
    await points(g.id, a, 900);
    await points(g.id, k, 100);
    const r = await action("kick", { nickname: k.nick }, a);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.message, bigKickLabel(k.nick));
    assert.equal(typeof r.body.runAt, "number");
    assert.ok(Math.abs(Number(r.body.runAt) - (Date.now() + BASE.BIG_KICK_DELAY_MS)) < 60_000);
    const bad = await action("kick-cancel", { nickname: 7 }, o);
    assert.deepEqual([bad.status, bad.body.error], [400, "bad_body"]);
    const c = await action("kick-cancel", { nickname: k.nick }, o);
    assert.deepEqual([c.status, c.body.message], [200, `The kick of ${k.nick} is cancelled.`]);
    const again = await action("kick-cancel", { nickname: k.nick }, o);
    assert.deepEqual([again.status, again.body.error], [404, "no_pending"]);
    assert.deepEqual(await pendingOf(g.id), [["kick", "cancelled"]]);
    assert.equal(await roleOf(k), "member");
  });

  test("after T−21 a top-10 guild's hand-over answers top10DelayLabel; transfer-cancel; a member cannot cancel", async () => {
    seasonEnds(10); // the roster lock was 11 days ago; from T−30 these actions need a fresh sign-in (authAt now)
    const a = await user();
    const o = await user();
    const o2 = await user();
    const m = await user();
    const g = await guild(a, [o, o2, m]);
    await db.execute(sql`update guild_members set role = 'officer' where user_id in (${o.id}::uuid, ${o2.id}::uuid)`);
    await points(g.id, a, 400);
    await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points, bonus) values ('s1', ${g.id}::uuid, '2026-11-23', 400, 0)`);
    const r = await action("transfer", { nickname: o.nick }, a);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.message, `Leadership to ${o.nick} scheduled. ${top10DelayLabel()}`);
    assert.ok(Math.abs(Number(r.body.runAt) - (Date.now() + BASE.TOP10_ACTION_DELAY_MS)) < 60_000);
    const mem = await action("transfer-cancel", { nickname: o.nick }, m);
    assert.deepEqual([mem.status, mem.body.error], [403, "not_officer"]);
    const self = await action("transfer-cancel", { nickname: o.nick }, o);
    assert.deepEqual([self.status, self.body.error], [400, "self"], "the new leader-to-be cannot cancel it; another officer does");
    const c = await action("transfer-cancel", { nickname: o.nick }, o2);
    assert.deepEqual([c.status, c.body.message], [200, "The leadership change is cancelled."]);
    assert.deepEqual(await pendingOf(g.id), [["transfer", "cancelled"]]);
    assert.equal(await roleOf(a), "leader");
    // A stale sign-in is asked to sign in again (WP-13, GS §8.8) before anything is scheduled.
    const stale = { ...a, auth: await bearerFor({ userId: a.id, nickname: a.nick, authAt: Date.now() - 30 * DAY }) };
    const re = await action("transfer", { nickname: o.nick }, stale);
    assert.deepEqual([re.status, re.body.error], [403, "reauth_required"]);
  });

  test("disband with season points: the tag typed (brackets, case and spaces forgiven), 72 h, an officer cancels", async () => {
    const a = await user();
    const o = await user();
    const g = await guild(a, [o]);
    await db.execute(sql`update guild_members set role = 'officer' where user_id = ${o.id}::uuid`);
    await strongerTen();
    await points(g.id, a, 30);
    const none = await action("disband", {}, a);
    assert.deepEqual([none.status, none.body.error], [400, "confirm_tag"]);
    const wrong = await action("disband", { confirmTag: "NOPE" }, a);
    assert.deepEqual([wrong.status, wrong.body.error], [400, "confirm_tag"]);
    const notString = await action("disband", { confirmTag: 42 }, a);
    assert.deepEqual([notString.status, notString.body.error], [400, "confirm_tag"]);
    const ok = await action("disband", { confirmTag: ` [${g.tag.toLowerCase()}] ` }, a);
    assert.deepEqual([ok.status, ok.body.message], [200, disbandScheduledLabel()]);
    assert.ok(Math.abs(Number(ok.body.runAt) - (Date.now() + BASE.DISBAND_DELAY_MS)) < 60_000);
    const byMember = await action("disband-cancel", {}, (await user()) as U);
    assert.deepEqual([byMember.status, byMember.body.error], [409, "no_guild"]);
    const c = await action("disband-cancel", {}, o);
    assert.deepEqual([c.status, c.body.message], [200, "The disband is cancelled."]);
    const again = await action("disband-cancel", {}, o);
    assert.deepEqual([again.status, again.body.error], [404, "no_pending"]);
    assert.deepEqual(await pendingOf(g.id), [["disband", "cancelled"]]);
  });
});

describe("B-7 and the workshop: POST /api/guild/design/buy, design/equip, workshop/print", () => {
  test("bad bodies; a design without Vlad's price is not sold; an owned design is worn and cleared; no print without a fee", async () => {
    const a = await user();
    const m = await user();
    const g = await guild(a, [m]);
    const noBody = await call("buy", "/api/guild/design/buy", { design: 5 }, a);
    assert.deepEqual([noBody.status, noBody.body.error], [400, "bad_body"]);
    const off = await call("buy", "/api/guild/design/buy", { design: "gd_tag_sky" }, a);
    assert.deepEqual([off.status, off.body.error], [409, "design_off_sale"]);
    const badSlot = await call("equip", "/api/guild/design/equip", { slot: "hat", design: "gd_tag_sky" }, a);
    assert.deepEqual([badSlot.status, badSlot.body.error], [400, "bad_body"]);
    const locked = await call("equip", "/api/guild/design/equip", { slot: "tag_color", design: "gd_tag_sky" }, a);
    assert.deepEqual([locked.status, locked.body.error], [409, "slot_locked"]);
    await db.execute(sql`update guild_bases set level = 2 where guild_id = ${g.id}::uuid`);
    const notOwned = await call("equip", "/api/guild/design/equip", { slot: "tag_color", design: "gd_tag_sky" }, a);
    assert.deepEqual([notOwned.status, notOwned.body.error], [409, "design_not_owned"]);
    await db.execute(sql`insert into guild_designs (guild_id, design_id) values (${g.id}::uuid, 'gd_tag_sky')`);
    const member = await call("equip", "/api/guild/design/equip", { slot: "tag_color", design: "gd_tag_sky" }, m);
    assert.deepEqual([member.status, member.body.error], [403, "not_officer"]);
    const wear = await call("equip", "/api/guild/design/equip", { slot: "tag_color", design: "gd_tag_sky" }, a);
    assert.deepEqual([wear.status, wear.body.message], [200, "The guild wears Sky now."]);
    const clear = await call("equip", "/api/guild/design/equip", { slot: "tag_color", design: null }, a);
    assert.deepEqual([clear.status, clear.body.message], [200, "Slot cleared."]);
    const badPrint = await call("print", "/api/guild/workshop/print", { skin: "s-ws-rust" }, a);
    assert.deepEqual([badPrint.status, badPrint.body.error], [400, "bad_body"]);
    const fee = await call("print", "/api/guild/workshop/print", { skin: "s-ws-rust", nickname: m.nick }, a);
    assert.deepEqual([fee.status, fee.body.error], [409, "print_fee"]);
  });
});

describe("POST /api/admin/players/:id/guild-exit (account deletion, GS §5.2)", () => {
  test("404 for non-admins, 403 for an admin outside INTEGRITY_WRITERS, the nickname typed; then the leave, audited", async () => {
    const a = await user();
    const d = await user();
    const g = await guild(a, [d]);
    const path = `/api/admin/players/${d.id}/guild-exit`;
    const plain = await call("exit", path, { confirmNickname: d.nick }, a, { id: d.id });
    assert.equal(plain.status, 404);
    await db.execute(sql`update users set role = 'admin' where id = ${a.id}::uuid`);
    const reader = await call("exit", path, { confirmNickname: d.nick }, a, { id: d.id });
    assert.deepEqual([reader.status, reader.body.error], [403, "read_only"]);
    process.env.INTEGRITY_WRITERS = a.id;
    const unconfirmed = await call("exit", path, { confirmNickname: "someone" }, a, { id: d.id });
    assert.deepEqual([unconfirmed.status, unconfirmed.body.error], [400, "confirm"]);
    const missing = await call("exit", `/api/admin/players/${randomUUID()}/guild-exit`, { confirmNickname: d.nick }, a, { id: randomUUID() });
    assert.equal(missing.status, 404);
    const ok = await call("exit", path, { confirmNickname: d.nick }, a, { id: d.id });
    assert.deepEqual(ok.body, { ok: true, guildId: g.id, disbanded: false });
    assert.equal(await roleOf(d), null);
    const span = await db.execute<{ reason: string }>(sql`select reason from guild_member_history where user_id = ${d.id}::uuid and ended_at is not null`);
    assert.equal(span.rows[0]!.reason, "account_deleted");
    const audit = await db.execute<{ action: string; target: string }>(sql`select action, target from admin_audit order by id desc limit 1`);
    assert.deepEqual(audit.rows[0], { action: "account_guild_exit", target: `user:${d.id}` });
  });
});
