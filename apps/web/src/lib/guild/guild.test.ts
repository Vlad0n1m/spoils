/**
 * Guilds layer 1 (docs/GUILDS.md) against the isolated `extract_test` database (lib/inventory/test-db.ts):
 * create (paid in SPOILS: an order holds the name and tag, the payment grant founds the guild once;
 * unique case-insensitive name and tag, the 7-day tag hold), verified marks (season pass), join
 * modes, invites, requests (≤ 5 open), roles and kicks, the 12 h pause, leader succession, disband,
 * chat (WP-14's chat underneath: delete, report, unread dot, retention), party integration (guildmates invite without
 * friendship, Ask to join), the guild tag at raid entry and on the leaderboard, the soft shard
 * preference and the account merge. Pure rules (names, roles, succession, throttle) first.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/guild/guild.test.ts
 */
process.env.GAME_SERVER_HMAC_SECRET ??= "guild-test-secret-0123456789abcdef";
process.env.DATABASE_URL ??= "postgresql://localhost:5432/extract_test";
process.env.SOLANA_RPC_URL ??= "http://127.0.0.1:8899";
process.env.SESSION_SECRET ??= "guild-test-session-secret-0123456789";

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { BASE, CHAT, GUILD, PARTY, worldCycleAt, worldCycleOf, type ShardOpenRequest } from "@extract/shared";
import { creditLedger, guilds, raidEntries } from "../../db/schema";
import { chatRetention } from "../chat/retention";
import type { payLegs } from "../idos/store-pay";
import { INTENT_TTL_MS, payIntentWithIdos, runGrant } from "../spoils-pay/ledger";
import { settlePaidGuildCreates, startGuildCreate, STARTED_GRACE_MS } from "./create-pay";
import { closeTestDb, lockTestDb, makeUser, openTestDb, resetDb } from "../inventory/test-db";
import { enterRaid, openShard } from "../inventory/world";
import { worldJoin } from "../lobby/join";
import type { Caller } from "../lobby/route-helpers";
import { friendAction } from "../social/friends";
import { getPartyState, partyAction } from "../social/party";
import { leaderboard } from "../world/leaderboards";
import { executeMerge } from "../account/merge";
import { deleteChat, listChat, postChat, reportChat } from "./chat";
import { getGuildState, guildAction, guildDot, guildTagOf, publicGuild, searchGuilds, type GuildActionInput, type GuildAction } from "./guild";
import { partyActionFor } from "./menu";
import { hasProfanity, maskProfanity } from "./name-filter";
import {
  ChatLimiter,
  cleanChatText,
  kickDecision,
  parseGuildName,
  parseNewTag,
  pendingAllowed,
  rankChangeDecision,
  requestDecision,
  successorOf,
} from "./rules";
import type { GuildMemberDto } from "./types";

// ---------------------------------------------------------------------------- pure rules

