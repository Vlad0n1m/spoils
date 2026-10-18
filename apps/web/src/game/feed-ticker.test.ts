/**
 * The raid ticker (WP-14 client, HW §11.1): the queue — slots per layout, the hold, the queue cap, stale waiting lines
 * (by the event's age, end to end), repeats, W's merged feed lines replacing theirs, the `World feed in raid` switch —
 * the system that feeds the store from `ev` batches (and that the renderer's registry creates it), the raid's lifetime
 * (a hex hop keeps the ticker, a new raid starts empty, the raid screen's end clears it), and the view.
 * The whole way from a host's relay over a real WebSocket into this system and view is in game-server
 * world/hex-host.test.ts («the raid ticker»).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { CHAT, type EventsMsg } from "@extract/shared";
import {
  TickerQueue,
  createFeedTickerSystem,
  feedInRaid,
  feedTicker,
  feedTickerView,
  mountFeedTicker,
  raidTickerUp,
  setFeedInRaid,
} from "./feed-ticker";
import { SYSTEM_FACTORIES } from "./systems-registry";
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

test("same events merge (HW §11.1): W's revision of a feed line («… ×2», same id) replaces it, never a second line", () => {
  const kill = (t: string, i = 42) => ({ k: "boss_killed", t, i });
  // On screen: the new text in place, held HOLD_MS again (the count changed — worth reading).
  const q = new TickerQueue(LINES);
  q.push([kill("[ABC] Rook killed the Warden")], 0);
  const id = q.lines()[0]!.id;
  assert.equal(q.push([kill("[ABC] Rook killed the Warden ×2")], 1_000), true);
  assert.deepEqual(texts(q), ["[ABC] Rook killed the Warden ×2"]);
  assert.equal(q.lines()[0]!.id, id, "the same line, not a new one");
  assert.equal(q.waitingCount, 0);
  assert.equal(q.nextAt(), 1_000 + HOLD_MS);
  assert.equal(q.push([kill("[ABC] Rook killed the Warden ×2")], 1_500), false, "the same revision again changes nothing");
  // Waiting behind another line: the waiting one takes the new text.
  const w = new TickerQueue(LINES);
  w.push([feed("A"), kill("K")], 0);
  w.push([kill("K ×2")], 100);
  assert.equal(w.waitingCount, 1);
  w.step(HOLD_MS);
  assert.deepEqual(texts(w), ["K ×2"]);
  // Gone from the screen: a later revision is not shown again (the raider read that news); another id is.
  q.step(1_000 + HOLD_MS);
  assert.deepEqual(texts(q), []);
  assert.equal(q.push([kill("[ABC] Rook killed the Warden ×3")], 6_000), false);
  assert.equal(q.waitingCount, 0);
  q.push([kill("[ABC] Rook killed the Warden", 43)], 6_000);
  assert.deepEqual(texts(q), ["[ABC] Rook killed the Warden"], "a different feed line with the same words still shows");
  // SEEN_MS later the id is forgotten (W never sends a revision that late: it merges inside FEED_GAP_MS).
  q.push([kill("X", 42)], 6_000 + CHAT.TICKER.SEEN_MS + 1);
  assert.deepEqual(texts(q), ["X"]);
  // A new raid forgets everything.
  const c = new TickerQueue(LINES);
  c.push([kill("K", 7)], 0);
  c.step(HOLD_MS);
  c.clear();
  c.push([kill("K ×2", 7)], HOLD_MS + 1);
  assert.deepEqual(texts(c), ["K ×2"]);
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

/** A GameContext with only the Pixi Application (the ticker system reads nothing else). */
const onApp = (app: object) => ({ app }) as unknown as GameContext;

test("the system feeds the store from ev batches; a new raid starts empty; the switch is this device's", () => {
  const sys = createFeedTickerSystem();
  const ctx = onApp({});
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
  const next = createFeedTickerSystem();
  next.init?.(onApp({}));
  assert.equal(feedTicker.get().length, 0, "nothing carries over to the next raid (its own Application)");
  next.dispose();
});

