import { sql } from "drizzle-orm";
import type { Db, Tx } from "../inventory/db";
import type { AdminUser } from "../admin/types";
import { seasonNow, seasonOpen, type SeasonInfo } from "../season/config";

/**
 * Integrity writes and their journal (GS §8.6). The admin panel is read-only for every admin (Vlad 13.10)
 * except the accounts listed in INTEGRITY_WRITERS (comma-separated user ids): only they may resolve
 * flags, issue or revoke sanctions, decide appeals, pin replays or reset sessions. Every such write is
 * one admin_audit row in the same transaction (who, what, old → new, the flag it refers to). Reads that
 * GS §5.8 asks to journal (a guild dossier or a replay opened while a season runs) are rows too.
 */

/** The user ids allowed to write in /admin/integrity (lower-case uuids). */
export function integrityWriters(env: Readonly<Record<string, string | undefined>> = process.env): Set<string> {
  const raw = env.INTEGRITY_WRITERS?.trim() ?? "";
  return new Set(
    raw
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)),
  );
}

export function isIntegrityWriter(admin: Pick<AdminUser, "id">, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return integrityWriters(env).has(admin.id.toLowerCase());
}

/** Who wrote: an admin, or the system (cron, emergency purge). */
export type AuditActor = AdminUser | { id: null; nickname: "system" };
export const SYSTEM_ACTOR: AuditActor = { id: null, nickname: "system" };

/** One admin_audit row (inside the caller's transaction when it has one). */
export async function writeAudit(
  q: Db | Tx,
  actor: AuditActor,
  row: { action: string; target: string; oldValue?: unknown; newValue?: unknown; note?: string | null },
  now: Date = new Date(),
): Promise<void> {
  await q.execute(sql`
    insert into admin_audit (admin_id, admin_nickname, action, target, old_value, new_value, note, at)
    values (${actor.id}, ${actor.nickname}, ${row.action}, ${row.target},
      ${row.oldValue === undefined ? null : JSON.stringify(row.oldValue)}::jsonb,
      ${row.newValue === undefined ? null : JSON.stringify(row.newValue)}::jsonb,
      ${row.note ?? null}, ${now})`);
}

/** One `replay_read` / `dossier_read` row per admin and target within this window (a viewing session). */
export const READ_AUDIT_WINDOW_MS = 30 * 60_000;

/**
 * GS §5.8: a read of a replay or a guild dossier while a season runs is an admin_audit row
 * (`replay_read` / `dossier_read`). Every path that serves one calls this — for a replay the viewer page
 * itself, its index and its chunks — and the row is written once per admin and target in
 * READ_AUDIT_WINDOW_MS, so a live replay's polling or a chunk-by-chunk load journals one viewing, not
 * hundreds. Outside a season (none set, or ended) nothing is written. Returns whether a row was written. The season
 * defaults to the `seasons` table's (seasonNow), never the process's env fallback.
 */
export async function auditSeasonRead(q: Db | Tx, admin: AdminUser, target: string, seasonIn?: SeasonInfo, now: Date = new Date()): Promise<boolean> {
  const season = seasonIn ?? (await seasonNow(q, now.getTime()));
  if (!seasonOpen(season, now.getTime())) return false;
  const action = target.startsWith("replay:") ? "replay_read" : "dossier_read";
  const r = await q.execute(sql`
    insert into admin_audit (admin_id, admin_nickname, action, target, old_value, new_value, note, at)
    select ${admin.id}::uuid, ${admin.nickname}::text, ${action}::text, ${target}::text, null::jsonb, null::jsonb, ${season.pointsId}::text, ${now}::timestamptz
    where not exists (
      select 1 from admin_audit where at > ${new Date(now.getTime() - READ_AUDIT_WINDOW_MS)} and at <= ${now}
        and admin_id = ${admin.id} and action = ${action} and target = ${target})`);
  return (r.rowCount ?? 0) > 0;
}
