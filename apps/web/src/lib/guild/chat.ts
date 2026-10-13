/**
 * Guild chat (docs/GUILDS.md "Чат гильдии"): lobby only, lines ≤ GUILD.CHAT_MAX_CHARS with
 * profanity masked, the last GUILD.CHAT_KEEP per guild kept, polled by the Guild panel every few
 * seconds. Officers and the leader delete lines; any member reports one (a copy goes to
 * guild_chat_reports for the admins). Mute is the viewer's own (client side). Reading the newest
 * lines marks them read (guild_members.chat_seen_id: the Guilds button's dot).
 */
import { sql } from "drizzle-orm";
import { GUILD, type GuildRole } from "@extract/shared";
import type { Db } from "../inventory/db";
import { ms } from "../social/common";
import { membershipOf, trimChat, type GuildResult } from "./guild";
import { ChatLimiter, isOfficer } from "./rules";
import type { GuildChatDto, GuildChatLineDto } from "./types";

/** Process-wide chat throttle (GUILD.CHAT_GAP_MS, GUILD.CHAT_PER_MIN). */
export const chatLimiter = new ChatLimiter();

/** Lines sent on the first read (no `after`). */
export const CHAT_PAGE = 100;

type LineRow = { id: number | string; user_id: string | null; nickname: string; kind: "msg" | "system"; body: string; created_at: Date | string };

/** GET /api/guild/chat: lines after `after` (the newest CHAT_PAGE when 0); marks them read. */
export async function listChat(db: Db, me: string, after: number, now: number): Promise<GuildResult<{ chat: GuildChatDto }>> {
  const self = me.toLowerCase();
  const m = await membershipOf(db, self);
  if (!m) return { ok: false, code: "no_guild" };
  const r = await db.execute<LineRow>(sql`
    select * from (
      select id, user_id, nickname, kind, body, created_at from guild_chat
      where guild_id = ${m.guildId}::uuid and id > ${Math.max(0, Math.floor(after))}
      order by id desc limit ${CHAT_PAGE}) x
    order by id asc`);
  const messages: GuildChatLineDto[] = r.rows.map((x) => ({
    id: Number(x.id),
    nickname: x.nickname,
    kind: x.kind,
    body: x.body,
    at: ms(x.created_at) ?? 0,
    mine: x.user_id !== null && String(x.user_id).toLowerCase() === self,
  }));
  const last = messages[messages.length - 1]?.id;
  if (last !== undefined) {
    await db.execute(sql`update guild_members set chat_seen_id = greatest(chat_seen_id, ${last}) where user_id = ${self}::uuid`);
  }
  return { ok: true, chat: { serverTime: now, messages, canModerate: isOfficer(m.role) } };
}

/** POST /api/guild/chat: one line (already cleaned by cleanChatText; the route throttles). */
export async function postChat(db: Db, me: string, nickname: string, body: string, now: number): Promise<GuildResult<{ id: number }>> {
  const self = me.toLowerCase();
  const m = await membershipOf(db, self);
  if (!m) return { ok: false, code: "no_guild" };
  return db.transaction(async (tx) => {
    const r = await tx.execute<{ id: number | string }>(sql`
      insert into guild_chat (guild_id, user_id, nickname, kind, body, created_at)
      values (${m.guildId}::uuid, ${self}::uuid, ${nickname}, 'msg', ${body.slice(0, GUILD.CHAT_MAX_CHARS)}, ${new Date(now)})
      returning id`);
    const id = Number(r.rows[0]?.id ?? 0);
    await tx.execute(sql`update guild_members set chat_seen_id = greatest(chat_seen_id, ${id}) where user_id = ${self}::uuid`);
    await trimChat(tx, m.guildId);
    return { ok: true, id };
  });
}

/** Officers and the leader delete any line of their guild. */
export async function deleteChat(db: Db, me: string, messageId: number): Promise<GuildResult> {
  const m = await membershipOf(db, me.toLowerCase());
  if (!m) return { ok: false, code: "no_guild" };
  if (!isOfficer(m.role as GuildRole)) return { ok: false, code: "not_officer" };
  const r = await db.execute(sql`delete from guild_chat where id = ${messageId} and guild_id = ${m.guildId}::uuid returning id`);
  return r.rows.length ? { ok: true } : { ok: false, code: "no_message" };
}

/** Any member reports a line of their guild (once per line); a copy of it is kept for the admins. */
export async function reportChat(db: Db, me: string, messageId: number, now: number): Promise<GuildResult> {
  const self = me.toLowerCase();
  const m = await membershipOf(db, self);
  if (!m) return { ok: false, code: "no_guild" };
  const line = await db.execute<{ user_id: string | null; nickname: string; body: string; kind: string }>(sql`
    select user_id, nickname, body, kind from guild_chat where id = ${messageId} and guild_id = ${m.guildId}::uuid`);
  const x = line.rows[0];
  if (!x || x.kind !== "msg") return { ok: false, code: "no_message" };
  if (x.user_id && String(x.user_id).toLowerCase() === self) return { ok: false, code: "self" };
  const r = await db.execute(sql`
    insert into guild_chat_reports (message_id, guild_id, reporter_id, author_id, author_nickname, body, created_at)
    values (${messageId}, ${m.guildId}::uuid, ${self}::uuid, ${x.user_id}, ${x.nickname}, ${x.body}, ${new Date(now)})
    on conflict (message_id, reporter_id) do nothing
    returning id`);
  return r.rows.length ? { ok: true } : { ok: false, code: "already_reported" };
}
