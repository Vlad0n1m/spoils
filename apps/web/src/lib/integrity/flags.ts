import { sql } from "drizzle-orm";
import { DETECTORS, type DetectorName, type FlagSide, type FlagStatus, type FlagSubject } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { writeAudit, type AuditActor } from "./audit";

/**
 * Integrity flags (GS §8.3): what a detector found, for a human to look at. No automatic bans.
 *
 * Idempotent: one row per (rule, subject_id, window_key). A detector that runs again over the same
 * window (the nightly cron, a re-run) finds the row and only merges its evidence (under its own
 * detector name) and accounts into it; the status an admin set stays — unless the run adds an account
 * the flag did not name. The admin decided about those accounts only: a confirmed crowd (A-1 `link_crowd`)
 * is one person's accounts for Z-7, and a newcomer must not join that group, or a confirmed guild flag
 * count it (A-14), without a look. Such a flag is open again, with `evidence.reopened` (when, what it was,
 * the accounts added). Different detectors of one rule over one subject and window share the row (A-1: a
 * pair linked by a wallet root and a handoff is one flag with both pieces of evidence).
 */

export interface FlagDraft {
  detector: DetectorName;
  subjectKind: FlagSubject;
  /** A user id, a guild id, or a pair `lo:hi` of user ids. */
  subjectId: string;
  side: FlagSide;
  /** The window the finding covers: `s:<season>`, `w:<monday>`, `d:<day>`, `e:<event id>`. */
  windowKey: string;
  userIds: readonly string[];
  guildId?: string | null;
  seasonId?: string | null;
  evidence: Record<string, unknown>;
}

export interface RaisedFlag {
  id: number;
  created: boolean;
  /** A flag the admin had closed is open again: this run added accounts it did not name. */
  reopened: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Writes the drafts (one statement each, in order). Returns their ids and whether each row is new. */
export async function raiseFlags(q: Db | Tx, drafts: readonly FlagDraft[], now: Date = new Date()): Promise<RaisedFlag[]> {
  const out: RaisedFlag[] = [];
  for (const d of drafts) {
    const rule = DETECTORS[d.detector];
    const users = [...new Set(d.userIds.map((u) => u.toLowerCase()).filter((u) => UUID_RE.test(u)))].sort();
    const ev = JSON.stringify({ [d.detector]: d.evidence });
    // A closed flag that this run names new accounts in (see the header) is open again.
    const grows = sql`(integrity_flags.status <> 'open' and not (excluded.user_ids <@ integrity_flags.user_ids))`;
    const r = await q.execute<{ id: string; created: boolean; reopened: boolean }>(sql`
      with old as (
        select status from integrity_flags where rule = ${rule} and subject_id = ${d.subjectId} and window_key = ${d.windowKey}
      ), up as (
        insert into integrity_flags (rule, detector, subject_kind, subject_id, side, window_key, season_id, user_ids, guild_id, evidence, created_at, updated_at)
        values (${rule}, ${d.detector}, ${d.subjectKind}, ${d.subjectId}, ${d.side}, ${d.windowKey}, ${d.seasonId ?? null},
          ${`{${users.join(",")}}`}::uuid[], ${d.guildId ?? null}, ${ev}::jsonb, ${now}, ${now})
        on conflict (rule, subject_id, window_key) do update set
          evidence = integrity_flags.evidence || excluded.evidence || case when ${grows} then jsonb_build_object('reopened', jsonb_build_object(
            'at', excluded.updated_at, 'was', integrity_flags.status,
            'added', to_jsonb(array(select u from unnest(excluded.user_ids) u where not (u = any(integrity_flags.user_ids)) order by u))))
            else '{}'::jsonb end,
          user_ids = array(select distinct u from unnest(integrity_flags.user_ids || excluded.user_ids) u order by u),
          guild_id = coalesce(integrity_flags.guild_id, excluded.guild_id),
          status = case when ${grows} then 'open' else integrity_flags.status end,
          resolved_at = case when ${grows} then null else integrity_flags.resolved_at end,
          resolved_by = case when ${grows} then null else integrity_flags.resolved_by end,
          updated_at = excluded.updated_at
        returning id, (xmax = 0) as created, status
      )
      select up.id::text as id, up.created, (up.status = 'open' and coalesce((select status from old), 'open') <> 'open') as reopened from up`);
    const row = r.rows[0]!;
    out.push({ id: Number(row.id), created: row.created === true, reopened: row.reopened === true });
  }
  return out;
}

export interface FlagDto {
  id: number;
  rule: string;
  detector: string;
  subjectKind: FlagSubject;
  subjectId: string;
  side: FlagSide;
  windowKey: string;
  seasonId: string | null;
  userIds: string[];
  guildId: string | null;
  status: FlagStatus;
  evidence: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  resolution: string | null;
}

type FlagRow = {
  id: string;
  rule: string;
  detector: string;
  subject_kind: FlagSubject;
  subject_id: string;
  side: FlagSide;
  window_key: string;
  season_id: string | null;
  user_ids: string[] | string;
  guild_id: string | null;
  status: FlagStatus;
  evidence: Record<string, unknown>;
  created_at: Date | string;
  updated_at: Date | string;
  resolved_at: Date | string | null;
  resolution: string | null;
};

const iso = (d: Date | string) => new Date(d).toISOString();
/** node-postgres returns uuid[] as a JS array; a text form `{a,b}` is parsed too. */
function uuidArray(v: string[] | string | null): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") return v.replace(/^\{|\}$/g, "").split(",").filter(Boolean);
  return [];
}

