/**
 * Appeals of chat sanctions (docs/HEX_WORLD.md §11.5): the dock's plaque «Muted until 18:40 · Appeal» opens a
 * `<textarea>` + Send (no `<form>`), ≤ CHAT.APPEAL_MAX_CHARS. One appeal per sanction, by its owner, within
 * SEASON_RULES.APPEAL_MS — WP-13's sanction_appeals (lib/integrity/sanctions.ts fileAppeal / decideAppeal);
 * this module keeps it to chat sanctions and sends the decision (`upheld` / `granted`, «lifted») as a system
 * line only its author sees (`to_user`) in the Global of their server.
 */
import { sql } from "drizzle-orm";
import { CHAT, SANCTION_SCOPE, chatChannelKey, type SanctionKind } from "@extract/shared";
import type { Db } from "../inventory/db";
import type { AdminUser } from "../admin/types";
import { decideAppeal, fileAppeal, type AppealError, type AppealResult, type DecideResult } from "../integrity/sanctions";
import { chatWorld } from "./channels";
import { restoreAutoHidden } from "./moderation";
import { AUTO_REASON } from "./sanctions";
import { insertLine, notifyCtl } from "./send";

/**
 * WP-13's `not_found` is `no_sanction` here: the chat's error texts keep `not_found` for a nickname (blocks,
 * invites), and «No raider with that nickname.» would be the wrong answer to an appeal.
 */
export type ChatAppealResult =
  | Extract<AppealResult, { ok: true }>
  | { ok: false; error: Exclude<AppealError, "not_found"> | "no_sanction" | "not_chat" };

/**
 * The owner appeals a chat sanction (POST /api/chat/appeal). Whose it is comes first: what kind another player's
 * sanction is (chat or season) is none of the caller's business.
 */
export async function appealChat(db: Db, userId: string, sanctionId: number, text: unknown, now: number): Promise<ChatAppealResult> {
  if (!Number.isSafeInteger(sanctionId) || sanctionId <= 0) return { ok: false, error: "no_sanction" };
  const k = await db.execute<{ kind: SanctionKind; user_id: string }>(sql`select kind, user_id::text as user_id from user_sanctions where id = ${sanctionId}`);
  const kind = k.rows[0]?.kind;
  if (!kind) return { ok: false, error: "no_sanction" };
  if (k.rows[0]!.user_id.toLowerCase() !== userId.toLowerCase()) return { ok: false, error: "not_yours" };
  if (SANCTION_SCOPE[kind] !== "chat") return { ok: false, error: "not_chat" };
  const r = await fileAppeal(db, userId, sanctionId, typeof text === "string" ? text : "", new Date(now));
  return r.ok || r.error !== "not_found" ? (r as ChatAppealResult) : { ok: false, error: "no_sanction" };
}

/**
 * The admin decides a chat appeal (/admin/moderation): WP-13's decideAppeal (granted lifts the sanction), then
 * the decision as a personal system line in the author's Global; their caches drop at once. Only appeals of chat
 * sanctions (`not_found` for another's: a season sanction's appeal is decided in /admin/integrity, with its flag).
 * A granted auto hide after reports (CHAT.AUTO) also brings back the lines it hid (moderation.ts restoreAutoHidden).
 */
export async function decideChatAppeal(
  db: Db,
  admin: AdminUser,
  appealId: number,
  status: "upheld" | "granted",
  note: string | null,
  now: number = Date.now(),
): Promise<DecideResult> {
  const s = await db.execute<{ kind: SanctionKind; source: string; reason: string; at: Date | string; until: Date | string | null }>(sql`
    select s.kind, s.source, s.reason, s.at, s.until from sanction_appeals a join user_sanctions s on s.id = a.sanction_id where a.id = ${appealId}`);
  const sanction = s.rows[0];
  if (!sanction || SANCTION_SCOPE[sanction.kind] !== "chat") return { ok: false, error: "not_found" };
  const r = await decideAppeal(db, admin, appealId, status, note, new Date(now));
  if (!r.ok) return r;
  const a = await db.execute<{ user_id: string }>(sql`select user_id::text as user_id from sanction_appeals where id = ${appealId}`);
  const userId = a.rows[0]?.user_id?.toLowerCase();
  if (userId) {
    await db.transaction(async (tx) => {
      if (status === "granted" && sanction.kind === "chat_hide" && sanction.source === "auto" && sanction.reason === AUTO_REASON.reports) {
        await restoreAutoHidden(tx, userId, new Date(sanction.at).getTime(), sanction.until ? new Date(sanction.until).getTime() : null, now);
      }
      await insertLine(
        tx,
        { channel: chatChannelKey("global", chatWorld()), userId: null, nickname: "", tag: null, kind: "system", body: CHAT.APPEAL_DECIDED[status], toUser: userId },
        now,
      );
      await notifyCtl(tx, { ctx: userId });
    });
  }
  return r;
}

export interface ChatAppealDto {
  id: number;
  sanctionId: number;
  userId: string;
  nickname: string;
  kind: SanctionKind;
  reason: string;
  until: number | null;
  text: string;
  at: number;
  status: "open" | "upheld" | "granted";
}

/** Appeals of chat sanctions for the admin (open first). */
export async function chatAppeals(db: Pick<Db, "execute">, opts: { status?: "open" | "all"; limit?: number } = {}): Promise<ChatAppealDto[]> {
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
  const where = opts.status === "all" ? sql`true` : sql`a.status = 'open'`;
  const r = await db.execute<{
    id: string; sanction_id: string; user_id: string; nickname: string | null; kind: SanctionKind; reason: string; until: Date | string | null;
    text: string; at: Date | string; status: ChatAppealDto["status"];
  }>(sql`
    select a.id::text as id, a.sanction_id::text as sanction_id, a.user_id::text as user_id, u.nickname, s.kind, s.reason, s.until,
      a.text, a.at, a.status
    from sanction_appeals a join user_sanctions s on s.id = a.sanction_id left join users u on u.id = a.user_id
    where s.scope = 'chat' and ${where}
    order by (a.status = 'open') desc, a.at asc limit ${limit}`);
  return r.rows.map((x) => ({
    id: Number(x.id),
    sanctionId: Number(x.sanction_id),
    userId: x.user_id,
    nickname: x.nickname ?? "",
    kind: x.kind,
    reason: x.reason,
    until: x.until ? new Date(x.until).getTime() : null,
    text: x.text,
    at: new Date(x.at).getTime(),
    status: x.status,
  }));
}
