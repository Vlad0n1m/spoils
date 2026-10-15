/**
 * WP-12 B-7 and the workshop (docs/GUILD_SEASON_RULES.md §4.6) against the package's test database, through the
 * real payment rails (lib/spoils-pay: an intent, paid from a fake iDos balance, the registered grant handler):
 * a design is refused without Vlad's price; priced, the leader or an officer buys it (50/50 splits, one live
 * order per guild and design), the grant gives it to the guild once; a slot takes only an owned design of its
 * kind once the base level opened it, and the look shows on the guild tab, the public page and the Join list.
 * The workshop prints only with its tier and a fee: the BP leave the store at the start (oil reserve kept),
 * the grant gives the member the skin (pass_unlocks 'workshop', bound, wearable), and an unpaid print gives
 * its BP back. Also the officer-cap sweep (GS §4.2) and the account deletion's guild exit (GS §5.2).
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_12_guild_base \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/guild/cosmetics.test.ts
 */
process.env.GAME_SERVER_HMAC_SECRET ??= "guild-cosmetics-test-secret-0123456789abcdef";
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";
process.env.SESSION_SECRET ??= "guild-cosmetics-test-session-secret-0123456789";

import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { Keypair } from "@solana/web3.js";
import { BASE, SEASON_RULES, baseLevel, guildDesign, printBp, rationOilBp, unlockedCosmetics, workshopSkins } from "@extract/shared";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import type { payLegs } from "../idos/store-pay";
import { grantedOf } from "../pass/pass";
import { guildSeasonStanding, seasonLeaderboard } from "../season/points";
import type { SeasonInfo } from "../season/config";
import type { SpoilsPayConfig } from "../spoils-pay/config";
import { payIntentWithIdos } from "../spoils-pay/ledger";
import { getBasePoll, getBaseState } from "./base";
import { countQueries } from "../test/count-queries";
import { equipDesign, returnDeadOrders, startDesignBuy, startPrint } from "./cosmetics";
import { foundGuild, getGuildState, guildAction, publicGuild, searchGuilds, type GuildAction, type GuildActionInput } from "./guild";
import { exitForAccountDeletion, officerCapSweep } from "./members";

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));

const H = 3_600_000;
const DAY = 24 * H;
const END = Date.UTC(2027, 0, 22);
const START = END - SEASON_RULES.LENGTH_DAYS * DAY;
const NOW = START + 40 * DAY + 12 * H;
const SEASON: SeasonInfo = {
  id: "s1", pointsId: "s1", name: "Season 1", startsAt: null, endsAt: END, preseason: false,
  rosterLockAt: END - SEASON_RULES.ROSTER_LOCK_DAYS * DAY, status: "live", rulesVersion: "", rulesSha256: null,
};
const MINT = "2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos";
const addr = () => Keypair.generate().publicKey.toBase58();
const CFG: SpoilsPayConfig = { mint: MINT, decimals: 6, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rpcUrl: "http://fake", seasonId: "s1", wallets: { owner: addr(), pool: addr() } };
/** $1 = 250 000 SPOILS. */
const PRICE = { usd: 0.000004, at: NOW };
const PAY = { cfg: CFG, price: async () => PRICE, now: () => new Date(NOW), samples: null };
const PLAYER = { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) };
const fakePay = (async (_p, _orderId, legs) => {
  const total = legs.reduce((s, l) => s + l.spoils, 0);
  return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
}) as typeof payLegs;

