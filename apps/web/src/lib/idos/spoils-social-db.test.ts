/**
 * Social tasks against the isolated `extract_test` database (needs migrations 021 + 022) with fake
 * Telegram / X / iDos: start → verify per kind, eligibility, the social budget, one post per account,
 * the Telegram binding, and the flush of a social grant (permanent quest: no CycleID, no daily draining).
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/idos/spoils-social-db.test.ts
 */
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { bindTelegram, handleTelegramUpdate, listSocialTasks, previewSocialTasks, startSocialTask, verifySocialTask } from "./spoils-social-db";
import { flushSpoilsGrants, enqueueSpoilsGrants, spoilsQuestInfo } from "./spoils-grants";
import { xCodeOf } from "./spoils-social";
import type { SpoilsConfig } from "./spoils-rules";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  await db.execute(sql`truncate table spoils_grants, spoils_grant_days, social_task_progress, social_tg_links, spoils_social_days`);
});

const CFG: SpoilsConfig = { enabled: true, minLevel: 3, minAgeH: 24, dailyGrants: 300, awardKey: "k" };
const NOW = new Date("2026-10-10T12:00:00Z");
const TICKET = "T".repeat(40);
const ENV = {
  SOCIAL_X_URL: "https://x.com/SpoilsGG",
  SOCIAL_TG_URL: "https://t.me/spoilsgg",
  SOCIAL_TG_CHAT_ID: "@spoilsgg",
  TELEGRAM_BOT_TOKEN: "123:abc",
  TELEGRAM_BOT_USERNAME: "SpoilsBot",
};
const at = (ms: number) => new Date(NOW.getTime() + ms);

async function player(opts: { idos?: boolean; ageH?: number; xp?: number } = {}): Promise<string> {
  const id = await makeUser(db);
  const created = new Date(NOW.getTime() - (opts.ageH ?? 48) * 3_600_000);
  await db.execute(sql`update users set created_at = ${created}, xp = ${opts.xp ?? 1_000_000},
    idos_user_id = ${opts.idos === false ? null : `8YECHSD4/idos_${id.slice(0, 8)}`} where id = ${id}`);
  return id;
}

function deps(now: Date, fetchImpl?: typeof fetch, env: Record<string, string> = ENV) {
  return { now, cfg: CFG, env, fetchImpl };
}

type Grant = { grant_id: string; metric: string; quest_slot: number; task_slot: number; amount_hint: number; status: string };
async function grants(userId: string): Promise<Grant[]> {
  const r = await db.execute<Grant>(sql`select grant_id, metric, quest_slot, task_slot, amount_hint, status from spoils_grants where user_id = ${userId} order by grant_id`);
  return r.rows.map((g) => ({ ...g, quest_slot: Number(g.quest_slot), task_slot: Number(g.task_slot), amount_hint: Number(g.amount_hint) }));
}

