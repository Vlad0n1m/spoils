/**
 * Crash evidence for A-10 (docs/GUILD_SEASON_RULES.md §8.3, WP-13): each world room keeps a ring of the
 * last INTEGRITY.A10.CRASH_RING client frames it accepted (wall time, userId, session, size, the first
 * bytes). When the process dies (uncaughtExceptionMonitor — Node's own crash handling is unchanged) or a
 * tick throws, the rings go to the log: a crash within A10.CRASH_AFTER_MSG_MS of one player's message
 * points at that player. Only the frame head is kept, never a whole payload; nothing leaves the process
 * but the log line.
 */

import { INTEGRITY } from "@extract/shared";

export interface RingEntry {
  at: number;
  userId: string;
  sessionId: string;
  bytes: number;
  /** Hex of the frame's first bytes (protocol code and message type). */
  head: string;
}

const HEAD_BYTES = 8;

export class MessageRing {
  private readonly buf: Array<RingEntry | undefined>;
  private next = 0;
  private size = 0;

  constructor(readonly capacity: number = INTEGRITY.A10.CRASH_RING) {
    this.buf = new Array<RingEntry | undefined>(capacity);
  }

  push(e: { at: number; userId: string; sessionId: string; frame: Uint8Array }): void {
    const n = Math.min(HEAD_BYTES, e.frame.length);
    let head = "";
    for (let i = 0; i < n; i++) head += e.frame[i]!.toString(16).padStart(2, "0");
    this.buf[this.next] = { at: e.at, userId: e.userId, sessionId: e.sessionId, bytes: e.frame.length, head };
    this.next = (this.next + 1) % this.capacity;
    if (this.size < this.capacity) this.size++;
  }

  /** Oldest first. */
  entries(): RingEntry[] {
    const out: RingEntry[] = [];
    for (let k = 0; k < this.size; k++) out.push(this.buf[(this.next - this.size + k + this.capacity) % this.capacity]!);
    return out;
  }
}

const rings = new Map<string, MessageRing>();

/** A room's ring, registered under its match id until `release` (room dispose). */
export function registerRing(matchId: string, ring: MessageRing = new MessageRing()): { ring: MessageRing; release: () => void } {
  rings.set(matchId, ring);
  return { ring, release: () => void (rings.get(matchId) === ring && rings.delete(matchId)) };
}

/**
 * The crash log text: every room's ring, each entry marked `!` when it came within A10.CRASH_AFTER_MSG_MS
 * of `now` (the crash), with the userIds of those recent senders listed first.
 */
export function crashReport(now: number, only: string | null = null): string {
  const recent = new Set<string>();
  const lines: string[] = [];
  for (const [matchId, ring] of rings) {
    if (only && matchId !== only) continue;
    const es = ring.entries();
    if (es.length === 0) continue;
    lines.push(`room ${matchId}: last ${es.length} frames`);
    for (const e of es) {
      const near = now - e.at <= INTEGRITY.A10.CRASH_AFTER_MSG_MS;
      if (near && e.userId) recent.add(e.userId);
      lines.push(`  ${near ? "!" : " "} ${new Date(e.at).toISOString()} user=${e.userId || "-"} session=${e.sessionId} bytes=${e.bytes} head=${e.head}`);
    }
  }
  return [`[crash-ring] senders within ${INTEGRITY.A10.CRASH_AFTER_MSG_MS} ms: ${[...recent].join(",") || "none"}`, ...lines].join("\n");
}

let installed = false;

/** Logs the rings when the process is about to die of an uncaught exception (Node still exits as before). */
export function installCrashRingLog(proc: NodeJS.Process = process): void {
  if (installed) return;
  installed = true;
  proc.on("uncaughtExceptionMonitor", () => {
    try {
      console.error(crashReport(Date.now()));
    } catch {
      // Never make a crash worse.
    }
  });
}

/** Tests only. */
export function clearRings(): void {
  rings.clear();
}