test("a hex hop keeps the ticker (§5 п. 611): the next room's init on the same Application — the lines on screen, the waiting ones and the W ids shown stay", () => {
  const kill = (t: string, i: number) => ({ k: "boss_killed", t, i });
  const app = {};
  const a = createFeedTickerSystem();
  a.init?.(onApp(app));
  feedTicker.setSlots(LINES_PC);
  a.onEvents?.({ ticker: [kill("[ABC] Rook killed the Warden", 7), feed("1"), feed("2"), feed("3")] } as EventsMsg, onApp(app));
  assert.deepEqual(feedTicker.get().map((l) => l.text), ["[ABC] Rook killed the Warden", "1", "2"]);
  // The kill leaves the screen before the hop (a phone's single slot keeps the newest line); «3» waits.
  feedTicker.setSlots(LINES);
  assert.deepEqual(feedTicker.get().map((l) => l.text), ["2"]);
  // The hop, as GameRenderer.switchRoom runs it: A's systems are disposed, B's are made and init on the same Application.
  a.dispose();
  const b = createFeedTickerSystem();
  b.init?.(onApp(app));
  assert.deepEqual(feedTicker.get().map((l) => l.text), ["2"], "the line on screen stays through the hop");
  feedTicker.setSlots(LINES_PC);
  assert.deepEqual(feedTicker.get().map((l) => l.text), ["2", "3"], "the waiting line too");
  // W merges a second kill into the line the raider read before the hop: B's relay brings the revision — no news.
  b.onEvents?.({ ticker: [kill("[ABC] Rook killed the Warden ×2", 7)] } as EventsMsg, onApp(app));
  assert.deepEqual(feedTicker.get().map((l) => l.text), ["2", "3"], "a feed line that left the screen is not shown again after a hop");
  b.dispose();
  // Any other Application at init — a new raid, or a hop that fell back to a fresh renderer — starts empty.
  const c = createFeedTickerSystem();
  c.init?.(onApp({}));
  assert.equal(feedTicker.get().length, 0);
  c.onEvents?.({ ticker: [kill("[ABC] Rook killed the Warden ×2", 7)] } as EventsMsg, onApp({}));
  assert.deepEqual(feedTicker.get().map((l) => l.text), ["[ABC] Rook killed the Warden ×2"]);
  c.dispose();
  feedTicker.setSlots(LINES);
  feedTicker.clear();
});

test("the raid screen's HUD is the ticker's raid: its last <FeedTicker/> unmount clears the store; raidTickerUp() while one is up", () => {
  assert.equal(raidTickerUp(), false, "the lobby: no raid ticker (the audio popover there has no `World feed in raid` row)");
  const sys = createFeedTickerSystem();
  sys.init?.(onApp({}));
  const first = mountFeedTicker();
  // React StrictMode (dev) mounts, unmounts and mounts again: one view is still up after the first unmount.
  const second = mountFeedTicker();
  assert.equal(raidTickerUp(), true);
  sys.onEvents?.({ ticker: [tile("Boss is awake")] } as EventsMsg, onApp({}));
  second();
  second();
  assert.equal(raidTickerUp(), true, "an unmount runs once");
  assert.deepEqual(feedTicker.get().map((l) => l.text), ["Boss is awake"], "a view is still up: the raid goes on");
  first();
  assert.equal(raidTickerUp(), false);
  assert.equal(feedTicker.get().length, 0, "the raid screen closed: nothing is left for the next raid");
  sys.dispose();
});

