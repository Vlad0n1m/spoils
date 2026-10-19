import { test } from "node:test";
import assert from "node:assert/strict";
import { CHAT, chatChannelKey, chatSlowMs, feedChannels, feedText, isFeedKind, isTileTickerKind, parseChatChannel, parseTickerLine, slowModeLabel, tickerAge, tileTickerLine, tileTickerText } from "./chat.js";
import { maintenanceFeedFields } from "./world-rules.js";

test("chat: channel keys round-trip", () => {
  assert.equal(chatChannelKey("global", "eu1"), "g:eu1");
  assert.equal(chatChannelKey("feed", "eu1"), "sys:eu1");
  assert.deepEqual(parseChatChannel("guild:abc"), { kind: "guild", id: "abc" });
  assert.deepEqual(parseChatChannel("party:p1"), { kind: "party", id: "p1" });
  assert.equal(parseChatChannel("g:"), null);
  assert.equal(parseChatChannel("dm:x"), null);
});

test("chat: auto slow mode with hysteresis (HW §11.3)", () => {
  assert.equal(chatSlowMs(0, 10, 0), 0);
  assert.equal(chatSlowMs(0, 30, 0), 10_000);
  assert.equal(chatSlowMs(10_000, 60, 0), 20_000);
  // Below 30 but not below 20: the mode stays.
  assert.equal(chatSlowMs(10_000, 25, 10 * 60_000), 10_000);
  // Below 20 for less than 2 min: still on; for 2 min: off.
  assert.equal(chatSlowMs(20_000, 10, CHAT.SLOW.RELEASE_HOLD_MS - 1), 20_000);
  assert.equal(chatSlowMs(20_000, 10, CHAT.SLOW.RELEASE_HOLD_MS), 0);
});

test("chat: feed lines from templates; limits by channel", () => {
  assert.equal(feedText("base_level", { tag: "[ABC]", level: 3 }), "[ABC] base reached level 3");
  assert.equal(feedText("sector_closes", { sector: "C" }), "Sector C closes — low population");
  assert.equal(feedText("boss_killed", { tag: "", nick: "Rook", boss: "Warden", tile: "Ridgeback", tier: "T2" }), "Rook killed the Warden on Ridgeback (T2)");
  assert.equal(CHAT.CHANNELS.global.maxChars, 140);
  assert.ok(CHAT.POLL.WAIT_MAX_MS < 30_000);
  // The folded PC dock polls less often than the open one, still well inside one long-poll.
  assert.ok(CHAT.POLL.CLIENT_FOLDED_GAP_MS > CHAT.POLL.CLIENT_MIN_GAP_MS && CHAT.POLL.CLIENT_FOLDED_GAP_MS < CHAT.POLL.WAIT_MAX_MS);
});

test("chat: who reaches a feed line — Global, every server (HW §11.1)", () => {
  assert.deepEqual(feedChannels("event_announced", "eu1", ["eu1", "eu2"]), ["sys:eu1"]);
  assert.deepEqual(feedChannels("boss_killed", "eu1", ["eu1", "eu2"]), ["sys:eu1", "g:eu1"]);
  // server_opened goes to every server, the new one included.
  assert.deepEqual(feedChannels("server_opened", "eu2", ["eu1", "eu2", "eu3"]), ["sys:eu2", "g:eu2", "sys:eu1", "g:eu1", "sys:eu3", "g:eu3"]);
  // A maintenance window (HW §15 step 1) reaches every server's feed and Global, with absolute UTC times.
  assert.deepEqual(feedChannels("maintenance", "eu1", ["eu1", "eu2"]), ["sys:eu1", "g:eu1", "sys:eu2", "g:eu2"]);
  const at = Date.UTC(2026, 9, 20, 6, 0);
  assert.equal(feedText("maintenance", maintenanceFeedFields(at, at - 55 * 60_000)), "Update on Oct 20 at 06:00 UTC: new drops close at 05:05 UTC");
  assert.ok(feedText("maintenance", maintenanceFeedFields(at, at)).length <= CHAT.TICKER.MAX_CHARS);
  // A switch just after midnight UTC: the lobby closes the day before — its time carries that day.
  const night = Date.UTC(2026, 9, 20, 0, 30);
  assert.equal(feedText("maintenance", maintenanceFeedFields(night, night - 55 * 60_000)), "Update on Oct 20 at 00:30 UTC: new drops close at Oct 19 23:35 UTC");
  assert.equal(feedText("maintenance", maintenanceFeedFields(Date.UTC(2027, 0, 1, 0, 10), Date.UTC(2026, 11, 31, 23, 15))), "Update on Jan 1 at 00:10 UTC: new drops close at Dec 31 23:15 UTC");
  assert.ok(feedText("maintenance", maintenanceFeedFields(night, night - 24 * 60 * 60_000)).length <= CHAT.TICKER.MAX_CHARS);
  assert.ok(Object.values(CHAT.FEED).filter((f) => f.allServers).every((f) => f.global));
  assert.equal(tileTickerText("event_soon", { event: "Oil pump", time: "1:00" }), "Oil pump starts in 1:00");
  assert.equal(tileTickerText("airdrop"), "Supply drop incoming");
  assert.equal(tileTickerText("boss_awake"), "Boss is awake");
});

