/**
 * Crash ring (WP-13, GS §8.3 A-10): each room keeps the last CRASH_RING client frames with their userId;
 * the crash log marks the ones within CRASH_AFTER_MSG_MS of the crash and lists their senders first.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/game-server/src/rooms/message-ring.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { INTEGRITY } from "@extract/shared";
import { MessageRing, clearRings, crashReport, registerRing } from "./message-ring.js";

test("the ring keeps the last CRASH_RING frames, oldest first, heads only", () => {
  const r = new MessageRing();
  assert.equal(r.capacity, INTEGRITY.A10.CRASH_RING);
  for (let i = 0; i < INTEGRITY.A10.CRASH_RING + 5; i++) {
    r.push({ at: i, userId: `u${i}`, sessionId: `s${i}`, frame: new Uint8Array([13, i & 0xff, 1, 2, 3, 4, 5, 6, 7, 8, 9]) });
  }
  const es = r.entries();
  assert.equal(es.length, INTEGRITY.A10.CRASH_RING);
  assert.equal(es[0]!.userId, "u5");
  assert.equal(es.at(-1)!.userId, `u${INTEGRITY.A10.CRASH_RING + 4}`);
  assert.equal(es[0]!.head.length, 16, "8 bytes of head, never the payload");
  assert.equal(es[0]!.bytes, 11);
});

test("the crash report marks the senders of the last CRASH_AFTER_MSG_MS", () => {
  clearRings();
  const now = 1_000_000;
  const { ring, release } = registerRing("m1");
  ring.push({ at: now - INTEGRITY.A10.CRASH_AFTER_MSG_MS - 1, userId: "old", sessionId: "s1", frame: new Uint8Array([13]) });
  ring.push({ at: now - 100, userId: "suspect", sessionId: "s2", frame: new Uint8Array([13, 7]) });
  const text = crashReport(now);
  assert.match(text, /senders within .* ms: suspect$/m);
  assert.match(text, /! .* user=suspect/);
  assert.match(text, /^ {3}.* user=old/m);
  assert.equal(crashReport(now, "other").split("\n").length, 1, "only the asked room");
  release();
  assert.match(crashReport(now), /: none$/);
});
