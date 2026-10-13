import { test } from "node:test";
import assert from "node:assert/strict";
import { CHAT, chatChannelKey, chatSlowMs, feedText, parseChatChannel } from "./chat.js";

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
});
