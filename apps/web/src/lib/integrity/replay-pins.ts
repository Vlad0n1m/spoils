import { sql } from "drizzle-orm";
import { INTEGRITY, SEASON_RULES } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { purgeOldReplays, unpinned } from "../admin/replay";
import { removeReplayFiles, replayBudgetBytes, replayDir, volumeUsedShare } from "../admin/replay-disk";
import { SYSTEM_ACTOR, writeAudit, type AuditActor } from "./audit";
import { sendAlert } from "./alert";
import { seasonNow, type SeasonInfo } from "../season/config";

/**
 * Replays as evidence (GS §8.5, HW §13):
 *  - a replay of a flagged account is pinned to the season end + REPLAYS.FLAG_PIN_DAYS (without a season
 *    end: its normal life + FLAG_PIN_DAYS);
 *  - each week the REPLAYS.WEEKLY_PINS best sessions of every member of the week's top
 *    SEASON_RULES.TOP_PLACES guilds are pinned to the same end (the season's own weeks, weekDateOf — run.ts
 *    weeklyPinTargets); WP-16's Final releases those of guilds outside the final top 10 (releaseWeeklyPins);
 *  - an admin may pin (to the same end) or unpin by hand (INTEGRITY_WRITERS, admin_audit).
 * No pin is endless: every replay goes at the latest FLAG_PIN_DAYS after its season ends (app/privacy).
 * Retention (replays-retention cron): unpinned replays older than REPLAY.RETENTION_DAYS go; at
 * REPLAYS.DISK_ALERT of the disk budget an alert; from REPLAYS.DISK_PURGE the oldest UNPINNED replays are
 * deleted until the use drops below it — each deletion an alert line and an admin_audit row. Pinned
 * replays are never deleted. The emergency deletion runs only on the replay budget (REPLAY_DISK_BUDGET_GB):
 * without it the share is the whole REPLAY_DIR volume, which other data (the database, logs, images) may
 * keep over the line whatever is deleted — then it is an alert only.
 */

export type PinReason = "flag" | "weekly" | "admin";

/** Pins a replay (a repeat keeps the later end; null = no end). */
export async function pinReplay(
  q: Db | Tx,
  p: { matchId: string; reason: PinReason; ref: string; until: Date | null; by?: string | null },
  now: Date = new Date(),
): Promise<void> {
  await q.execute(sql`
    insert into replay_pins (match_id, reason, ref, until, by, at)
    values (${p.matchId}::uuid, ${p.reason}, ${p.ref}, ${p.until}, ${p.by ?? null}, ${now})
    on conflict (match_id, reason, ref) do update set
      until = case when replay_pins.until is null or excluded.until is null then null else greatest(replay_pins.until, excluded.until) end`);
}

/**
 * Admin pin / unpin of one replay (audited). A manual pin is review evidence like a flag's: it lasts to the
 * season end + FLAG_PIN_DAYS (`until`, flagPinUntil; without a season end the replay's life + as much), never
 * for ever — the privacy page promises no replay outlives that. The season end is the `seasons` table's (seasonNow).
 */
export async function adminPin(
  db: Db,
  actor: AuditActor,
  matchId: string,
  pin: boolean,
  note: string | null,
  now: Date = new Date(),
  untilIn?: Date,
): Promise<boolean> {
  const until = untilIn ?? flagPinUntil(seasonEndOf(await seasonNow(db, now.getTime())), now.getTime());
  return db.transaction(async (tx) => {
    const r = await tx.execute(sql`select 1 from replays where match_id = ${matchId}::uuid`);
    if (r.rows.length === 0) return false;
    if (pin) await pinReplay(tx, { matchId, reason: "admin", ref: "", until, by: actor.id }, now);
    else await tx.execute(sql`delete from replay_pins where match_id = ${matchId}::uuid and reason = 'admin'`);
    await writeAudit(tx, actor, { action: pin ? "replay_pin" : "replay_unpin", target: `replay:${matchId}`, note }, now);
    return true;
  });
}

const DAY = 86_400_000;

/** The season end a pin counts from: none in the preseason or without an end (`seasons.ends_at`). */
export function seasonEndOf(s: Pick<SeasonInfo, "endsAt" | "preseason">): number | null {
  return s.preseason ? null : s.endsAt;
}

/** End of a flag pin: the season end + FLAG_PIN_DAYS, or (no season end) the replay's normal life + FLAG_PIN_DAYS. */
export function flagPinUntil(seasonEndsAt: number | null, now: number): Date {
  const base = seasonEndsAt ?? now + INTEGRITY.REPLAYS.RETENTION_DAYS * DAY;
  return new Date(base + INTEGRITY.REPLAYS.FLAG_PIN_DAYS * DAY);
}

