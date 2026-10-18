/**
 * Raid ticker of a hex host (WP-14 client; HW §11.1 «Лента в рейде», Tile; plan §0.3): what the people of a tile room
 * read in the ticker line (`EventsMsg.ticker`, chat.ts TickerEvMsg) and where it comes from.
 *
 *   - World feed: the assignment's new `sys:<world>` lines (W's feedSince: published lines above the host's cursor,
 *     oldest first) go to every room of this host (relayFeed). WP-7 fixed the call site (TileDirectory.fetch: every
 *     assignment that lands, its `feed.lines`) and keeps the cursor (`feedAfter`). Only fresh lines go out: a line older
 *     than CHAT.TICKER.DROP_OLDER_MS by W's own clock (the assignment's `serverTime` minus the line's `at` — its event; a
 *     merged revision's `at` is the merge, lib/chat/feed.ts) is no news — after a web outage the first answer may hold a
 *     page of them; of the rest, the newest CHAT.TICKER.QUEUE. Each line keeps its W id (`i`): W merges a repeated event
 *     into its line («… ×2», a new revision of the same id), and the revision replaces the line instead of becoming a
 *     second one (here and on the client, game/feed-ticker.ts).
 *   - The room's own lines (Tile, CHAT.TILE_TICKER; W not involved, nothing stored):
 *       · `Supply drop incoming` — the tick a supply drop of the tile is announced (the match's `wev` drop_announce
 *         event: TickerOutbox.take reads the tick's events), next to its toast;
 *       · `Oil pump starts in 1:00` and `Boss is awake` — from WP-10's event plans: the event runner calls
 *         scheduleEventTicker(room, plan) for every plan it applies (idempotent per plan id, so the repeated assignment
 *         does no harm) and cancelEventTicker when a plan is voided or skipped; the lines wait in the room and go out
 *         at their time (event_soon CHAT.TICKER.SOON_MS before the start, boss_awake when the event's boss wakes);
 *       · tileTicker(room, kind, fields) — any other tile line at once.
 *   - A room takes them in its TickerOutbox (BattleRoom.ticker): they ride on each client's next `ev` batch
 *     (withTicker) — one batch per client per tick stays the rule. Every line keeps its event's time: it goes out with
 *     its age (`a`, ms since the event), so the client drops it DROP_OLDER_MS after the event, not after its arrival
 *     (HW §11.1 end to end); a line whose event is older than that by the time the room dispatches (a sleeping room) is
 *     dropped here. A plan's line goes out once: applying the plan again (every assignment) does not bring it back.
 * Pure but for the rooms it is handed; no timers (the room's own tick takes what is due).
 */
import {
  CHAT,
  RES_EVENTS,
  RES_EVENT_KINDS,
  RES_MECH,
  RES_PLAN,
  TILE,
  fmtCountdown,
  isFeedKind,
  tickerAge,
  tileTickerLine,
  type AssignmentFeedLine,
  type EventsMsg,
  type ResEventKind,
  type TickerEvMsg,
  type TileTickerKind,
} from "@extract/shared";
import type { MatchEvent } from "../sim/types.js";
import { worldNow } from "./clock.js";
import type { TileDirectory, TileRoom } from "./tile-directory.js";

/** How long a room remembers a plan line it handed out (a plan is of one cycle; the assignment repeats it till then). */
const PLAN_DONE_KEEP_MS = TILE.CYCLE_MS;

/**
 * A room's ticker lines on their way to the clients: lines waiting for the next dispatch (at most CHAT.TICKER.QUEUE,
 * the newest win; a feed line of a waiting id replaces it) and the room's planned lines (event plans: each at its
 * time, by key). Each line keeps its event's time (`at`). `take` hands out what is due once, each line with its age
 * (`a`). The clock is W's world clock (world/clock.ts): plans are on it.
 */