test("chat: the Global lock label follows CHAT.GLOBAL_WRITE", () => {
  assert.equal(CHAT.LOCKED_NEW_LABEL, "Global chat unlocks at level 3 and 24 h after sign-up (or with the Season Pass).");
  assert.ok(CHAT.LOCKED_NEW_LABEL.includes(`level ${CHAT.GLOBAL_WRITE.MIN_LEVEL} `));
  assert.ok(CHAT.LOCKED_NEW_LABEL.includes(`${CHAT.GLOBAL_WRITE.ACCOUNT_AGE_MS / 3_600_000} h`));
});

test("chat: slow mode line from the gap — off, auto steps, manual up to MANUAL_MAX_MS", () => {
  assert.equal(slowModeLabel(0), null);
  assert.deepEqual(CHAT.SLOW.STEPS.map(([, ms]) => slowModeLabel(ms)), ["Slow mode: 10s", "Slow mode: 20s"]);
  assert.equal(slowModeLabel(chatSlowMs(0, 30, 0)), "Slow mode: 10s");
  assert.equal(slowModeLabel(CHAT.SLOW.MANUAL_MAX_MS * 5), `Slow mode: ${CHAT.SLOW.MANUAL_MAX_MS / 1000}s`);
  assert.equal(slowModeLabel(1_500), "Slow mode: 2s");
});

test("chat: raid ticker lines — the room's own from the book, the wire checked (WP-14 client, HW §11.1)", () => {
  assert.deepEqual(tileTickerLine("event_soon", { event: "Oil pump", time: "1:00" }), { k: "event_soon", t: "Oil pump starts in 1:00" });
  assert.deepEqual(tileTickerLine("boss_awake"), { k: "boss_awake", t: "Boss is awake" });
  assert.ok(isFeedKind("boss_killed") && !isFeedKind("airdrop") && !isFeedKind("toString"));
  assert.ok(isTileTickerKind("airdrop") && !isTileTickerKind("base_level") && !isTileTickerKind("constructor"));
  // Off the wire: a known kind and a non-empty text, white space folded, cut to MAX_CHARS.
  assert.deepEqual(parseTickerLine({ k: "base_level", t: "  [ABC] base  reached level 3 " }), { k: "base_level", t: "[ABC] base reached level 3" });
  assert.equal(parseTickerLine({ k: "chat", t: "hello" }), null, "no free text: an unknown kind is not a ticker line");
  assert.equal(parseTickerLine({ k: "airdrop", t: "   " }), null);
  assert.equal(parseTickerLine({ k: "airdrop" }), null);
  assert.equal(parseTickerLine("Supply drop incoming"), null);
  assert.equal(parseTickerLine(null), null);
  assert.equal(parseTickerLine({ k: "server_opened", t: "x".repeat(CHAT.TICKER.MAX_CHARS * 2) })!.t.length, CHAT.TICKER.MAX_CHARS);
  // The ticker shows fewer lines than it queues on a phone, and holds a line shorter than it lets one wait.
  assert.ok(CHAT.TICKER.LINES <= CHAT.TICKER.LINES_PC && CHAT.TICKER.HOLD_MS < CHAT.TICKER.DROP_OLDER_MS);
  // A feed line keeps its id (W's merge «… ×2» replaces it on the client); a tile line or a bad id carries none.
  assert.deepEqual(parseTickerLine({ k: "boss_killed", t: "Rook killed the Warden", i: 42 }), { k: "boss_killed", t: "Rook killed the Warden", i: 42 });
  for (const i of [0, -3, 1.5, "42", Number.NaN, 2 ** 60]) assert.equal("i" in parseTickerLine({ k: "boss_killed", t: "x", i })!, false, String(i));
  assert.equal("i" in parseTickerLine({ k: "airdrop", t: "Supply drop incoming", i: 7 })!, false);
  // A revision of a merged feed line can still arrive after the first one left the screen: SEEN_MS outlasts it.
  assert.ok(CHAT.TICKER.SEEN_MS >= CHAT.FEED_GAP_MS + CHAT.TICKER.DROP_OLDER_MS);
  // The line's age (`a`, ms since its event): whole ms above 0 kept, on any kind; 0, junk or nothing — no field (age 0).
  assert.deepEqual(parseTickerLine({ k: "boss_killed", t: "x", i: 42, a: 2_400.6 }), { k: "boss_killed", t: "x", i: 42, a: 2_401 });
  assert.deepEqual(parseTickerLine({ k: "airdrop", t: "Supply drop incoming", a: 120 }), { k: "airdrop", t: "Supply drop incoming", a: 120 });
  for (const a of [0, -5, "300", Number.NaN, Number.POSITIVE_INFINITY, null]) assert.equal("a" in parseTickerLine({ k: "airdrop", t: "x", a })!, false, String(a));
  assert.deepEqual([tickerAge(-1), tickerAge(0), tickerAge(0.4), tickerAge(999.5), tickerAge(Number.NaN)], [0, 0, 0, 1_000, 0]);
});
