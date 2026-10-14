/**
 * Crash evidence for A-10 (docs/GUILD_SEASON_RULES.md §8.3, WP-13): each world room keeps a ring of the
 * last INTEGRITY.A10.CRASH_RING client messages it accepted (wall time, userId, session, size, the message
 * type, the first bytes). Routine frames — movement input (30 a second from everyone) and the latency
 * ping (every 2 s from everyone) — go to a ring of their own of the same size: in one shared ring a busy
 * room's input would push every other message out within a fraction of a second, and no message of the
 * last CRASH_AFTER_MSG_MS would be left to name. When the process dies (uncaughtExceptionMonitor — Node's
 * own crash handling is unchanged) or a tick throws, both rings go to the log, and a CrashReport names the
 * accounts that sent a non-routine message within A10.CRASH_AFTER_MSG_MS (routine frames point at nobody). A tick failure is posted to the web at once (CRASH_INGEST_PATH); a dying process
 * writes its report to CRASH_DIR synchronously and the next boot posts it. The web turns a report with
 * senders into an A-10 `crash_after_msg` flag (a reviewer looks; nobody is sanctioned by it). Only frame
 * heads and message types are kept, never a payload.
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { C2S, CRASH_INGEST_PATH, INTEGRITY, type CrashReport, type CrashSender } from "@extract/shared";
import { postSigned, type PostResult } from "../net/web-api.js";

export interface RingEntry {
  at: number;
  userId: string;
  sessionId: string;
  bytes: number;
  /** Hex of the frame's first bytes (protocol code and message type). */
  head: string;
  /** The message type of a ROOM_DATA frame (C2S name), "" when it has none. */
  type: string;
}

const HEAD_BYTES = 8;
/** Colyseus protocol codes of a room message (ROOM_DATA, ROOM_DATA_BYTES). */
const ROOM_DATA = 13;
const ROOM_DATA_BYTES = 17;

/** The message type of a client frame: a short string after the protocol code (msgpack fixstr), else "". */
export function frameType(frame: Uint8Array): string {
  if (frame.length < 2 || (frame[0] !== ROOM_DATA && frame[0] !== ROOM_DATA_BYTES)) return "";
  const b = frame[1]!;
  if ((b & 0xe0) !== 0xa0) return "";
  const n = b & 0x1f;
  if (n === 0 || frame.length < 2 + n) return "";
  let t = "";
  for (let i = 0; i < n; i++) {
    const c = frame[2 + i]!;
    if (c < 0x20 || c > 0x7e) return "";
    t += String.fromCharCode(c);
  }
  return t;
}

/** Message types every client sends on a timer: they point at nobody (A-10). */
export const ROUTINE_TYPES: ReadonlySet<string> = new Set<string>([C2S.INPUT, C2S.PING]);

/** A fixed-size ring of entries, oldest first. */
class Ring {
  private readonly buf: Array<RingEntry | undefined>;
  private next = 0;
  private size = 0;

  constructor(private readonly capacity: number) {
    this.buf = new Array<RingEntry | undefined>(capacity);
  }

  push(e: RingEntry): void {
    this.buf[this.next] = e;
    this.next = (this.next + 1) % this.capacity;
    if (this.size < this.capacity) this.size++;
  }

  entries(): RingEntry[] {
    const out: RingEntry[] = [];
    for (let k = 0; k < this.size; k++) out.push(this.buf[(this.next - this.size + k + this.capacity) % this.capacity]!);
    return out;
  }
}

export class MessageRing {
  /** The last `capacity` messages that are not routine (ROUTINE_TYPES), and the last `capacity` routine frames. */
  private readonly main: Ring;
  private readonly routine: Ring;

  constructor(readonly capacity: number = INTEGRITY.A10.CRASH_RING) {
    this.main = new Ring(capacity);
    this.routine = new Ring(capacity);
  }

  push(e: { at: number; userId: string; sessionId: string; frame: Uint8Array }): void {
    const n = Math.min(HEAD_BYTES, e.frame.length);
    let head = "";
    for (let i = 0; i < n; i++) head += e.frame[i]!.toString(16).padStart(2, "0");
    const type = frameType(e.frame);
    (ROUTINE_TYPES.has(type) ? this.routine : this.main).push({ at: e.at, userId: e.userId, sessionId: e.sessionId, bytes: e.frame.length, head, type });
  }

  /** Both rings, oldest first. */
  entries(): RingEntry[] {
    return [...this.main.entries(), ...this.routine.entries()].sort((a, b) => a.at - b.at);
  }
}

const rings = new Map<string, MessageRing>();
/** Wall ms of each room's last tick-failure report (tickCrashDue). */
const tickReports = new Map<string, number>();

/** A room's ring, registered under its match id until `release` (room dispose). */
export function registerRing(matchId: string, ring: MessageRing = new MessageRing()): { ring: MessageRing; release: () => void } {
  rings.set(matchId, ring);
  return {
    ring,
    release: () => {
      if (rings.get(matchId) !== ring) return;
      rings.delete(matchId);
      tickReports.delete(matchId);
    },
  };
}

/** A failing tick is reported (ring to the log, CrashReport to the web) at most once per room in this. */
export const TICK_REPORT_EVERY_MS = 10 * 60_000;

