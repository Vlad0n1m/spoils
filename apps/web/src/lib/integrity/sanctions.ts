import { sql } from "drizzle-orm";
import {
  SANCTION_KINDS,
  SANCTION_SCOPE,
  SEASON_RULES,
  SEASON_SANCTIONS,
  SESSION_BLOCKING_SANCTIONS,
  appealMaxChars,
  type AppealStatus,
  type SanctionKind,
  type SanctionScope,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { writeAudit, type AuditActor } from "./audit";
import { historyState, membershipSpans } from "./membership";
import { noteBan, noteUnban } from "./session-gate";

/**
 * Sanctions and appeals (GS §8.4; one table for the chat and the season, WP-14's chat reads it too).
 *  - Season sanctions (`no_points`, `no_prize`, `ban`) only after the replay was watched and with a flag
 *    (the admin confirms both; the flag id is stored). A bot: `no_points` + `no_prize`, `ban` on a repeat.
 *    The flag must be the account's own (flagConcerns): it names the account (or one merged into it), or
 *    it is a guild flag of a guild the account is or was in — a number typo cannot sanction a stranger.
 *  - A live `ban` closes the account's sessions in caller() within INTEGRITY.SESSION_CACHE_MS (in this
 *    process at once after the commit — the cache is never told of a write that may still roll back).
 *  - Season sanctions count in their own season only (seasonSanctionKinds, Z-5); account and chat
 *    sanctions everywhere.
 *  - A merged account's id is its primary's (merged_into): the sanction goes where the player plays now.
 *  - Every issue / revoke / appeal decision is an admin_audit row. Only INTEGRITY_WRITERS reach the
 *    writes (the routes check); an automatic sanction (`source = auto`, WP-14's chat) passes no admin.
 *  - One appeal per sanction, within SEASON_RULES.APPEAL_MS of it, by its owner; granted = revoked.
 */

export interface SanctionDto {
  id: number;
  userId: string;
  kind: SanctionKind;
  scope: SanctionScope;
  seasonId: string | null;
  reason: string;
  until: string | null;
  source: "auto" | "admin";
  flagId: number | null;
  at: string;
  revokedAt: string | null;
  revokeNote: string | null;
  appeal: AppealDto | null;
  /** In force now: not revoked and not expired. */
  live: boolean;
}

export interface AppealDto {
  id: number;
  sanctionId: number;
  userId: string;
  text: string;
  status: AppealStatus;
  at: string;
  decidedAt: string | null;
  decision: string | null;
}

type SanctionRow = {
  id: string;
  user_id: string;
  kind: SanctionKind;
  scope: SanctionScope;
  season_id: string | null;
  reason: string;
  until: Date | string | null;
  source: "auto" | "admin";
  flag_id: string | null;
  at: Date | string;
  revoked_at: Date | string | null;
  revoke_note: string | null;
  appeal_id: string | null;
  a_text: string | null;
  a_status: AppealStatus | null;
  a_at: Date | string | null;
  a_decided_at: Date | string | null;
  a_decision: string | null;
};

const iso = (d: Date | string) => new Date(d).toISOString();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toDto(r: SanctionRow, now: number): SanctionDto {
  const until = r.until ? new Date(r.until).getTime() : null;
  return {
    id: Number(r.id),
    userId: r.user_id,
    kind: r.kind,
    scope: r.scope,
    seasonId: r.season_id,
    reason: r.reason,
    until: r.until ? iso(r.until) : null,
    source: r.source,
    flagId: r.flag_id === null ? null : Number(r.flag_id),
    at: iso(r.at),
    revokedAt: r.revoked_at ? iso(r.revoked_at) : null,
    revokeNote: r.revoke_note,
    appeal:
      r.appeal_id && r.a_status
        ? {
            id: Number(r.appeal_id),
            sanctionId: Number(r.id),
            userId: r.user_id,
            text: r.a_text ?? "",
            status: r.a_status,
            at: iso(r.a_at!),
            decidedAt: r.a_decided_at ? iso(r.a_decided_at) : null,
            decision: r.a_decision,
          }
        : null,
    live: r.revoked_at === null && (until === null || until > now),
  };
}

const SELECT = sql`
  select s.id::text as id, s.user_id::text as user_id, s.kind, s.scope, s.season_id, s.reason, s.until, s.source,
    s.flag_id::text as flag_id, s.at, s.revoked_at, s.revoke_note, a.id::text as appeal_id, a.text as a_text,
    a.status as a_status, a.at as a_at, a.decided_at as a_decided_at, a.decision as a_decision
  from user_sanctions s left join sanction_appeals a on a.sanction_id = s.id`;

/**
 * Sanctions the player is never told of (the player's own list and appeals skip them): a shadow mute
 * works only while its author does not know, and so do ignored reports (WP-14's chat).
 */
export const PLAYER_HIDDEN_SANCTIONS: readonly SanctionKind[] = ["chat_shadow", "reports_ignored"];

/** The account's sanctions, newest first (live ones only with `live`; `forPlayer` leaves out PLAYER_HIDDEN_SANCTIONS). */
export async function sanctionsOf(db: Db | Tx, userId: string, opts: { live?: boolean; now?: Date; forPlayer?: boolean } = {}): Promise<SanctionDto[]> {
  if (!UUID_RE.test(userId)) return [];
  const now = opts.now ?? new Date();
  const live = opts.live ? sql`and s.revoked_at is null and (s.until is null or s.until > ${now})` : sql``;
  const hidden = opts.forPlayer ? sql`and s.kind not in (${sql.join(PLAYER_HIDDEN_SANCTIONS.map((k) => sql`${k}`), sql`, `)})` : sql``;
  const r = await db.execute<SanctionRow>(sql`${SELECT} where s.user_id = ${userId}::uuid ${live} ${hidden} order by s.at desc, s.id desc limit 200`);
  return r.rows.map((x) => toDto(x, now.getTime()));
}

/** Sanctions for the admin list: live (default), all, or with an open appeal. */
export async function listSanctions(db: Db | Tx, opts: { filter?: "live" | "all" | "appeals"; limit?: number; now?: Date } = {}): Promise<SanctionDto[]> {
  const now = opts.now ?? new Date();
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
  const where =
    opts.filter === "all"
      ? sql`true`
      : opts.filter === "appeals"
        ? sql`a.status = 'open'`
        : sql`s.revoked_at is null and (s.until is null or s.until > ${now})`;
  const r = await db.execute<SanctionRow>(sql`${SELECT} where ${where} order by s.at desc, s.id desc limit ${limit}`);
  return r.rows.map((x) => toDto(x, now.getTime()));
}

/**
 * Kinds of the account's sanctions in force now, whatever their season (chat, caller, the admin). Not
 * for a season's points or prizes: a season sanction issued in one season says nothing about the next —
 * that is seasonSanctionKinds.
 */
export async function liveSanctionKinds(db: Db | Tx, userId: string, now: Date = new Date()): Promise<SanctionKind[]> {
  if (!UUID_RE.test(userId)) return [];
  const r = await db.execute<{ kind: SanctionKind }>(sql`
    select distinct kind from user_sanctions
    where user_id = ${userId}::uuid and revoked_at is null and (until is null or until > ${now})`);
  return r.rows.map((x) => x.kind).sort();
}

/**
 * The live sanctions that count in season `seasonId` (Z-5 — WP-11's points, WP-16's prize review), by
 * account: a season sanction (`no_points`, `no_prize`; SANCTION_SCOPE `season`) counts only in the season
 * it was issued for (`season_id`; null — issued for every season); account and chat sanctions (`ban`,
 * `warn`, mutes…) count as they are. Accounts without one are left out of the map.
 */
export async function seasonSanctionKinds(
  db: Pick<Db, "execute">,
  seasonId: string,
  userIds: readonly string[],
  now: Date = new Date(),
): Promise<Map<string, SanctionKind[]>> {
  const ids = [...new Set(userIds.map((u) => u.toLowerCase()).filter((u) => UUID_RE.test(u)))];
  const out = new Map<string, SanctionKind[]>();
  if (ids.length === 0) return out;
  const r = await db.execute<{ user_id: string; kinds: SanctionKind[] }>(sql`
    select user_id::text as user_id, array_agg(distinct kind order by kind) as kinds from user_sanctions
    where user_id = any(${`{${ids.join(",")}}`}::uuid[]) and revoked_at is null and (until is null or until > ${now})
      and (scope <> 'season' or season_id is null or season_id = ${seasonId})
    group by user_id`);
  for (const x of r.rows) out.set(x.user_id.toLowerCase(), [...x.kinds].sort());
  return out;
}

export interface IssueInput {
  userId: string;
  kind: SanctionKind;
  reason: string;
  until?: Date | null;
  seasonId?: string | null;
  flagId?: number | null;
  /** The admin watched the replay (required with a season sanction). */
  replayWatched?: boolean;
  source?: "auto" | "admin";
}

export type IssueError =
  | "bad_kind" | "bad_reason" | "bad_until" | "unknown_user" | "needs_flag" | "needs_replay" | "unknown_flag" | "flag_not_theirs";
export type IssueResult = { ok: true; sanction: SanctionDto } | { ok: false; error: IssueError };

const REASON_MAX = 500;

/**
 * Does flag `flagId` concern account `userId` (GS §8.4: a season sanction rests on the account's own
 * flag)? Yes when its accounts include this one or an account merged into it (§5.7: sanctions and flags
 * follow the primary), or when it is a guild's flag and the account is or was a member of that guild
 * (current members; with WP-12's history also past ones). null — no such flag.
 */
export async function flagConcerns(q: Pick<Db, "execute">, flagId: number, userId: string): Promise<boolean | null> {
  const f = await q.execute<{ guild_id: string | null; mine: boolean }>(sql`
    select guild_id::text as guild_id,
      (${userId}::uuid = any(user_ids)
        or exists (select 1 from users m where m.merged_into = ${userId}::uuid and m.id = any(f.user_ids))) as mine
    from integrity_flags f where id = ${flagId}`);
  const row = f.rows[0];
  if (!row) return null;
  if (row.mine) return true;
  if (!row.guild_id) return false;
  const spans = await membershipSpans(q, new Date(0), await historyState(q), [row.guild_id], [userId]);
  return spans.length > 0;
}

export async function issueSanction(db: Db, actor: AuditActor, input: IssueInput, now: Date = new Date()): Promise<IssueResult> {
  if (!SANCTION_KINDS.includes(input.kind)) return { ok: false, error: "bad_kind" };
  const reason = input.reason.trim();
  if (!reason || reason.length > REASON_MAX) return { ok: false, error: "bad_reason" };
  if (input.until && !(input.until.getTime() > now.getTime())) return { ok: false, error: "bad_until" };
  if (!UUID_RE.test(input.userId)) return { ok: false, error: "unknown_user" };
  const seasonal = SEASON_SANCTIONS.includes(input.kind);
  const source = input.source ?? "admin";
  if (seasonal && source === "admin") {
    if (!input.flagId) return { ok: false, error: "needs_flag" };
    if (!input.replayWatched) return { ok: false, error: "needs_replay" };
  }
  const r = await db.transaction(async (tx) => {
    // A merged account's id (a flag raised before the merge still names it) means its primary: the player
    // plays there now, and a sanction left on the dead id would sanction nobody (§5.7: sanctions follow the player).
    const u = await tx.execute<{ target: string }>(sql`select coalesce(merged_into, id)::text as target from users where id = ${input.userId}::uuid`);
    const target = u.rows[0]?.target;
    if (!target) return { ok: false as const, error: "unknown_user" as const };
    if (input.flagId) {
      const mine = await flagConcerns(tx, input.flagId, target);
      if (mine === null) return { ok: false as const, error: "unknown_flag" as const };
      if (!mine) return { ok: false as const, error: "flag_not_theirs" as const };
    }
    const ins = await tx.execute<{ id: string }>(sql`
      insert into user_sanctions (user_id, kind, scope, season_id, reason, until, source, by, flag_id, at)
      values (${target}::uuid, ${input.kind}, ${SANCTION_SCOPE[input.kind]}, ${input.seasonId ?? null}, ${reason},
        ${input.until ?? null}, ${source}, ${actor.id}, ${input.flagId ?? null}, ${now})
      returning id::text as id`);
    const id = Number(ins.rows[0]!.id);
    await writeAudit(tx, actor, {
      action: "sanction_issue",
      target: `user:${target}`,
      newValue: {
        id, kind: input.kind, until: input.until?.toISOString() ?? null, seasonId: input.seasonId ?? null, flagId: input.flagId ?? null,
        ...(target.toLowerCase() !== input.userId.toLowerCase() ? { mergedFrom: input.userId } : {}),
      },
      note: reason,
    }, now);
    const row = await tx.execute<SanctionRow>(sql`${SELECT} where s.id = ${id}`);
    return { ok: true as const, sanction: toDto(row.rows[0]!, now.getTime()) };
  });
  // The in-process ban cache learns of it only once the row is committed (a rolled-back issue bans nobody).
  if (r.ok && SESSION_BLOCKING_SANCTIONS.includes(input.kind)) noteBan(r.sanction.userId, input.until?.getTime() ?? null);
  return r;
}

export type RevokeResult = { ok: true; sanction: SanctionDto } | { ok: false; error: "not_found" | "already_revoked" };

export async function revokeSanction(db: Db, actor: AuditActor, id: number, note: string | null, now: Date = new Date()): Promise<RevokeResult> {
  const r = await db.transaction((tx) => revokeTx(tx, actor, id, note, now));
  if (r.unbanned) noteUnban(r.unbanned);
  return r.result;
}

/**
 * Revokes inside the caller's transaction. `unbanned` — the account whose last live ban this was: the
 * caller tells the in-process ban cache (noteUnban) after the commit, never before (a rolled-back revoke
 * must not unban anyone early).
 */
async function revokeTx(tx: Tx, actor: AuditActor, id: number, note: string | null, now: Date): Promise<{ result: RevokeResult; unbanned: string | null }> {
  const r = await tx.execute<{ user_id: string; kind: SanctionKind; revoked_at: Date | null }>(sql`
    select user_id::text as user_id, kind, revoked_at from user_sanctions where id = ${id} for update`);
  const s = r.rows[0];
  if (!s) return { result: { ok: false, error: "not_found" }, unbanned: null };
  if (s.revoked_at) return { result: { ok: false, error: "already_revoked" }, unbanned: null };
  await tx.execute(sql`
    update user_sanctions set revoked_at = ${now}, revoked_by = ${actor.id}, revoke_note = ${note} where id = ${id}`);
  await writeAudit(tx, actor, { action: "sanction_revoke", target: `user:${s.user_id}`, oldValue: { id, kind: s.kind }, note }, now);
  let unbanned: string | null = null;
  if (SESSION_BLOCKING_SANCTIONS.includes(s.kind)) {
    const still = await tx.execute(sql`
      select 1 from user_sanctions where user_id = ${s.user_id}::uuid and id <> ${id} and kind = ${s.kind}
        and revoked_at is null and (until is null or until > ${now}) limit 1`);
    if (still.rows.length === 0) unbanned = s.user_id;
  }
  const out = await tx.execute<SanctionRow>(sql`${SELECT} where s.id = ${id}`);
  return { result: { ok: true, sanction: toDto(out.rows[0]!, now.getTime()) }, unbanned };
}

export type AppealError = "not_found" | "not_yours" | "revoked" | "already_appealed" | "too_late" | "bad_text";
export type AppealResult = { ok: true; appeal: AppealDto } | { ok: false; error: AppealError };

/** The owner appeals a sanction (Appeal in the notice): once, within SEASON_RULES.APPEAL_MS of it. */
export async function fileAppeal(db: Db, userId: string, sanctionId: number, text: string, now: Date = new Date()): Promise<AppealResult> {
  const body = text.trim();
  return db.transaction(async (tx) => {
    const r = await tx.execute<{ user_id: string; kind: SanctionKind; at: Date; revoked_at: Date | null }>(sql`
      select user_id::text as user_id, kind, at, revoked_at from user_sanctions where id = ${sanctionId} for update`);
    const s = r.rows[0];
    if (!s) return { ok: false as const, error: "not_found" as const };
    if (s.user_id.toLowerCase() !== userId.toLowerCase()) return { ok: false as const, error: "not_yours" as const };
    if (PLAYER_HIDDEN_SANCTIONS.includes(s.kind)) return { ok: false as const, error: "not_found" as const };
    if (s.revoked_at) return { ok: false as const, error: "revoked" as const };
    if (!body || body.length > appealMaxChars(s.kind)) return { ok: false as const, error: "bad_text" as const };
    if (now.getTime() - new Date(s.at).getTime() > SEASON_RULES.APPEAL_MS) return { ok: false as const, error: "too_late" as const };
    const ins = await tx.execute<{ id: string; at: Date }>(sql`
      insert into sanction_appeals (sanction_id, user_id, text, status, at)
      values (${sanctionId}, ${userId}::uuid, ${body}, 'open', ${now})
      on conflict (sanction_id) do nothing
      returning id::text as id, at`);
    if (ins.rows.length === 0) return { ok: false as const, error: "already_appealed" as const };
    const id = Number(ins.rows[0]!.id);
    await tx.execute(sql`update user_sanctions set appeal_id = ${id} where id = ${sanctionId}`);
    return {
      ok: true as const,
      appeal: { id, sanctionId, userId, text: body, status: "open" as const, at: now.toISOString(), decidedAt: null, decision: null },
    };
  });
}

export type DecideResult = { ok: true } | { ok: false; error: "not_found" | "decided" | "bad_status" };

/** An admin decides an appeal: `granted` revokes the sanction, `upheld` keeps it. */
export async function decideAppeal(
  db: Db,
  actor: AuditActor,
  appealId: number,
  status: Exclude<AppealStatus, "open">,
  note: string | null,
  now: Date = new Date(),
): Promise<DecideResult> {
  if (status !== "upheld" && status !== "granted") return { ok: false, error: "bad_status" };
  let unbanned: string | null = null;
  const r = await db.transaction(async (tx) => {
    const r = await tx.execute<{ sanction_id: string; status: AppealStatus }>(sql`
      select sanction_id::text as sanction_id, status from sanction_appeals where id = ${appealId} for update`);
    const a = r.rows[0];
    if (!a) return { ok: false as const, error: "not_found" as const };
    if (a.status !== "open") return { ok: false as const, error: "decided" as const };
    await tx.execute(sql`
      update sanction_appeals set status = ${status}, decided_at = ${now}, decided_by = ${actor.id}, decision = ${note} where id = ${appealId}`);
    await writeAudit(tx, actor, { action: "appeal_decide", target: `appeal:${appealId}`, oldValue: { status: "open" }, newValue: { status }, note }, now);
    if (status === "granted") unbanned = (await revokeTx(tx, actor, Number(a.sanction_id), note ?? "appeal granted", now)).unbanned;
    return { ok: true as const };
  });
  if (r.ok && unbanned) noteUnban(unbanned);
  return r;
}
