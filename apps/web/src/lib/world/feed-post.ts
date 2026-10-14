/**
 * World feed lines WP-7 writes (HW §11.1 table «Строки Feed»; plan WP-14: «`sector_closes`, `server_opened`
 * пишет WP-7»): the call sites and this stub of WP-14's producer API.
 *
 *   sector_closes  `Sector C closes — low population`: when a server's open level goes down (the daily
 *                  recalculation or Vlad's override), one line per sector losing tiles. The change takes each
 *                  tile at its next prewarm, so the line comes one tile cycle before the sector is sealed —
 *                  together with the map's `Closes after this wipe` (HW §4.2).
 *   server_opened  `Server EU-2 is open`: when a server leaves `starting` (its first room heartbeat, the
 *                  moment the picker offers it), to every server (feedChannels: allServers).
 *
 * WP-14's `postFeed(db, post, now)` lives in lib/world/events.ts (branch wp-14-chat-web, not on hex-world
 * yet), with the FeedPost shape below. Until it lands, `postFeed` here renders the line (shared feedText /
 * feedChannels), logs it and keeps the last lines in memory (tests, the local run); then its body becomes
 * `return postFeedWp14(db, post, now)` (an import of events.ts's postFeed) — the call sites do not change.
 */
import { feedChannels, feedText, type FeedKind } from "@extract/shared";
import type { Db } from "../inventory/db";

/** WP-14's FeedPost (lib/world/events.ts on wp-14-chat-web), field for field. */
export interface FeedPost {
  kind: FeedKind;
  /** The server where it happened ("eu1"). */
  world: string;
  /** Template fields of CHAT.FEED[kind].text (sector, server, …). */
  fields: Readonly<Record<string, string | number>>;
  userId?: string | null;
  guildId?: string | null;
  tag?: string | null;
  /** Every server, for `allServers` kinds (server_opened). */
  worlds?: readonly string[];
}

/** WP-14's FeedPostResult. */
export interface FeedPostResult {
  channels: string[];
  outcome: Record<string, "merged" | "queued">;
  published: number;
}

/** The last lines the stub took (newest last). */
const recent: Array<{ at: number; kind: FeedKind; world: string; text: string; channels: string[] }> = [];
const KEEP = 200;

export function recentFeedPosts(): ReadonlyArray<{ at: number; kind: FeedKind; world: string; text: string; channels: string[] }> {
  return recent;
}

/** Stub of WP-14's postFeed: the line and its channels, logged and kept in memory; nothing is published yet. */
export async function postFeed(_db: Db, post: FeedPost, now: number): Promise<FeedPostResult> {
  const text = feedText(post.kind, post.fields).slice(0, 400);
  const channels = feedChannels(post.kind, post.world, post.worlds ?? [post.world]);
  recent.push({ at: now, kind: post.kind, world: post.world, text, channels });
  if (recent.length > KEEP) recent.splice(0, recent.length - KEEP);
  console.info(`[feed] ${post.world} ${post.kind}: ${text} → ${channels.join(" ")} (WP-14 publishes it)`);
  return { channels, outcome: {}, published: 0 };
}

/** Posts a feed line without ever failing the caller (a level change or a heartbeat must not fail on the feed). */
export async function postFeedSafe(db: Db, post: FeedPost, now: number): Promise<void> {
  try {
    await postFeed(db, post, now);
  } catch (e) {
    console.error(`[feed] ${post.kind} on ${post.world} not posted:`, e);
  }
}
