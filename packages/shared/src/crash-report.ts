/**
 * Game-server crash reports for the integrity rule A-10 (docs/GUILD_SEASON_RULES.md §8.3, WP-13): the
 * wire contract between the game server (rooms/message-ring.ts) and the web (lib/integrity/crash.ts).
 * Not a rule module — the window and the ring size are INTEGRITY.A10 in integrity-rules.ts.
 */

/** Web route the game server posts its crash reports to (HMAC-signed like every server post). */
export const CRASH_INGEST_PATH = "/api/integrity/crash";

/** One account that sent a non-input message shortly before a crash (the ring's frame types, never payloads). */
export interface CrashSender {
  userId: string;
  matchId: string;
  /** Wall ms of its last such message before the crash. */
  lastAt: number;
  /** Such messages within A10.CRASH_AFTER_MSG_MS. */
  msgs: number;
  /** Message type of the last one (C2S name), or the frame's first bytes in hex when it has none. */
  type: string;
}

/**
 * A game-server crash (A-10, GS §8.3): the process died of an uncaught exception (`process`, sent at the
 * next boot) or a room's tick threw (`tick`, sent at once). `senders` — accounts with a non-input message
 * within A10.CRASH_AFTER_MSG_MS before it, the most recent first (movement input arrives from everyone
 * 30 times a second and points at nobody).
 */
export interface CrashReport {
  server: string;
  at: number;
  kind: "process" | "tick";
  /** The room of a tick failure; null for a process crash (every room). */
  matchId: string | null;
  /** The error's first line, clipped. */
  error: string;
  senders: CrashSender[];
}
