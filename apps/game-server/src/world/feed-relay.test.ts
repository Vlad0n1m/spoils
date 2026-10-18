/**
 * The hex host's raid ticker (WP-14 client; HW §11.1 «Лента в рейде», Tile): the assignment's feed lines become ticker
 * lines for every running room of the host — fresh ones only (by W's clock), the newest CHAT.TICKER.QUEUE, malformed
 * ones skipped, W's id kept so a merged revision («… ×2») replaces its line; every line keeps its event's time and goes
 * out with its age (`a`), so the 10 s limit holds end to end; the room's outbox holds them for the next `ev` batches and
 * drops what is too old; the room's own lines take the same way — `Supply drop incoming` from the tick's drop
 * announcement, the event plan's `… starts in 1:00` and `Boss is awake` at their time and once (WP-10 schedules them).
 * The end to end path (assignment → BattleRoom → a colyseus.js client → the web's ticker system and view) is in
 * hex-host.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CHAT, PERF_BUDGET, RES_MECH, RES_EVENTS, SERVER_TICK_MS, TILE, type AssignmentFeedLine, type EventsMsg, type TickerEvMsg, type WorldAssignment } from "@extract/shared";
import type { MatchEvent } from "../sim/types.js";
import {
  TickerOutbox,
  cancelEventTicker,
  eventTickerLines,
  feedTickerLines,
  relayFeed,
  scheduleEventTicker,
  tileTicker,
  withTicker,
} from "./feed-relay.js";
import type { TileRoom, TileRoomEntry } from "./tile-directory.js";

const NOW = 1_800_000_000_000;
let id = 0;
const line = (kind: string, text: string, ageMs = 0): AssignmentFeedLine => ({
  rev: ++id,
  id,
  kind,
  text,
  at: NOW - ageMs,
  guildId: null,
  tag: null,
});

/** A room as the relay sees it: BattleRoom's `ticker` outbox on a test clock. */
class SinkRoom {
  t = NOW;
  readonly ticker = new TickerOutbox(() => this.t);
  disposed = false;
  readonly match = { ended: false } as TileRoom["match"];
  wipe(): void {}
  async forceDispose(): Promise<void> {}
  /** What the next dispatch sends (texts only). */
  sent(events?: readonly MatchEvent[] | null): string[] {
    return (this.ticker.take(events) ?? []).map((l) => l.t);
  }
}
const asRoom = (r: SinkRoom) => r as unknown as TileRoom;
/** Lines without W's id and their age, for the cases that are not about them. */
const bare = (ls: readonly TickerEvMsg[] | null) => (ls ?? []).map(({ k, t }) => ({ k, t }));

const entry = (room: object) => ({ room }) as unknown as TileRoomEntry;
const dirOf = (rooms: object[], serverTime: number | null = NOW) => ({
  current: () => (serverTime === null ? null : ({ serverTime } as WorldAssignment)),
  allRooms: () => rooms.map(entry),
});

test("feedTickerLines: fresh well-formed feed lines by W's clock, the newest QUEUE, oldest first, W's id and the age kept", () => {
  const lines = [
    line("base_level", "[OLD] base reached level 2", CHAT.TICKER.DROP_OLDER_MS + 1),
    line("base_level", "[ABC] base reached level 3", CHAT.TICKER.DROP_OLDER_MS),
    line("boss_killed", "[ABC]  Rook killed the Warden on Ridgeback (T2) ", 4_000),
    line("server_opened", "Server EU-2 is open", 1_000),
    line("sector_closes", "Sector C closes — low population", 0),
  ];
  const out = feedTickerLines(lines, NOW);
  assert.equal(out.length, CHAT.TICKER.QUEUE);
  assert.deepEqual(out, [
    { k: "boss_killed", t: "[ABC] Rook killed the Warden on Ridgeback (T2)", i: lines[2]!.id, a: 4_000 },
    { k: "server_opened", t: "Server EU-2 is open", i: lines[3]!.id, a: 1_000 },
    { k: "sector_closes", t: "Sector C closes — low population", i: lines[4]!.id },
  ]);
  // A line exactly DROP_OLDER_MS old still goes; one ms older does not.
  assert.deepEqual(bare(feedTickerLines([line("base_level", "a", CHAT.TICKER.DROP_OLDER_MS)], NOW)), [{ k: "base_level", t: "a" }]);
  assert.deepEqual(feedTickerLines([line("base_level", "a", CHAT.TICKER.DROP_OLDER_MS + 1)], NOW), []);
  // A line without a usable id still goes, without one.
  assert.deepEqual(feedTickerLines([{ ...line("base_level", "a"), id: 0 }], NOW), [{ k: "base_level", t: "a" }]);
});