const ENV = { end: process.env.SPOILS_SEASON_END, pre: process.env.SPOILS_PRESEASON, id: process.env.SPOILS_SEASON_ID };
beforeEach(async () => {
  process.env.SPOILS_SEASON_END = new Date(END).toISOString();
  process.env.SPOILS_PRESEASON = "0";
  process.env.SPOILS_SEASON_ID = "s1";
  await db.execute(sql`truncate table spoils_pay_splits, spoils_payments, spoils_intents, spoils_season_pool, pass_unlocks cascade`);
  await resetDb(db);
  await db.execute(sql`truncate table guilds, season_points, season_guild_weeks restart identity cascade`);
});
afterEach(() => {
  for (const [k, v] of [["SPOILS_SEASON_END", ENV.end], ["SPOILS_PRESEASON", ENV.pre], ["SPOILS_SEASON_ID", ENV.id]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

interface U {
  id: string;
  nick: string;
}
async function user(): Promise<U> {
  const nick = `u${randomUUID().slice(0, 8)}`;
  const id = (await makeUser(db, nick)).toLowerCase();
  await db.execute(sql`update users set level = 12, created_at = ${new Date(NOW - 30 * DAY)} where id = ${id}::uuid`);
  return { id, nick };
}
const act = (u: U, action: GuildAction, input: GuildActionInput = {}, now = NOW) => guildAction(db, u.id, action, input, now);
/** Tags unique within the file (a prefix and a base-36 counter): three random hex digits collided now and then
 * (4 096 tags, a dozen guilds per test) and failed a founding with tag_taken. */
let tagSeq = 0;
const nextTag = (prefix: string): string => `${prefix}${(tagSeq++).toString(36).toUpperCase().padStart(3, "0")}`;
async function guild(leader: U, members: U[] = [], tag = nextTag("G")): Promise<{ id: string; tag: string }> {
  const at = NOW - 30 * DAY;
  const g = await db.transaction((tx) => foundGuild(tx, leader.id, `Crew ${tag}`, tag, at));
  assert.ok((await act(leader, "settings", { joinMode: "open" }, at)).ok);
  for (const m of members) assert.ok((await act(m, "join", { tag }, at)).ok);
  return { id: g.id.toLowerCase(), tag };
}
const setLevel = (guildId: string, level: number) => db.execute(sql`update guild_bases set level = ${level} where guild_id = ${guildId}::uuid`);
const store = (guildId: string, bp: Partial<Record<string, number>>) =>
  Promise.all(Object.entries(bp).map(([r, v]) => db.execute(sql`
    insert into guild_base_store (guild_id, resource, bp) values (${guildId}::uuid, ${r}, ${v})
    on conflict (guild_id, resource) do update set bp = excluded.bp`)));
const storeOf = async (guildId: string) => {
  const r = await db.execute<{ resource: string; bp: string }>(sql`select resource, bp from guild_base_store where guild_id = ${guildId}::uuid`);
  return Object.fromEntries(r.rows.map((x) => [x.resource, Number(x.bp)]));
};
const logKinds = async (guildId: string) =>
  (await db.execute<{ kind: string }>(sql`select kind from guild_base_log where guild_id = ${guildId}::uuid order by id`)).rows.map((x) => x.kind);
const pay = (u: U, intentId: string) => payIntentWithIdos(db, u.id, PLAYER, intentId, { pay: fakePay, now: () => new Date(NOW) });

describe("B-7 designs: bought for SPOILS by the guild, worn in the slots the base opened", () => {
  test("no price → not sold; priced → the leader's intent (50/50), one live order per design, the grant gives it to the guild once", async () => {
    const a = await user();
    const o = await user();
    const m = await user();
    const g = await guild(a, [o, m]);
    assert.ok((await act(a, "promote", { nickname: o.nick })).ok);
    assert.deepEqual(await startDesignBuy(db, a.id, "gd_tag_sky", NOW, PAY), { ok: false, code: "design_off_sale" }, "the catalog has no price yet (Vlad's)");
    assert.deepEqual(await startDesignBuy(db, a.id, "gd_nope", NOW, PAY), { ok: false, code: "design_unknown" });
    const priced = { ...PAY, usdCents: 200 };
    assert.deepEqual(await startDesignBuy(db, m.id, "gd_tag_sky", NOW, priced), { ok: false, code: "not_officer" });
    const r = await startDesignBuy(db, a.id, "gd_tag_sky", NOW, priced);
    assert.ok(r.ok);
    assert.equal(r.intent.reason, "guild_design");
    assert.equal(r.intent.spoils, "500000");
    assert.deepEqual(r.intent.splits.map((s) => [s.kind, s.spoils]), [["owner", "250000"], ["pool", "250000"]]);
    assert.equal((await startDesignBuy(db, a.id, "gd_tag_sky", NOW, priced) as { intent: { id: string } }).intent.id, r.intent.id, "a retry gets the same intent");
    assert.deepEqual(await startDesignBuy(db, o.id, "gd_tag_sky", NOW, priced), { ok: false, code: "cosmetic_pending" });
    assert.equal((await pay(a, r.intent.id)).status, "granted");
    const owned = await db.execute<{ design_id: string; bought_by: string }>(sql`select design_id, bought_by::text as bought_by from guild_designs where guild_id = ${g.id}::uuid`);
    assert.deepEqual(owned.rows.map((x) => [x.design_id, x.bought_by]), [["gd_tag_sky", a.id]]);
    assert.deepEqual(await logKinds(g.id), ["design"]);
    assert.deepEqual(await startDesignBuy(db, o.id, "gd_tag_sky", NOW, priced), { ok: false, code: "design_owned" });
    // Paying again changes nothing.
    assert.equal((await pay(a, r.intent.id)).status, "granted");
    assert.equal((await db.execute(sql`select 1 from guild_designs where guild_id = ${g.id}::uuid`)).rows.length, 1);
  });

  test("a disband closes the unpaid orders (the intents can no longer be paid, a print's BP go back); a design payment already under way stays on record for a refund", async () => {
    const a = await user();
    const o = await user();
    const m = await user();
    const g = await guild(a, [o, m]);
    assert.ok((await act(a, "promote", { nickname: o.nick })).ok);
    await setLevel(g.id, 4);
    const keep = rationOilBp(4, 3, BASE.UPGRADE_KEEP_OIL_DAYS);
    await store(g.id, { oil: keep, scrap: printBp(1) });
    const priced = { ...PAY, usdCents: 200 };
    const idle = await startDesignBuy(db, o.id, "gd_tag_sky", NOW, priced);
    const underWay = await startDesignBuy(db, a.id, "gd_emb_skull", NOW, priced);
    const print = await startPrint(db, a.id, workshopSkins().find((s) => s.workshop === 1)!.id, m.nick, NOW, { ...PAY, fee: 100 });
    assert.ok(idle.ok && underWay.ok && print.ok);
    if (!idle.ok || !underWay.ok || !print.ok) return;
    assert.deepEqual(await storeOf(g.id), { oil: keep, scrap: 0 });
    // The leader's iDos payment of the emblem has started (its backend is chosen) when the guild goes.
    await db.execute(sql`update spoils_intents set backend = 'idos' where id = ${underWay.intent.id}::uuid`);
    const r = await act(a, "disband", {}, NOW + 60_000);
    assert.ok(r.ok && r.runAt === undefined, "no season points: at once");
    const st = await db.execute<{ id: string; status: string }>(sql`
      select id::text as id, status from spoils_intents where id in (${idle.intent.id}::uuid, ${underWay.intent.id}::uuid, ${print.intent.id}::uuid)`);
    const statusOf = (id: string) => st.rows.find((x) => x.id === id)!.status;
    assert.deepEqual([statusOf(idle.intent.id), statusOf(print.intent.id), statusOf(underWay.intent.id)], ["cancelled", "cancelled", "pending"]);
    await assert.rejects(pay(o, idle.intent.id), /cancelled/, "an order of a disbanded guild can no longer be paid");
    assert.deepEqual(await storeOf(g.id), { oil: keep, scrap: printBp(1) }, "the print's BP are back in the (archived) store");
    // The payment under way lands: nothing to deliver to a disbanded guild — paid, not granted, the error on record.
    assert.equal((await pay(a, underWay.intent.id)).status, "paid");
    const it = await db.execute<{ status: string; grant_error: string | null }>(sql`select status, grant_error from spoils_intents where id = ${underWay.intent.id}::uuid`);
    assert.deepEqual(it.rows[0], { status: "paid", grant_error: "guild_disbanded" });
    assert.equal((await db.execute(sql`select 1 from guild_designs where guild_id = ${g.id}::uuid`)).rows.length, 0);
  });

  test("a late payment for a design the guild got through another order is not swallowed: paid, not granted, on record for a refund", async () => {
    const a = await user();
    const o = await user();
    const g = await guild(a, [o]);
    assert.ok((await act(a, "promote", { nickname: o.nick })).ok);
    const priced = { ...PAY, usdCents: 200 };
    const first = await startDesignBuy(db, o.id, "gd_tag_sky", NOW, priced);
    assert.ok(first.ok);
    if (!first.ok) return;
    // The officer's iDos payment took one leg and stalled past its price and the grace: the order is dead.
    await db.execute(sql`update spoils_intents set backend = 'idos', idos_legs = ${JSON.stringify({ "100k": { debited: 1, ok: true } })}::jsonb,
      expires_at = ${new Date(NOW - 2 * H)} where id = ${first.intent.id}::uuid`);
    const second = await startDesignBuy(db, a.id, "gd_tag_sky", NOW, priced);
    assert.ok(second.ok, "the dead order no longer holds the design");
    if (!second.ok) return;
    assert.equal((await pay(a, second.intent.id)).status, "granted");
    // The stalled payment completes after all.
    assert.equal((await pay(o, first.intent.id)).status, "paid");
    const it = await db.execute<{ status: string; grant_error: string | null }>(sql`select status, grant_error from spoils_intents where id = ${first.intent.id}::uuid`);
    assert.deepEqual(it.rows[0], { status: "paid", grant_error: "design_owned" });
    const owned = await db.execute<{ bought_by: string }>(sql`select bought_by::text as bought_by from guild_designs where guild_id = ${g.id}::uuid`);
    assert.deepEqual(owned.rows.map((x) => x.bought_by), [a.id]);
    assert.deepEqual(await logKinds(g.id), ["design"]);
    // Its order stays pending with a paid intent: the cron's sweep does not pick the guild up again and again.
    const picked = await countQueries(() => returnDeadOrders(db, NOW + DAY));
    assert.equal(picked.out, 0);
    assert.equal(picked.queries.length, 1, "one query: no guild with an order that can still die");
  });

  test("a slot opens with the base level and takes only an owned design of its kind; the look shows on the tab, the page and the list", async () => {
    const a = await user();
    const m = await user();
    const g = await guild(a, [m]);
    await db.execute(sql`insert into guild_designs (guild_id, design_id) values (${g.id}::uuid, 'gd_tag_sky'), (${g.id}::uuid, 'gd_emb_bolt')`);
    assert.deepEqual(await equipDesign(db, a.id, "tag_color", "gd_tag_sky", NOW), { ok: false, code: "slot_locked" }, "L1: no tag colour slot yet");
    await setLevel(g.id, 3);
    assert.deepEqual(await equipDesign(db, m.id, "tag_color", "gd_tag_sky", NOW), { ok: false, code: "not_officer" });
    assert.deepEqual(await equipDesign(db, a.id, "tag_color", "gd_tag_gold", NOW), { ok: false, code: "design_not_owned" });
    assert.deepEqual(await equipDesign(db, a.id, "emblem", "gd_tag_sky", NOW), { ok: false, code: "design_unknown" }, "a tag colour is not an emblem");
    assert.deepEqual(await equipDesign(db, a.id, "tag_color", "gd_tag_sky", NOW), { ok: true, name: "Sky" });
    assert.deepEqual(await equipDesign(db, a.id, "emblem", "gd_emb_bolt", NOW), { ok: true, name: "Live Wire" });
    const sky = guildDesign("gd_tag_sky")!.hex;
    const look = (await getGuildState(db, m.id, NOW)).guild!.look;
    assert.equal(look.tagColor, sky);
    assert.deepEqual(look.emblem, { hex: guildDesign("gd_emb_bolt")!.hex, glyph: "bolt" });
    assert.equal((await publicGuild(db, g.tag))!.look.tagColor, sky);
    assert.equal((await searchGuilds(db, g.tag)).find((x) => x.tag === g.tag)!.look.tagColor, sky);
    const base = (await getBaseState(db, a.id, NOW, SEASON))!;
    const slot = base.cosmetics.slots.find((s) => s.slot === "tag_color")!;
    assert.equal(slot.worn, "gd_tag_sky");
    assert.ok(slot.designs.find((d) => d.id === "gd_tag_sky")!.owned);
    assert.equal(slot.designs.find((d) => d.id === "gd_tag_gold")!.off, "Price not set yet");
    assert.equal(base.cosmetics.slots.find((s) => s.slot === "flag")!.opensLabel, "Opens at Lv 4 · Depot");
    assert.deepEqual(await equipDesign(db, a.id, "tag_color", null, NOW), { ok: true, name: null });
    assert.equal((await getGuildState(db, m.id, NOW)).guild!.look.tagColor, null);
    assert.deepEqual(await logKinds(g.id), ["equip", "equip", "equip"]);
  });
});

describe("the workshop (GS §4.6): base BP + a SPOILS fee, the skin bound to the member", () => {
  const rust = () => workshopSkins().find((s) => s.workshop === 1)!;
  const gilded = () => workshopSkins().find((s) => s.workshop === 2)!;

  test("no fee → nothing prints; the tier gates the skins; the BP leave at the start and the paid grant gives the member the skin", async () => {
    const a = await user();
    const m = await user();
    const g = await guild(a, [m]);
    assert.deepEqual(await startPrint(db, a.id, rust().id, m.nick, NOW, PAY), { ok: false, code: "print_fee" }, "Vlad's fee is not set");
    const withFee = { ...PAY, fee: 100 };
    assert.deepEqual(await startPrint(db, a.id, rust().id, m.nick, NOW, withFee), { ok: false, code: "print_workshop" }, "L1: no workshop");
    await setLevel(g.id, 4);
    assert.deepEqual(await startPrint(db, a.id, gilded().id, m.nick, NOW, withFee), { ok: false, code: "print_workshop" }, "Workshop I prints tier 1 only");
    assert.deepEqual(await startPrint(db, m.id, rust().id, a.nick, NOW, withFee), { ok: false, code: "not_officer" });
    assert.deepEqual(await startPrint(db, a.id, rust().id, m.nick, NOW, withFee), { ok: false, code: "not_enough_bp" });
    const keep = rationOilBp(4, 2, BASE.UPGRADE_KEEP_OIL_DAYS);
    await store(g.id, { oil: keep + 10, scrap: printBp(1) - 10 });
    const r = await startPrint(db, a.id, rust().id, m.nick, NOW, withFee);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.intent.reason, "guild_print");
    assert.deepEqual(await storeOf(g.id), { oil: keep, scrap: 0 }, "scrap first, oil last, the week of ration oil kept");
    const base = (await getBaseState(db, a.id, NOW, SEASON))!;
    assert.deepEqual(base.cosmetics.orders.map((o) => [o.kind, o.itemId, o.nickname]), [["print", rust().id, m.nick]]);
    assert.equal(base.cosmetics.workshop.label, "Workshop I");
    assert.equal((await pay(a, r.intent.id)).status, "granted");
    assert.ok((await grantedOf(db, m.id)).has(rust().id), "the member owns it (pass_unlocks 'workshop')");
    assert.ok(unlockedCosmetics(12, 0, await grantedOf(db, m.id)).includes(rust().id), "wearable like any skin");
    assert.equal((await db.execute<{ source: string }>(sql`select source from pass_unlocks where user_id = ${m.id}::uuid`)).rows[0]!.source, "workshop");
    assert.deepEqual(await startPrint(db, a.id, rust().id, m.nick, NOW, withFee), { ok: false, code: "print_owned" });
    assert.deepEqual(await logKinds(g.id), ["print"]);
  });

  test("an unpaid print gives its BP back (the base read and the cron); the oil reserve is never spent", async () => {
    const a = await user();
    const g = await guild(a, []);
    await setLevel(g.id, 6);
    const keep = rationOilBp(6, 1, BASE.UPGRADE_KEEP_OIL_DAYS);
    await store(g.id, { oil: keep + printBp(2) - 1 });
    const withFee = { ...PAY, fee: 100 };
    assert.deepEqual(await startPrint(db, a.id, gilded().id, a.nick, NOW, withFee), { ok: false, code: "oil_reserve" });
    await store(g.id, { oil: keep, water: printBp(2) });
    const r = await startPrint(db, a.id, gilded().id, a.nick, NOW, withFee);
    assert.ok(r.ok);
    assert.deepEqual(await storeOf(g.id), { oil: keep, water: 0 });
    // Still payable: nothing comes back.
    assert.equal(await returnDeadOrders(db, NOW + 60_000), 0);
    await db.execute(sql`update spoils_intents set expires_at = ${new Date(NOW - H)} where id = ${r.intent.id}::uuid`);
    assert.equal(await returnDeadOrders(db, NOW), 1);
    assert.deepEqual(await storeOf(g.id), { oil: keep, water: printBp(2) });
    assert.equal(await returnDeadOrders(db, NOW), 0, "once");
    const base = (await getBaseState(db, a.id, NOW, SEASON))!;
    assert.match(base.log[0]!.text, /was not paid/);
    assert.equal(base.cosmetics.orders.length, 0);
  });

  test("while a print waits for its payment the Base poll takes no lock and writes nothing; once it died, the poll gives the BP back", async () => {
    const a = await user();
    const g = await guild(a, []);
    await setLevel(g.id, 6);
    const keep = rationOilBp(6, 1, BASE.UPGRADE_KEEP_OIL_DAYS);
    await store(g.id, { oil: keep, water: printBp(2) });
    const r = await startPrint(db, a.id, gilded().id, a.nick, NOW, { ...PAY, fee: 100 });
    assert.ok(r.ok);
    if (!r.ok) return;
    const live = await countQueries(() => getBasePoll(db, a.id, NOW + 60_000, SEASON));
    assert.deepEqual(live.writes, [], "a live order: no guild lock every 15 s");
    await db.execute(sql`update spoils_intents set expires_at = ${new Date(NOW - H)} where id = ${r.intent.id}::uuid`);
    const dead = await countQueries(() => getBasePoll(db, a.id, NOW, SEASON));
    assert.ok(dead.writes.some((q) => /^\s*begin/i.test(q)), "the dead order closes under the guild lock");
    assert.deepEqual(await storeOf(g.id), { oil: keep, water: printBp(2) });
  });
});

describe("GS §4.2 and §5.2 on existing guilds and accounts", () => {
  test("the officer-cap sweep steps the newest officers past the cap down, with a chat line; then nothing", async () => {
    const a = await user();
    const os = [await user(), await user(), await user(), await user(), await user()];
    const g = await guild(a, os);
    // From before the cap: five officers at L1 (cap 3), joined one after another.
    for (const [i, o] of os.entries()) {
      await db.execute(sql`update guild_members set role = 'officer', joined_at = ${new Date(NOW - (20 - i) * DAY)} where user_id = ${o.id}::uuid`);
    }
    const cap = baseLevel(1).officers;
    assert.equal(await officerCapSweep(db, NOW), os.length - cap);
    const roles = await db.execute<{ user_id: string; role: string }>(sql`select user_id::text as user_id, role from guild_members where guild_id = ${g.id}::uuid`);
    const roleOf = (u: U) => roles.rows.find((x) => x.user_id === u.id)!.role;
    assert.deepEqual(os.map(roleOf), ["officer", "officer", "officer", "member", "member"], "the longest-standing keep the rank");
    const chat = await db.execute<{ body: string }>(sql`select body from chat_messages where channel = ${`guild:${g.id}`} and body like '%no officer seat%'`);
    assert.equal(chat.rows.length, 2);
    assert.equal(await officerCapSweep(db, NOW + H), 0);
    // A higher base level holds more: nothing to do there.
    const b = await user();
    const ps = [await user(), await user(), await user(), await user()];
    const h = await guild(b, ps);
    await setLevel(h.id, 3);
    for (const p of ps) await db.execute(sql`update guild_members set role = 'officer' where user_id = ${p.id}::uuid`);
    assert.equal(await officerCapSweep(db, NOW), 0);
  });

  test("an account deletion leaves the guild as a leave (out of the score before the lock), a leader hands over, the last one disbands", async () => {
    const a = await user();
    const d = await user();
    const m = await user();
    const g = await guild(a, [d, m]);
    for (const [u, pts] of [[a, 100], [d, 40]] as const) {
      await db.execute(sql`insert into season_points (season_id, guild_id, user_id, source, ref_id, raw_points, points, week, at)
        values ('s1', ${g.id}::uuid, ${u.id}::uuid, 'extract', ${randomUUID()}, ${pts}, ${pts}, '2026-11-23', ${new Date(NOW - DAY)})`);
    }
    await db.execute(sql`insert into season_guild_weeks (season_id, guild_id, week, points, bonus) values ('s1', ${g.id}::uuid, '2026-11-23', 140, 0)`);
    const other = await user();
    const g2 = await guild(other, []);
    await db.execute(sql`insert into guild_requests (guild_id, user_id) values (${g2.id}::uuid, ${d.id}::uuid)`);
    // An invite the deleted account sent as an officer of g (from_id) goes too.
    const invited = await user();
    await db.execute(sql`insert into guild_invites (guild_id, to_id, from_id, expires_at) values (${g.id}::uuid, ${invited.id}::uuid, ${d.id}::uuid, ${new Date(NOW + DAY)})`);
    assert.deepEqual(await exitForAccountDeletion(db, d.id, NOW), { guildId: g.id, disbanded: false });
    const span = await db.execute<{ end: string; reason: string }>(sql`select "end", reason from guild_member_history where user_id = ${d.id}::uuid and ended_at is not null`);
    assert.deepEqual(span.rows.map((x) => [x.end, x.reason]), [["left", "account_deleted"]]);
    assert.equal((await db.execute(sql`select 1 from guild_requests where user_id = ${d.id}::uuid`)).rows.length, 0);
    assert.equal((await db.execute(sql`select 1 from guild_invites where from_id = ${d.id}::uuid`)).rows.length, 0);
    assert.equal((await db.execute(sql`select 1 from guild_cooldowns where user_id = ${d.id}::uuid`)).rows.length, 0, "no leave pause");
    const board = await seasonLeaderboard(db, SEASON, null, 10, NOW + H);
    assert.equal(board.rows.find((x) => x.tag === g.tag)!.points, 100, "the deleted account's points left the score (M-4)");
    assert.ok(!(await guildSeasonStanding(db, SEASON, g.id, a.id, NOW + H)).members.some((x) => x.nickname === d.nick));
    // The leader's deletion hands the lead over.
    assert.deepEqual(await exitForAccountDeletion(db, a.id, NOW + H), { guildId: g.id, disbanded: false });
    assert.equal((await db.execute<{ role: string }>(sql`select role from guild_members where user_id = ${m.id}::uuid`)).rows[0]!.role, "leader");
    // The last member of a guild with season points cannot leave — but a deletion is never refused: it disbands.
    assert.deepEqual(await guildAction(db, m.id, "leave", {}, NOW + 2 * H), { ok: false, code: "last_member" });
    assert.deepEqual(await exitForAccountDeletion(db, m.id, NOW + 2 * H), { guildId: g.id, disbanded: true });
    assert.ok((await db.execute(sql`select 1 from guilds where id = ${g.id}::uuid and disbanded_at is not null`)).rows.length === 1);
    assert.equal((await db.execute(sql`select 1 from guild_tag_holds where tag = ${g.tag}`)).rows.length, 1, "the tag is held (M-7)");
    // Not in a guild: nothing to do.
    assert.deepEqual(await exitForAccountDeletion(db, (await user()).id, NOW), { guildId: null, disbanded: false });
  });
});