describe("guild rules (pure)", () => {
  test("names and tags: lengths, characters, case, profanity", () => {
    assert.deepEqual(parseGuildName("  Iron   Crows "), { ok: true, name: "Iron Crows" });
    assert.equal(parseGuildName("ab").ok, false);
    assert.equal(parseGuildName("x".repeat(25)).ok, false);
    assert.equal(parseGuildName("<b>Crows</b>").ok, false);
    assert.equal(parseGuildName("Sh1t Squad").ok, false, "leetspeak profanity");
    assert.equal(parseGuildName("Mass Hit").ok, true, "words are checked one by one");
    assert.deepEqual(parseNewTag(" [spl] "), { ok: true, tag: "SPL" });
    assert.equal(parseNewTag("A").ok, false);
    assert.equal(parseNewTag("ABCDE").ok, false);
    assert.equal(parseNewTag("KKK").ok, false);
    assert.equal(parseNewTag("FUCK").ok, false);
    assert.equal(hasProfanity("корабля"), false, "no false hit inside an innocent word");
    assert.equal(maskProfanity("gg f.u.c.k this"), "gg ******* this");
    assert.equal(cleanChatText("  hi\nall  "), "hi all");
    assert.equal(cleanChatText(""), null);
    assert.equal(cleanChatText("x".repeat(GUILD.CHAT_MAX_CHARS + 1)), null);
  });

  test("roles: officers kick members only, the leader kicks anyone; rank changes are the leader's", () => {
    assert.equal(kickDecision("officer", "member", false), null);
    assert.equal(kickDecision("officer", "officer", false), "rank");
    assert.equal(kickDecision("officer", "leader", false), "rank");
    assert.equal(kickDecision("member", "member", false), "not_officer");
    assert.equal(kickDecision("leader", "officer", false), null);
    assert.equal(kickDecision("leader", "leader", true), "self");
    assert.equal(rankChangeDecision("leader", "member", false, "promote"), null);
    assert.equal(rankChangeDecision("leader", "officer", false, "promote"), "rank");
    assert.equal(rankChangeDecision("officer", "member", false, "promote"), "not_leader");
    assert.equal(rankChangeDecision("leader", "officer", false, "demote"), null);
  });

  test("a delayed action stands only while its actor could still ask for it (WP-12, GS §5.9)", () => {
    const kick = { kind: "kick" as const, actor: "officer" as const, target: "member" as const, targetRecruit: false, bigKick: false };
    assert.equal(pendingAllowed(kick), true);
    assert.equal(pendingAllowed({ ...kick, actor: "member" }), false, "demoted");
    assert.equal(pendingAllowed({ ...kick, actor: null }), false, "left");
    assert.equal(pendingAllowed({ ...kick, target: null }), false, "the target left");
    assert.equal(pendingAllowed({ ...kick, target: "officer" }), false, "the target was promoted");
    assert.equal(pendingAllowed({ ...kick, bigKick: true }), false, "a big kick is the leader's");
    assert.equal(pendingAllowed({ ...kick, actor: "leader", bigKick: true }), true);
    const transfer = { kind: "transfer" as const, actor: "leader" as const, target: "member" as const, targetRecruit: false, bigKick: false };
    assert.equal(pendingAllowed(transfer), true);
    assert.equal(pendingAllowed({ ...transfer, actor: "officer" }), false, "handed over meanwhile");
    assert.equal(pendingAllowed({ ...transfer, targetRecruit: true }), false);
    assert.equal(pendingAllowed({ ...transfer, target: null }), false);
    assert.equal(pendingAllowed({ kind: "disband", actor: "leader", target: null, targetRecruit: false, bigKick: false }), true);
    assert.equal(pendingAllowed({ kind: "disband", actor: "officer", target: null, targetRecruit: false, bigKick: false }), false);
  });

  test("succession: the longest-serving officer, else the longest-serving member, else nobody", () => {
    const m = (userId: string, role: "officer" | "member", joinedAt: number) => ({ userId, role, joinedAt });
    assert.equal(successorOf([m("a", "member", 1), m("b", "officer", 5), m("c", "officer", 3)])?.userId, "c");
    assert.equal(successorOf([m("a", "member", 4), m("b", "member", 2)])?.userId, "b");
    assert.equal(successorOf([]), null);
  });

  test("requests: modes, the 5-open limit, the pause", () => {
    const base = { mode: "request" as const, inGuild: false, cooldownUntil: null, now: 1000, openRequests: 0, already: false, members: 3 };
    assert.equal(requestDecision(base), null);
    assert.equal(requestDecision({ ...base, openRequests: GUILD.MAX_OPEN_REQUESTS }), "request_limit");
    assert.equal(requestDecision({ ...base, mode: "invite" }), "invite_only");
    assert.equal(requestDecision({ ...base, mode: "open" }), "is_open");
    assert.equal(requestDecision({ ...base, cooldownUntil: 2000 }), "cooldown");
    assert.equal(requestDecision({ ...base, members: GUILD.MAX_MEMBERS }), "guild_full");
  });

  test("chat throttle: one line per 2 s, 30 a minute", () => {
    const l = new ChatLimiter();
    assert.equal(l.take("u", 0).ok, true);
    assert.equal(l.take("u", 1_000).ok, false);
    // At the 2 s pace a minute holds exactly CHAT_PER_MIN lines (the minute cap backs the gap up).
    for (let i = 1; i < GUILD.CHAT_PER_MIN; i++) assert.equal(l.take("u", i * GUILD.CHAT_GAP_MS).ok, true);
    const r = l.take("u", GUILD.CHAT_PER_MIN * GUILD.CHAT_GAP_MS - 1);
    assert.equal(r.ok, false);
    assert.equal(l.take("other", 1_000).ok, true, "per player");
  });

  test("party buttons on a guildmate's row", () => {
    const m = (o: Partial<GuildMemberDto>): GuildMemberDto => ({
      nickname: "x",
      level: 1,
      role: "member",
      presence: "online",
      party: null,
      partyRoom: false,
      you: false,
      joinedAt: 0,
      verified: false,
      ...o,
    });
    const lead = { id: "p", leader: "me", isLeader: true, follow: false, members: [], invited: [], requests: [], maxSize: PARTY.MAX_SIZE };
    assert.equal(partyActionFor(m({}), null), "invite");
    assert.equal(partyActionFor(m({ presence: "raid" }), null), null);
    assert.equal(partyActionFor(m({ presence: "offline" }), null), null);
    assert.equal(partyActionFor(m({ party: "other", partyRoom: true }), null), "ask");
    assert.equal(partyActionFor(m({ party: "other", partyRoom: false }), null), null);
    const two = { ...lead, members: [{}, {}] as never };
    assert.equal(partyActionFor(m({ party: "other", partyRoom: true }), two), null, "leave your party first");
    assert.equal(partyActionFor(m({}), { ...lead, isLeader: false, members: [{}, {}] as never }), null, "only the leader invites");
    assert.equal(partyActionFor(m({ you: true }), null), null);
  });
});