test("feedTickerLines: malformed lines are skipped, texts are cut, a non-array is nothing", () => {
  const long = "x".repeat(CHAT.TICKER.MAX_CHARS + 50);
  const out = feedTickerLines(
    [
      null,
      "Server EU-2 is open",
      { ...line("chat", "free text is not a feed line") },
      { ...line("base_level", "no time"), at: "now" },
      { ...line("base_level", "   ") },
      { ...line("base_level", 42 as unknown as string) },
      line("server_opened", long),
    ],
    NOW,
  );
  assert.deepEqual(bare(out), [{ k: "server_opened", t: "x".repeat(CHAT.TICKER.MAX_CHARS) }]);
  assert.deepEqual(feedTickerLines(undefined, NOW), []);
  assert.deepEqual(feedTickerLines({ lines: [] }, NOW), []);
  assert.deepEqual(feedTickerLines([line("base_level", "a")], Number.NaN), []);
});

test("relayFeed: every running room of the host gets the fresh lines; ended, disposed and outbox-less rooms do not", () => {
  const live = new SinkRoom();
  const live2 = new SinkRoom();
  const ended = new SinkRoom();
  (ended.match as { ended: boolean }).ended = true;
  const gone = new SinkRoom();
  gone.disposed = true;
  const plain = { disposed: false, match: { ended: false }, wipe() {}, async forceDispose() {} };
  const lines = [line("base_level", "[ABC] base reached level 3", 2_000), line("event_announced", "Oil pump on Red Mesa (T3) in 5:00", 60_000)];
  assert.equal(relayFeed(dirOf([live, ended, gone, plain, live2]), lines), 2);
  assert.deepEqual(live.sent(), ["[ABC] base reached level 3"]);
  assert.deepEqual(live2.sent(), ["[ABC] base reached level 3"]);
  assert.equal(ended.ticker.size + gone.ticker.size, 0);
  // Nothing fresh: no room is touched.
  assert.equal(relayFeed(dirOf([live]), [line("base_level", "late", 60_000)]), 0);
  assert.equal(relayFeed(dirOf([live]), []), 0);
  assert.equal(live.ticker.size, 0);
  // No assignment yet (cannot happen on the poll path): the host's own clock.
  const real = new SinkRoom();
  assert.equal(relayFeed(dirOf([real], null), [{ ...line("server_opened", "Server EU-2 is open"), at: Date.now() }]), 1);
});

test("relayFeed: W's merge of a repeated event («… ×2», same id) replaces the waiting line — one ticker line, not two", () => {
  const room = new SinkRoom();
  const first = line("boss_killed", "[ABC] Rook killed the Warden on Ridgeback (T2)", 1_000);
  relayFeed(dirOf([room]), [first]);
  // The next assignment brings the same line again: W merged a second kill into it (a new revision of the same id; its
  // `at` is the merge — lib/chat/feed.ts feedSince — so the revision is as fresh as the second kill).
  relayFeed(dirOf([room]), [{ ...first, rev: first.rev + 100, text: `${first.text} ×2`, at: NOW }]);
  assert.equal(room.ticker.size, 1);
  assert.deepEqual(room.ticker.take(), [{ k: "boss_killed", t: `${first.text} ×2`, i: first.id }]);
  // Already sent: the revision goes out with the same id (the client replaces the shown line, game/feed-ticker.ts).
  relayFeed(dirOf([room]), [{ ...first, rev: first.rev + 200, text: `${first.text} ×3`, at: NOW }]);
  assert.deepEqual(room.ticker.take(), [{ k: "boss_killed", t: `${first.text} ×3`, i: first.id }]);
});

