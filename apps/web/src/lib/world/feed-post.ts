/**
 * World feed lines WP-7 writes (HW §11.1 table «Строки Feed»; plan WP-14: «`sector_closes`, `server_opened`
 * пишет WP-7»): the call sites go through here to WP-14's producer `postFeed` (lib/world/events.ts).
 *
 *   sector_closes  `Sector C closes — low population`: when a server's open level goes down (the daily
 *                  recalculation or Vlad's override), one line per sector losing tiles. The change takes each
 *                  tile at its next prewarm, so the line comes one tile cycle before the sector is sealed —
 *                  together with the map's `Closes after this wipe` (HW §4.2).
 *   server_opened  `Server EU-2 is open`: when a server leaves `starting` (its first room heartbeat, the
 *                  moment the picker offers it), to every server (feedChannels: allServers).
 *
 * WP-14's postFeed writes the line to `sys:<world>` (and Global for `global` kinds) with its gap, queue and
 * merging (lib/chat/feed.ts). It runs its own transactions: call it after the change is committed. The
 * process also keeps the last lines it posted (recentFeedPosts: tests, the local run's log).
 */
import { feedText, type FeedKind } from "@extract/shared";
import type { Db } from "../inventory/db";
import { postFeed as postWorldFeed, type FeedPost, type FeedPostResult } from "./events";

export type { FeedPost, FeedPostResult };

/** The last lines this process posted (newest last). */
const recent: Array<{ at: number; kind: FeedKind; world: string; text: string; channels: string[] }> = [];
const KEEP = 200;

export function recentFeedPosts(): ReadonlyArray<{ at: number; kind: FeedKind; world: string; text: string; channels: string[] }> {
  return recent;
}

/** WP-14's postFeed, and the line kept in memory. */
export async function postFeed(db: Db, post: FeedPost, now: number): Promise<FeedPostResult> {
  const r = await postWorldFeed(db, post, now);
  recent.push({ at: now, kind: post.kind, world: post.world, text: feedText(post.kind, post.fields).slice(0, 400), channels: r.channels });
  if (recent.length > KEEP) recent.splice(0, recent.length - KEEP);
  return r;
}

/** Posts a feed line without ever failing the caller (a level change or a heartbeat must not fail on the feed). */
export async function postFeedSafe(db: Db, post: FeedPost, now: number): Promise<void> {
  try {
    await postFeed(db, post, now);
  } catch (e) {
    console.error(`[feed] ${post.kind} on ${post.world} not posted:`, e);
  }
}
