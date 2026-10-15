/**
 * What other modules call when their data touches the chat (WP-14): the guild's system lines ("X joined"),
 * the account's channels changed (a guild or a party joined or left), a disbanded guild's channel, an account merge
 * (lib/account/merge.ts). No import of lib/guild or lib/social here (they import this module).
 */
import { sql } from "drizzle-orm";
import { CHAT, chatChannelKey } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { insertLine, notifyCtl } from "./send";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** A system line in a guild's channel ("Rook joined"), inside the caller's transaction. */
export async function postGuildSystem(tx: Q, guildId: string, body: string, now: number): Promise<void> {
  const text = body.trim().slice(0, CHAT.CHANNELS.guild.maxChars);
  if (!text) return;
  await insertLine(tx, { channel: chatChannelKey("guild", guildId), userId: null, nickname: "", tag: null, kind: "system", body: text }, now);
}

/**
 * `userId` joined or left a guild (lib/guild/members.ts openSpan / closeSpan), inside the caller's transaction: on commit
 * every web process drops the account's cached chat context (CHAT.CACHE.CHANNELS_MS) and answers its waiting poll at once
 * with the new channel list (poll.ts), so the Guild tab and the Guild panel's chat (WP-14 client) get the guild's channel
 * without the old ~25 s wait.
 */
export async function chatContextChanged(tx: Q, userId: string): Promise<void> {
  await notifyCtl(tx, { ctx: userId.toLowerCase() });
}

/**
 * Every member of party `partyId` (as it is now) gets chatContextChanged, inside the caller's transaction — lib/social/
 * party.ts calls it before a party goes (disbanded, or dissolved below its size), so the Party tab of every member's
 * dock goes at once, like the Guild tab (a single member joining or leaving calls chatContextChanged for that member).
 */
export async function partyChatChanged(tx: Q, partyId: string): Promise<void> {
  const r = await tx.execute<{ user_id: string }>(sql`select user_id::text as user_id from party_members where party_id = ${partyId}::uuid`);
  for (const x of r.rows) await chatContextChanged(tx, x.user_id);
}

/**
 * A disbanded guild's channel goes with it (reports keep their copies), and its cursors and settings — all but
 * its deleted lines: a line an officer (or its author) deleted stays readable to the admins
 * CHAT.CHANNELS.guild.deletedKeepMs after the deletion (HW §11.5), and retention.ts drops it then, as in a live guild.
 */
export async function dropGuildChat(tx: Q, guildId: string): Promise<void> {
  const ch = chatChannelKey("guild", guildId);
  await tx.execute(sql`delete from chat_messages where channel = ${ch} and state <> 'deleted'`);
  await tx.execute(sql`delete from chat_cursors where channel = ${ch}`);
  await tx.execute(sql`delete from chat_channel_settings where channel = ${ch}`);
}

/**
 * An account merge (secondary S into primary P, lib/account/merge.ts): S's lines, personal lines, mentions,
 * blocks (both ways, never of P itself), cursors (the further one wins) and reports become P's.
 */
export async function mergeChat(tx: Q, P: string, S: string): Promise<void> {
  await tx.execute(sql`update chat_messages set user_id = ${P}::uuid where user_id = ${S}::uuid`);
  await tx.execute(sql`update chat_messages set to_user = ${P}::uuid where to_user = ${S}::uuid`);
  await tx.execute(sql`
    update chat_messages set mentions = array_replace(mentions, ${S}::uuid, ${P}::uuid) where mentions @> array[${S}]::uuid[]`);
  await tx.execute(sql`
    insert into user_blocks (user_id, blocked_id, created_at)
    select ${P}::uuid, blocked_id, created_at from user_blocks where user_id = ${S}::uuid and blocked_id <> ${P}::uuid
    on conflict do nothing`);
  await tx.execute(sql`
    insert into user_blocks (user_id, blocked_id, created_at)
    select user_id, ${P}::uuid, created_at from user_blocks where blocked_id = ${S}::uuid and user_id <> ${P}::uuid
    on conflict do nothing`);
  await tx.execute(sql`delete from user_blocks where user_id = ${S}::uuid or blocked_id = ${S}::uuid`);
  await tx.execute(sql`
    insert into chat_cursors (user_id, channel, last_read_id, updated_at)
    select ${P}::uuid, channel, last_read_id, updated_at from chat_cursors where user_id = ${S}::uuid
    on conflict (user_id, channel) do update set last_read_id = greatest(chat_cursors.last_read_id, excluded.last_read_id)`);
  await tx.execute(sql`delete from chat_cursors where user_id = ${S}::uuid`);
  await tx.execute(sql`
    delete from chat_reports r where r.reporter_id = ${S}::uuid
      and exists (select 1 from chat_reports x where x.message_id = r.message_id and x.reporter_id = ${P}::uuid)`);
  await tx.execute(sql`update chat_reports set reporter_id = ${P}::uuid where reporter_id = ${S}::uuid`);
  await tx.execute(sql`update chat_reports set author_id = ${P}::uuid where author_id = ${S}::uuid`);
}
