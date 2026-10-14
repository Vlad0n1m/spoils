/**
 * The hex host's feed relay (WP-14 client; HW §11.1 «Лента в рейде»): the assignment's feed lines become raid ticker
 * lines for every running room of the host — fresh ones only (by W's clock), the newest CHAT.TICKER.QUEUE, malformed
 * ones skipped; the room's outbox holds them for the next `ev` batches and drops what waited too long; the room's own
 * tile lines take the same way. The end to end path (assignment → BattleRoom → a colyseus.js client) is in
 * hex-host.test.ts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { CHAT, type AssignmentFeedLine, type EventsMsg, type TickerEvMsg, type WorldAssignment } from "@extract/shared";
import { TickerOutbox, feedTickerLines, relayFeed, tileTicker, withTicker } from "./feed-relay.js";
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

class SinkRoom {
  readonly got: TickerEvMsg[][] = [];
  disposed = false;
  readonly match = { ended: false } as TileRoom["match"];
  wipe(): void {}
  async forceDispose(): Promise<void> {}
  pushTicker(lines: readonly TickerEvMsg[]): void {
    this.got.push([...lines]);
  }
}

const entry = (room: object) => ({ room }) as unknown as TileRoomEntry;
const dirOf = (rooms: object[], serverTime: number | null = NOW) => ({
  current: () => (serverTime === null ? null : ({ serverTime } as WorldAssignment)),
  allRooms: () => rooms.map(entry),
});

test("feedTickerLines: fresh well-formed feed lines by W's clock, the newest QUEUE, oldest first", () => {
  const out = feedTickerLines(
    [
      line("base_level", "[OLD] base reached level 2", CHAT.TICKER.DROP_OLDER_MS + 1),
      line("base_level", "[ABC] base reached level 3", CHAT.TICKER.DROP_OLDER_MS),
      line("boss_killed", "[ABC]  Rook killed the Warden on Ridgeback (T2) ", 4_000),
      line("server_opened", "Server EU-2 is open", 1_000),
      line("sector_closes", "Sector C closes — low population", 0),
    ],
    NOW,
  );
  assert.equal(out.length, CHAT.TICKER.QUEUE);
  assert.deepEqual(out, [
    { k: "boss_killed", t: "[ABC] Rook killed the Warden on Ridgeback (T2)" },
    { k: "server_opened", t: "Server EU-2 is open" },
    { k: "sector_closes", t: "Sector C closes — low population" },
  ]);
  // A line exactly DROP_OLDER_MS old still goes; one ms older does not.
  assert.deepEqual(feedTickerLines([line("base_level", "a", CHAT.TICKER.DROP_OLDER_MS)], NOW), [{ k: "base_level", t: "a" }]);
  assert.deepEqual(feedTickerLines([line("base_level", "a", CHAT.TICKER.DROP_OLDER_MS + 1)], NOW), []);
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
  assert.deepEqual(out, [{ k: "server_opened", t: "x".repeat(CHAT.TICKER.MAX_CHARS) }]);
  assert.deepEqual(feedTickerLines(undefined, NOW), []);
  assert.deepEqual(feedTickerLines({ lines: [] }, NOW), []);
  assert.deepEqual(feedTickerLines([line("base_level", "a")], Number.NaN), []);
});

test("relayFeed: every running room of the host gets the fresh lines; ended, disposed and sink-less rooms do not", () => {
  const live = new SinkRoom();
  const live2 = new SinkRoom();
  const ended = new SinkRoom();
  (ended.match as { ended: boolean }).ended = true;
  const gone = new SinkRoom();
  gone.disposed = true;
  const plain = { disposed: false, match: { ended: false }, wipe() {}, async forceDispose() {} };
  const lines = [line("base_level", "[ABC] base reached level 3", 2_000), line("event_announced", "Oil pump on Red Mesa (T3) in 5:00", 60_000)];
  assert.equal(relayFeed(dirOf([live, ended, gone, plain, live2]), lines), 2);
  assert.deepEqual(live.got, [[{ k: "base_level", t: "[ABC] base reached level 3" }]]);
  assert.deepEqual(live2.got, live.got);
  assert.equal(ended.got.length + gone.got.length, 0);
  // Nothing fresh: no room is touched.
  assert.equal(relayFeed(dirOf([live]), [line("base_level", "late", 60_000)]), 0);
  assert.equal(relayFeed(dirOf([live]), []), 0);
  assert.equal(live.got.length, 1);
  // No assignment yet (cannot happen on the poll path): the host's own clock.
  const real = new SinkRoom();
  assert.equal(relayFeed(dirOf([real], null), [{ ...line("server_opened", "Server EU-2 is open"), at: Date.now() }]), 1);
});

test("tileTicker: the room's own line from the book; a gone room or one without a sink takes nothing", () => {
  const room = new SinkRoom();
  assert.equal(tileTicker(room as unknown as TileRoom, "event_soon", { event: "Oil pump", time: "1:00" }), true);
  assert.equal(tileTicker(room as unknown as TileRoom, "boss_awake"), true);
  assert.deepEqual(room.got, [[{ k: "event_soon", t: "Oil pump starts in 1:00" }], [{ k: "boss_awake", t: "Boss is awake" }]]);
  room.disposed = true;
  assert.equal(tileTicker(room as unknown as TileRoom, "boss_awake"), false);
  const plain = { disposed: false, match: { ended: false }, wipe() {}, async forceDispose() {} } as unknown as TileRoom;
  assert.equal(tileTicker(plain, "boss_awake"), false);
});

test("TickerOutbox: holds the newest QUEUE lines once; a line that waited past DROP_OLDER_MS is dropped", () => {
  const box = new TickerOutbox();
  assert.equal(box.take(0), null);
  const mk = (n: number): TickerEvMsg => ({ k: "server_opened", t: `Server ${n}` });
  box.push([mk(1), mk(2)], 0);
  box.push([mk(3), mk(4)], 1_000);
  assert.equal(box.size, CHAT.TICKER.QUEUE);
  assert.deepEqual(box.take(2_000), [mk(2), mk(3), mk(4)], "the oldest goes when the queue is full");
  assert.equal(box.take(2_000), null, "taken once");
  // A sleeping room dispatches nothing: what waited too long is no news when it wakes.
  box.push([mk(5)], 0);
  box.push([mk(6)], 5_000);
  assert.deepEqual(box.take(CHAT.TICKER.DROP_OLDER_MS + 1), [mk(6)]);
  box.push([mk(7)], 0);
  assert.equal(box.take(CHAT.TICKER.DROP_OLDER_MS + 1), null);
  assert.equal(box.size, 0);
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
