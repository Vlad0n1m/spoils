import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMS, EMOTES, PING_KINDS, isEmoteId, isPingKind, takeRate } from "./comms.js";

test("takeRate: a sliding window of max events per windowMs", () => {
  const t: number[] = [];
  assert.equal(takeRate(t, 0, 3, 5000), true);
  assert.equal(takeRate(t, 100, 3, 5000), true);
  assert.equal(takeRate(t, 200, 3, 5000), true);
  assert.equal(takeRate(t, 4999, 3, 5000), false, "the refused one is not recorded");
  assert.equal(takeRate(t, 5000, 3, 5000), true, "the first left the window");
  assert.equal(takeRate(t, 5050, 3, 5000), false);
  assert.deepEqual(t, [100, 200, 5000]);
});

test("ping kinds and emotes are closed preset lists", () => {
  assert.equal(PING_KINDS.length, 5);
  assert.equal(EMOTES.length, 5);
  assert.ok(isPingKind("enemy") && !isPingKind("Enemy") && !isPingKind(1));
  assert.ok(isEmoteId("gg") && !isEmoteId("hello there"));
  assert.ok(COMMS.PING_TTL_MS === 8000 && COMMS.EMOTE_TTL_MS === 3000);
});