export class TickerOutbox {
  private lines: Array<{ msg: TickerEvMsg; at: number }> = [];
  private readonly planned = new Map<string, { msg: TickerEvMsg; at: number }>();
  /** Plan keys already handed out (or dropped as late), with their time: a plan applied again does not repeat them. */
  private readonly done = new Map<string, number>();
  /** Key prefixes of cancelled plans (void / skipped), with when: a plan applied again after its cancel stays silent. */
  private readonly voided = new Map<string, number>();

  constructor(private readonly now: () => number = worldNow) {}

  /** Lines waiting for the next dispatch. */
  get size(): number {
    return this.lines.length;
  }

  /** Planned lines not due yet (or due and not taken). */
  get plannedCount(): number {
    return this.planned.size;
  }

  /** Plan keys handed out and still remembered. */
  get doneCount(): number {
    return this.done.size;
  }

  /**
   * Lines for the next dispatch, each as old as its `a` says (ms since its event; none — it happened now). A feed line of
   * a waiting id replaces that line: W's revision («… ×2») is as fresh as the merge.
   */
  push(lines: readonly TickerEvMsg[]): void {
    const now = this.now();
    for (const msg of lines) {
      const at = now - tickerAge(msg.a ?? 0);
      const twin = msg.i === undefined ? undefined : this.lines.find((l) => l.msg.i === msg.i);
      if (twin) {
        twin.msg = msg;
        twin.at = Math.max(twin.at, at);
      } else this.lines.push({ msg, at });
    }
    if (this.lines.length > CHAT.TICKER.QUEUE) this.lines.splice(0, this.lines.length - CHAT.TICKER.QUEUE);
  }

  /**
   * A line for `at` (W's clock) under `key`: a line planned under the same key is replaced; a key already handed out
   * (or dropped as late) stays done — the assignment repeats its plans every poll.
   */
  schedule(key: string, msg: TickerEvMsg, at: number): void {
    if (!Number.isFinite(at) || this.done.has(key)) return;
    for (const p of this.voided.keys()) if (key.startsWith(p)) return;
    this.planned.set(key, { msg, at });
  }

  /**
   * Drops the planned lines whose key starts with `prefix` and keeps them from coming back (a void or skipped plan's
   * lines never go out, whichever answer — `assignment`, `raids/open` — carries the plan again); returns how many.
   */
  cancel(prefix: string): number {
    if (!prefix) return 0;
    this.voided.set(prefix, this.now());
    let n = 0;
    for (const k of [...this.planned.keys()]) {
      if (!k.startsWith(prefix)) continue;
      this.planned.delete(k);
      n++;
    }
    return n;
  }

  /**
   * The lines for this tick's batches (null when none), oldest first, at most CHAT.TICKER.QUEUE (the newest), each with
   * its age `a` (ms since its event; left out at 0): what waits, the planned lines that came due, and `Supply drop
   * incoming` when the tick's match `events` announce a supply drop (a tile room passes them; a Steppe room does not).
   * Everything handed out, or whose event is older than DROP_OLDER_MS, is gone; a plan's key is remembered as done.
   */
  take(events?: readonly MatchEvent[] | null): TickerEvMsg[] | null {
    // Most ticks of most rooms: nothing waits, nothing planned — no clock read, no arrays (every room, every tick).
    if (this.lines.length === 0 && this.planned.size === 0 && this.done.size === 0 && this.voided.size === 0 && !events?.length) return null;
    const now = this.now();
    for (const [k, at] of this.done) if (now - at > PLAN_DONE_KEEP_MS) this.done.delete(k);
    for (const [k, at] of this.voided) if (now - at > PLAN_DONE_KEEP_MS) this.voided.delete(k);
    const out: Array<{ msg: TickerEvMsg; at: number }> = this.lines.filter((l) => now - l.at <= CHAT.TICKER.DROP_OLDER_MS);
    this.lines = [];
    for (const [k, p] of this.planned) {
      if (p.at > now) continue;
      this.planned.delete(k);
      this.done.set(k, p.at);
      if (now - p.at <= CHAT.TICKER.DROP_OLDER_MS) out.push(p);
    }
    if (events?.some((e) => e.type === "wev" && e.ev === "drop_announce")) out.push({ msg: tileTickerLine("airdrop"), at: now });
    if (out.length === 0) return null;
    out.sort((a, b) => a.at - b.at);
    return out.slice(Math.max(0, out.length - CHAT.TICKER.QUEUE)).map((l) => aged(l.msg, now - l.at));
  }
}

