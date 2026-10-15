/**
 * The world feed `sys:<world>` and its system lines in Global (docs/HEX_WORLD.md §11.1): written only by W
 * (lib/world/events.ts postFeed, from the hosts' HMAC events and W's own jobs). Limits:
 *  - at most one line per CHAT.FEED_GAP_MS per server feed, one system line per CHAT.GLOBAL_SYS_GAP_MS per
 *    Global; a line inside the gap waits `queued` (invisible) and is published by the next flush — postFeed
 *    itself, the hosts' assignment poll (feedSince), a chat poll of that world (≤ every
 *    CHAT.FEED_QUEUE.FLUSH_EVERY_MS per process) or the retention cron. Publishing re-inserts the line, so
 *    clients sorting by id see it where it appeared. A line waiting longer than CHAT.FEED_QUEUE.TTL_MS (the
 *    feed) or GLOBAL_TTL_MS (Global) is dropped: late news is no news;
 *  - the same event (same kind and text) merges: into a waiting twin, or into the channel's newest line while
 *    that is within the gap — the line reads "… ×2" (a new revision, every client sees the change; `meta.lastAt` —
 *    the merge's time, so the hosts' raid ticker takes the revision as news of that moment, not of the first event).
 * feedSince — the new feed lines of a server for the hosts' `assignment` answer (WP-7 calls it; HW §11.1
 * «Лента в рейде»).
 */
import { sql } from "drizzle-orm";
import { CHAT, chatChannelKey, parseChatChannel, type FeedKind } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { insertLine, lockChannels, updateLineBody } from "./send";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** The gap and the queue life of a feed or Global channel. */
function feedRules(channel: string): { gapMs: number; ttlMs: number } {
  return parseChatChannel(channel)?.kind === "feed"
    ? { gapMs: CHAT.FEED_GAP_MS, ttlMs: CHAT.FEED_QUEUE.TTL_MS }
    : { gapMs: CHAT.GLOBAL_SYS_GAP_MS, ttlMs: CHAT.FEED_QUEUE.GLOBAL_TTL_MS };
}

/** A merged line's text: "… ×N" for N ≥ 2. */
export function mergedText(base: string, count: number): string {
  return count >= 2 ? `${base} ×${count}` : base;
}

export interface FeedLineInput {
  kind: FeedKind;
  text: string;
  guildId: string | null;
  tag: string | null;
}

type QueuedRow = { id: string; body: string; meta: Record<string, unknown> | null; state: string; created_at: Date | string };

/**
 * Puts one feed line into `channel` inside `tx` (the channel lock is taken): merged into a twin when there is
 * one, else queued. The caller flushes afterwards. Returns what happened.
 */
export async function enqueueFeed(tx: Q, channel: string, f: FeedLineInput, now: number): Promise<"merged" | "queued"> {
  await lockChannels(tx, [channel]);
  const { gapMs } = feedRules(channel);
  // A waiting twin, or the channel's newest line while it is still inside the gap.
  const twin = await tx.execute<QueuedRow>(sql`
    (select id::text as id, body, meta, state, created_at from chat_messages
      where channel = ${channel} and state = 'queued' and kind = 'feed' and meta->>'feed' = ${f.kind} and meta->>'base' = ${f.text}
      order by chat_messages.id limit 1)
    union all
    (select id::text as id, body, meta, state, created_at from chat_messages
      where channel = ${channel} and state = 'ok' and kind = 'feed' and created_at > ${new Date(now - gapMs)}
      order by chat_messages.id desc limit 1)`);
  const hit = twin.rows.find((r) => r.state === "queued") ?? twin.rows.find((r) => r.state === "ok" && r.meta?.feed === f.kind && r.meta?.base === f.text);
  if (hit) {
    const count = Number(hit.meta?.count ?? 1) + 1;
    await updateLineBody(tx, Number(hit.id), mergedText(f.text, count), { ...(hit.meta ?? {}), count, lastAt: now });
    return "merged";
  }
  await insertLine(
    tx,
    {
      channel,
      userId: null,
      nickname: "",
      tag: f.tag,
      kind: "feed",
      body: f.text,
      meta: { feed: f.kind, base: f.text, count: 1, ...(f.guildId ? { guildId: f.guildId } : {}), ...(f.tag ? { tag: f.tag } : {}) },
      state: "queued",
    },
    now,
    { locked: true },
  );
  return "queued";
}

/**
 * Publishes the oldest waiting line of `channel` when its gap allows, drops lines that waited too long.
 * Returns the number published (0 or 1). Runs in its own transaction.
 */