/** Where a flag's window starts (for the replays it pins). */
export function windowStart(windowKey: string, now: number): number {
  const m = /^([dws]):(.+)$/.exec(windowKey);
  if (m?.[1] === "d" || m?.[1] === "w") {
    const t = Date.parse(`${m[2]}T00:00:00Z`);
    if (Number.isFinite(t)) return t;
  }
  return now - SEASON_RULES.WEEK_DAYS * DAY;
}

/** Most replays one flag pins (the latest sessions of its accounts in its window). */
export const FLAG_PIN_MAX = 20;

/** Pins the replays of the flags' accounts in each flag's window. Returns how many pins were written. */
export async function pinFlagReplays(
  db: Db,
  flags: ReadonlyArray<{ id: number; userIds: readonly string[]; windowKey: string }>,
  until: Date,
  now: Date = new Date(),
): Promise<number> {
  let n = 0;
  for (const f of flags) {
    const users = f.userIds.filter((u) => /^[0-9a-f-]{36}$/i.test(u));
    if (users.length === 0) continue;
    const r = await db.execute<{ match_id: string }>(sql`
      select match_id::text as match_id from (
        select e.match_id, max(e.created_at) as at from raid_entries e join replays r on r.match_id = e.match_id
        where e.user_id = any(${`{${users.join(",")}}`}::uuid[]) and e.created_at >= ${new Date(windowStart(f.windowKey, now.getTime()))}
        group by e.match_id
      ) x order by at desc, match_id limit ${FLAG_PIN_MAX}`);
    for (const row of r.rows) {
      await pinReplay(db, { matchId: row.match_id, reason: "flag", ref: String(f.id), until }, now);
      n++;
    }
  }
  return n;
}

/** The `ref` of a weekly pin: `<week>:<guild>:<user>` (the guild lets the Final release the pins of guilds outside its top 10). */
export function weeklyPinRef(week: string, guildId: string, userId: string): string {
  return `${week}:${guildId.toLowerCase()}:${userId.toLowerCase()}`;
}

/**
 * The weekly pins: for the season week whose `week` date (YYYY-MM-DD, the week's first day — weekDateOf of the season:
 * weeks count from starts_at, not from Monday) is given, the top SEASON_RULES.TOP_PLACES guilds of the season's board
 * week (S = points + bonus, the order W keeps), and for each member who scored for one of them the REPLAYS.WEEKLY_PINS
 * sessions of that week with the most points for it (extract and boss by entry, PvP by the killer's entry).
 * Idempotent (one pin per match, `weekly`, weeklyPinRef).
 */
export async function pinWeeklyTop(db: Db, seasonId: string, week: string, until: Date | null, now: Date = new Date()): Promise<number> {
  const r = await db.execute<{ user_id: string; guild_id: string; match_id: string }>(sql`
    with top as (
      select guild_id from season_guild_weeks where season_id = ${seasonId} and week = ${week}::date
      order by points + bonus desc, guild_id limit ${SEASON_RULES.TOP_PLACES}
    ), pts as (
      select p.user_id, p.guild_id, e.entry_id, e.match_id, sum(p.points) as pts
      from season_points p
      join top t on t.guild_id = p.guild_id
      left join pvp_kills k on p.source = 'pvp' and p.ref_id = 'kill:' || k.id::text
      join raid_entries e on e.entry_id::text = case when p.source = 'pvp' then k.entry_id::text else p.ref_id end
      where p.season_id = ${seasonId} and p.week = ${week}::date and p.source in ('extract', 'boss', 'pvp')
      group by p.user_id, p.guild_id, e.entry_id, e.match_id
    ), ranked as (
      select user_id, guild_id, match_id, row_number() over (partition by user_id, guild_id order by pts desc, entry_id) as rn from pts
    )
    select r.user_id::text as user_id, r.guild_id::text as guild_id, r.match_id::text as match_id from ranked r
    join replays x on x.match_id = r.match_id
    where r.rn <= ${INTEGRITY.REPLAYS.WEEKLY_PINS}`);
  for (const row of r.rows) await pinReplay(db, { matchId: row.match_id, reason: "weekly", ref: weeklyPinRef(week, row.guild_id, row.user_id), until }, now);
  return r.rows.length;
}

/**
 * GS §8.5 «после Final закрепления гильдий вне топ-10 снимаются» (WP-16, final.ts finalTx): deletes the weekly pins of
 * the season's weeks (`weeks`, their week dates) whose guild is not in `keep` (the final top 10 and the guilds the
 * review removed — evidence of their removal). A pin whose ref names no guild (the `<week>:<user>` form before
 * weeklyPinRef; none on production) is kept. Flag and
 * admin pins of the same replays are their own rows and stay. Returns the pins released.
 */