export function toFlagDto(r: FlagRow): FlagDto {
  return {
    id: Number(r.id),
    rule: r.rule,
    detector: r.detector,
    subjectKind: r.subject_kind,
    subjectId: r.subject_id,
    side: r.side,
    windowKey: r.window_key,
    seasonId: r.season_id,
    userIds: uuidArray(r.user_ids),
    guildId: r.guild_id,
    status: r.status,
    evidence: r.evidence ?? {},
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    resolvedAt: r.resolved_at ? iso(r.resolved_at) : null,
    resolution: r.resolution,
  };
}

const FLAG_COLS = sql`id::text as id, rule, detector, subject_kind, subject_id, side, window_key, season_id, user_ids, guild_id::text as guild_id,
  status, evidence, created_at, updated_at, resolved_at, resolution`;

/** Flags for the admin list: by status (default open), optionally of one account or guild, newest first. */
export async function listFlags(
  db: Db | Tx,
  opts: { status?: FlagStatus | "all"; userId?: string | null; guildId?: string | null; rule?: string | null; limit?: number } = {},
): Promise<FlagDto[]> {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 100)));
  const conds = [sql`true`];
  if (opts.status && opts.status !== "all") conds.push(sql`status = ${opts.status}`);
  else if (!opts.status) conds.push(sql`status = 'open'`);
  if (opts.userId && UUID_RE.test(opts.userId)) conds.push(sql`${opts.userId}::uuid = any(user_ids)`);
  if (opts.guildId && UUID_RE.test(opts.guildId)) conds.push(sql`guild_id = ${opts.guildId}::uuid`);
  if (opts.rule) conds.push(sql`rule = ${opts.rule}`);
  const r = await db.execute<FlagRow>(sql`
    select ${FLAG_COLS} from integrity_flags where ${sql.join(conds, sql` and `)}
    order by created_at desc, id desc limit ${limit}`);
  return r.rows.map(toFlagDto);
}

export async function getFlag(db: Db | Tx, id: number): Promise<FlagDto | null> {
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const r = await db.execute<FlagRow>(sql`select ${FLAG_COLS} from integrity_flags where id = ${id}`);
  return r.rows[0] ? toFlagDto(r.rows[0]) : null;
}

/** Open flags of any of these accounts (merge refusal, GS §5.7). */
export async function openFlagCount(db: Db | Tx, userIds: readonly string[]): Promise<number> {
  const ids = userIds.filter((u) => UUID_RE.test(u));
  if (ids.length === 0) return 0;
  const r = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from integrity_flags
    where status = 'open' and user_ids && ${`{${ids.join(",")}}`}::uuid[]`);
  return Number(r.rows[0]?.n ?? 0);
}

export type ResolveResult = { ok: true; flag: FlagDto } | { ok: false; error: "not_found" | "bad_status" | "unchanged" };

/**
 * An admin closes (or reopens) a flag: status, a note and what was done, with an admin_audit row in
 * the same transaction. Only INTEGRITY_WRITERS reach this (the route checks).
 */
export async function resolveFlag(
  db: Db,
  actor: AuditActor,
  id: number,
  status: FlagStatus,
  note: string | null,
  now: Date = new Date(),
): Promise<ResolveResult> {
  if (status !== "open" && status !== "dismissed" && status !== "confirmed") return { ok: false, error: "bad_status" };
  return db.transaction(async (tx) => {
    const r = await tx.execute<FlagRow>(sql`select ${FLAG_COLS} from integrity_flags where id = ${id} for update`);
    const prev = r.rows[0];
    if (!prev) return { ok: false as const, error: "not_found" as const };
    if (prev.status === status && (note ?? null) === (prev.resolution ?? null)) return { ok: false as const, error: "unchanged" as const };
    const open = status === "open";
    const u = await tx.execute<FlagRow>(sql`
      update integrity_flags set status = ${status}, resolution = ${note},
        resolved_at = ${open ? null : now}, resolved_by = ${open ? null : actor.id}, updated_at = ${now}
      where id = ${id} returning ${FLAG_COLS}`);
    await writeAudit(tx, actor, {
      action: "flag_resolve",
      target: `flag:${id}`,
      oldValue: { status: prev.status, resolution: prev.resolution },
      newValue: { status, resolution: note },
      note,
    }, now);
    return { ok: true as const, flag: toFlagDto(u.rows[0]!) };
  });
}

/** Window keys: a UTC day, the Monday of a UTC week, a season. */
export function dayKey(at: Date | number): string {
  return `d:${new Date(at).toISOString().slice(0, 10)}`;
}
export function weekKey(at: Date | number): string {
  const d = new Date(at);
  const dow = (d.getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow));
  return `w:${monday.toISOString().slice(0, 10)}`;
}
export function seasonKey(seasonId: string): string {
  return `s:${seasonId}`;
}
/** The subject id of a pair of accounts (lower id first). */
export function pairSubject(a: string, b: string): string {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? `${x}:${y}` : `${y}:${x}`;
}