test("a line's age counts from its event (the room's `a`), not from its arrival — HW §11.1's 10 s end to end", () => {
  const aged = (t: string, a: number, i?: number) => ({ k: "boss_killed", t, a, ...(i ? { i } : {}) });
  const q = new TickerQueue(LINES);
  // A is up; B arrives 7 s old and waits: it is dropped 3 s later (its event's 10 s), not 10 s after it came.
  q.push([feed("A"), aged("B", 7_000)], 0);
  assert.deepEqual(texts(q), ["A"]);
  assert.equal(q.nextAt(), DROP_OLDER_MS - 7_000);
  q.step(DROP_OLDER_MS - 7_000);
  assert.equal(q.waitingCount, 0, "B went stale while A was up");
  q.step(HOLD_MS);
  assert.deepEqual(texts(q), [], "B was never shown");
  // A line already DROP_OLDER_MS old on arrival is no news; a younger one shows at once on a free slot.
  assert.equal(q.push([aged("late", DROP_OLDER_MS)], 10_000), false);
  assert.equal(q.push([aged("fresh", DROP_OLDER_MS - 1)], 10_000), true);
  assert.deepEqual(texts(q), ["fresh"]);
  // A merged revision is as fresh as the merge: it keeps its waiting line alive past the first event's 10 s.
  const w = new TickerQueue(LINES);
  w.push([feed("up"), aged("K", DROP_OLDER_MS - HOLD_MS, 5)], 0);
  w.push([aged("K ×2", 0, 5)], HOLD_MS / 2);
  // HOLD_MS: `up` leaves — and the first kill alone would be DROP_OLDER_MS old right then, dropped before the slot frees.
  w.step(HOLD_MS);
  assert.deepEqual(texts(w), ["K ×2"], "the merge kept it alive");
  // Lines without `a` (a host before the field) count from their arrival.
  const o = new TickerQueue(LINES);
  o.push([feed("A"), feed("B")], 0);
  assert.equal(o.nextAt(), HOLD_MS);
  o.step(DROP_OLDER_MS - 1);
  assert.equal(o.waitingCount, 0, "B waited behind A and its next turn came after it went stale");
});

test("the renderer's registry creates the ticker system: an ev batch through it reaches the store", () => {
  const systems = SYSTEM_FACTORIES.map((f) => f());
  try {
    const ticker = systems.filter((s) => s.id === "feed-ticker");
    assert.equal(ticker.length, 1, "systems-registry.ts creates createFeedTickerSystem once");
    const ctx = {} as GameContext;
    ticker[0]!.init?.(ctx);
    // As renderer.ts onEvents does: every system with onEvents gets the batch.
    const ev = { ticker: [{ k: "server_opened", t: "Server EU-2 is open", i: 3, a: 500 }] } as EventsMsg;
    for (const s of systems) if (s.id === "feed-ticker") s.onEvents?.(ev, ctx);
    assert.deepEqual(feedTicker.get().map((l) => [l.text, l.feedId]), [["Server EU-2 is open", 3]]);
  } finally {
    for (const s of systems) s.dispose();
  }
  // Dispose leaves the store (a hop's next room takes it over); the raid screen's end clears it.
  assert.equal(feedTicker.get().length, 1);
  mountFeedTicker()();
  assert.equal(feedTicker.get().length, 0);
});

test("the view: one small translucent frameless line on a phone, up to three on PC; tile lines amber; nothing for none", () => {
  const q = new TickerQueue(LINES_PC);
  q.push([feed("[ABC] base reached level 3"), tile("Boss is awake")], 0);
  assert.equal(feedTickerView([], true), null);
  const phone = renderToStaticMarkup(feedTickerView(q.lines(), true)!);
  assert.match(phone, /role="status"/);
  assert.match(phone, /aria-label="World feed"/);
  assert.match(phone, /\[ABC\] base reached level 3/);
  assert.match(phone, /bg-black\/30/, "translucent");
  assert.match(phone, /truncate/, "cut with an ellipsis");
  assert.doesNotMatch(phone, /border/, "no frame");
  assert.match(phone, /text-amber-200[^>]*>Boss is awake/, "the room's own line in amber");
  const pc = renderToStaticMarkup(feedTickerView(q.lines(), false)!);
  assert.match(pc, /max-w-\[min\(32rem,60vw\)\]/);
  assert.equal((pc.match(/<p /g) ?? []).length, 2);
});