test("relayFeed: a merge late in W's gap still goes — the revision's time is the merge, not the line's first event", () => {
  // Review 15.10: W merges into a line up to CHAT.FEED_GAP_MS after it was published and the host polls every 2 s, so a
  // revision can land when the line itself is older than DROP_OLDER_MS. Its `at` is the merge (feedSince), so it goes.
  const room = new SinkRoom();
  const published = NOW - CHAT.FEED_GAP_MS + 500;
  const kill = { ...line("boss_killed", "[ABC] Rook killed the Warden on Ridgeback (T2)"), at: published };
  const late = NOW - published + 2_000;
  assert.ok(late > CHAT.TICKER.DROP_OLDER_MS, "the line's first event alone would be stale at the next poll");
  assert.equal(relayFeed(dirOf([room], NOW + 2_000), [{ ...kill, rev: kill.rev + 1, text: `${kill.text} ×2`, at: NOW }]), 1);
  assert.deepEqual(room.ticker.take(), [{ k: "boss_killed", t: `${kill.text} ×2`, i: kill.id, a: 2_000 }]);
  // The same revision as W sent it before the fix (the line's first event as its time) would have been dropped.
  assert.equal(relayFeed(dirOf([room], NOW + 2_000), [{ ...kill, rev: kill.rev + 2, text: `${kill.text} ×3` }]), 0);
});

test("tileTicker: the room's own line from the book; a gone room or one without an outbox takes nothing", () => {
  const room = new SinkRoom();
  assert.equal(tileTicker(asRoom(room), "event_soon", { event: "Oil pump", time: "1:00" }), true);
  assert.equal(tileTicker(asRoom(room), "boss_awake"), true);
  assert.deepEqual(bare(room.ticker.take()), [
    { k: "event_soon", t: "Oil pump starts in 1:00" },
    { k: "boss_awake", t: "Boss is awake" },
  ]);
  room.disposed = true;
  assert.equal(tileTicker(asRoom(room), "boss_awake"), false);
  const plain = { disposed: false, match: { ended: false }, wipe() {}, async forceDispose() {} } as unknown as TileRoom;
  assert.equal(tileTicker(plain, "boss_awake"), false);
});

test("TickerOutbox: holds the newest QUEUE lines once; a line that waited past DROP_OLDER_MS is dropped", () => {
  let t = 0;
  const box = new TickerOutbox(() => t);
  assert.equal(box.take(), null);
  const mk = (n: number): TickerEvMsg => ({ k: "server_opened", t: `Server ${n}` });
  box.push([mk(1), mk(2)]);
  t = 1_000;
  box.push([mk(3), mk(4)]);
  assert.equal(box.size, CHAT.TICKER.QUEUE);
  t = 2_000;
  assert.deepEqual(box.take(), [{ ...mk(2), a: 2_000 }, { ...mk(3), a: 1_000 }, { ...mk(4), a: 1_000 }], "the oldest goes when the queue is full; each with its age");
  assert.equal(box.take(), null, "taken once");
  // A sleeping room dispatches nothing: what waited too long is no news when it wakes.
  t = 0;
  box.push([mk(5)]);
  t = 5_000;
  box.push([mk(6)]);
  t = CHAT.TICKER.DROP_OLDER_MS + 1;
  assert.deepEqual(bare(box.take()), [mk(6)]);
  t = 0;
  box.push([mk(7)]);
  t = CHAT.TICKER.DROP_OLDER_MS + 1;
  assert.equal(box.take(), null);
  assert.equal(box.size, 0);
});

test("TickerOutbox: a line's age counts from its event end to end — W's age on arrival, then the room's own clock", () => {
  // HW §11.1 «lines older than 10 s are dropped»: the host relays a line already `a` ms old (W's clock: serverTime − at),
  // the room adds what it waited, the client gets the sum and drops the line DROP_OLDER_MS after the event.
  let t = 50_000;
  const box = new TickerOutbox(() => t);
  box.push([{ k: "base_level", t: "[ABC] base reached level 3", i: 9, a: 4_000 }]);
  t += 3_000;
  assert.deepEqual(box.take(), [{ k: "base_level", t: "[ABC] base reached level 3", i: 9, a: 7_000 }]);
  // A sleeping room: the event, not the push, decides — 4 s old on arrival, 6 s more asleep, it is no news.
  box.push([{ k: "base_level", t: "late", a: 4_000 }]);
  t += CHAT.TICKER.DROP_OLDER_MS - 4_000 + 1;
  assert.equal(box.take(), null);
  // A revision of a waiting line is as fresh as its newest event.
  box.push([{ k: "boss_killed", t: "K", i: 5, a: 8_000 }]);
  t += 1_000;
  box.push([{ k: "boss_killed", t: "K ×2", i: 5, a: 0 }]);
  t += 3_000;
  assert.deepEqual(box.take(), [{ k: "boss_killed", t: "K ×2", i: 5, a: 3_000 }], "the first event alone would be 12 s old");
  // A late plan line goes out with its lateness; the airdrop line is news of this tick.
  box.schedule("p:boss", { k: "boss_awake", t: "Boss is awake" }, t - 1_500);
  const out = box.take([{ type: "wev", ev: "drop_announce", n: 1, x: 0, y: 0, r: 0, zone: "" }]);
  assert.deepEqual(out, [{ k: "boss_awake", t: "Boss is awake", a: 1_500 }, { k: "airdrop", t: "Supply drop incoming" }]);
});

