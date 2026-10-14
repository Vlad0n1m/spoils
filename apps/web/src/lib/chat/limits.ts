/**
 * Send limits in the database (docs/HEX_WORLD.md §11.3) — the same for every web process, verified
 * accounts included; only admins write without them:
 *  - the gap between two own lines of a channel (CHAT.CHANNELS.<kind>.gapMs, raised by slow mode) and the
 *    lines per minute — one SELECT over the author's lines by (user_id, created_at); over the limit —
 *    429 chat_slow with Retry-After;
 *  - the same text as one of the author's last CHAT.FILTER.REPEAT_LINES lines of the channel within
 *    CHAT.FILTER.REPEAT_WINDOW_MS — chat_repeat (filter step 8; same SELECT);
 *  - the auto slow mode of Global: L — lines of the last CHAT.SLOW.WINDOW_MS; L ≥ 30 → 10 s, L ≥ 60 → 20 s;
 *    off once L < CHAT.SLOW.RELEASE_BELOW held CHAT.SLOW.RELEASE_HOLD_MS (chatSlowMs). Evaluated with every
 *    Global line (in its transaction) and, so it can also wear off in silence, by polls at most every
 *    CHAT.CACHE.SETTINGS_MS per channel and process (poll.ts). `quiet_since` keeps when L dropped below the
 *    release line; a change is announced on spoils_chat_ctl (`cfg`), so every process drops its cached settings.
 */
import { sql } from "drizzle-orm";
import { CHAT, chatSlowMs, type ChatChannelKind } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** What the one SELECT reads of the author's recent lines in a channel. */
export interface LimitSnapshot {
  lastAt: number | null;
  /** Lines in the last minute and the oldest of them. */
  nMin: number;
  firstMinAt: number | null;
  /** The text equals one of the last REPEAT_LINES lines within REPEAT_WINDOW_MS. */
  repeat: boolean;
}

export type LimitDecision = { ok: true } | { ok: false; code: "chat_slow"; retryAfterMs: number } | { ok: false; code: "chat_repeat" };

const MINUTE = 60_000;
/** How far back the SELECT looks: the longest gap (manual slow mode) and the repeat window. */
export const LIMIT_LOOKBACK_MS = Math.max(CHAT.SLOW.MANUAL_MAX_MS, CHAT.FILTER.REPEAT_WINDOW_MS, MINUTE);

/** The limit verdict for a line now, given the author's recent lines and the channel's gap. */
export function limitDecision(s: LimitSnapshot, kind: Exclude<ChatChannelKind, "feed">, gapMs: number, now: number): LimitDecision {
  if (s.lastAt !== null && now - s.lastAt < gapMs) return { ok: false, code: "chat_slow", retryAfterMs: gapMs - (now - s.lastAt) };
  if (s.nMin >= CHAT.CHANNELS[kind].perMin) {
    const free = (s.firstMinAt ?? now) + MINUTE - now;
    return { ok: false, code: "chat_slow", retryAfterMs: Math.max(1_000, free) };
  }
  if (s.repeat) return { ok: false, code: "chat_repeat" };
  return { ok: true };
}

/** One SELECT by (user_id, created_at) over the author's lines of the last LIMIT_LOOKBACK_MS in `channel`. */
export async function readLimits(q: Q, userId: string, channel: string, text: string, now: number): Promise<LimitSnapshot> {
  const r = await q.execute<{ last_at: Date | string | null; n_min: number; first_min: Date | string | null; repeat: boolean | null }>(sql`
    with mine as (
      select body, created_at, row_number() over (order by id desc) as rn
      from chat_messages
      where user_id = ${userId}::uuid and created_at > ${new Date(now - LIMIT_LOOKBACK_MS)} and channel = ${channel} and kind = 'msg')
    select max(created_at) as last_at,
      count(*) filter (where created_at > ${new Date(now - MINUTE)})::int as n_min,
      min(created_at) filter (where created_at > ${new Date(now - MINUTE)}) as first_min,
      bool_or(rn <= ${CHAT.FILTER.REPEAT_LINES} and created_at > ${new Date(now - CHAT.FILTER.REPEAT_WINDOW_MS)}
        and lower(body) = lower(${text})) as repeat
    from mine`);
  const x = r.rows[0];
  return {
    lastAt: x?.last_at ? new Date(x.last_at).getTime() : null,
    nMin: Number(x?.n_min ?? 0),
    firstMinAt: x?.first_min ? new Date(x.first_min).getTime() : null,
    repeat: Boolean(x?.repeat),
  };
}

/**
 * The next auto slow mode of Global: the current gap, when the channel went quiet (null — not quiet), L now.
 * `quietSince` starts at the first evaluation that sees L below the release line and resets above it.
 */
export function nextAutoSlow(current: number, quietSince: number | null, linesLastMin: number, now: number): { autoSlowMs: number; quietSince: number | null } {
  const quiet = linesLastMin < CHAT.SLOW.RELEASE_BELOW ? (quietSince ?? now) : null;
  const autoSlowMs = chatSlowMs(current, linesLastMin, quiet === null ? 0 : now - quiet);
  return { autoSlowMs, quietSince: autoSlowMs === 0 ? null : quiet };
}

/**
 * Re-evaluates Global's auto slow mode inside `tx` (the send's transaction, or a poll's own). Returns the
 * new gap when it changed (the caller announces `cfg` after the commit), else null.
 */
export async function updateAutoSlow(tx: Tx, channel: string, now: number): Promise<number | null> {
  const n = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from chat_messages
    where channel = ${channel} and created_at > ${new Date(now - CHAT.SLOW.WINDOW_MS)} and kind = 'msg'`);
  const lines = Number(n.rows[0]?.n ?? 0);
  await tx.execute(sql`insert into chat_channel_settings (channel) values (${channel}) on conflict (channel) do nothing`);
  const cur = await tx.execute<{ auto_slow_ms: number; quiet_since: Date | string | null }>(sql`
    select auto_slow_ms, quiet_since from chat_channel_settings where channel = ${channel} for update`);
  const row = cur.rows[0];
  const current = Number(row?.auto_slow_ms ?? 0);
  const quietSince = row?.quiet_since ? new Date(row.quiet_since).getTime() : null;
  const next = nextAutoSlow(current, quietSince, lines, now);
  if (next.autoSlowMs === current && next.quietSince === quietSince) return null;
  await tx.execute(sql`
    update chat_channel_settings set auto_slow_ms = ${next.autoSlowMs},
      quiet_since = ${next.quietSince === null ? null : new Date(next.quietSince)}, updated_at = ${new Date(now)}
    where channel = ${channel}`);
  return next.autoSlowMs === current ? null : next.autoSlowMs;
}
