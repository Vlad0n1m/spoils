/**
 * The world feed line of a maintenance window (HW §11.1 `maintenance`, §15 step 1; HEX_WORLD_PLAN §5 p. 115 «строка
 * ленты»): `Update on Oct 20 at 06:00 UTC: new drops close at 05:05 UTC`, to the feed and Global of every server
 * (CHAT.FEED.maintenance: global, allServers), once per window, from its bannerFrom until its switch (`announced`,
 * `closing` — a window stored with --short-notice inside `closing` is still announced). W's world minute calls it
 * (lib/world/servers.ts worldMinute, cron world-event-plan): deploy/scripts/maintenance.sh stores the window with psql
 * and cannot post a line itself.
 *
 * Once per channel: under one advisory lock, a channel that already holds a line with this text (queued or published,
 * since SEEN_BEFORE_BANNER_MS before bannerFrom) has it — the minute runs every 60 s and a second line of the same text
 * would merge into «… ×2». Each channel is checked on its own: a copy the feed queue dropped (a busy Global keeps a
 * system line queued at most CHAT.FEED_QUEUE.GLOBAL_TTL_MS) or a server opened inside the window gets the line on a
 * later minute, while the channels that have it get nothing. The time bound keeps the check on the (channel,
 * created_at) index instead of a scan of the channel's whole retention (Global 7 days, the feed 30) every minute. A
 * new time is a new text and is announced again; a cancelled window posts nothing more. Read like the rest of the hex
 * world reads the window (lib/world/flags.ts: uncached, the phases of lib/maintenance/window.ts at W's `now`).
 */
import { sql } from "drizzle-orm";
import { feedChannels, feedText, maintenanceFeedFields } from "@extract/shared";
import type { Db } from "../inventory/db";
import { chatWorld } from "../chat/channels";
import { enqueueFeed, flushFeed } from "../chat/feed";
import { lockChannels } from "../chat/send";
import { maintenancePhaseAt, readMaintenance } from "../world/flags";

/**
 * How far before the window's bannerFrom a line of its text still counts as posted: a window re-stored with a later
 * bannerFrom (`schedule --replace`, the same switch) and a dev clock offset between W's minute and a chat poll's flush
 * (lib/world/clock.ts) stay inside it.
 */
export const SEEN_BEFORE_BANNER_MS = 24 * 60 * 60_000;

export interface MaintenanceFeedResult {
  /** The line went out now (false: no window in announced / closing, or every channel has this window's line). */
  posted: boolean;
  text?: string;
  /** The channels the line went to now (only those that did not have it yet). */
  channels?: string[];
}

/**
 * Posts the window's feed line when it is due and not posted yet. `worlds` — every server (world_servers ids; the
 * Steppe web has none: its own SPOILS_WORLD_ID only).
 */
export async function postMaintenanceFeed(db: Db, o: { now: number; worlds: readonly string[] }): Promise<MaintenanceFeedResult> {
  const w = await readMaintenance(db);
  const phase = maintenancePhaseAt(w, o.now);
  if (!w || (phase !== "announced" && phase !== "closing")) return { posted: false };
  const text = feedText("maintenance", maintenanceFeedFields(w.at, w.lobbyCloseAt)).slice(0, 400);
  const channels = feedChannels("maintenance", chatWorld(), o.worlds);
  const fresh = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('maintenance-feed'))`);
    // Every channel at once, in lockChannels' order (enqueueFeed takes each again: advisory locks stack).
    await lockChannels(tx, channels);
    const seen = await tx.execute<{ channel: string }>(sql`
      select distinct channel from chat_messages
      where channel in (${sql.join(channels.map((c) => sql`${c}`), sql`, `)})
        and created_at >= ${new Date(w.bannerFrom - SEEN_BEFORE_BANNER_MS)} and kind = 'feed'
        and meta->>'feed' = 'maintenance' and meta->>'base' = ${text}`);
    const has = new Set(seen.rows.map((r) => r.channel));
    const missing = channels.filter((ch) => !has.has(ch));
    for (const ch of missing) await enqueueFeed(tx, ch, { kind: "maintenance", text, guildId: null, tag: null }, o.now);
    return missing;
  });
  if (fresh.length === 0) return { posted: false, text };
  for (const ch of fresh) await flushFeed(db, ch, o.now);
  return { posted: true, text, channels: fresh };
}

/** The world minute's call: a failure is logged, never fails the minute. */
export async function postMaintenanceFeedSafe(db: Db, o: { now: number; worlds: readonly string[] }): Promise<boolean> {
  try {
    return (await postMaintenanceFeed(db, o)).posted;
  } catch (e) {
    console.error("[maintenance] feed line not posted:", e);
    return false;
  }
}