test("TickerOutbox: `Supply drop incoming` the tick a supply drop is announced (HW §11.1 Tile), once per tick", () => {
  const room = new SinkRoom();
  const announce = (n: number): MatchEvent => ({ type: "wev", ev: "drop_announce", n, x: 100, y: 200, r: 300, zone: "Mill Yard" });
  const land: MatchEvent = { type: "wev", ev: "drop_land", n: 1, x: 100, y: 200, r: 0, zone: "Mill Yard" };
  assert.deepEqual(room.sent([announce(1), announce(2)]), ["Supply drop incoming"], "two drops announced in one tick: one line");
  assert.deepEqual(room.sent([land]), [], "the landing has its own toast");
  assert.deepEqual(room.sent(), []);
  // A Steppe room passes no events (BattleRoom: `this.match.tile ? events : null`).
  assert.deepEqual(room.sent(null), []);
});

test("event plans: `<Event> starts in 1:00` SOON_MS before the start, `Boss is awake` when the event's boss wakes", () => {
  const start = NOW + 10 * 60_000;
  assert.deepEqual(eventTickerLines({ id: "e1", kind: "oil", startsAt: start }), [
    { key: "e1:soon", at: start - CHAT.TICKER.SOON_MS, msg: { k: "event_soon", t: "Oil pump starts in 1:00" } },
  ]);
  // Serum Lab: its countdown and the Chemist, who wakes at 15:00 of the cycle — the lab's start.
  const lab = eventTickerLines({ id: "e2", kind: "lab", startsAt: start });
  assert.deepEqual(lab.map((l) => [l.key, l.at, l.msg.t]), [
    ["e2:soon", start - CHAT.TICKER.SOON_MS, "Serum lab starts in 1:00"],
    ["e2:boss", start + RES_MECH.LAB.WAKE_MS - RES_EVENTS.KINDS.lab.startMs, "Boss is awake"],
  ]);
  // An event boss (RES_PLAN.BOSS_KIND): awake at its start, or when the plan says.
  assert.deepEqual(eventTickerLines({ id: "b1", kind: "warden", startsAt: start }), [{ key: "b1:boss", at: start, msg: { k: "boss_awake", t: "Boss is awake" } }]);
  assert.equal(eventTickerLines({ id: "b1", kind: "foreman", startsAt: start, wakeAt: start + 5_000 })[0]!.at, start + 5_000);
  // Nothing for what the book does not know, or a plan without a time.
  assert.deepEqual(eventTickerLines({ id: "x", kind: "dragon", startsAt: start }), []);
  assert.deepEqual(eventTickerLines({ id: "x", kind: "oil", startsAt: Number.NaN }), []);
  assert.deepEqual(eventTickerLines({ id: "", kind: "oil", startsAt: start }), []);
});

