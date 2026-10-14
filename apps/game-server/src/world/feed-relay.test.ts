/**
 * The hex host's raid ticker (WP-14 client; HW §11.1 «Лента в рейде», Tile): the assignment's feed lines become ticker
 * lines for every running room of the host — fresh ones only (by W's clock), the newest CHAT.TICKER.QUEUE, malformed
 * ones skipped, W's id kept so a merged revision («… ×2») replaces its line; the room's outbox holds them for the next
 * `ev` batches and drops what waited too long; the room's own lines take the same way — `Supply drop incoming` from the
 * tick's drop announcement, the event plan's `… starts in 1:00` and `Boss is awake` at their time (WP-10 schedules them).
 * The end to end path (assignment → BattleRoom → a colyseus.js client) is in hex-host.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CHAT, RES_MECH, RES_EVENTS, type AssignmentFeedLine, type EventsMsg, type TickerEvMsg, type WorldAssignment } from "@extract/shared";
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
/** Lines without W's id, for the cases that are not about it. */
const bare = (ls: readonly TickerEvMsg[] | null) => (ls ?? []).map(({ k, t }) => ({ k, t }));

const entry = (room: object) => ({ room }) as unknown as TileRoomEntry;
const dirOf = (rooms: object[], serverTime: number | null = NOW) => ({
  current: () => (serverTime === null ? null : ({ serverTime } as WorldAssignment)),
  allRooms: () => rooms.map(entry),
});

test("feedTickerLines: fresh well-formed feed lines by W's clock, the newest QUEUE, oldest first, W's id kept", () => {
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
    { k: "boss_killed", t: "[ABC] Rook killed the Warden on Ridgeback (T2)", i: lines[2]!.id },
    { k: "server_opened", t: "Server EU-2 is open", i: lines[3]!.id },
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
  // The next assignment brings the same line again: W merged a second kill into it (a new revision, same id and time).
  relayFeed(dirOf([room]), [{ ...first, rev: first.rev + 100, text: `${first.text} ×2` }]);
  assert.equal(room.ticker.size, 1);
  assert.deepEqual(room.ticker.take(), [{ k: "boss_killed", t: `${first.text} ×2`, i: first.id }]);
  // Already sent: the revision goes out with the same id (the client replaces the shown line, game/feed-ticker.ts).
  relayFeed(dirOf([room]), [{ ...first, rev: first.rev + 200, text: `${first.text} ×3` }]);
  assert.deepEqual(room.ticker.take(), [{ k: "boss_killed", t: `${first.text} ×3`, i: first.id }]);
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
  assert.deepEqual(box.take(), [mk(2), mk(3), mk(4)], "the oldest goes when the queue is full");
  assert.equal(box.take(), null, "taken once");
  // A sleeping room dispatches nothing: what waited too long is no news when it wakes.
  t = 0;
  box.push([mk(5)]);
  t = 5_000;
  box.push([mk(6)]);
  t = CHAT.TICKER.DROP_OLDER_MS + 1;
  assert.deepEqual(box.take(), [mk(6)]);
  t = 0;
  box.push([mk(7)]);
  t = CHAT.TICKER.DROP_OLDER_MS + 1;
  assert.equal(box.take(), null);
  assert.equal(box.size, 0);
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
  room.t = start + RES_MECH.LAB.WAKE_MS - RES_EVENTS.KINDS.lab.startMs + 500;
  assert.deepEqual(room.sent(), ["Boss is awake"]);
  assert.equal(room.ticker.plannedCount, 0);
  // A plan applied after its time (the room slept, or the host restarted): late news is no news.
  const late = new SinkRoom();
  late.t = start + CHAT.TICKER.DROP_OLDER_MS + 1;
  scheduleEventTicker(asRoom(late), { id: "b2", kind: "commander", startsAt: start });
  assert.deepEqual(late.sent(), []);
  assert.equal(late.ticker.plannedCount, 0);
  // Voided or skipped: what has not gone out never does; a gone room takes no plan.
  const voided = new SinkRoom();
  scheduleEventTicker(asRoom(voided), { id: "e8", kind: "oil", startsAt: start });
  scheduleEventTicker(asRoom(voided), { id: "e80", kind: "oil", startsAt: start });
  assert.equal(cancelEventTicker(asRoom(voided), "e8"), 1, "only that plan's keys");
  voided.t = start - CHAT.TICKER.SOON_MS;
  assert.deepEqual(voided.sent(), ["Oil pump starts in 1:00"]);
  const gone = new SinkRoom();
  gone.disposed = true;
  assert.equal(scheduleEventTicker(asRoom(gone), plan), 0);
});

test("WP-10 × WP-14: once the event runner is filled, it schedules the room's ticker lines of its plans (HW §11.1 Tile)", () => {
  // The contract of plan §1 WP-10 «От WP-14»: applyEventPlans calls scheduleEventTicker for every plan it applies to a
  // room (and cancelEventTicker for a voided one). While event-runner.ts is still WP-7's stub there is nothing to check;
  // the day WP-10 fills it without the call, this fails instead of the ticker quietly never saying `Oil pump starts in
  // 1:00` or `Boss is awake`.
  const src = readFileSync(new URL("./event-runner.ts", import.meta.url), "utf8");
  const stub = /export function applyEventPlans\([^)]*\)[^{]*\{\s*\/\/ WP-10\.\s*\}/.test(src);
  if (stub) return;
  assert.match(src, /scheduleEventTicker\(/, "event-runner.ts must call scheduleEventTicker(room, plan) for each applied plan");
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