/** A fake web: oEmbed answers `oembedHtml` (or a status); Telegram getChatMember answers `tgStatus`. */
function fakeWeb(o: { oembedHtml?: string; oembedStatus?: number; author?: string; tgStatus?: string; tgOk?: boolean } = {}) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    if (url.startsWith("https://publish.twitter.com/oembed")) {
      const status = o.oembedStatus ?? 200;
      return new Response(JSON.stringify(status === 200 ? { html: o.oembedHtml ?? "", author_url: o.author ?? "https://twitter.com/raider" } : { error: "x" }), { status });
    }
    if (url.includes("/getChatMember")) {
      return new Response(JSON.stringify(o.tgOk === false ? { ok: false, description: "Bad Request: chat not found" } : { ok: true, result: { status: o.tgStatus ?? "member" } }), {
        status: o.tgOk === false ? 400 : 200,
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test("visit: Open, too early, then verify after 30 s → done + grant", async () => {
  const u = await player();
  assert.deepEqual(await verifySocialTask(db, u, "social_idos_like", {}, deps(NOW)), { ok: false, code: "not_started" });
  const s = await startSocialTask(db, u, "social_idos_like", deps(NOW));
  assert.ok(s.ok && s.remainingMs === 30_000 && s.url === "https://idosgames.com/app/8YECHSD4/");
  // A second Open keeps the first start.
  const s2 = await startSocialTask(db, u, "social_idos_like", deps(at(10_000)));
  assert.ok(s2.ok && s2.remainingMs === 20_000);
  assert.deepEqual(await verifySocialTask(db, u, "social_idos_like", {}, deps(at(29_000))), { ok: false, code: "too_early", remainingMs: 1_000 });
  assert.deepEqual(await verifySocialTask(db, u, "social_idos_like", {}, deps(at(30_000))), { ok: true, reward: 50 });
  assert.deepEqual(await verifySocialTask(db, u, "social_idos_like", {}, deps(at(31_000))), { ok: false, code: "already_done" });
  assert.deepEqual(await startSocialTask(db, u, "social_idos_like", deps(at(32_000))), { ok: false, code: "already_done" });
  assert.deepEqual(await grants(u), [
    { grant_id: `social:social_idos_like:${u}`, metric: "social_idos_like", quest_slot: 0, task_slot: -1, amount_hint: 50, status: "pending" },
  ]);
  const list = await listSocialTasks(db, u, deps(at(40_000)));
  const like = list!.tasks.find((t) => t.id === "social_idos_like")!;
  assert.deepEqual([like.state, like.grant], ["done", "pending"]);
  assert.equal(list!.tasks.find((t) => t.id === "social_tiktok_follow"), undefined, "no TikTok URL → hidden");
});

test("eligibility: unlinked, low level, new accounts can't start; the list says why", async () => {
  assert.deepEqual(await startSocialTask(db, await player({ idos: false }), "social_idos_like", deps(NOW)), { ok: false, code: "not_linked" });
  const low = await player({ xp: 0 });
  assert.deepEqual(await startSocialTask(db, low, "social_idos_like", deps(NOW)), { ok: false, code: "low_level" });
  assert.equal((await listSocialTasks(db, low, deps(NOW)))!.ineligible, "low_level");
  assert.deepEqual(await startSocialTask(db, await player({ ageH: 2 }), "social_idos_like", deps(NOW)), { ok: false, code: "too_new" });
  const u = await player();
  assert.deepEqual(await startSocialTask(db, u, "social_tiktok_follow", deps(NOW)), { ok: false, code: "unknown_task" });
  assert.deepEqual(await startSocialTask(db, u, "social_idos_like", { ...deps(NOW), cfg: { ...CFG, enabled: false } }), { ok: false, code: "disabled" });
  const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from social_task_progress`);
  assert.equal(Number(n.rows[0]!.n), 0);
});

test("social budget: separate from the daily-task budget; a full day keeps the task open", async () => {
  const env = { ...ENV, SPOILS_SOCIAL_DAILY_GRANTS: "1" };
  const a = await player();
  const b = await player();
  for (const u of [a, b]) await startSocialTask(db, u, "social_idos_like", deps(NOW, undefined, env));
  assert.deepEqual(await verifySocialTask(db, a, "social_idos_like", {}, deps(at(30_000), undefined, env)), { ok: true, reward: 50 });
  assert.deepEqual(await verifySocialTask(db, b, "social_idos_like", {}, deps(at(30_000), undefined, env)), { ok: false, code: "budget" });
  const st = await db.execute<{ status: string }>(sql`select status from social_task_progress where user_id = ${b}`);
  assert.equal(st.rows[0]!.status, "started");
  const days = await db.execute(sql`select 1 from spoils_grant_days`);
  assert.equal(days.rows.length, 0, "the daily-task budget is untouched");
  // The next UTC day has room again.
  assert.deepEqual(await verifySocialTask(db, b, "social_idos_like", {}, deps(new Date("2026-10-11T00:10:00Z"), undefined, env)), { ok: true, reward: 50 });
});

test("x_post: oEmbed must carry the player's code; one post and one X author per account", async () => {
  const u = await player();
  const code = xCodeOf(u);
  const list = await listSocialTasks(db, u, deps(NOW));
  const xt = list!.tasks.find((t) => t.id === "social_x_post")!;
  assert.equal(xt.xCode, code);
  assert.ok(decodeURIComponent(xt.intentUrl!).includes(code));
  const url = "https://x.com/raider/status/1844000000000000001?s=20";
  assert.deepEqual(await verifySocialTask(db, u, "social_x_post", { url: "https://x.com/raider" }, deps(NOW)), { ok: false, code: "bad_url" });
  assert.deepEqual(await verifySocialTask(db, u, "social_x_post", { url }, deps(NOW, fakeWeb({ oembedStatus: 404 }).fetchImpl)), { ok: false, code: "post_not_found" });
  assert.deepEqual(await verifySocialTask(db, u, "social_x_post", { url }, deps(NOW, fakeWeb({ oembedStatus: 503 }).fetchImpl)), { ok: false, code: "unavailable" });
  assert.deepEqual(await verifySocialTask(db, u, "social_x_post", { url }, deps(NOW, fakeWeb({ oembedHtml: "<p>no code here</p>" }).fetchImpl)), { ok: false, code: "code_missing" });
  const web = fakeWeb({ oembedHtml: `<blockquote><p>Loot! @SpoilsGG https://spoils.gg ${code}</p></blockquote>` });
  assert.deepEqual(await verifySocialTask(db, u, "social_x_post", { url }, deps(NOW, web.fetchImpl)), { ok: true, reward: 300 });
  assert.ok(web.calls[0]!.includes(encodeURIComponent("https://twitter.com/raider/status/1844000000000000001")));
  assert.ok(web.calls[0]!.includes("omit_script=1"));
  const p = await db.execute<{ proof: string; x_status_id: string; x_author: string }>(sql`select proof, x_status_id, x_author from social_task_progress where user_id = ${u}`);
  assert.deepEqual(p.rows[0], { proof: "https://twitter.com/raider/status/1844000000000000001", x_status_id: "1844000000000000001", x_author: "x.com/raider" });

  // Another account: the same post is refused before any fetch; the same X author too.
  const v = await player();
  const web2 = fakeWeb({ oembedHtml: `<p>${xCodeOf(v)}</p>` });
  assert.deepEqual(await verifySocialTask(db, v, "social_x_post", { url: "https://twitter.com/raider/status/1844000000000000001" }, deps(NOW, web2.fetchImpl)), {
    ok: false,
    code: "post_used",
  });
  assert.equal(web2.calls.length, 0);
  assert.deepEqual(await verifySocialTask(db, v, "social_x_post", { url: "https://x.com/raider/status/2" }, deps(NOW, web2.fetchImpl)), { ok: false, code: "author_used" });
  assert.deepEqual(
    await verifySocialTask(db, v, "social_x_post", { url: "https://x.com/other/status/3" }, deps(NOW, fakeWeb({ oembedHtml: `<p>${xCodeOf(v)}</p>`, author: "https://twitter.com/other" }).fetchImpl)),
    { ok: true, reward: 300 },
  );
});

test("telegram: code → /start binds (one Telegram user per account) → membership check", async () => {
  const u = await player();
  assert.deepEqual(await verifySocialTask(db, u, "social_tg_join", {}, deps(NOW)), { ok: false, code: "tg_not_bound" });
  const s = await startSocialTask(db, u, "social_tg_join", deps(NOW));
  assert.ok(s.ok && s.tgLink);
  const code = new URL(s.tgLink!).searchParams.get("start")!;
  assert.equal((await startSocialTask(db, u, "social_tg_join", deps(NOW)) as { tgLink: string }).tgLink, s.tgLink, "one code per account");

  const web = fakeWeb();
  const upd = (from: number, text: string, type = "private") => ({ update_id: 1, message: { message_id: 1, text, from: { id: from, is_bot: false }, chat: { id: from, type } } });
  assert.equal(await handleTelegramUpdate(db, upd(777, `/start ${code}`, "group"), { env: ENV, fetchImpl: web.fetchImpl }), "ignored");
  assert.equal(await handleTelegramUpdate(db, upd(777, "/start NOPE1234"), { env: ENV, fetchImpl: web.fetchImpl }), "unknown_code");
  assert.equal(await handleTelegramUpdate(db, upd(777, `/start ${code}`), { env: ENV, fetchImpl: web.fetchImpl }), "bound");
  assert.ok(web.calls.some((c) => c.endsWith("/sendMessage")));
  assert.equal(await handleTelegramUpdate(db, upd(777, `/start ${code}`), { env: ENV, fetchImpl: web.fetchImpl }), "already");
  assert.equal(await handleTelegramUpdate(db, upd(888, `/start ${code}`), { env: ENV, fetchImpl: web.fetchImpl }), "taken");
  // The same Telegram user can't bind a second account.
  const v = await player();
  const sv = await startSocialTask(db, v, "social_tg_join", deps(NOW));
  assert.equal(await bindTelegram(db, new URL((sv as { tgLink: string }).tgLink).searchParams.get("start")!, 777), "taken");

  assert.deepEqual(await verifySocialTask(db, u, "social_tg_join", {}, deps(NOW, fakeWeb({ tgStatus: "left" }).fetchImpl)), { ok: false, code: "tg_not_member" });
  assert.deepEqual(await verifySocialTask(db, u, "social_tg_join", {}, deps(NOW, fakeWeb({ tgOk: false }).fetchImpl)), { ok: false, code: "unavailable" });
  const ok = fakeWeb({ tgStatus: "member" });
  assert.deepEqual(await verifySocialTask(db, u, "social_tg_join", {}, deps(NOW, ok.fetchImpl)), { ok: true, reward: 300 });
  assert.ok(ok.calls[0]!.includes("chat_id=%40spoilsgg") && ok.calls[0]!.includes("user_id=777"));
  const t = (await listSocialTasks(db, u, deps(NOW)))!.tasks.find((x) => x.id === "social_tg_join")!;
  assert.deepEqual([t.state, t.tgBound], ["done", true]);
});

test("flush: a social grant claims its permanent quest without a CycleID and doesn't block the daily ranks", async () => {
  const u = await player();
  await startSocialTask(db, u, "social_idos_like", deps(NOW));
  await verifySocialTask(db, u, "social_idos_like", {}, deps(at(30_000)));
  await startSocialTask(db, u, "social_idos_follow", deps(NOW));
  await verifySocialTask(db, u, "social_idos_follow", {}, deps(at(30_000)));
  // A daily-task grant of rank 1 the same day.
  await db.transaction(async (tx) => {
    await tx.execute(sql`insert into quest_log (user_id, day, slot, quest_id, xp, at) values (${u}, '2026-10-10', 0, 'extract_twice', 100, ${NOW})`);
    await enqueueSpoilsGrants(tx, u, [{ slot: 0, id: "extract_twice" }], 5, NOW, CFG);
  });
  const info = await spoilsQuestInfo(db, u, "2026-10-10", [], 5, NOW, CFG);
  assert.equal(info!.waiting, 3);
  assert.deepEqual(Object.keys(info!.today), ["0"], "social grants are not daily-task slots");
  assert.equal(info!.nextReward, 200, "social tasks don't count in the daily order");

  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const path = url.includes("CloudCode/Execute") ? "execute" : "claim";
    calls.push({ path, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    const body = path === "execute" ? { Success: true, Data: { FunctionResult: { ok: true } } } : { Success: true, Data: { Resources: { Grant: { Standard: { Entries: [{ CurrencyID: "Main", Amount: 50 }] } } } } };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const r = await flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: at(60_000), fetchImpl });
  assert.equal(r.claimed, 3);
  const claims = calls.filter((c) => c.path === "claim").map((c) => c.body);
  const social = claims.filter((b) => String(b.QuestID).startsWith("social_"));
  assert.equal(social.length, 2);
  assert.ok(social.every((b) => !("CycleID" in b)));
  assert.equal(claims.find((b) => b.QuestID === "spoils_slot1")!.CycleID, "daily");
  const ex = calls.filter((c) => c.path === "execute").map((c) => c.body.FunctionParameter as Record<string, unknown>);
  assert.ok(ex.some((p) => p.metric === "social_idos_like" && p.grantId === `social:social_idos_like:${u}` && p.value === 1));
  assert.deepEqual((await grants(u)).map((g) => g.status), ["claimed", "claimed", "claimed"]);
});

test("flush: a social grant left `sent` on an earlier day is retried, not failed as a missed cycle", async () => {
  const u = await player();
  await startSocialTask(db, u, "social_idos_like", deps(NOW));
  await verifySocialTask(db, u, "social_idos_like", {}, deps(at(30_000)));
  await db.execute(sql`update spoils_grants set status = 'sent', sent_day = '2026-10-08'`);
  const fetchImpl = (async () => new Response(JSON.stringify({ Success: true, Data: { Resources: {} } }), { status: 200 })) as unknown as typeof fetch;
  await flushSpoilsGrants(db, u, TICKET, { cfg: CFG, now: at(60_000), fetchImpl });
  const g = await db.execute<{ status: string; attempts: number }>(sql`select status, attempts from spoils_grants where user_id = ${u}`);
  assert.deepEqual([g.rows[0]!.status, Number(g.rows[0]!.attempts)], ["sent", 1]);
});

test("guest preview: the configured tasks and rewards, all open, locked as \"guest\", no links or codes", () => {
  const p = previewSocialTasks(deps(NOW));
  assert.equal(p.enabled, true);
  assert.equal(p.ineligible, "guest");
  assert.ok(p.tasks.length > 0);
  for (const t of p.tasks) {
    assert.deepEqual([t.state, t.url, t.grant, t.xCode, t.tgLink], ["open", "", null, undefined, undefined]);
    assert.ok(t.reward > 0);
  }
  assert.deepEqual(previewSocialTasks({ ...deps(NOW), cfg: { ...CFG, enabled: false } }).tasks, []);
});