// ---------------------------------------------------------------------------- DB

const { db, pool } = openTestDb();
before(() => lockTestDb(pool));
after(() => closeTestDb(pool));
beforeEach(async () => {
  await resetDb(db);
  // resetDb truncates users with cascade (every guild table goes with it); guilds of no user too.
  await db.execute(sql`truncate table guilds restart identity cascade`);
});

const C = worldCycleAt(Date.now()).cycle;
const WC = worldCycleOf(C);
const NOW = WC.openAt + 60_000;
const H = 60 * 60_000;

type U = Caller & { kind: "user" };
async function user(nick?: string, credits = 10_000): Promise<U> {
  const n = nick ?? `u${randomUUID().slice(0, 8)}`;
  const id = await makeUser(db, n);
  await db.execute(sql`update users set credits = ${credits} where id = ${id}::uuid`);
  return { kind: "user", userId: id, nickname: n };
}

const PRICE = async () => ({ usd: 0.00001, at: Date.now() }); // $10 → 1 000 000 SPOILS
const PLAYER = { titleId: "8YECHSD4", userId: "idos_1", ticket: "T".repeat(40) };
/** A fake iDos payer: every leg paid. */
const paidOk = (async (_p, _orderId, legs) => {
  const total = legs.reduce((a, l) => a + l.spoils, 0);
  return { status: "paid", paid: total, legs: { "100k": { debited: total, ok: true } } };
}) as typeof payLegs;

/** Orders a guild (the name and tag held by a SPOILS payment intent), without paying. */
const order = (u: U, name: string, tag: string, now = NOW) =>
  startGuildCreate(db, u.userId, name, tag, now, { price: PRICE, now: () => new Date(now), samples: null });
/** Pays an intent from the (fake) iDos balance: the grant founds the guild. */
const payIdos = (u: U, intentId: string, now = NOW) => payIntentWithIdos(db, u.userId, PLAYER, intentId, { pay: paidOk, now: () => new Date(now) });

/**
 * `create` as before the SPOILS price: order + pay. Answers { ok, tag } once founded, the order's
 * refusal code, or { ok: false, code: <intent status> } when paid but not founded.
 */
async function create(u: U, i: { name: string; tag: string }, now = NOW): Promise<{ ok: true; tag: string } | { ok: false; code: string; until?: number }> {
  const r = await order(u, i.name, i.tag, now);
  if (!r.ok) return r;
  const p = await payIdos(u, r.intent.id, now);
  return p.status === "granted" ? { ok: true, tag: r.tag } : { ok: false, code: p.status };
}

const act = (u: U, action: GuildAction, input: GuildActionInput = {}, now = NOW) => guildAction(db, u.userId, action, input, now);

async function found(leader: U, tag = "SPL", name = "Spoils Crew", now = NOW) {
  const r = await create(leader, { name, tag }, now);
  assert.ok(r.ok, JSON.stringify(r));
  return tag;
}
/** `u` joins an open guild (the leader opens it first). */
async function joinOpen(leader: U, tag: string, ...us: U[]) {
  await act(leader, "settings", { joinMode: "open" });
  for (const u of us) {
    const r = await act(u, "join", { tag });
    assert.ok(r.ok, JSON.stringify(r));
  }
}
const credits = async (u: U) => Number((await db.execute<{ c: number }>(sql`select credits as c from users where id = ${u.userId}::uuid`)).rows[0]!.c);

function shardReq(over: Partial<ShardOpenRequest> = {}): ShardOpenRequest {
  return {
    matchId: randomUUID(),
    cycleId: C,
    shard: 0,
    roomId: `room-${C}-${randomUUID().slice(0, 4)}`,
    mode: "live",
    mapId: "steppe",
    matchSeed: 7,
    startsAt: WC.startAt,
    entryClosesAt: WC.entryClosesAt,
    endsAt: WC.wipeAt,
    boss: null,
    nextBoss: null,
    serverId: "eu-1",
    instanceId: "inst-1",
    ...over,
  };
}