test("scheduleEventTicker: the plan's lines go out at their time, once, whatever the repeated assignment does", () => {
  const room = new SinkRoom();
  const start = NOW + 3 * 60_000;
  const plan = { id: "e7", kind: "lab", startsAt: start };
  assert.equal(scheduleEventTicker(asRoom(room), plan), 2);
  // Every assignment poll applies the plan again: the same keys, nothing doubles.
  assert.equal(scheduleEventTicker(asRoom(room), plan), 2);
  assert.equal(room.ticker.plannedCount, 2);
  room.t = start - CHAT.TICKER.SOON_MS - 1;
  assert.deepEqual(room.sent(), []);
  room.t = start - CHAT.TICKER.SOON_MS;
  assert.deepEqual(room.sent(), ["Serum lab starts in 1:00"]);
  assert.deepEqual(room.sent(), [], "once");
  // Every assignment keeps applying the plan after its countdown went out: the line is done, it never comes back.
  for (let poll = 0; poll < 5; poll++) {
    room.t += 2_000;
    scheduleEventTicker(asRoom(room), plan);
    assert.deepEqual(room.sent(), [], `poll ${poll}: no repeat`);
  }
  assert.equal(room.ticker.plannedCount, 1, "only the boss line still waits");
  room.t = start + RES_MECH.LAB.WAKE_MS - RES_EVENTS.KINDS.lab.startMs + 500;
  assert.deepEqual(room.sent(), ["Boss is awake"]);
  scheduleEventTicker(asRoom(room), plan);
  assert.deepEqual(room.sent(), [], "once");
  assert.equal(room.ticker.plannedCount, 0);
  assert.equal(room.ticker.doneCount, 2);
  // A cycle later the room forgets the plan's keys (the assignment no longer carries it).
  room.t += TILE.CYCLE_MS + 1;
  assert.equal(room.ticker.take(), null);
  assert.equal(room.ticker.doneCount, 0);
  // A plan applied after its time (the room slept, or the host restarted): late news is no news.
  const late = new SinkRoom();
  late.t = start + CHAT.TICKER.DROP_OLDER_MS + 1;
  scheduleEventTicker(asRoom(late), { id: "b2", kind: "commander", startsAt: start });
  assert.deepEqual(late.sent(), []);
  assert.equal(late.ticker.plannedCount, 0);
  scheduleEventTicker(asRoom(late), { id: "b2", kind: "commander", startsAt: start });
  assert.equal(late.ticker.plannedCount, 0, "a line dropped as late is done too");
  // Voided or skipped: what has not gone out never does; a gone room takes no plan.
  const voided = new SinkRoom();
  scheduleEventTicker(asRoom(voided), { id: "e8", kind: "oil", startsAt: start });
  scheduleEventTicker(asRoom(voided), { id: "e80", kind: "oil", startsAt: start });
  assert.equal(cancelEventTicker(asRoom(voided), "e8"), 1, "only that plan's keys");
  // The next answer (assignment, raids/open) still carries the cancelled plan: it stays silent.
  assert.equal(scheduleEventTicker(asRoom(voided), { id: "e8", kind: "oil", startsAt: start }), 1);
  assert.equal(voided.ticker.plannedCount, 1, "the cancelled plan is not planned again");
  // A plan cancelled before it was ever applied stays silent too.
  assert.equal(cancelEventTicker(asRoom(voided), "e9"), 0);
  scheduleEventTicker(asRoom(voided), { id: "e9", kind: "oil", startsAt: start });
  assert.equal(voided.ticker.plannedCount, 1);
  assert.equal(cancelEventTicker(asRoom(voided), ""), 0, "no id, no cancel of everything");
  assert.equal(voided.ticker.plannedCount, 1);
  voided.t = start - CHAT.TICKER.SOON_MS;
  assert.deepEqual(voided.sent(), ["Oil pump starts in 1:00"]);
  const gone = new SinkRoom();
  gone.disposed = true;
  assert.equal(scheduleEventTicker(asRoom(gone), plan), 0);
});

test("WP-10 × WP-14: once the event runner is filled, it schedules the room's ticker lines of its plans and cancels a void or skipped one (HW §11.1 Tile)", () => {
  // The contract of plan §1 WP-10 «От WP-14»: applyEventPlans calls scheduleEventTicker for every plan it applies to a
  // room and cancelEventTicker for a plan that is void or skipped (HW §9.2). While event-runner.ts is still WP-7's stub
  // there is nothing to check; the day WP-10 fills it without either call, this fails — instead of the ticker quietly
  // never saying `Oil pump starts in 1:00` / `Boss is awake`, or saying it for an event that will not run.
  const src = readFileSync(new URL("./event-runner.ts", import.meta.url), "utf8");
  if (isRunnerStub(src)) return;
  assertRunnerContract(src);
});