export async function releaseWeeklyPins(q: Db | Tx, weeks: readonly string[], keep: readonly string[]): Promise<number> {
  if (weeks.length === 0) return 0;
  const r = await q.execute(sql`
    delete from replay_pins where reason = 'weekly'
      and split_part(ref, ':', 1) = any(${`{${weeks.join(",")}}`}::text[])
      and split_part(ref, ':', 2) ~ '^[0-9a-f-]{36}$' and split_part(ref, ':', 3) <> ''
      and split_part(ref, ':', 2) <> all(${`{${keep.map((g) => g.toLowerCase()).join(",")}}`}::text[])`);
  return r.rowCount ?? 0;
}

export interface DiskStatus {
  /** Share of the budget in use (0..1), or null when unknown (no REPLAY_DIR and no budget). */
  share: number | null;
  source: "budget" | "volume" | "none";
  usedBytes: number;
  budgetBytes: number | null;
}

export async function replayDiskStatus(db: Pick<Db, "execute">, dir: string | null = replayDir(), budget: number | null = replayBudgetBytes()): Promise<DiskStatus> {
  const r = await db.execute<{ b: string }>(sql`select coalesce(sum(bytes), 0)::text as b from replays`);
  const used = Number(r.rows[0]?.b ?? 0);
  if (budget) return { share: used / budget, source: "budget", usedBytes: used, budgetBytes: budget };
  if (dir) {
    const v = await volumeUsedShare(dir);
    return { share: v, source: v === null ? "none" : "volume", usedBytes: used, budgetBytes: null };
  }
  return { share: null, source: "none", usedBytes: used, budgetBytes: null };
}

/** Most replays one emergency run deletes (the next run, a day later, goes on if the disk is still over). */
const EMERGENCY_MAX = 1000;
/** Candidates read per query (in age order; each is deleted on its own). */
const EMERGENCY_PAGE = 50;
/** Consecutive deletions that did not lower the share after which the run stops (and says so). */
const EMERGENCY_NO_PROGRESS = 20;
/** Alert message size (the webhook keeps ~1 900 characters): the deletion lines are split into messages. */
const ALERT_CHARS = 1800;

export type PurgeStop = "below" | "no_budget" | "none_unpinned" | "max" | "no_progress" | null;

/**
 * From REPLAYS.DISK_PURGE of the replay budget on: delete the oldest unpinned replays ONE AT A TIME,
 * oldest first, re-reading the use after each, until it drops below DISK_PURGE (or nothing unpinned is
 * left, or EMERGENCY_MAX, or EMERGENCY_NO_PROGRESS deletions in a row did not lower it). Only with an
 * explicit budget (`source: budget`): the share of the whole volume is not the replays' to fix
 * (`no_budget`, nothing deleted). Each deleted replay: an admin_audit row (system) and an alert line
 * (the lines go out in messages of ALERT_CHARS). A replay pinned between the read and its delete stays
 * (the delete re-checks the pin).
 */
