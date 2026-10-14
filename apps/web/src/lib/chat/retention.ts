/**
 * cron `chat-retention` (docs/HEX_WORLD.md §11.1 «Хранение»), hourly: Global CHAT.CHANNELS.global.keepMs,
 * Party CHAT.CHANNELS.party.keepMs, the feed CHAT.CHANNELS.feed.keepMs; a guild keeps its newest
 * CHAT.CHANNELS.guild.keepRows lines, and a line an officer deleted stays for the admins
 * CHAT.CHANNELS.guild.deletedKeepMs. Deletes go in batches of CHAT.RETENTION_BATCH (a long delete would hold
 * the table). Also: feed lines still waiting are flushed (feed.ts), cursors of parties that are gone dropped.
 * Reports keep their own copy of a line and are not touched.
 */
import { sql } from "drizzle-orm";
import { CHAT } from "@extract/shared";
import type { Db } from "../inventory/db";
import { flushFeed, queuedChannels } from "./feed";

export interface RetentionResult {
  global: number;
  party: number;
  feed: number;
  guildTrimmed: number;
  guildDeleted: number;
  cursors: number;
  flushed: number;
}

/** Repeats a batched delete until a batch comes back short or the time budget is spent. */
async function batched(run: () => Promise<number>, deadline: number): Promise<number> {
  let total = 0;
  for (;;) {
    const n = await run();
    total += n;
    if (n < CHAT.RETENTION_BATCH || Date.now() > deadline) return total;
  }
}

export async function chatRetention(db: Db, now: number = Date.now(), budgetMs = 50_000): Promise<RetentionResult> {
  const deadline = Date.now() + budgetMs;
  const byKind = (ckind: "g" | "party" | "sys", keepMs: number) =>
    batched(async () => {
      const r = await db.execute(sql`
        delete from chat_messages where id in (
          select id from chat_messages where ckind = ${ckind} and created_at < ${new Date(now - keepMs)} limit ${CHAT.RETENTION_BATCH})`);
      return r.rowCount ?? 0;
    }, deadline);
  const global = await byKind("g", CHAT.CHANNELS.global.keepMs);
  const party = await byKind("party", CHAT.CHANNELS.party.keepMs);
  const feed = await byKind("sys", CHAT.CHANNELS.feed.keepMs);
  const guildTrimmed = await batched(async () => {
    const r = await db.execute(sql`
      delete from chat_messages where id in (
        select id from (
          select id, row_number() over (partition by channel order by id desc) as rn
          from chat_messages where ckind = 'guild' and state in ('ok', 'hidden', 'shadow')) x
        where rn > ${CHAT.CHANNELS.guild.keepRows} limit ${CHAT.RETENTION_BATCH})`);
    return r.rowCount ?? 0;
  }, deadline);
  const guildDeleted = await batched(async () => {
    const r = await db.execute(sql`
      delete from chat_messages where id in (
        select id from chat_messages where ckind = 'guild' and state = 'deleted'
          and coalesce(deleted_at, created_at) < ${new Date(now - CHAT.CHANNELS.guild.deletedKeepMs)} limit ${CHAT.RETENTION_BATCH})`);
    return r.rowCount ?? 0;
  }, deadline);
  const c = await db.execute(sql`
    delete from chat_cursors k where k.channel like 'party:%'
      and not exists (select 1 from parties p where 'party:' || p.id::text = k.channel)`);
  let flushed = 0;
  for (const ch of await queuedChannels(db)) flushed += await flushFeed(db, ch, now);
  return { global, party, feed, guildTrimmed, guildDeleted, cursors: c.rowCount ?? 0, flushed };
}