/** The line as it goes out: its age `a` set (left out at 0). */
function aged(msg: TickerEvMsg, ageMs: number): TickerEvMsg {
  const { a: _was, ...line } = msg;
  const a = tickerAge(ageMs);
  return a > 0 ? { ...line, a } : line;
}

/** The room's outbox (BattleRoom.ticker), or null for a room that takes no ticker lines. */
const outboxOf = (room: TileRoom): TickerOutbox | null => {
  const t = (room as TileRoom & { ticker?: unknown }).ticker;
  return t instanceof TickerOutbox ? t : null;
};

const running = (room: TileRoom): boolean => !room.disposed && !room.match.ended;

/**
 * The feed lines of one assignment as ticker lines: well-formed (a feed kind, a text, a time), not older than
 * CHAT.TICKER.DROP_OLDER_MS at `now` (W's clock: the assignment's serverTime), the newest CHAT.TICKER.QUEUE of them,
 * oldest first, texts cut to CHAT.TICKER.MAX_CHARS, W's line id kept (`i`), the line's age at `now` (`a`, left out at 0)
 * — the room's outbox keeps counting from there on its own clock (no clock of W and the host compared).
 */
export function feedTickerLines(lines: unknown, now: number): TickerEvMsg[] {
  if (!Array.isArray(lines) || !Number.isFinite(now)) return [];
  const out: TickerEvMsg[] = [];
  for (const raw of lines as Array<Partial<AssignmentFeedLine> | null>) {
    if (!raw || typeof raw !== "object") continue;
    const { kind, text, at, id } = raw;
    if (!isFeedKind(kind) || typeof text !== "string" || typeof at !== "number" || !Number.isFinite(at)) continue;
    if (now - at > CHAT.TICKER.DROP_OLDER_MS) continue;
    const t = text.replace(/\s+/g, " ").trim().slice(0, CHAT.TICKER.MAX_CHARS);
    if (!t) continue;
    out.push(aged(typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? { k: kind, t, i: id } : { k: kind, t }, now - at));
  }
  return out.length > CHAT.TICKER.QUEUE ? out.slice(out.length - CHAT.TICKER.QUEUE) : out;
}

/**
 * TileDirectory.fetch hands every landed assignment's feed lines here: the fresh ones go to every running room of
 * the host (not disposed, not ended). Returns the number of rooms that took them.
 */
export function relayFeed(dir: Pick<TileDirectory, "current" | "allRooms">, lines: readonly AssignmentFeedLine[]): number {
  const now = dir.current()?.serverTime;
  const out = feedTickerLines(lines, typeof now === "number" ? now : worldNow());
  if (out.length === 0) return 0;
  let rooms = 0;
  for (const e of dir.allRooms()) {
    const box = running(e.room) ? outboxOf(e.room) : null;
    if (!box) continue;
    box.push(out);
    rooms++;
  }
  return rooms;
}

/** The room's own ticker line to everyone in it now (HW §11.1 Tile). False when the room takes no ticker lines or is gone. */
export function tileTicker(room: TileRoom, kind: TileTickerKind, fields: Readonly<Record<string, string | number>> = {}): boolean {
  const box = running(room) ? outboxOf(room) : null;
  if (!box) return false;
  box.push([tileTickerLine(kind, fields)]);
  return true;
}

// ---------------------------------------------------------------- event plans (WP-10's event runner calls these)