export async function emergencyPurge(
  db: Db,
  opts: { now?: Date; dir?: string | null; budget?: number | null; status?: (db: Db) => Promise<DiskStatus>; alert?: (text: string) => Promise<void> } = {},
): Promise<{ deleted: string[]; share: number | null; stop: PurgeStop }> {
  const now = opts.now ?? new Date();
  const dir = opts.dir === undefined ? replayDir() : opts.dir;
  const status = opts.status ?? ((d: Db) => replayDiskStatus(d, dir, opts.budget === undefined ? replayBudgetBytes() : opts.budget));
  const deleted: string[] = [];
  const lines: string[] = [];
  let s = await status(db);
  const over = () => s.share !== null && s.share >= INTEGRITY.REPLAYS.DISK_PURGE;
  if (!over()) return { deleted, share: s.share, stop: null };
  if (s.source !== "budget") return { deleted, share: s.share, stop: "no_budget" };
  let stop: PurgeStop = "max";
  let stale = 0;
  outer: while (deleted.length < EMERGENCY_MAX) {
    const page = await db.execute<{ match_id: string }>(sql`
      select match_id::text as match_id from replays where ${unpinned(now)}
      order by started_at, match_id limit ${EMERGENCY_PAGE}`);
    if (page.rows.length === 0) {
      stop = "none_unpinned";
      break;
    }
    for (const c of page.rows) {
      const r = await db.execute<{ match_id: string; started_at: Date; bytes: string }>(sql`
        delete from replays where match_id = ${c.match_id}::uuid and ${unpinned(now)}
        returning match_id::text as match_id, started_at, bytes::text as bytes`);
      const row = r.rows[0];
      if (!row) continue;
      if (dir) await removeReplayFiles(dir, row.match_id);
      const before = s.share ?? 0;
      const startedAt = new Date(row.started_at).toISOString();
      await writeAudit(db, SYSTEM_ACTOR, {
        action: "replay_emergency_delete",
        target: `replay:${row.match_id}`,
        oldValue: { startedAt, bytes: Number(row.bytes) },
        note: `disk ${Math.round(before * 100)}% ≥ ${Math.round(INTEGRITY.REPLAYS.DISK_PURGE * 100)}%`,
      }, now);
      deleted.push(row.match_id);
      lines.push(`deleted replay ${row.match_id} (started ${startedAt.slice(0, 16)}Z, ${mb(Number(row.bytes))}) at ${Math.round(before * 100)}%`);
      s = await status(db);
      stale = s.share !== null && s.share < before ? 0 : stale + 1;
      if (!over()) {
        stop = "below";
        break outer;
      }
      if (stale >= EMERGENCY_NO_PROGRESS) {
        stop = "no_progress";
        break outer;
      }
      if (deleted.length >= EMERGENCY_MAX) break outer;
    }
  }
  if (deleted.length > 0) {
    const tail =
      stop === "below" ? "below the line now"
      : stop === "none_unpinned" ? "only pinned replays left (never deleted): free the disk"
      : stop === "no_progress" ? `stopped: ${EMERGENCY_NO_PROGRESS} deletions did not lower the use — check REPLAY_DISK_BUDGET_GB`
      : `stopped at ${EMERGENCY_MAX} for today`;
    const head = `[SPOILS] replay disk over ${Math.round(INTEGRITY.REPLAYS.DISK_PURGE * 100)}% of its budget: ${deleted.length} oldest unpinned replays deleted (admin_audit replay_emergency_delete); ${Math.round((s.share ?? 0) * 100)}% now, ${tail}.`;
    for (const text of alertMessages(head, lines)) await (opts.alert ?? sendAlert)(text);
  }
  return { deleted, share: s.share, stop };
}

const mb = (b: number) => `${(b / 1024 ** 2).toFixed(1)} MB`;

/** The head, then the lines in messages of at most ALERT_CHARS (every line in some message). */
export function alertMessages(head: string, lines: readonly string[], max = ALERT_CHARS): string[] {
  const out: string[] = [];
  let cur = head;
  for (const l of lines) {
    if (cur.length + 1 + l.length > max) {
      out.push(cur);
      cur = l;
    } else cur += `\n${l}`;
  }
  out.push(cur);
  return out;
}

/** The replays-retention cron: expired pins, the 60-day retention, the disk alert and the emergency purge. */
export async function runReplayRetention(
  db: Db,
  opts: { now?: Date; dir?: string | null; budget?: number | null; alert?: (text: string) => Promise<void> } = {},
): Promise<{ expiredPins: number; deleted: number; cutoff: string; disk: DiskStatus; emergency: number }> {
  const now = opts.now ?? new Date();
  const dir = opts.dir === undefined ? replayDir() : opts.dir;
  const budget = opts.budget === undefined ? replayBudgetBytes() : opts.budget;
  const pins = await db.execute(sql`delete from replay_pins where until is not null and until <= ${now}`);
  const kept = await purgeOldReplays(db, now, INTEGRITY.REPLAYS.RETENTION_DAYS, dir);
  const e = await emergencyPurge(db, { now, dir, budget, alert: opts.alert });
  const disk = await replayDiskStatus(db, dir, budget);
  if (e.stop === "no_budget") {
    await (opts.alert ?? sendAlert)(
      `[SPOILS] REPLAY_DIR volume at ${Math.round((disk.share ?? 0) * 100)}% (purge line ${Math.round(INTEGRITY.REPLAYS.DISK_PURGE * 100)}%): no replay deleted — REPLAY_DISK_BUDGET_GB is unset and the volume holds other data. Set the budget or free the disk.`,
    );
  } else if (e.deleted.length === 0 && disk.share !== null && disk.share >= INTEGRITY.REPLAYS.DISK_ALERT) {
    await (opts.alert ?? sendAlert)(
      `[SPOILS] replay disk at ${Math.round(disk.share * 100)}% of its ${disk.source === "budget" ? "budget" : "volume"} (alert at ${Math.round(INTEGRITY.REPLAYS.DISK_ALERT * 100)}%, purge of unpinned at ${Math.round(INTEGRITY.REPLAYS.DISK_PURGE * 100)}% of REPLAY_DISK_BUDGET_GB).`,
    );
  }
  return { expiredPins: pins.rowCount ?? 0, deleted: kept.deleted, cutoff: kept.cutoff, disk, emergency: e.deleted.length };
}