export async function flushFeed(db: Db, channel: string, now: number): Promise<number> {
  const { gapMs, ttlMs } = feedRules(channel);
  return db.transaction(async (tx) => {
    await lockChannels(tx, [channel]);
    await tx.execute(sql`delete from chat_messages where channel = ${channel} and state = 'queued' and created_at < ${new Date(now - ttlMs)}`);
    const q = await tx.execute<QueuedRow & { tag: string | null }>(sql`
      select id::text as id, body, meta, state, created_at, tag from chat_messages
      where channel = ${channel} and state = 'queued' order by chat_messages.id limit 1`);
    const next = q.rows[0];
    if (!next) return 0;
    await tx.execute(sql`insert into chat_channel_settings (channel) values (${channel}) on conflict (channel) do nothing`);
    const s = await tx.execute<{ last_sys_at: Date | string | null }>(sql`select last_sys_at from chat_channel_settings where channel = ${channel} for update`);
    const last = s.rows[0]?.last_sys_at ? new Date(s.rows[0].last_sys_at).getTime() : null;
    if (last !== null && now - last < gapMs) return 0;
    await tx.execute(sql`delete from chat_messages where id = ${Number(next.id)}`);
    await insertLine(tx, { channel, userId: null, nickname: "", tag: next.tag, kind: "feed", body: next.body, meta: next.meta }, now, { locked: true });
    await tx.execute(sql`update chat_channel_settings set last_sys_at = ${new Date(now)}, updated_at = ${new Date(now)} where channel = ${channel}`);
    return 1;
  });
}

/** Channels with waiting feed lines (the retention cron flushes them all). */
export async function queuedChannels(q: Q): Promise<string[]> {
  const r = await q.execute<{ channel: string }>(sql`select distinct channel from chat_messages where state = 'queued'`);
  return r.rows.map((x) => x.channel);
}

/** Flushes the feed and Global of a world (a poll or an assignment of that world). */
export async function flushWorld(db: Db, world: string, now: number): Promise<void> {
  for (const ch of [chatChannelKey("feed", world), chatChannelKey("global", world)]) await flushFeed(db, ch, now);
}

const lastFlush = new Map<string, number>();

/** flushWorld at most every CHAT.FEED_QUEUE.FLUSH_EVERY_MS per world and process. */
export async function maybeFlushWorld(db: Db, world: string, now: number): Promise<void> {
  if (now - (lastFlush.get(world) ?? 0) < CHAT.FEED_QUEUE.FLUSH_EVERY_MS) return;
  lastFlush.set(world, now);
  await flushWorld(db, world, now);
}

/** A feed line for the hosts (the raid ticker relays it to the people of its rooms). */
export interface FeedLineDto {
  rev: number;
  id: number;
  kind: FeedKind;
  text: string;
  /**
   * The time of the line's newest event: its publication, or the last merge into it («… ×2», `meta.lastAt`). The hosts'
   * ticker relays only news younger than CHAT.TICKER.DROP_OLDER_MS by this time (game-server world/feed-relay.ts); W
   * merges up to CHAT.FEED_GAP_MS after publication, so the first event's time would drop a late merge.
   */
  at: number;
  guildId: string | null;
  tag: string | null;
}

/** A feed line's newest event: its publication, or the last merge into it when that is later (a well-formed time). */
export function newestEventAt(createdAt: number, lastAt: unknown): number {
  return typeof lastAt === "number" && Number.isFinite(lastAt) && lastAt > createdAt ? lastAt : createdAt;
}

/**
 * New published lines of `sys:<world>` above `after` (a revision; negative or missing — a host starting: no
 * backlog, just the cursor), at most CHAT.FEED_PAGE, oldest first, with the cursor to send back (`feedAfter`).
 */
export async function feedSince(db: Db, world: string, after: number | null | undefined, now: number): Promise<{ lines: FeedLineDto[]; cursor: number }> {
  await maybeFlushWorld(db, world, now);
  const channel = chatChannelKey("feed", world);
  if (typeof after !== "number" || !Number.isFinite(after) || after < 0) {
    const top = await db.execute<{ rev: string | null }>(sql`select max(rev)::text as rev from chat_messages where channel = ${channel}`);
    return { lines: [], cursor: Number(top.rows[0]?.rev ?? 0) };
  }
  const r = await db.execute<{ id: string; rev: string; body: string; meta: Record<string, unknown> | null; tag: string | null; created_at: Date | string }>(sql`
    select id::text as id, rev::text as rev, body, meta, tag, created_at from chat_messages
    where channel = ${channel} and rev > ${Math.floor(after)} and state = 'ok'
    order by chat_messages.rev limit ${CHAT.FEED_PAGE}`);
  const lines = r.rows.map((x) => ({
    id: Number(x.id),
    rev: Number(x.rev),
    kind: (x.meta?.feed as FeedKind) ?? "server_opened",
    text: x.body,
    at: newestEventAt(new Date(x.created_at).getTime(), x.meta?.lastAt),
    guildId: typeof x.meta?.guildId === "string" ? x.meta.guildId : null,
    tag: x.tag,
  }));
  const cursor = lines.length ? lines[lines.length - 1]!.rev : Math.floor(after);
  return { lines, cursor };
}
