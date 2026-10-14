/**
 * Chat sanctions (docs/HEX_WORLD.md §11.5) in WP-13's one table user_sanctions (GS §8.4), checked in the
 * database on every send (channels.ts loadRestrictions / the context). What the chat issues by itself
 * (`source = auto`, an admin_audit row by `system` each):
 *  - a strike for a hard-list line in Global (filter.ts); CHAT.STRIKE.COUNT strikes within
 *    CHAT.STRIKE.WINDOW_MS → an auto Global mute; auto mutes for strikes within CHAT.STRIKE.ESCALATE_WINDOW_MS
 *    escalate CHAT.STRIKE.MUTES_MS (1 h → 24 h → 7 days). Strikes before the last such mute do not count
 *    again (a player who served a mute starts from zero, not one strike from the next);
 *  - the auto actions on reports (moderation.ts): `chat_hide` (CHAT.AUTO.HIDE_MS) and, with trusted
 *    reporters, a CHAT.AUTO.MUTE_MS Global mute;
 *  - `reports_ignored` for a reporter with CHAT.ABUSER.REJECTED rejected reports in CHAT.ABUSER.WINDOW_MS.
 * A Global-only sanction carries `chat_scope = 'g'`; null — every chat channel. The sanction lands on the
 * account the player plays now (a merged id resolves to its primary, as in WP-13's issueSanction).
 */
import { sql } from "drizzle-orm";
import { CHAT, SANCTION_SCOPE, type SanctionKind } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { SYSTEM_ACTOR, writeAudit, type AuditActor } from "../integrity/audit";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/**
 * Advisory lock class of an author's sends and strikes (the key is hashtext(user id)): two sends of one account
 * run one after the other, so the limits see each other, and two strikes at once count each other (the third
 * mutes). Taken before a channel's lock (send.ts), never after it.
 */
export const AUTHOR_LOCK_CLASS = 727_144;

/** Takes the author's lock (AUTHOR_LOCK_CLASS) inside `tx`. */
export async function lockAuthor(tx: Q, userId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${AUTHOR_LOCK_CLASS}, hashtext(${userId.toLowerCase()}))`);
}

/** Reason codes of the chat's own sanctions (user_sanctions.reason). */
export const AUTO_REASON = { strike: "hard_word", strikes: "strikes", reports: "reports", wave: "spam_wave", abuser: "rejected_reports" } as const;

export interface ChatSanctionInput {
  userId: string;
  kind: SanctionKind;
  reason: string;
  until: Date | null;
  chatScope?: "g" | "guild" | "party" | null;
}

/** Inserts a chat sanction inside `tx` (+ its admin_audit row); returns its id, or null for an unknown account. */
export async function insertChatSanction(tx: Q, actor: AuditActor, s: ChatSanctionInput, now: Date): Promise<number | null> {
  const u = await tx.execute<{ target: string }>(sql`select coalesce(merged_into, id)::text as target from users where id = ${s.userId}::uuid`);
  const target = u.rows[0]?.target;
  if (!target) return null;
  const r = await tx.execute<{ id: string }>(sql`
    insert into user_sanctions (user_id, kind, scope, reason, until, source, by, at, chat_scope)
    values (${target}::uuid, ${s.kind}, ${SANCTION_SCOPE[s.kind]}, ${s.reason}, ${s.until}, ${actor.id === null ? "auto" : "admin"},
      ${actor.id}, ${now}, ${s.chatScope ?? null})
    returning id::text as id`);
  const id = Number(r.rows[0]!.id);
  await writeAudit(tx as Db, actor, {
    action: actor.id === null ? "chat_auto_sanction" : "sanction_issue",
    target: `user:${target}`,
    newValue: { id, kind: s.kind, until: s.until?.toISOString() ?? null, chatScope: s.chatScope ?? null },
    note: s.reason,
  }, now);
  return id;
}

/** The auto mute for the n-th strike mute within the escalation window (0-based): 1 h → 24 h → 7 days, then 7 days. */
export function strikeMuteMs(priorStrikeMutes: number): number {
  const steps = CHAT.STRIKE.MUTES_MS;
  return steps[Math.min(Math.max(0, priorStrikeMutes), steps.length - 1)]!;
}

/**
 * A strike for `userId` (a hard-list line in Global). Returns the auto mute it set off, if any.
 * Inside the caller's transaction (the send: its line is refused, the strike stays).
 */
export async function addStrike(tx: Q, userId: string, now: Date): Promise<{ id: number; until: Date } | null> {
  const t = now.getTime();
  await lockAuthor(tx, userId);
  await insertChatSanction(tx, SYSTEM_ACTOR, { userId, kind: "strike", reason: AUTO_REASON.strike, until: new Date(t + CHAT.STRIKE.WINDOW_MS) }, now);
  const r = await tx.execute<{ strikes: number; mutes: number; live: boolean }>(sql`
    with last_mute as (
      select max(at) as at from user_sanctions
      where user_id = ${userId}::uuid and kind = 'chat_mute' and source = 'auto' and reason = ${AUTO_REASON.strikes})
    select
      (select count(*)::int from user_sanctions s, last_mute l
        where s.user_id = ${userId}::uuid and s.kind = 'strike' and s.revoked_at is null
          and s.at > ${new Date(t - CHAT.STRIKE.WINDOW_MS)} and (l.at is null or s.at > l.at)) as strikes,
      (select count(*)::int from user_sanctions
        where user_id = ${userId}::uuid and kind = 'chat_mute' and source = 'auto' and reason = ${AUTO_REASON.strikes}
          and at > ${new Date(t - CHAT.STRIKE.ESCALATE_WINDOW_MS)}) as mutes,
      exists (select 1 from user_sanctions where user_id = ${userId}::uuid and kind = 'chat_mute' and revoked_at is null
          and (until is null or until > ${now}) and (chat_scope is null or chat_scope = 'g')) as live`);
  const x = r.rows[0];
  if (!x || Number(x.strikes) < CHAT.STRIKE.COUNT || x.live) return null;
  const until = new Date(t + strikeMuteMs(Number(x.mutes)));
  const id = await insertChatSanction(tx, SYSTEM_ACTOR, { userId, kind: "chat_mute", reason: AUTO_REASON.strikes, until, chatScope: "g" }, now);
  return id === null ? null : { id, until };
}

/** Kinds the chat can issue by hand from /admin/moderation (season sanctions stay in /admin/integrity). */
export const ADMIN_CHAT_KINDS: readonly SanctionKind[] = ["warn", "chat_mute", "chat_shadow", "chat_ban", "chat_hide", "reports_ignored", "name_reset"];