/**
 * Whether a tick failure of room `matchId` at `now` is reported. A tick that fails keeps failing — 30 times a
 * second — and each report would log the whole ring and raise another A-10 flag on the same last sender:
 * the first failure is reported, the next only TICK_REPORT_EVERY_MS later.
 */
export function tickCrashDue(matchId: string, now: number): boolean {
  const last = tickReports.get(matchId);
  if (last !== undefined && now - last < TICK_REPORT_EVERY_MS) return false;
  tickReports.set(matchId, now);
  return true;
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
      lines.push(`  ${near ? "!" : " "} ${new Date(e.at).toISOString()} user=${e.userId || "-"} session=${e.sessionId} bytes=${e.bytes} type=${e.type || "-"} head=${e.head}`);
    }
  }
  return [`[crash-ring] senders within ${INTEGRITY.A10.CRASH_AFTER_MSG_MS} ms: ${[...recent].join(",") || "none"}`, ...lines].join("\n");
}

/**
 * Accounts with a non-routine message (ROUTINE_TYPES) within A10.CRASH_AFTER_MSG_MS before `now` (all rooms,
 * or `only`), the most recent first.
 */
export function crashSenders(now: number, only: string | null = null): CrashSender[] {
  const by = new Map<string, CrashSender>();
  for (const [matchId, ring] of rings) {
    if (only && matchId !== only) continue;
    for (const e of ring.entries()) {
      if (!e.userId || ROUTINE_TYPES.has(e.type) || now - e.at > INTEGRITY.A10.CRASH_AFTER_MSG_MS || e.at > now) continue;
      const k = `${e.userId}|${matchId}`;
      const s = by.get(k);
      if (!s) by.set(k, { userId: e.userId, matchId, lastAt: e.at, msgs: 1, type: e.type || e.head });
      else {
        s.msgs++;
        if (e.at >= s.lastAt) {
          s.lastAt = e.at;
          s.type = e.type || e.head;
        }
      }
    }
  }
  return [...by.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** The crash report of `now` (null when no account sent anything but routine frames in the window). */
export function crashRecord(now: number, kind: CrashReport["kind"], error: unknown, only: string | null = null, server = process.env.GAME_SERVER_ID ?? ""): CrashReport | null {
  const senders = crashSenders(now, only);
  if (senders.length === 0) return null;
  const msg = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return { server: server.slice(0, 64), at: now, kind, matchId: only, error: msg.split("\n")[0]!.slice(0, 200), senders: senders.slice(0, 20) };
}

/** Where a dying process leaves its report for the next boot (CRASH_DIR, else the OS temp dir). */
export function crashDir(env: Record<string, string | undefined> = process.env): string {
  return env.CRASH_DIR?.trim() || path.join(tmpdir(), "spoils-crash");
}

/** Synchronous: the process is about to exit. Never throws. */
export function writeCrashFile(r: CrashReport, dir = crashDir()): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `crash-${r.at}-${process.pid}.json`), JSON.stringify(r));
  } catch {
    // Never make a crash worse.
  }
}

type Post = (r: CrashReport) => Promise<PostResult>;
const defaultPost: Post = (r) => postSigned(CRASH_INGEST_PATH, r, { attempts: 3, backoffMs: 2_000, timeoutMs: 10_000 });

/** A tick failure: report it now (the process lives). */
export function reportTickCrash(matchId: string, error: unknown, now = Date.now(), post: Post = defaultPost): void {
  const r = crashRecord(now, "tick", error, matchId);
  if (!r) return;
  void post(r).then(
    (res) => {
      if (res.status !== "ok" && res.status !== "skipped") console.error(`[crash-ring] report not sent: ${res.status}`);
    },
    () => undefined,
  );
}

/**
 * Posts the reports a dead process left (oldest first); each is deleted once the web took it (or refused it
 * for good). Called once per boot; never throws.
 */
export async function flushCrashFiles(dir = crashDir(), post: Post = defaultPost): Promise<number> {
  let sent = 0;
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => /^crash-\d+-\d+\.json$/.test(f)).sort();
  } catch {
    return 0;
  }
  for (const f of files) {
    const p = path.join(dir, f);
    try {
      const r = JSON.parse(readFileSync(p, "utf8")) as CrashReport;
      const res = await post(r);
      if (res.status === "ok" || res.status === "rejected") {
        rmSync(p, { force: true });
        if (res.status === "ok") sent++;
      } else if (res.status === "skipped") break;
    } catch {
      rmSync(p, { force: true });
    }
  }
  return sent;
}

let installed = false;

/**
 * On an uncaught exception (the process is about to die; Node still exits as before): the rings to the log
 * and the crash report to CRASH_DIR. The first call also posts the reports a previous process left.
 */
export function installCrashRingLog(proc: NodeJS.Process = process): void {
  if (installed) return;
  installed = true;
  proc.on("uncaughtExceptionMonitor", (err) => {
    try {
      const now = Date.now();
      console.error(crashReport(now));
      const r = crashRecord(now, "process", err);
      if (r) writeCrashFile(r);
    } catch {
      // Never make a crash worse.
    }
  });
  void flushCrashFiles().then(
    (n) => {
      if (n > 0) console.warn(`[crash-ring] sent ${n} crash report(s) of an earlier process`);
    },
    () => undefined,
  );
}

/** Tests only. */
export function clearRings(): void {
  rings.clear();
  tickReports.clear();
}
