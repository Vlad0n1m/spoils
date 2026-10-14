/**
 * The raid ticker (WP-14 client, HW §11.1): the queue — slots per layout, the hold, the queue cap, stale waiting lines,
 * repeats, the `World feed in raid` switch — and the system that feeds the store from `ev` batches.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CHAT, type EventsMsg } from "@extract/shared";
import { TickerQueue, createFeedTickerSystem, feedInRaid, feedTicker, setFeedInRaid } from "./feed-ticker";
import type { GameContext } from "./systems";

const feed = (t: string) => ({ k: "base_level", t });
const tile = (t: string) => ({ k: "boss_awake", t });
const texts = (q: TickerQueue) => q.lines().map((l) => l.text);
const { HOLD_MS, QUEUE, DROP_OLDER_MS, LINES, LINES_PC } = CHAT.TICKER;

test("phone: one line at a time, each held HOLD_MS, the next one follows", () => {
  const q = new TickerQueue(LINES);
  assert.equal(q.push([feed("A"), feed("B")], 0), true);
  assert.deepEqual(texts(q), ["A"]);
  assert.equal(q.waitingCount, 1);
  assert.equal(q.nextAt(), HOLD_MS);
  assert.equal(q.step(HOLD_MS - 1), false);
  assert.equal(q.step(HOLD_MS), true);
  assert.deepEqual(texts(q), ["B"]);
  assert.equal(q.step(2 * HOLD_MS), true);
  assert.deepEqual(texts(q), []);
  assert.equal(q.nextAt(), null);
});

test("PC: LINES_PC lines at once; the queue keeps the newest QUEUE, a waiting line goes stale after DROP_OLDER_MS", () => {
  const q = new TickerQueue(LINES_PC);
  q.push(["1", "2", "3"].map(feed), 0);
  assert.deepEqual(texts(q), ["1", "2", "3"]);
  q.push(["4", "5", "6", "7", "8"].map(feed), 100);
  assert.equal(q.waitingCount, QUEUE, "the oldest waiting lines made room for the newest");
  // The shown lines end at HOLD_MS: the newest QUEUE take their places.
  q.step(HOLD_MS);
  assert.deepEqual(texts(q), ["6", "7", "8"]);
  // A burst bigger than the slots and the queue.
  const b = new TickerQueue(LINES_PC);
  b.push(["1", "2", "3", "4", "5", "6", "7"].map(feed), 0);
  assert.deepEqual(texts(b), ["1", "2", "3"], "the slots take the burst's oldest, in time order");
  assert.equal(b.waitingCount, QUEUE);
  b.step(HOLD_MS);
  assert.deepEqual(texts(b), ["5", "6", "7"], "behind them waited the newest QUEUE");
  // On a phone the last of a full queue would come after its news is old: dropped, never shown.
  assert.ok(HOLD_MS * QUEUE >= DROP_OLDER_MS, "the book's numbers make the last waiting line stale on a phone");
  const p = new TickerQueue(LINES);
  p.push(["A", "B", "C", "D"].map(feed), 0);
  assert.deepEqual(texts(p), ["A"]);
  p.step(HOLD_MS);
  assert.deepEqual(texts(p), ["B"]);
  p.step(2 * HOLD_MS);
  assert.deepEqual(texts(p), ["C"]);
  assert.equal(p.nextAt(), DROP_OLDER_MS, "D goes stale before C ends");
  p.step(DROP_OLDER_MS);
  assert.equal(p.waitingCount, 0);
  p.step(3 * HOLD_MS);
  assert.deepEqual(texts(p), [], "D was never shown");
});

test("bad and repeated lines are skipped; the switch hides world feed lines, never the room's own", () => {
  const q = new TickerQueue(LINES_PC);
  q.push([feed("A"), { k: "chat", t: "free text" }, null, "A", feed("A"), tile("Boss is awake")], 0);
  assert.deepEqual(texts(q), ["A", "Boss is awake"]);
  assert.deepEqual(q.lines().map((l) => l.feed), [true, false]);
  q.push([feed("A")], 10);
  assert.equal(q.lines().length, 2, "the same text on screen is not repeated");
  // Off: world feed lines are skipped and leave the screen; tile lines stay.
  q.push([feed("B")], 20, false);
  assert.deepEqual(texts(q), ["A", "Boss is awake"]);
  assert.equal(q.dropFeed(30), true);
  assert.deepEqual(texts(q), ["Boss is awake"]);
});

test("fewer slots (PC → phone) keep the newest shown line", () => {
  const q = new TickerQueue(LINES_PC);
  q.push([feed("1"), feed("2"), feed("3")], 0);
  assert.equal(q.setSlots(LINES, 10), true);
  assert.deepEqual(texts(q), ["3"]);
  assert.equal(q.setSlots(LINES, 10), false);
  assert.equal(q.clear(), true);
  assert.equal(q.clear(), false);
});

test("the system feeds the store from ev batches; a new raid starts empty; the switch is this device's", () => {
  const sys = createFeedTickerSystem();
  const ctx = {} as GameContext;
  sys.init?.(ctx);
  assert.equal(feedTicker.get().length, 0);
  sys.onEvents?.({ ticker: [feed("[ABC] base reached level 3")] } as EventsMsg, ctx);
  sys.onEvents?.({ xp: [] } as EventsMsg, ctx);
  assert.deepEqual(feedTicker.get().map((l) => l.text), ["[ABC] base reached level 3"]);
  let seen = 0;
  const off = feedTicker.subscribe(() => seen++);
  assert.equal(feedInRaid(), true);
  setFeedInRaid(false);
  assert.equal(feedInRaid(), false);
  assert.equal(feedTicker.get().length, 0, "Off takes the world feed line off the screen");
  assert.equal(seen, 1);
  sys.onEvents?.({ ticker: [feed("[XYZ] moved to #2 in Season 1"), tile("Boss is awake")] } as EventsMsg, ctx);
  assert.deepEqual(feedTicker.get().map((l) => l.text), ["Boss is awake"]);
  setFeedInRaid(true);
  off();
  sys.dispose();
  assert.equal(feedTicker.get().length, 0, "nothing carries over to the next raid");
});