/**
 * What the ticker needs of one event plan (WP-10's plan, HW §9.2; its own type carries more): the plan's id, its kind —
 * a resource event (RES_EVENTS.KINDS) or an event boss (RES_PLAN.BOSS_KIND) — and its start on W's clock; `wakeAt`
 * overrides when the event's boss wakes (default: an event boss at the start, Serum Lab's Chemist at
 * start + RES_MECH.LAB.WAKE_MS − the lab's startMs, i.e. 15:00 of the cycle).
 */
export interface EventTickerPlan {
  id: string;
  kind: string;
  startsAt: number;
  wakeAt?: number | null;
}

const isResEvent = (k: string): k is ResEventKind => (RES_EVENT_KINDS as readonly string[]).includes(k);
const isEventBoss = (k: string): boolean => (Object.values(RES_PLAN.BOSS_KIND) as string[]).includes(k);
/** "Oil Pump" → "Oil pump" (HW §11.1: `Oil pump starts in 1:00`). */
const sentence = (name: string): string => name.charAt(0) + name.slice(1).toLowerCase();

/**
 * The room's ticker lines of one plan, each with its key (`<plan id>:soon`, `<plan id>:boss`) and time: a resource event
 * says `<Event> starts in 1:00` CHAT.TICKER.SOON_MS before its start; an event with a boss (an event boss, Serum Lab)
 * says `Boss is awake` when it wakes. An unknown kind or a start that is not a time — none.
 */
export function eventTickerLines(plan: EventTickerPlan): Array<{ key: string; at: number; msg: TickerEvMsg }> {
  const { id, kind, startsAt } = plan;
  if (typeof id !== "string" || !id || typeof kind !== "string" || !Number.isFinite(startsAt)) return [];
  const wake = (dflt: number) => (typeof plan.wakeAt === "number" && Number.isFinite(plan.wakeAt) ? plan.wakeAt : dflt);
  const out: Array<{ key: string; at: number; msg: TickerEvMsg }> = [];
  if (isResEvent(kind)) {
    const event = sentence(RES_EVENTS.KINDS[kind].name);
    out.push({ key: `${id}:soon`, at: startsAt - CHAT.TICKER.SOON_MS, msg: tileTickerLine("event_soon", { event, time: fmtCountdown(CHAT.TICKER.SOON_MS) }) });
    if (kind === "lab") out.push({ key: `${id}:boss`, at: wake(startsAt + RES_MECH.LAB.WAKE_MS - RES_EVENTS.KINDS.lab.startMs), msg: tileTickerLine("boss_awake") });
  } else if (isEventBoss(kind)) {
    out.push({ key: `${id}:boss`, at: wake(startsAt), msg: tileTickerLine("boss_awake") });
  }
  return out;
}

/**
 * WP-10's event runner, for every plan it applies to `room` (every assignment repeats the plans: the same keys are
 * replaced, nothing doubles): the plan's ticker lines wait in the room and go out at their time. Returns how many
 * lines are planned (0 — the room is gone or takes no ticker lines, or the plan says nothing).
 */
export function scheduleEventTicker(room: TileRoom, plan: EventTickerPlan): number {
  const box = running(room) ? outboxOf(room) : null;
  if (!box) return 0;
  const lines = eventTickerLines(plan);
  for (const l of lines) box.schedule(l.key, l.msg, l.at);
  return lines.length;
}

/**
 * A plan voided or skipped (HW §9.2, §9.9): its lines that have not gone out yet never do — the plan applied again
 * later (the next answer still carries it) plans nothing. Returns how many lines were waiting.
 */
export function cancelEventTicker(room: TileRoom, planId: string): number {
  if (typeof planId !== "string" || !planId) return 0;
  return outboxOf(room)?.cancel(`${planId}:`) ?? 0;
}

/**
 * A client's batch of this tick with the room's ticker lines on it (a copy: batches may be shared), or a batch of
 * their own when the client had none this tick.
 */
export function withTicker(batch: EventsMsg | undefined, lines: readonly TickerEvMsg[] | null): EventsMsg | undefined {
  if (!lines || lines.length === 0) return batch;
  return batch ? { ...batch, ticker: [...lines] } : { ticker: [...lines] };
}
