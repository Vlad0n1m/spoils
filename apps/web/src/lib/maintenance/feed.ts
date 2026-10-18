/**
 * The world feed line of a maintenance window (HW §11.1 `maintenance`, §15 step 1; HEX_WORLD_PLAN §5 p. 115 «строка
 * ленты»): `Update on Oct 20 at 06:00 UTC: new drops close at 05:05 UTC`, to the feed and Global of every server
 * (CHAT.FEED.maintenance: global, allServers), once per window, from its bannerFrom until its switch (`announced`,
 * `closing` — a window stored with --short-notice inside `closing` is still announced). W's world minute calls it
 * (lib/world/servers.ts worldMinute, cron world-event-plan): deploy/scripts/maintenance.sh stores the window with psql
 * and cannot post a line itself.
 *
 * Once: under one advisory lock, a line with this text already in one of its channels (queued or published) means it
 * was posted — the minute runs every 60 s and a second line of the same text would merge into «… ×2». A new time is a
 * new text and is announced again; a cancelled window posts nothing more. Read like the rest of the hex world reads
 * the window (lib/world/flags.ts: uncached, the phases of lib/maintenance/window.ts at W's `now`).
 */
import { sql } from "drizzle-orm";
import { feedChannels, feedText, maintenanceFeedFields } from "@extract/shared";
import type { Db } from "../inventory/db";
import { chatWorld } from "../chat/channels";
import { enqueueFeed, flushFeed } from "../chat/feed";
import { lockChannels } from "../chat/send";
import { maintenancePhaseAt, readMaintenance } from "../world/flags";

export interface MaintenanceFeedResult {
  /** The line went out now (false: no window in announced / closing, or this window's line is already there). */
  posted: boolean;
  text?: string;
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
    const seen = await tx.execute(sql`
      select 1 from chat_messages
      where channel in (${sql.join(channels.map((c) => sql`${c}`), sql`, `)}) and kind = 'feed'
        and meta->>'feed' = 'maintenance' and meta->>'base' = ${text}
      limit 1`);
    if (seen.rows.length > 0) return false;
    for (const ch of channels) await enqueueFeed(tx, ch, { kind: "maintenance", text, guildId: null, tag: null }, o.now);
    return true;
  });
  if (!fresh) return { posted: false, text };
  for (const ch of channels) await flushFeed(db, ch, o.now);
  return { posted: true, text, channels };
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
