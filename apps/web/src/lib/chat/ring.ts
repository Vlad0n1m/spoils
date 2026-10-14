/**
 * The in-memory ring of each web process (docs/HEX_WORLD.md §11.2): per channel the newest
 * CHAT.RING.LINES revisions, at most CHAT.RING.CHANNELS channels (least recently used out first), a
 * channel idle CHAT.RING.IDLE_EVICT_MS evicted. Lines come from LISTEN (bus.ts) in commit order (a
 * channel's writes hold its advisory lock, send.ts), so the ring is a gapless suffix of the channel's
 * revisions above `floor`: a poll with `after ≥ floor` is answered from memory, an older one reads the
 * database (poll.ts). A changed line (hidden, deleted) comes again with a new revision and replaces its
 * old entry. `stale` — LISTEN broke: nothing is answered from the ring until the bus caught up.
 */
import { CHAT } from "@extract/shared";
import type { ChatLineState } from "../../db/schema";

/** One line as the bus and the database give it (lib/chat/lines.ts lineFromRow / lineFromNotify). */
export interface RingLine {
  id: number;
  rev: number;
  channel: string;
  userId: string | null;
  nick: string;
  tag: string | null;
  kind: "msg" | "system" | "feed";
  body: string;
  meta: Record<string, unknown> | null;
  mentions: string[] | null;
  state: ChatLineState;
  toUser: string | null;
  /** The officer's (or admin's) nickname of a deleted line. */
  deletedBy: string | null;
  at: number;
}

export class ChatRing {
  /** Sorted by rev ascending; one entry per line id (its newest revision). */
  lines: RingLine[] = [];
  /** Every revision above it is in `lines` (as its line's newest state). */
  floor = 0;
  primed = false;
  stale = false;
  /** The newest revision the ring held when LISTEN broke: the catch-up reads above it. */
  staleFrom = 0;
  usedAt: number;

  constructor(
    readonly channel: string,
    now: number,
    private readonly cap: number = CHAT.RING.LINES,
  ) {
    this.usedAt = now;
  }

  maxRev(): number {
    return this.lines.length ? this.lines[this.lines.length - 1]!.rev : this.floor;
  }

  /** A line from LISTEN. Older than what the ring already holds for its id (or below the floor) — ignored. */
  push(line: RingLine): boolean {
    if (line.rev <= this.floor) return false;
    const at = this.lines.findIndex((x) => x.id === line.id);
    if (at >= 0) {
      if (this.lines[at]!.rev >= line.rev) return false;
      this.lines.splice(at, 1);
    }
    // Commit order is rev order within a channel: almost always an append.
    let i = this.lines.length;
    while (i > 0 && this.lines[i - 1]!.rev > line.rev) i--;
    this.lines.splice(i, 0, line);
    this.trim();
    return true;
  }

  /**
   * Primed from the database: `rows` — the channel's newest revisions (ascending), `floor` — the revision
   * just below them (0 when the channel has no more). Lines pushed while the read ran are kept.
   */
  prime(rows: readonly RingLine[], floor: number): void {
    const byId = new Map<number, RingLine>();
    for (const x of [...rows, ...this.lines]) {
      const have = byId.get(x.id);
      if (!have || have.rev < x.rev) byId.set(x.id, x);
    }
    this.lines = [...byId.values()].filter((x) => x.rev > floor).sort((a, b) => a.rev - b.rev);
    this.floor = floor;
    this.trim();
    this.primed = true;
    this.stale = false;
  }

  /**
   * The ring can no longer vouch for its suffix (a line came as a NOTIFY stub, too long for the payload: until it
   * is read, a later line would be answered without it and a client's cursor would pass it for good). It reads the
   * database again on its next use (prime); lines LISTEN brings meanwhile are kept for that merge.
   */
  unprime(): void {
    this.primed = false;
    this.lines = [];
    this.floor = 0;
  }

  /** Lines with a revision above `after`, or null when the ring cannot tell (not primed, stale, too old). */
  after(after: number): RingLine[] | null {
    if (!this.primed || this.stale || after < this.floor) return null;
    const out: RingLine[] = [];
    for (let i = this.lines.length - 1; i >= 0; i--) {
      const x = this.lines[i]!;
      if (x.rev <= after) break;
      out.push(x);
    }
    return out.reverse();
  }

  /** The newest `n` revisions (a first page), or null when not primed / stale. */
  newest(n: number): RingLine[] | null {
    if (!this.primed || this.stale) return null;
    return this.lines.slice(Math.max(0, this.lines.length - n));
  }

  private trim(): void {
    while (this.lines.length > this.cap) {
      const out = this.lines.shift()!;
      this.floor = Math.max(this.floor, out.rev);
    }
  }
}

/** Rings by channel: LRU over CHAT.RING.CHANNELS, idle ones evicted. */
export class RingStore {
  private readonly rings = new Map<string, ChatRing>();
  private sweptAt = 0;

  constructor(
    private readonly opts: { channels: number; idleMs: number; lines: number } = {
      channels: CHAT.RING.CHANNELS,
      idleMs: CHAT.RING.IDLE_EVICT_MS,
      lines: CHAT.RING.LINES,
    },
  ) {}

  get size(): number {
    return this.rings.size;
  }

  /** The ring of a channel a poll reads (created unprimed when missing); marks it used. */
  use(channel: string, now: number, busy?: (channel: string) => boolean): ChatRing {
    this.sweep(now, busy);
    let r = this.rings.get(channel);
    if (r) {
      this.rings.delete(channel);
    } else {
      r = new ChatRing(channel, now, this.opts.lines);
    }
    r.usedAt = now;
    this.rings.set(channel, r);
    while (this.rings.size > this.opts.channels) {
      const oldest = this.rings.keys().next().value as string;
      this.rings.delete(oldest);
    }
    return r;
  }

  /** The ring of a channel if this process keeps one (a LISTEN line for another channel is dropped). */
  peek(channel: string): ChatRing | undefined {
    return this.rings.get(channel);
  }

  all(): ChatRing[] {
    return [...this.rings.values()];
  }

  /** LISTEN broke: nothing is answered from memory until the bus caught up. */
  markStale(): void {
    for (const r of this.rings.values()) {
      if (!r.stale) r.staleFrom = r.maxRev();
      r.stale = true;
    }
  }

  drop(channel: string): void {
    this.rings.delete(channel);
  }

  clear(): void {
    this.rings.clear();
  }

  /** Rings idle longer than idleMs go (at most once a second; channels with a waiting poll stay). */
  sweep(now: number, busy?: (channel: string) => boolean): void {
    if (now - this.sweptAt < 1_000) return;
    this.sweptAt = now;
    for (const [k, r] of this.rings) if (now - r.usedAt > this.opts.idleMs && !busy?.(k)) this.rings.delete(k);
  }
}