describe("create (paid in SPOILS)", () => {
  test("an order holds the name and tag; the guild exists only after the payment; no CR is charged", async () => {
    const a = await user("Alpha");
    const o = await order(a, "Spoils Crew", "SPL");
    assert.ok(o.ok, JSON.stringify(o));
    if (!o.ok) return;
    assert.equal(o.intent.reason, "guild_create");
    assert.equal(o.intent.usdCents, GUILD.CREATE_USD_CENTS);
    assert.equal(o.intent.spoils, "1000000");
    assert.deepEqual(o.intent.splits.map((x) => [x.kind, x.bps]), [["owner", 5000], ["pool", 5000]]);
    assert.equal((await db.select().from(guilds)).length, 0, "nothing founded before the payment");
    const st = await getGuildState(db, a.userId, NOW);
    assert.equal(st.guild, null);
    assert.deepEqual([st.pendingCreate?.tag, st.pendingCreate?.status], ["SPL", "pending"]);
    // The same order again (another tap, another device): the same intent.
    const again = await order(a, "spoils crew", "SPL");
    assert.ok(again.ok && again.intent.id === o.intent.id);
    // Paid → founded once; a replay of the payment founds nothing more.
    assert.equal((await payIdos(a, o.intent.id)).status, "granted");
    assert.equal((await payIdos(a, o.intent.id)).status, "granted");
    assert.equal(await runGrant(db, o.intent.id), "granted");
    assert.equal((await db.select().from(guilds)).length, 1);
    const s = await getGuildState(db, a.userId, NOW);
    assert.equal(s.guild?.tag, "SPL");
    assert.equal(s.guild?.myRole, "leader");
    assert.equal(s.guild?.members.length, 1);
    assert.equal(s.pendingCreate, null);
    assert.equal(await guildTagOf(db, a.userId), "SPL");
    assert.equal(await credits(a), 10_000, "CR untouched");
    assert.equal((await db.select().from(creditLedger)).length, 0);
    // The old CR action is gone.
    assert.deepEqual(await act(a, "create", { name: "X", tag: "XX" }), { ok: false, code: "bad_body" });
  });

  test("a held name / tag is refused to others while the order can be paid, and frees after it expires", async () => {
    const [a, b] = [await user(), await user()];
    const o = await order(a, "Spoils Crew", "SPL");
    assert.ok(o.ok);
    assert.deepEqual(await order(b, "Other", "SPL"), { ok: false, code: "tag_taken" });
    assert.deepEqual(await order(b, "SPOILS CREW", "SPX"), { ok: false, code: "name_taken" });
    // A minute past the intent's TTL (5 min, the price guard's) the unpaid price is dead: the name and tag are free again.
    const later = NOW + INTENT_TTL_MS + 60_000;
    const ob = await order(b, "Spoils Crew", "SPL", later);
    assert.ok(ob.ok, JSON.stringify(ob));
    // a's old intent cannot be paid any more (expired) and a's new order of the same tag is refused.
    assert.deepEqual(await order(a, "Spoils Crew", "SPL", later), { ok: false, code: "tag_taken" });
  });

  test("a started payment keeps the hold past the price's expiry; a new order of the payer is refused meanwhile", async () => {
    const [a, b] = [await user(), await user()];
    const o = await order(a, "Spoils Crew", "SPL");
    assert.ok(o.ok);
    if (!o.ok) return;
    await db.execute(sql`update spoils_intents set backend = 'wallet', last_signature = 'sig' where id = ${o.intent.id}::uuid`);
    const later = NOW + INTENT_TTL_MS + 60_000;
    assert.deepEqual(await order(b, "Other", "SPL", later), { ok: false, code: "tag_taken" });
    assert.deepEqual(await order(a, "Another", "ANO", later), { ok: false, code: "create_pending" });
    assert.ok((await order(b, "Other", "SPL", NOW + INTENT_TTL_MS + STARTED_GRACE_MS + 1)).ok);
  });

  test("a new order of the same player with another name lets the old unpaid one go", async () => {
    const [a, b] = [await user(), await user()];
    const o1 = await order(a, "First Try", "ONE");
    const o2 = await order(a, "Second Try", "TWO");
    assert.ok(o1.ok && o2.ok);
    if (!o1.ok || !o2.ok) return;
    assert.notEqual(o1.intent.id, o2.intent.id);
    const st = await db.execute<{ status: string }>(sql`select status from spoils_intents where id = ${o1.intent.id}::uuid`);
    assert.equal(st.rows[0]!.status, "cancelled");
    assert.ok((await order(b, "First Try", "ONE")).ok, "the first name and tag are free again");
  });

  test("name and tag are unique ignoring case; one guild per player; the pause", async () => {
    const [a, b] = [await user(), await user()];
    await found(a, "SPL", "Spoils Crew");
    assert.deepEqual(await create(b, { name: "Other", tag: "SPL" }), { ok: false, code: "tag_taken" });
    assert.deepEqual(await create(b, { name: "SPOILS CREW", tag: "SPX" }), { ok: false, code: "name_taken" });
    assert.deepEqual(await create(a, { name: "Second", tag: "TWO" }), { ok: false, code: "in_guild" });
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from spoils_intents where user_id = ${b.userId}::uuid`);
    assert.equal(n.rows[0]!.n, 0, "a refused order creates no payment");
  });

  test("paid while in another guild: the founding waits (paid, grant error) and happens after leaving", async () => {
    const [a, b] = [await user(), await user()];
    const o = await order(a, "Late Crew", "LAT");
    assert.ok(o.ok);
    if (!o.ok) return;
    const tag = await found(b, "BBB", "Bees");
    await act(b, "settings", { joinMode: "open" });
    assert.ok((await act(a, "join", { tag })).ok);
    const p = await payIdos(a, o.intent.id);
    assert.equal(p.status, "paid");
    assert.equal(p.intent.grantError, "in_guild");
    assert.equal((await getGuildState(db, a.userId, NOW)).pendingCreate?.status, "paid");
    assert.ok((await act(a, "leave")).ok);
    await settlePaidGuildCreates(db, a.userId);
    assert.equal(await guildTagOf(db, a.userId), "LAT");
    await settlePaidGuildCreates(db, a.userId);
    assert.equal((await db.execute<{ n: number }>(sql`select count(*)::int as n from guilds where tag = 'LAT'`)).rows[0]!.n, 1);
  });

  test("a disbanded guild's tag is held 7 days, then free; its name frees at once", async () => {
    const [a, b] = [await user(), await user()];
    await found(a, "SPL", "Spoils Crew");
    assert.ok((await act(a, "disband")).ok);
    assert.deepEqual(await create(b, { name: "New", tag: "SPL" }, NOW + 6 * 24 * H), { ok: false, code: "tag_taken" });
    assert.ok((await create(b, { name: "Spoils Crew", tag: "NEW" }, NOW + H)).ok, "the name is free right away");
    const c = await user();
    assert.ok((await create(c, { name: "Reborn", tag: "SPL" }, NOW + 7 * 24 * H + 1)).ok);
  });
});

describe("joining", () => {
  test("open: join at once; request: an officer accepts; invite only: invites only", async () => {
    const [a, b, c, d] = [await user(), await user(), await user(), await user()];
    const tag = await found(a);
    // New guilds take requests.
    assert.deepEqual(await act(b, "join", { tag }), { ok: false, code: "request_only" });
    assert.ok((await act(b, "request", { tag })).ok);
    assert.deepEqual(await act(b, "request", { tag }), { ok: false, code: "already_requested" });
    const st = await getGuildState(db, a.userId, NOW);
    assert.deepEqual(st.guild?.requests.map((r) => r.nickname), [b.nickname]);
    assert.equal((await guildDot(db, a.userId, NOW)).requests, 1, "the leader's dot");
    assert.ok((await act(a, "accept-request", { nickname: b.nickname })).ok);
    assert.equal(await guildTagOf(db, b.userId), tag);

    await act(a, "settings", { joinMode: "open" });
    assert.deepEqual(await act(c, "request", { tag }), { ok: false, code: "is_open" });
    assert.ok((await act(c, "join", { tag })).ok);

    await act(a, "settings", { joinMode: "invite" });
    assert.deepEqual(await act(d, "request", { tag }), { ok: false, code: "invite_only" });
    assert.deepEqual(await act(d, "join", { tag }), { ok: false, code: "invite_only" });
    assert.ok((await act(a, "invite", { nickname: d.nickname })).ok);
    assert.equal((await guildDot(db, d.userId, NOW)).invites, 1);
    assert.ok((await act(d, "accept-invite", { tag })).ok);
    assert.equal((await getGuildState(db, a.userId, NOW)).guild?.members.length, 4);
  });

  test("invites: officers only, live 24 h; joining drops the player's other invites and requests", async () => {
    const [a, b, c, x] = [await user(), await user(), await user(), await user()];
    const tag = await found(a);
    await joinOpen(a, tag, b);
    assert.deepEqual(await act(b, "invite", { nickname: c.nickname }), { ok: false, code: "not_officer" });
    assert.ok((await act(a, "promote", { nickname: b.nickname })).ok);
    assert.ok((await act(b, "invite", { nickname: c.nickname })).ok);
    assert.deepEqual(await act(c, "accept-invite", { tag }, NOW + GUILD.INVITE_TTL_MS), { ok: false, code: "invite_expired" });
    // Another guild's request and invite go when c joins one.
    const t2 = await found(x, "TWO", "Second Guild");
    assert.ok((await act(c, "request", { tag: t2 })).ok);
    assert.ok((await act(b, "invite", { nickname: c.nickname })).ok);
    assert.ok((await act(c, "accept-invite", { tag })).ok);
    assert.deepEqual((await getGuildState(db, c.userId, NOW)).requests, []);
    assert.equal((await getGuildState(db, x.userId, NOW)).guild?.requests.length, 0);
  });

  test("a player has at most 5 open requests", async () => {
    const leaders = await Promise.all(Array.from({ length: GUILD.MAX_OPEN_REQUESTS + 1 }, () => user()));
    const tags: string[] = [];
    for (let i = 0; i < leaders.length; i++) tags.push(await found(leaders[i]!, `G${i}`, `Guild number ${i}`));
    const p = await user();
    for (let i = 0; i < GUILD.MAX_OPEN_REQUESTS; i++) assert.ok((await act(p, "request", { tag: tags[i] })).ok);
    assert.deepEqual(await act(p, "request", { tag: tags[GUILD.MAX_OPEN_REQUESTS] }), { ok: false, code: "request_limit" });
    assert.ok((await act(p, "cancel-request", { tag: tags[0] })).ok);
    assert.ok((await act(p, "request", { tag: tags[GUILD.MAX_OPEN_REQUESTS] })).ok);
  });

  test("20 members at most (+ 4 recruit seats below level 10, WP-12 M-1/M-2)", async () => {
    const a = await user();
    const tag = await found(a);
    const many = await Promise.all(Array.from({ length: GUILD.MAX_MEMBERS - 1 }, () => user()));
    await joinOpen(a, tag, ...many);
    const late = await user();
    await db.execute(sql`update users set level = ${BASE.RECRUIT_BELOW_LEVEL} where id = ${late.userId}`);
    assert.deepEqual(await act(late, "join", { tag }), { ok: false, code: "guild_full" });
    assert.deepEqual(await act(a, "invite", { nickname: late.nickname }), { ok: false, code: "guild_full" });
    assert.equal((await publicGuild(db, "spl"))?.members, GUILD.MAX_MEMBERS);
    // Below level 10 there are BASE.RECRUIT_SLOTS recruit seats more.
    const rookies = await Promise.all(Array.from({ length: BASE.RECRUIT_SLOTS + 1 }, () => user()));
    for (const r of rookies.slice(0, BASE.RECRUIT_SLOTS)) assert.ok((await act(r, "join", { tag })).ok);
    assert.deepEqual(await act(rookies[BASE.RECRUIT_SLOTS]!, "join", { tag }), { ok: false, code: "guild_full" });
    const st = await getGuildState(db, a.userId, NOW);
    assert.deepEqual([st.guild!.seats.main, st.guild!.seats.recruits], [GUILD.MAX_MEMBERS, BASE.RECRUIT_SLOTS]);
    assert.equal(st.guild!.members.filter((m) => m.recruit).length, BASE.RECRUIT_SLOTS);
  });

  test("leaving or a kick: 12 h before any guild again", async () => {
    const [a, b, c] = [await user(), await user(), await user()];
    const tag = await found(a);
    await joinOpen(a, tag, b, c);
    assert.ok((await act(b, "leave")).ok);
    const no = await act(b, "join", { tag }, NOW + 11 * H);
    assert.equal(no.ok, false);
    if (!no.ok) {
      assert.equal(no.code, "cooldown");
      assert.equal(no.until, NOW + GUILD.LEAVE_COOLDOWN_MS);
    }
    assert.deepEqual(await create(b, { name: "Hoppers", tag: "HOP" }, NOW + H), { ok: false, code: "cooldown", until: NOW + GUILD.LEAVE_COOLDOWN_MS });
    assert.ok((await act(b, "join", { tag }, NOW + 12 * H)).ok);
    assert.ok((await act(a, "kick", { nickname: c.nickname })).ok);
    assert.equal((await getGuildState(db, c.userId, NOW + H)).cooldownUntil, NOW + GUILD.LEAVE_COOLDOWN_MS);
  });
});

describe("roles and succession", () => {
  test("officers kick members but not officers; the leader promotes, demotes and hands over", async () => {
    const [a, b, c, d] = [await user(), await user(), await user(), await user()];
    const tag = await found(a);
    await joinOpen(a, tag, b, c, d);
    await act(a, "promote", { nickname: b.nickname });
    await act(a, "promote", { nickname: c.nickname });
    assert.deepEqual(await act(b, "kick", { nickname: c.nickname }), { ok: false, code: "rank" });
    assert.deepEqual(await act(b, "kick", { nickname: a.nickname }), { ok: false, code: "rank" });
    assert.ok((await act(b, "kick", { nickname: d.nickname })).ok);
    assert.deepEqual(await act(b, "promote", { nickname: c.nickname }), { ok: false, code: "not_leader" });
    assert.ok((await act(a, "demote", { nickname: c.nickname })).ok);
    assert.ok((await act(a, "transfer", { nickname: c.nickname })).ok);
    const roles = Object.fromEntries((await getGuildState(db, a.userId, NOW)).guild!.members.map((m) => [m.nickname, m.role]));
    assert.deepEqual(roles, { [a.nickname]: "officer", [b.nickname]: "officer", [c.nickname]: "leader" });
    assert.deepEqual(await act(a, "disband"), { ok: false, code: "not_leader" });
  });

  test("the leader leaves: the oldest officer leads, else the oldest member; the last one out disbands", async () => {
    const [a, b, c, d] = [await user(), await user(), await user(), await user()];
    const tag = await found(a);
    await act(a, "settings", { joinMode: "open" });
    assert.ok((await act(b, "join", { tag }, NOW + 1_000)).ok);
    assert.ok((await act(c, "join", { tag }, NOW + 2_000)).ok);
    assert.ok((await act(d, "join", { tag }, NOW + 3_000)).ok);
    await act(a, "promote", { nickname: d.nickname });
    assert.ok((await act(a, "leave", {}, NOW + 4_000)).ok);
    const lead = (u: U) => getGuildState(db, u.userId, NOW + 5_000).then((s) => s.guild?.members.find((m) => m.role === "leader")?.nickname);
    assert.equal(await lead(b), d.nickname, "the officer, though b joined earlier");
    assert.ok((await act(d, "leave", {}, NOW + 5_000)).ok);
    assert.equal(await lead(b), b.nickname, "no officer: the oldest member");
    assert.ok((await act(b, "leave", {}, NOW + 6_000)).ok);
    assert.ok((await act(c, "leave", {}, NOW + 7_000)).ok);
    assert.equal(await publicGuild(db, tag), null, "the last one out disbands it");
    const row = (await db.select().from(guilds))[0]!;
    assert.ok(row.disbandedAt, "the row stays: the tag is held");
  });
});

describe("chat", () => {
  test("the guild chat over WP-14's chat: post, read marks read (dot), officers delete (kept for admins), members report once, the newest kept", async () => {
    await db.execute(sql`truncate table chat_messages, chat_cursors, chat_reports, chat_channel_settings, user_blocks restart identity`);
    const [a, b] = [await user(), await user()];
    const tag = await found(a);
    await joinOpen(a, tag, b);
    const p = await postChat(db, b.userId, b.nickname, "hello", NOW);
    assert.ok(p.ok, JSON.stringify(p));
    assert.equal((await guildDot(db, a.userId, NOW)).unread, 1);
    const l = await listChat(db, a.userId, 0, NOW);
    assert.ok(l.ok);
    if (l.ok) {
      assert.ok(l.chat.messages.some((m) => m.kind === "system" && m.body === `${b.nickname} joined`));
      assert.equal(l.chat.messages.at(-1)?.body, "hello");
      assert.equal(l.chat.canModerate, true);
    }
    assert.equal((await guildDot(db, a.userId, NOW)).unread, 0);
    const id = p.ok ? p.line.id : 0;
    assert.ok((await reportChat(db, a.userId, id, NOW)).ok);
    assert.deepEqual(await reportChat(db, a.userId, id, NOW), { ok: false, code: "already_reported" });
    const rep = await db.execute<{ body: string; reason: string }>(sql`select body, reason from chat_reports`);
    assert.deepEqual(rep.rows[0], { body: "hello", reason: "other" });
    assert.deepEqual(await deleteChat(db, b.userId, id), { ok: false, code: "not_officer" });
    assert.ok((await deleteChat(db, a.userId, id)).ok);
    const del = await db.execute<{ state: string; body: string }>(sql`select state, body from chat_messages where id = ${id}`);
    assert.deepEqual(del.rows[0], { state: "deleted", body: "hello" }, "the text stays for the admins");
    // Limits live in the database now: a second line inside the guild gap is chat_slow.
    assert.ok((await postChat(db, a.userId, a.nickname, "one", NOW + 10_000)).ok);
    const slow = await postChat(db, a.userId, a.nickname, "two", NOW + 10_001);
    assert.equal(!slow.ok && slow.error, "chat_slow");
    // The retention cron keeps the newest CHAT.CHANNELS.guild.keepRows lines.
    await db.execute(sql`
      insert into chat_messages (channel, ckind, user_id, nickname, kind, body, created_at)
      select 'guild:' || g.id::text, 'guild', ${a.userId}::uuid, ${a.nickname}, 'msg', 'line ' || i, ${new Date(NOW)}
      from guilds g, generate_series(0, ${CHAT.CHANNELS.guild.keepRows + 14}) i where g.tag = ${tag}`);
    await chatRetention(db, NOW + 20_000);
    const n = await db.execute<{ n: number }>(sql`select count(*)::int as n from chat_messages where ckind = 'guild' and state <> 'deleted'`);
    assert.equal(Number(n.rows[0]!.n), CHAT.CHANNELS.guild.keepRows);
    const first = await db.execute(sql`select 1 from chat_messages where body = 'line 0'`);
    assert.equal(first.rows.length, 0);
  });
});

describe("party, raid and world", () => {
  test("guildmates invite each other to a party without friendship; Ask to join → the leader admits", async () => {
    const [a, b, c, d] = [await user(), await user(), await user(), await user()];
    const tag = await found(a);
    await joinOpen(a, tag, b, c);
    assert.deepEqual(await partyAction(db, a.userId, "invite", { nickname: d.nickname }, NOW), { ok: false, code: "not_friends" });
    const inv = await partyAction(db, a.userId, "invite", { nickname: b.nickname }, NOW);
    assert.ok(inv.ok, JSON.stringify(inv));
    assert.ok((await partyAction(db, b.userId, "accept", { partyId: inv.ok ? inv.partyId : "" }, NOW)).ok);
    // c asks b (a member, not the leader): the request goes to the leader a.
    const ask = await partyAction(db, c.userId, "ask", { nickname: b.nickname }, NOW);
    assert.deepEqual(ask.ok && ask.nickname, a.nickname);
    assert.deepEqual(await partyAction(db, c.userId, "ask", { nickname: b.nickname }, NOW), { ok: false, code: "already_sent" });
    assert.deepEqual(await partyAction(db, d.userId, "ask", { nickname: b.nickname }, NOW), { ok: false, code: "not_related" });
    const st = await getPartyState(db, a.userId, NOW);
    assert.deepEqual(st.party?.requests.map((r) => r.nickname), [c.nickname]);
    assert.equal(st.guild?.tag, tag);
    assert.deepEqual(await partyAction(db, b.userId, "admit", { nickname: c.nickname }, NOW), { ok: false, code: "not_leader" });
    assert.ok((await partyAction(db, a.userId, "admit", { nickname: c.nickname }, NOW + 1_000)).ok);
    assert.equal((await getPartyState(db, c.userId, NOW + 1_000)).party?.members.length, 3);
    // An expired request is gone.
    await befriend(d, a);
    assert.ok((await partyAction(db, d.userId, "ask", { nickname: a.nickname }, NOW)).ok, "a friend may ask too");
    assert.deepEqual(await partyAction(db, a.userId, "admit", { nickname: d.nickname }, NOW + PARTY.INVITE_TTL_MS), { ok: false, code: "no_request" });
  });

  test("raid entry carries the guild tag; the leaderboard shows it", async () => {
    const [a, solo] = [await user(), await user()];
    await found(a);
    const s = shardReq();
    await openShard(db, s);
    const req = (u: U) => ({ matchId: s.matchId, entryId: randomUUID(), userId: u.userId, loadoutId: "", atMs: 1_000, targets: 0, bossAlive: false });
    const ra = await enterRaid(db, req(a));
    assert.equal(ra.status, "accepted");
    assert.equal(ra.guild, "SPL");
    const rs = await enterRaid(db, req(solo));
    assert.equal(rs.guild, undefined);
    await db.execute(sql`update users set xp = 50 where id in (${a.userId}::uuid, ${solo.userId}::uuid)`);
    const lb = await leaderboard(db, "level", "all", NOW);
    assert.equal(lb.rows.find((r) => r.nickname === a.nickname)?.tag, "SPL");
    assert.equal(lb.rows.find((r) => r.nickname === solo.nickname)?.tag, undefined);
    assert.equal(lb.rows.length, 2);
  });

  test("shard choice: a solo join prefers the shard with the most guildmates (after capacity)", async () => {
    const [a, mate] = [await user(), await user()];
    const tag = await found(a);
    await joinOpen(a, tag, mate);
    const s0 = shardReq({ shard: 0 });
    const s1 = shardReq({ shard: 1 });
    await openShard(db, s0);
    await openShard(db, s1);
    // Shard 0 is fuller; the guildmate is on shard 1.
    for (let i = 0; i < 5; i++) {
      await db.insert(raidEntries).values({ entryId: randomUUID(), matchId: s0.matchId, cycleId: C, userId: (await user()).userId, status: "active" });
    }
    await db.insert(raidEntries).values({ entryId: randomUUID(), matchId: s1.matchId, cycleId: C, userId: mate.userId, status: "active" });
    const stranger = await worldJoin(db, await user(), undefined, NOW);
    assert.ok(stranger.ok && stranger.body.matchId === s0.matchId, "no guild: the fullest shard");
    const j = await worldJoin(db, a, undefined, NOW);
    assert.ok(j.ok && j.body.matchId === s1.matchId, JSON.stringify(j));
  });

  test("account merge: the secondary's membership moves to a primary without a guild", async () => {
    const p = await user("Prim");
    const s = await user("Seco");
    await db.execute(sql`update users set xp = 100 where id = ${p.userId}::uuid`);
    await found(s, "MRG", "Merge Guild");
    const r = await executeMerge(db, p.userId, s.userId);
    assert.equal(r.primaryId, p.userId);
    assert.equal(await guildTagOf(db, p.userId), "MRG");
    assert.equal(await guildTagOf(db, s.userId), null);
    assert.equal((await getGuildState(db, p.userId, NOW)).guild?.myRole, "leader");
  });

  test("search lists joinable guilds; an exact tag comes first", async () => {
    const [a, b] = [await user(), await user()];
    await found(a, "SPL", "Spoils Crew");
    await found(b, "ABC", "Spoilers");
    await act(b, "settings", { joinMode: "invite" });
    assert.deepEqual((await searchGuilds(db, "")).map((g) => g.tag), ["SPL"], "invite-only guilds stay out of the browse list");
    assert.deepEqual((await searchGuilds(db, "spoil")).map((g) => g.tag), ["SPL", "ABC"]);
    assert.deepEqual((await searchGuilds(db, "abc")).map((g) => g.tag)[0], "ABC");
  });
});

async function befriend(a: U, b: U) {
  const q = await friendAction(db, a.userId, "request", b.nickname, NOW);
  assert.ok(q.ok, JSON.stringify(q));
  const r = await friendAction(db, b.userId, "accept", a.nickname, NOW);
  assert.ok(r.ok, JSON.stringify(r));
}