/** WP-7's stub of the runner: applyEventPlans with nothing but its `// WP-10.` comment. */
const isRunnerStub = (src: string) => /export function applyEventPlans\([^)]*\)[^{]*\{\s*\/\/ WP-10\.\s*\}/.test(src);
const assertRunnerContract = (src: string) => {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.match(code, /\bscheduleEventTicker\(/, "event-runner.ts must call scheduleEventTicker(room, plan) for each applied plan");
  assert.match(code, /\bcancelEventTicker\(/, "event-runner.ts must call cancelEventTicker(room, planId) for a void or skipped plan");
};

test("WP-10 × WP-14: the contract check itself — the stub passes, a runner without either call fails", () => {
  const stub = "export function applyEventPlans(_dir: TileDirectory, _plans: readonly unknown[]): void {\n  // WP-10.\n}\n";
  assert.equal(isRunnerStub(stub), true);
  const filled = (body: string) => `import { scheduleEventTicker, cancelEventTicker } from "./feed-relay.js";\nexport function applyEventPlans(dir, plans) {\n${body}\n}\n`;
  const both = filled("for (const p of plans) { if (p.status === 'void') cancelEventTicker(room, p.id); else scheduleEventTicker(room, p); }");
  assert.equal(isRunnerStub(both), false);
  assert.doesNotThrow(() => assertRunnerContract(both));
  assert.throws(() => assertRunnerContract(filled("for (const p of plans) scheduleEventTicker(room, p);")), /cancelEventTicker/);
  assert.throws(() => assertRunnerContract(filled("for (const p of plans) cancelEventTicker(room, p.id);")), /scheduleEventTicker/);
  // An import or a comment is not a call.
  assert.throws(() => assertRunnerContract(filled("// scheduleEventTicker(room, p); cancelEventTicker(room, id)\napplyYard(dir, plans);")), /scheduleEventTicker/);
});

test("withTicker: the lines ride on the client's batch (a copy) or make a batch of their own", () => {
  const lines: TickerEvMsg[] = [{ k: "airdrop", t: "Supply drop incoming" }];
  assert.equal(withTicker(undefined, null), undefined);
  const b: EventsMsg = { xp: [] };
  assert.equal(withTicker(b, null), b);
  assert.equal(withTicker(b, []), b);
  const merged = withTicker(b, lines)!;
  assert.deepEqual(merged, { xp: [], ticker: lines });
  assert.equal(b.ticker, undefined, "a shared batch is not changed");
  assert.deepEqual(withTicker(undefined, lines), { ticker: lines });
});

test("the room's tick: TickerOutbox.take + withTicker per client (BattleRoom.dispatch) for a 30-minute raid stay a sliver of PERF_BUDGET", () => {
  // The soak (soak.test.ts) times Match.step and the telemetry, not dispatch; this times the ticker's share of it on a
  // heavy tile room: 1 000 match events a tick (perf.bench's raid averages ~1.3; none here is a drop announcement, so
  // every tick scans them all), 30 clients,
  // a full queue pushed every second (the relay's pace), a cycle's event plans coming due, the airdrop now and then.
  let t = NOW;
  const box = new TickerOutbox(() => t);
  const land: MatchEvent = { type: "wev", ev: "drop_land", n: 1, x: 100, y: 200, r: 0, zone: "Mill Yard" };
  const quiet: MatchEvent[] = Array.from({ length: 1_000 }, () => land);
  const drop: MatchEvent[] = [...quiet, { type: "wev", ev: "drop_announce", n: 1, x: 100, y: 200, r: 300, zone: "Mill Yard" }];
  const batch: EventsMsg = { xp: [] };
  const ticks = (30 * 60_000) / SERVER_TICK_MS;
  for (let p = 0; p < 24; p++) box.schedule(`plan${p}:soon`, { k: "event_soon", t: `Oil pump starts in 1:00` }, NOW + p * 75_000);
  const feed = (n: number): TickerEvMsg[] => Array.from({ length: CHAT.TICKER.QUEUE }, (_, i) => ({ k: "boss_killed", t: `[RKS] Vexa killed the Warden ${n}.${i}`, i: n * 10 + i }));
  let sent = 0;
  const run = (from: number, to: number): number => {
    const t0 = performance.now();
    for (let k = from; k < to; k++) {
      t += SERVER_TICK_MS;
      if (k % 20 === 0) box.push(feed(k));
      const lines = box.take(k % 1_200 === 600 ? drop : quiet);
      for (let c = 0; c < 30; c++) if (withTicker(batch, lines) !== batch) sent++;
    }
    return performance.now() - t0;
  };
  run(0, 1_000); // JIT warm-up
  const avg = run(1_000, ticks) / (ticks - 1_000);
  assert.ok(sent > 0 && box.plannedCount === 0, "lines went out and every plan came due");
  assert.ok(avg < PERF_BUDGET.SERVER_STEP_AVG_MS * 0.01, `ticker work ${avg.toFixed(4)} ms a tick (budget ${PERF_BUDGET.SERVER_STEP_AVG_MS} ms for the whole step)`);
});
