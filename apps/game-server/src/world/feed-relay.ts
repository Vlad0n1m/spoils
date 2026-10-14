/**
 * Feed relay of a hex host (WP-14 client; HW §11.1 «Лента в рейде», plan §0.3): the assignment's new world feed lines
 * (W's feedSince: published `sys:<world>` lines above the host's cursor, oldest first) go to the people of every room
 * of this host as raid ticker lines (`EventsMsg.ticker`, chat.ts TickerEvMsg). WP-7 fixed the call site
 * (TileDirectory.fetch: every assignment that lands, its `feed.lines`) and keeps the cursor (`feedAfter`).
 *
 *   - Only fresh lines go out: a line older than CHAT.TICKER.DROP_OLDER_MS by W's own clock (the assignment's
 *     `serverTime` minus the line's `at`) is no news any more — after a web outage the first answer may hold a page of
 *     them; of the rest, the newest CHAT.TICKER.QUEUE (the client never queues more).
 *   - A room takes them through its TickerSink (BattleRoom.pushTicker): they wait in the room's TickerOutbox and ride
 *     on each client's next `ev` batch (withTicker) — one batch per client per tick stays the rule. A line that waited
 *     in a sleeping room longer than DROP_OLDER_MS is dropped there.
 *   - The room's own tile lines (`Oil pump starts in 1:00`, `Boss is awake`; CHAT.TILE_TICKER) take the same sink:
 *     tileTicker(room, kind, fields) — WP-10's event runner has the rooms (TileDirectory.allRooms). The supply drop
 *     has its own toast on every client (BattleState.wev, game/world-events.ts), so it is not repeated as a ticker
 *     line (plan §5 p. 166).
 * Pure but for the rooms it is handed; no timers.
 */
import {
  CHAT,
  isFeedKind,
  tileTickerLine,
  type AssignmentFeedLine,
  type EventsMsg,
  type TickerEvMsg,
  type TileTickerKind,
} from "@extract/shared";
import type { TileDirectory, TileRoom } from "./tile-directory.js";

/** A room that takes raid ticker lines (BattleRoom): they go out on every client's next `ev` batch. */
export interface TickerSink {
  pushTicker(lines: readonly TickerEvMsg[]): void;
}

const sinkOf = (room: TileRoom): TickerSink | null => {
  const s = room as TileRoom & Partial<TickerSink>;
  return typeof s.pushTicker === "function" ? (s as TickerSink) : null;
};

/**
 * The feed lines of one assignment as ticker lines: well-formed (a feed kind, a text, a time), not older than
 * CHAT.TICKER.DROP_OLDER_MS at `now` (W's clock: the assignment's serverTime), the newest CHAT.TICKER.QUEUE of them,
 * oldest first, texts cut to CHAT.TICKER.MAX_CHARS.
 */
export function feedTickerLines(lines: unknown, now: number): TickerEvMsg[] {
  if (!Array.isArray(lines) || !Number.isFinite(now)) return [];
  const out: TickerEvMsg[] = [];
  for (const raw of lines as Array<Partial<AssignmentFeedLine> | null>) {
    if (!raw || typeof raw !== "object") continue;
    const { kind, text, at } = raw;
    if (!isFeedKind(kind) || typeof text !== "string" || typeof at !== "number" || !Number.isFinite(at)) continue;
    if (now - at > CHAT.TICKER.DROP_OLDER_MS) continue;
    const t = text.replace(/\s+/g, " ").trim().slice(0, CHAT.TICKER.MAX_CHARS);
    if (t) out.push({ k: kind, t });
  }
  return out.length > CHAT.TICKER.QUEUE ? out.slice(out.length - CHAT.TICKER.QUEUE) : out;
}

/**
 * TileDirectory.fetch hands every landed assignment's feed lines here: the fresh ones go to every running room of
 * the host (not disposed, not ended). Returns the number of rooms that took them.
 */
export function relayFeed(dir: Pick<TileDirectory, "current" | "allRooms">, lines: readonly AssignmentFeedLine[]): number {
  const now = dir.current()?.serverTime;
  const out = feedTickerLines(lines, typeof now === "number" ? now : Date.now());
  if (out.length === 0) return 0;
  let rooms = 0;
  for (const e of dir.allRooms()) {
    if (e.room.disposed || e.room.match.ended) continue;
    const sink = sinkOf(e.room);
    if (!sink) continue;
    sink.pushTicker(out);
    rooms++;
  }
  return rooms;
}

/**
 * The room's own ticker line to everyone in it (HW §11.1 Tile: no channel, not stored, W not involved) — for WP-10's
 * event runner (`event_soon`, `boss_awake`). False when the room takes no ticker lines or is gone.
 */
export function tileTicker(room: TileRoom, kind: TileTickerKind, fields: Readonly<Record<string, string | number>> = {}): boolean {
  if (room.disposed || room.match.ended) return false;
  const sink = sinkOf(room);
  if (!sink) return false;
  sink.pushTicker([tileTickerLine(kind, fields)]);
  return true;
}

/**
 * A room's ticker lines waiting for the next dispatch: at most CHAT.TICKER.QUEUE (the newest win), each dropped once it
 * waited CHAT.TICKER.DROP_OLDER_MS (a sleeping room dispatches nothing); `take` hands them out once.
 */
export class TickerOutbox {
  private lines: Array<{ msg: TickerEvMsg; at: number }> = [];

  get size(): number {
    return this.lines.length;
  }

  push(lines: readonly TickerEvMsg[], now: number): void {
    for (const msg of lines) this.lines.push({ msg, at: now });
    if (this.lines.length > CHAT.TICKER.QUEUE) this.lines.splice(0, this.lines.length - CHAT.TICKER.QUEUE);
  }

  /** The lines for this tick's batches (null when none), and the outbox is empty again. */
  take(now: number): TickerEvMsg[] | null {
    if (this.lines.length === 0) return null;
    const fresh = this.lines.filter((l) => now - l.at <= CHAT.TICKER.DROP_OLDER_MS).map((l) => l.msg);
    this.lines = [];
    return fresh.length ? fresh : null;
  }
}

/**
 * A client's batch of this tick with the room's ticker lines on it (a copy: batches may be shared), or a batch of
 * their own when the client had none this tick.
 */
export function withTicker(batch: EventsMsg | undefined, lines: readonly TickerEvMsg[] | null): EventsMsg | undefined {
  if (!lines || lines.length === 0) return batch;
  return batch ? { ...batch, ticker: [...lines] } : { ticker: [...lines] };
}
