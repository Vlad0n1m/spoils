/**
 * The chat's pure parts (WP-14, docs/HEX_WORLD.md §11): the filter (zero-width, bidi, look-alikes, links,
 * addresses, caps, repeats, mentions, reserved nicknames), the ring (floor, gap, stale, prime races), the
 * send limits and Global's auto slow mode with its hysteresis, the auto action on reports (the guildless are
 * one group, a cluster is one reporter, hide unless trusted reporters), strike escalation, what a viewer
 * sees of a line, the client's merge.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/chat/chat-pure.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { CHAT, chatBadgeText } from "@extract/shared";
import { ChatBus, type ListenClient } from "./bus";
import { NO_RESTRICTIONS, effectiveGapMs, globalUnlocked, muteFor, restrictionsOf, slowModeMs, writeState, type ChatContext } from "./channels";
import { mergeLines } from "./client";
import { mergedText, newestEventAt } from "./feed";
import { chatLinks } from "./links";
import {
  calmCaps,
  codePoints,
  filterChat,
  hasForeignLink,
  hasWalletAddress,
  lookAlikes,
  maskWords,
  mentionsOf,
  nameAllowed,
  squashRepeats,
  stripInvisible,
  textHard,
} from "./filter";
import { LIMIT_LOOKBACK_MS, limitDecision, nextAutoSlow } from "./limits";
import { lineDto, lineFromNotify, notifyPayload, parseCursors, type ChatLineDto } from "./lines";
import { autoActionDecision, isTrustedReporter, reportReasonOf, reporterCounts, type CountingReport } from "./moderation";
import { ChatRing, RingStore, type RingLine } from "./ring";
import { strikeMuteMs } from "./sanctions";

const MIN = 60_000;
const DAY = 86_400_000;

describe("filter (HW §11.3)", () => {
  test("step 1: NFC, control, zero-width and bidi code points are cut", () => {
    assert.equal(stripInvisible("he​l‍lo⁠﻿"), "hello");
    assert.equal(stripInvisible("abc‮dcba⁦x⁩"), "abcdcbax");
    assert.equal(stripInvisible("a\u0000b\u0007c\u009fd"), "abcd");
    assert.equal(stripInvisible("so­ft"), "soft");
    assert.equal(stripInvisible("é"), "é", "NFC composes");
    assert.equal(stripInvisible("one\ntwo\tthree"), "one two three");
  });

  test("step 2: spaces collapse, nothing left is chat_empty, length in code points", () => {
    assert.deepEqual(filterChat("   ​  \n ", "global"), { ok: false, code: "chat_empty" });
    assert.deepEqual(filterChat(42, "global"), { ok: false, code: "chat_empty" });
    const r = filterChat("  hi   there  ", "guild");
    assert.ok(r.ok && r.text === "hi there");
    const emoji = "😀".repeat(CHAT.CHANNELS.global.maxChars + 10);
    const e = filterChat(emoji, "global");
    // Runs of one character are cut first; a long mixed line is cut to maxChars code points.
    assert.ok(e.ok && codePoints(e.text) <= CHAT.FILTER.REPEAT_MAX);
    const long = Array.from({ length: CHAT.CHANNELS.global.maxChars + 30 }, (_, i) => "abcdefghij"[i % 10]).join("");
    const l = filterChat(long, "global");
    assert.ok(l.ok && codePoints(l.text) === CHAT.CHANNELS.global.maxChars);
    const g = filterChat(long + long, "guild");
    assert.ok(g.ok && codePoints(g.text) === CHAT.CHANNELS.guild.maxChars);
  });

  test("step 3: repeats cut to REPEAT_MAX, shouting lowered from CAPS_MIN_LETTERS letters", () => {
    assert.equal(squashRepeats("nooooooo!!!!!!!"), "noooo!!!!");
    assert.equal(squashRepeats("😀😀😀😀😀😀"), "😀😀😀😀");
    assert.equal(squashRepeats("aaaa"), "aaaa");
    assert.equal(calmCaps("WHERE IS EVERYONE TODAY"), "where is everyone today");
    assert.equal(calmCaps("GG WP"), "GG WP", "too few letters");
    assert.equal(calmCaps("Rook killed the WARDEN again"), "Rook killed the WARDEN again", "mostly lower case");
  });

  test("step 4: links — chat_link in Global; the in-app spoils.gg links pass; Guild and Party keep the text", () => {
    for (const t of ["join https://evil.example now", "go to www.scam.io", "t.me/freeloot", "discord.gg/abc", "free sol at airdrop.xyz", "see spoils.gg for more"]) {
      assert.ok(hasForeignLink(t), t);
      assert.deepEqual(filterChat(t, "global"), { ok: false, code: "chat_link" }, t);
    }
    for (const t of ["recruiting: spoils.gg/g/ABC", "rules at spoils.gg/season", "e.g. this", "v1.5 is out", "3.14 pi"]) assert.equal(hasForeignLink(t), false, t);
    const g = filterChat("look https://example.com", "guild");
    assert.ok(g.ok && g.text === "look https://example.com");
  });

  test("step 5: wallet addresses — chat_address in Global", () => {
    assert.ok(hasWalletAddress("send to 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU pls"));
    assert.ok(hasWalletAddress("0x52908400098527886E0F7030069857D2E4169EE7"));
    assert.equal(hasWalletAddress("antidisestablishmentarianismismsextra"), false, "a long word without digits is no address");
    assert.deepEqual(filterChat("tip 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", "global"), { ok: false, code: "chat_address" });
    assert.ok(filterChat("tip 7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU", "party").ok);
  });

  test("step 6: profanity masked with Latin↔Cyrillic look-alikes; the hard list blocks Global with a strike", () => {
    assert.deepEqual(lookAlikes("хуй").slice(1, 2), ["xyй"]);
    const m = maskWords("what the fuck"); // plain
    assert.match(m, /^what the \*+$/);
    // Cyrillic х with a Latin y/u look-alike, and Latin c-y-k-a read as Cyrillic.
    assert.match(maskWords("иди xуй"), /^иди \*+$/);
    assert.match(maskWords("cyka blyat"), /^\*+ \*+$/);
    assert.equal(maskWords("Mass Hit"), "Mass Hit", "words are checked one by one");
    const r = filterChat("you n1gger", "global");
    assert.deepEqual(r, { ok: false, code: "chat_blocked", strike: true });
    assert.ok(textHard("heil hitler"), "a hard phrase across words");
    assert.equal(textHard("kkkkk"), false, "laughter is no slur");
    assert.equal(textHard("жидкость"), false);
    const guild = filterChat("you n1gger", "guild");
    assert.ok(guild.ok && /\*+/.test(guild.text), "outside Global the word is masked, not blocked");
  });

  test("step 7: at most MENTIONS_MAX @Nick count", () => {
    assert.deepEqual(mentionsOf("@Rook @Vlad @Third hi"), ["rook", "vlad"]);
    assert.deepEqual(mentionsOf("mail me at a@b.com @@x"), []);
    assert.deepEqual(mentionsOf("@Rook @rook"), ["rook"]);
    const r = filterChat("@Rook @Vlad @Third gg", "global");
    assert.ok(r.ok && r.mentions.length === CHAT.FILTER.MENTIONS_MAX);
  });

  test("nicknames: profanity, reserved roots after normalisation, short roots as tokens", () => {
    for (const bad of ["Admin", "xAdminx", "4dm1n", "Ad_min", "SpoilsTeam", "iDosHelper", "Support1", "Officials", "SystemBot", "ModRook", "Staffer", "FuckFace", "XyйRaider"]) {
      assert.equal(nameAllowed(bad), false, bad);
    }
    for (const ok of ["Modest", "Commodore", "Rook", "DustyFox42", "Badmood", "Systole"]) assert.equal(nameAllowed(ok), true, ok);
  });
});

const line = (o: Partial<RingLine> & { id: number; rev: number }): RingLine => ({
  channel: "g:eu1",
  userId: "u1",
  nick: "Rook",
  tag: null,
  kind: "msg",
  body: `line ${o.id}`,
  meta: null,
  mentions: null,
  state: "ok",
  toUser: null,
  deletedBy: null,
  at: 1_000,
  ...o,
});

describe("ring (HW §11.2)", () => {
  test("answers above its floor, re-reads below it; a changed line replaces its old revision", () => {
    const r = new ChatRing("g:eu1", 0, 3);
    assert.equal(r.after(0), null, "not primed");
    r.prime([line({ id: 1, rev: 1 }), line({ id: 2, rev: 2 })], 0);
    assert.deepEqual(r.after(0)?.map((x) => x.id), [1, 2]);
    r.push(line({ id: 3, rev: 3 }));
    r.push(line({ id: 4, rev: 4 }));
    // Capacity 3: line 1 (rev 1) left, the floor is 1.
    assert.equal(r.floor, 1);
    assert.equal(r.after(0), null, "a cursor below the floor goes to the database");
    assert.deepEqual(r.after(1)?.map((x) => x.id), [2, 3, 4]);
    // Line 2 hidden: a new revision replaces it.
    r.push(line({ id: 2, rev: 5, state: "hidden" }));
    assert.deepEqual(r.after(4)?.map((x) => [x.id, x.state]), [[2, "hidden"]]);
    assert.equal(r.push(line({ id: 2, rev: 5 })), false, "a repeat is ignored");
    assert.equal(r.push(line({ id: 9, rev: 1 })), false, "below the floor is ignored");
  });

  test("prime keeps lines LISTEN brought during the read; stale rings answer nothing", () => {
    const r = new ChatRing("g:eu1", 0, 100);
    r.push(line({ id: 7, rev: 7 }));
    r.prime([line({ id: 5, rev: 5 }), line({ id: 6, rev: 6 })], 4);
    assert.deepEqual(r.after(4)?.map((x) => x.id), [5, 6, 7]);
    const store = new RingStore({ channels: 2, idleMs: 10 * MIN, lines: 100 });
    const a = store.use("g:eu1", 0);
    a.prime([line({ id: 1, rev: 1 })], 0);
    store.markStale();
    assert.equal(a.after(0), null);
    assert.equal(a.staleFrom, 1);
    store.use("guild:x", 0);
    store.use("party:y", 0);
    assert.equal(store.size, 2, "LRU over the channel cap");
    assert.equal(store.peek("g:eu1"), undefined);
    store.sweep(20 * MIN);
    assert.equal(store.size, 0, "idle rings go");
  });

  test("NOTIFY payload round-trips; a long line is a stub the bus fetches", () => {
    const l = line({ id: 3, rev: 9, body: "hi", mentions: ["u2"], meta: { verified: true } });
    assert.deepEqual(lineFromNotify(notifyPayload(l)), l);
    const big = line({ id: 4, rev: 10, body: "ж".repeat(500) });
    assert.deepEqual(lineFromNotify(notifyPayload(big)), { stub: { id: 4, rev: 10, channel: "g:eu1" } });
    assert.equal(lineFromNotify("not json"), null);
  });
});

describe("what a viewer sees (HW §11.5)", () => {
  const v = (userId: string, o: { admin?: boolean; blocked?: string[] } = {}) => ({ userId, admin: Boolean(o.admin), blocked: new Set(o.blocked ?? []) });
  test("shadow only to its author, hidden as a label to others, blocked authors cut, personal lines to their account", () => {
    const shadow = line({ id: 1, rev: 1, userId: "a", state: "shadow" });
    assert.equal(lineDto(shadow, v("b")), null);
    assert.equal(lineDto(shadow, v("a"))?.text, "line 1");
    const hidden = line({ id: 2, rev: 2, userId: "a", state: "hidden" });
    assert.equal(lineDto(hidden, v("b"))?.text, CHAT.HIDDEN_LABEL);
    assert.equal(lineDto(hidden, v("a"))?.text, "line 2");
    assert.equal(lineDto(hidden, v("c", { admin: true }))?.text, "line 2");
    assert.equal(lineDto(line({ id: 3, rev: 3, userId: "a" }), v("b", { blocked: ["a"] })), null);
    const personal = line({ id: 4, rev: 4, userId: null, kind: "system", toUser: "a" });
    assert.equal(lineDto(personal, v("b")), null);
    assert.ok(lineDto(personal, v("a")));
    const del = lineDto(line({ id: 5, rev: 5, state: "deleted", deletedBy: "Boss" }), v("b"));
    assert.equal(del?.text, "Removed by officer Boss");
    assert.equal(lineDto(line({ id: 6, rev: 6, state: "queued", kind: "feed" }), v("b")), null);
    assert.equal(lineDto(line({ id: 7, rev: 7, userId: "a", mentions: ["b"] }), v("b"))?.mention, true);
  });

  test("the client merges by id, the newer revision wins, a deletion outside a guild drops the line", () => {
    const d = (id: number, rev: number, o: Partial<ChatLineDto> = {}): ChatLineDto => ({ id, rev, kind: "msg", nick: "a", tag: null, text: `t${id}`, at: 0, ...o });
    let have = mergeLines([], [d(2, 2), d(1, 1)]);
    assert.deepEqual(have.map((x) => x.id), [1, 2]);
    have = mergeLines(have, [d(1, 5, { state: "hidden", text: CHAT.HIDDEN_LABEL })]);
    assert.equal(have[0]!.state, "hidden");
    have = mergeLines(have, [d(1, 3)]);
    assert.equal(have[0]!.rev, 5, "an older revision does not undo the newer");
    have = mergeLines(have, [d(2, 6, { state: "deleted", text: "" })]);
    assert.deepEqual(have.map((x) => x.id), [1]);
    have = mergeLines(have, [d(1, 7, { state: "deleted", by: "Boss", text: "Removed by officer Boss" })]);
    assert.equal(have[0]!.by, "Boss", "a guild deletion stays with its label");
    assert.equal(mergeLines([], Array.from({ length: 200 }, (_, i) => d(i + 1, i + 1)), 150).length, 150);
    assert.equal(chatBadgeText(5), "5");
    assert.equal(chatBadgeText(CHAT.UI.BADGE_CAP + 1), `${CHAT.UI.BADGE_CAP}+`);
  });
});

describe("limits and slow mode (HW §11.3)", () => {
  const NOW = 10 * DAY;
  test("gap, lines per minute (Retry-After), repeat", () => {
    const none = { lastAt: null, nMin: 0, firstMinAt: null, repeat: false };
    assert.deepEqual(limitDecision(none, "global", CHAT.CHANNELS.global.gapMs, NOW), { ok: true });
    assert.deepEqual(limitDecision({ ...none, lastAt: NOW - 1_000 }, "global", CHAT.CHANNELS.global.gapMs, NOW), { ok: false, code: "chat_slow", retryAfterMs: CHAT.CHANNELS.global.gapMs - 1_000 });
    const full = { lastAt: NOW - 30_000, nMin: CHAT.CHANNELS.global.perMin, firstMinAt: NOW - 50_000, repeat: false };
    assert.deepEqual(limitDecision(full, "global", CHAT.CHANNELS.global.gapMs, NOW), { ok: false, code: "chat_slow", retryAfterMs: 10_000 });
    assert.equal(limitDecision({ ...full, nMin: CHAT.CHANNELS.global.perMin - 1 }, "global", CHAT.CHANNELS.global.gapMs, NOW).ok, true);
    assert.deepEqual(limitDecision({ ...none, repeat: true }, "party", CHAT.CHANNELS.party.gapMs, NOW), { ok: false, code: "chat_repeat" });
    assert.ok(LIMIT_LOOKBACK_MS >= CHAT.SLOW.MANUAL_MAX_MS && LIMIT_LOOKBACK_MS >= CHAT.FILTER.REPEAT_WINDOW_MS);
  });

  test("auto slow mode with hysteresis: steps up at once, off only after RELEASE_HOLD_MS below RELEASE_BELOW", () => {
    const [[l1, s1], [l2, s2]] = CHAT.SLOW.STEPS;
    let st = nextAutoSlow(0, null, l1! - 1, NOW);
    assert.deepEqual(st, { autoSlowMs: 0, quietSince: null });
    st = nextAutoSlow(0, null, l1!, NOW);
    assert.equal(st.autoSlowMs, s1);
    st = nextAutoSlow(st.autoSlowMs, st.quietSince, l2!, NOW + 1_000);
    assert.equal(st.autoSlowMs, s2);
    // Between the release line and the first step: kept, not quiet.
    st = nextAutoSlow(st.autoSlowMs, st.quietSince, CHAT.SLOW.RELEASE_BELOW + 1, NOW + 2_000);
    assert.deepEqual(st, { autoSlowMs: s2, quietSince: null });
    // Below the release line: quiet starts, the mode holds RELEASE_HOLD_MS.
    st = nextAutoSlow(st.autoSlowMs, st.quietSince, CHAT.SLOW.RELEASE_BELOW - 1, NOW + 3_000);
    assert.deepEqual(st, { autoSlowMs: s2, quietSince: NOW + 3_000 });
    st = nextAutoSlow(st.autoSlowMs, st.quietSince, 0, NOW + 3_000 + CHAT.SLOW.RELEASE_HOLD_MS - 1);
    assert.equal(st.autoSlowMs, s2);
    // A burst in between restarts the hold.
    const burst = nextAutoSlow(st.autoSlowMs, st.quietSince, CHAT.SLOW.RELEASE_BELOW, NOW + 4_000);
    assert.equal(burst.quietSince, null);
    st = nextAutoSlow(st.autoSlowMs, st.quietSince, 0, NOW + 3_000 + CHAT.SLOW.RELEASE_HOLD_MS);
    assert.deepEqual(st, { autoSlowMs: 0, quietSince: null });
  });

  test("the effective gap and the slow mode label of a channel", () => {
    const s = { slowMs: 0, locked: false, autoSlowMs: CHAT.SLOW.STEPS[0]![1] };
    assert.equal(effectiveGapMs("global", s), CHAT.SLOW.STEPS[0]![1]);
    assert.equal(effectiveGapMs("guild", s), CHAT.CHANNELS.guild.gapMs, "auto slow mode is Global only");
    assert.equal(slowModeMs("global", { ...s, slowMs: CHAT.SLOW.MANUAL_MAX_MS }), CHAT.SLOW.MANUAL_MAX_MS);
  });
});

const ctx = (o: Partial<ChatContext> = {}): ChatContext => ({
  userId: "u1",
  nickname: "Rook",
  guest: false,
  admin: false,
  world: "eu1",
  channels: { global: "g:eu1", feed: "sys:eu1", guild: "guild:g1", party: null },
  guildId: "g1",
  tag: "ABC",
  guildRole: "member",
  partyId: null,
  level: 10,
  createdAt: 0,
  verified: false,
  feedHideName: false,
  restrictions: NO_RESTRICTIONS,
  blocked: new Set(),
  loadedAt: 0,
  ...o,
});

describe("who writes where (HW §11.4)", () => {
  const NOW = 30 * DAY;
  const S = { slowMs: 0, locked: false, autoSlowMs: 0 };
  test("Global: account ≥ 24 h AND level ≥ 3, or verified; guests and the feed never", () => {
    assert.equal(globalUnlocked({ createdAt: NOW - CHAT.GLOBAL_WRITE.ACCOUNT_AGE_MS, level: CHAT.GLOBAL_WRITE.MIN_LEVEL, verified: false, admin: false }, NOW), true);
    assert.equal(globalUnlocked({ createdAt: NOW - 1_000, level: 50, verified: false, admin: false }, NOW), false);
    assert.equal(globalUnlocked({ createdAt: 0, level: CHAT.GLOBAL_WRITE.MIN_LEVEL - 1, verified: false, admin: false }, NOW), false);
    assert.equal(globalUnlocked({ createdAt: NOW, level: 1, verified: true, admin: false }, NOW), true);
    assert.deepEqual(writeState(ctx({ createdAt: NOW - 1_000 }), "g:eu1", S, NOW), { ok: false, why: "locked_new" });
    assert.deepEqual(writeState(ctx({ createdAt: NOW - 1_000 }), "guild:g1", S, NOW), { ok: true }, "the guild needs no age");
    assert.deepEqual(writeState(ctx({ guest: true }), "g:eu1", S, NOW), { ok: false, why: "guest" });
    assert.deepEqual(writeState(ctx(), "sys:eu1", S, NOW), { ok: false, why: "readonly" });
    assert.deepEqual(writeState(ctx(), "guild:other", S, NOW), { ok: false, why: "no_channel" });
    assert.deepEqual(writeState(ctx(), "g:eu1", { ...S, locked: true }, NOW), { ok: false, why: "locked" });
    assert.deepEqual(writeState(ctx({ admin: true }), "g:eu1", { ...S, locked: true }, NOW), { ok: true });
  });

  test("a Global-only mute leaves the guild open; a ban closes every channel", () => {
    const r = restrictionsOf(
      [
        { id: "1", kind: "chat_mute", until: new Date(NOW + MIN), chat_scope: "g" },
        { id: "2", kind: "chat_mute", until: new Date(NOW - MIN), chat_scope: null },
        { id: "3", kind: "chat_shadow", until: null, chat_scope: null },
      ],
      NOW,
    );
    assert.equal(r.mutes.length, 1, "expired ones are out");
    assert.equal(r.shadow, true);
    assert.deepEqual(muteFor(r, "global"), { id: 1, until: NOW + MIN, kind: "chat_mute" });
    assert.equal(muteFor(r, "guild"), null);
    const w = writeState(ctx({ restrictions: r }), "g:eu1", S, NOW);
    assert.deepEqual(w, { ok: false, why: "muted", until: NOW + MIN, sanctionId: 1 });
    const ban = restrictionsOf([{ id: "9", kind: "chat_ban", until: null, chat_scope: null }], NOW);
    assert.deepEqual(writeState(ctx({ restrictions: ban }), "guild:g1", S, NOW), { ok: false, why: "banned", until: null, sanctionId: 9 });
  });
});

describe("reports and sanctions (HW §11.5)", () => {
  const rep = (reporterId: string, group: string, at: number, trusted = false): CountingReport => ({ reporterId, group, at, trusted });
  test("≥ GROUPS different groups; every guildless reporter is one group", () => {
    assert.equal(autoActionDecision([rep("a", "none", 1), rep("b", "none", 2), rep("c", "none", 3), rep("d", "none", 4)], []).act, "none");
    assert.equal(autoActionDecision([rep("a", "none", 1), rep("b", "g1", 2)], []).act, "none");
    const d = autoActionDecision([rep("a", "none", 1), rep("b", "g1", 2), rep("c", "g2", 3)], []);
    assert.deepEqual(d, { act: "hide", groups: 3, reporters: ["a", "b", "c"], trusted: 0 });
  });

  test("directly linked accounts are one reporter (no transitivity)", () => {
    const reports = [rep("a", "none", 1), rep("b", "g1", 2), rep("c", "g2", 3)];
    // c is an alt of a: one reporter, the group of the first counted.
    assert.equal(autoActionDecision(reports, [["a", "c"]]).act, "none");
    // a–b and b–c linked, but not a–c: a and c both count (b is skipped as a's link).
    const chain = autoActionDecision([rep("a", "none", 1), rep("b", "g1", 2), rep("c", "g2", 3), rep("d", "g3", 4)], [["a", "b"], ["b", "c"]]);
    assert.deepEqual(chain.reporters, ["a", "c", "d"]);
    assert.equal(chain.act, "hide");
  });

  test("hide by default; a Global mute only with ≥ TRUSTED_NEEDED trusted reporters", () => {
    const base = [rep("a", "none", 1, true), rep("b", "g1", 2), rep("c", "g2", 3)];
    assert.equal(autoActionDecision(base, []).act, "hide");
    const trusted = [rep("a", "none", 1, true), rep("b", "g1", 2, true), rep("c", "g2", 3)];
    assert.equal(autoActionDecision(trusted, []).act, "hide_mute");
    assert.equal(isTrustedReporter(CHAT.AUTO.TRUSTED_CONFIRMED, 0), true);
    assert.equal(isTrustedReporter(CHAT.AUTO.TRUSTED_CONFIRMED - 1, 0), false);
    assert.equal(isTrustedReporter(8, 2), true, "20 % rejected is still trusted");
    assert.equal(isTrustedReporter(8, 3), false);
  });

  test("who counts as a reporter; reasons; strike escalation", () => {
    const NOW = 100 * DAY;
    const base = { guest: false, createdAt: NOW - CHAT.AUTO.REPORTER_MIN_AGE_MS, level: CHAT.AUTO.REPORTER_MIN_LEVEL, restrictions: NO_RESTRICTIONS };
    assert.equal(reporterCounts(base, NOW), true);
    assert.equal(reporterCounts({ ...base, createdAt: NOW - 1 }, NOW), false);
    assert.equal(reporterCounts({ ...base, level: CHAT.AUTO.REPORTER_MIN_LEVEL - 1 }, NOW), false);
    assert.equal(reporterCounts({ ...base, restrictions: { ...NO_RESTRICTIONS, reportsIgnored: true } }, NOW), false);
    assert.deepEqual(CHAT.REPORT.REASONS.map(reportReasonOf), ["spam", "abuse", "scam", "cheating", "other"]);
    assert.equal(reportReasonOf("Insult"), null);
    assert.deepEqual([0, 1, 2, 3, 9].map(strikeMuteMs), [...CHAT.STRIKE.MUTES_MS, CHAT.STRIKE.MUTES_MS.at(-1)!, CHAT.STRIKE.MUTES_MS.at(-1)!]);
  });
});

describe("in-app links (HW §11.3)", () => {
  test("spoils.gg/g/<TAG> and spoils.gg/season become menu hrefs; other text and links stay text", () => {
    const text = "join https://spoils.gg/g/abc or www.spoils.gg/season/ — not spoils.gg/shop, nor evil.gg/g/ABC";
    const links = chatLinks(text);
    assert.deepEqual(links.map((l) => [l.href, l.label]), [
      ["/play?guild=ABC", "[ABC]"],
      ["/play?panel=guild&tab=season", "Season"],
    ]);
    assert.deepEqual(links.map((l) => text.slice(l.at, l.end)), ["https://spoils.gg/g/abc", "www.spoils.gg/season/"]);
    assert.deepEqual(chatLinks("no links here"), []);
    assert.deepEqual(chatLinks("spoils.gg/g/TOOLONG"), [], "a tag is 2–4 characters");
  });
});

describe("misc", () => {
  test("poll cursors, merged feed text", () => {
    assert.deepEqual([...parseCursors("g:eu1@12,guild:0b5c7a5e-0000-4000-8000-000000000000@-1,sys:eu1@x")], [
      ["g:eu1", 12],
      ["guild:0b5c7a5e-0000-4000-8000-000000000000", -1],
      ["sys:eu1", -1],
    ]);
    assert.equal(parseCursors(null).size, 0);
    assert.equal(mergedText("Boss down", 1), "Boss down");
    assert.equal(mergedText("Boss down", 3), "Boss down ×3");
    // A merged feed line's time for the hosts' raid ticker: the merge when it is later than the publication.
    assert.equal(newestEventAt(1_000, 9_000), 9_000);
    assert.equal(newestEventAt(9_000, 1_000), 9_000, "a waiting twin merged before its publication: the publication");
    for (const bad of [undefined, null, "9000", Number.NaN]) assert.equal(newestEventAt(1_000, bad), 1_000, String(bad));
  });
});

describe("the LISTEN bus and the ring after a stub (WP-14 review)", () => {
  /** A pg.Client stand-in: connects, LISTENs and pings without a database. */
  class FakeClient implements ListenClient {
    async connect(): Promise<unknown> {
      return undefined;
    }
    async query(): Promise<unknown> {
      return undefined;
    }
    async end(): Promise<void> {}
    on(): unknown {
      return this;
    }
    removeAllListeners(): unknown {
      return this;
    }
  }

  test("a failed catch-up counts as a drop: the bus reconnects (backoff) and catches up again, the rings stop being stale", async () => {
    let made = 0;
    let ups = 0;
    let downs = 0;
    const bus = new ChatBus(
      {
        onLine: () => undefined,
        onCtl: () => undefined,
        onDown: () => void downs++,
        onUp: async () => {
          ups++;
          if (ups === 1) throw new Error("the database went away during the catch-up");
        },
      },
      () => {
        made++;
        return new FakeClient();
      },
      () => undefined,
    );
    bus.start();
    const end = Date.now() + CHAT.POLL.LISTEN_BACKOFF_MS[0] + 3_000;
    while (ups < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([ups, made, downs, bus.isLive], [2, 2, 1, true]);
    await bus.stop();
  });

  test("unprime: the ring answers nothing until it is read again, and keeps what LISTEN brings meanwhile", () => {
    const ring = new ChatRing("g:eu1", 0, 5);
    const l = (id: number, rev: number): RingLine => ({
      id, rev, channel: "g:eu1", userId: null, nick: "", tag: null, kind: "msg", body: `l${id}`, meta: null, mentions: null,
      state: "ok", toUser: null, deletedBy: null, at: 0,
    });
    ring.prime([l(1, 1), l(2, 2)], 0);
    ring.unprime();
    assert.equal(ring.after(0), null);
    ring.push(l(4, 4));
    ring.prime([l(1, 1), l(2, 2), l(3, 3)], 0);
    assert.deepEqual(ring.after(0)?.map((x) => x.id), [1, 2, 3, 4]);
  });
});
