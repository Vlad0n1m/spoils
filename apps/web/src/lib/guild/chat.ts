/**
 * Guild chat — a wrapper over the chat of WP-14 (docs/HEX_WORLD.md §11.6): the guild's lines live in
 * chat_messages under `guild:<id>` (migration 040 moved guild_chat there, ids kept), with the chat's filter,
 * limits in the database, sanctions, blocks, reports and officer deletes (lib/chat). The old shell keeps
 * calling /api/guild/chat (`?after=<id>` polling) and /api/guild/chat-delete|chat-report until shell build
 * #1 replaces its guild chat with the dock; these functions keep that contract (GuildChatDto). Reading the
 * newest lines moves the guild cursor (the Guilds button's dot).
 */
import { sql } from "drizzle-orm";
import { chatChannelKey } from "@extract/shared";
import type { Db } from "../inventory/db";
import { loadChatContext, loadSettings, markRead } from "../chat/channels";
import { LINE_SELECT, lineDto, lineFromRow, type LineRow } from "../chat/lines";
import { fileReport, officerDelete } from "../chat/moderation";
import { sendLine, type SendResult } from "../chat/send";
import { isOfficer } from "./rules";
import type { GuildResult } from "./guild";
import type { GuildChatDto, GuildChatLineDto } from "./types";

/** Lines sent on the first read (no `after`). */
export const CHAT_PAGE = 100;

/** GET /api/guild/chat: lines after `after` (the newest CHAT_PAGE when 0), as the old guild panel reads them; marks them read. */
export async function listChat(db: Db, me: string, after: number, now: number): Promise<GuildResult<{ chat: GuildChatDto }>> {
  const ctx = await loadChatContext(db, { userId: me, nickname: "", guest: false }, now);
  if (!ctx.guildId || !ctx.channels.guild) return { ok: false, code: "no_guild" };
  const r = await db.execute<LineRow>(sql`
    select * from (${LINE_SELECT} where m.channel = ${ctx.channels.guild} and m.id > ${Math.max(0, Math.floor(after))}
      and m.state <> 'queued' order by m.id desc limit ${CHAT_PAGE}) x
    order by x.id asc`);
  const viewer = { userId: ctx.userId, admin: ctx.admin, blocked: ctx.blocked };
  const messages: GuildChatLineDto[] = [];
  let last = 0;
  for (const row of r.rows) {
    const l = lineFromRow(row);
    last = Math.max(last, l.id);
    const d = lineDto(l, viewer);
    // The old panel cannot show a deletion: a deleted line is left out (it drops lines it deleted itself).
    if (!d || d.state === "deleted") continue;
    messages.push({ id: d.id, nickname: d.nick, kind: d.kind === "msg" ? "msg" : "system", body: d.text, at: d.at, mine: Boolean(d.mine) });
  }
  if (last > 0) await markRead(db, ctx.userId, ctx.channels.guild, last, now);
  return { ok: true, chat: { serverTime: now, messages, canModerate: isOfficer(ctx.guildRole ?? "member") } };
}

/** POST /api/guild/chat: one line through the chat's send (filter, limits, sanctions). */
export async function postChat(db: Db, me: string, nickname: string, text: unknown, now: number): Promise<SendResult | { ok: false; error: "no_guild"; status: 404 }> {
  const ctx = await loadChatContext(db, { userId: me, nickname, guest: false }, now);
  if (!ctx.guildId) return { ok: false, error: "no_guild", status: 404 };
  const channel = chatChannelKey("guild", ctx.guildId);
  const r = await sendLine(db, ctx, channel, text, await loadSettings(db, channel), now);
  if (r.ok) await markRead(db, ctx.userId, channel, r.line.id, now);
  return r;
}

/** Officers and the leader delete any line of their guild (now `deleted`: kept for the admins, members see who removed it). */
export async function deleteChat(db: Db, me: string, messageId: number, now: number = Date.now()): Promise<GuildResult> {
  const ctx = await loadChatContext(db, { userId: me, nickname: "", guest: false }, now);
  if (!ctx.guildId) return { ok: false, code: "no_guild" };
  if (!isOfficer(ctx.guildRole ?? "member")) return { ok: false, code: "not_officer" };
  const r = await officerDelete(db, ctx, messageId, now);
  return r.ok ? { ok: true } : { ok: false, code: r.error === "not_officer" ? "not_officer" : "no_message" };
}

/** Any member reports a line of their guild (a chat report, reason «Other», with its context). */
export async function reportChat(db: Db, me: string, messageId: number, now: number): Promise<GuildResult> {
  const ctx = await loadChatContext(db, { userId: me, nickname: "", guest: false }, now);
  if (!ctx.guildId || !ctx.channels.guild) return { ok: false, code: "no_guild" };
  const line = await db.execute<{ channel: string }>(sql`select channel from chat_messages where id = ${messageId}`);
  if (line.rows[0]?.channel !== ctx.channels.guild) return { ok: false, code: "no_message" };
  const r = await fileReport(db, ctx, messageId, "other", now);
  if (r.ok) return { ok: true };
  if (r.error === "self") return { ok: false, code: "self" };
  if (r.error === "already_reported") return { ok: false, code: "already_reported" };
  if (r.error === "report_limit") return { ok: false, code: "rate_limited" };
  return { ok: false, code: "no_message" };
}
