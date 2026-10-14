/**
 * SPOILS for daily tasks, the DB side (rules in spoils-rules.ts, iDos calls in spoils-award.ts,
 * table spoils_grants + spoils_grant_days in migration 021).
 *
 * - enqueueSpoilsGrants: the exit hook (raids.ts applyExit, inside its transaction, after the tasks
 *   and the new level). Each task this exit finished becomes a `pending` grant of its rank n (its order
 *   among the day's eligible finished tasks in quest_log → iDos quest spoils_slot{n}, 100/200/500
 *   SPOILS) when the feature is on
 *   (SPOILS_REWARDS_ENABLED), the account is linked to iDos, has the level and the age, the task is not
 *   PvP and the title's daily budget has room. Runs in a savepoint: a failure here is logged and never
 *   breaks the exit.
 * - flushSpoilsGrants: whenever a live iDos ticket shows up (POST /api/idos/session, POST
 *   /api/idos/spoils/sync), the player's open grants go out: executeAward → `sent` → claimReward →
 *   `claimed` / `iou`. A flush leases its rows (lease_until, FOR UPDATE SKIP LOCKED), so concurrent
 *   flushes never send the same grant twice; the script's grantId dedup covers a lost answer.
 *   The iDos quests are daily: each rank's quest can be closed once per iDos day, so at most one grant
 *   per rank goes out a UTC day (a backlog drains one grant per rank a day). An expired ticket stops the flush with
 *   the grants unchanged.
 * - spoilsQuestInfo: what the tasks sheet shows (GET /api/quests `spoils`).
 * - Social tasks (spoils-social.ts) queue grants with quest_slot 0: a permanent iDos quest, so none of
 *   the one-per-rank-a-day draining applies and the claim goes without a CycleID.
 */
import { sql } from "drizzle-orm";
import { QUEST, questDay, type QuestId, type QuestSlotDto } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { questDeviceFree } from "../spoils-pay/faucet";
import { claimReward, executeAward, type SpoilsCallOptions } from "./spoils-award";
import { SOCIAL_QUEST_SLOT } from "./spoils-social";
import {
  SPOILS_FLUSH_BATCH,
  SPOILS_LEASE_MS,
  SPOILS_MAX_ATTEMPTS,
  SPOILS_QUEST_IDS,
  grantIdOf,
  rankMetric,
  spoilsRewardFor,
  spoilsConfig,
  spoilsIneligible,
  type SpoilsConfig,
  type SpoilsGrantStatus,
  type SpoilsQuestInfo,
} from "./spoils-rules";

type UserFacts = { idos_user_id: string | null; created_at: Date | string };

/**
 * Queues a pending grant for each task in `completed` (slots 0..2 finished by this exit on the UTC
 * day of `now`). `level` is the player's level after the exit. Returns the new grant ids.
 */
export async function enqueueSpoilsGrants(
  tx: Tx,
  userId: string,
  completed: ReadonlyArray<{ slot: number; id: QuestId }>,
  level: number,
  now: Date,
  cfg: SpoilsConfig = spoilsConfig(),
): Promise<string[]> {
  if (!cfg.enabled || completed.length === 0 || cfg.dailyGrants <= 0) return [];
  try {
    return await tx.transaction(async (sp) => {
      const u = (await sp.execute<UserFacts>(sql`select idos_user_id, created_at from users where id = ${userId}`)).rows[0];
      if (!u) return [];
      const facts = { linked: !!u.idos_user_id, level, createdAt: new Date(u.created_at) };
      const day = questDay(now.getTime());
      // WP-13 (GS §8.9): one account per device hash a day gets quest SPOILS (always true while marks are off).
      if (!(await questDeviceFree(sp, userId, day))) return [];
      // The day's finished tasks in order (this exit's rows are already in quest_log); the rank of a
      // task is its place among the eligible ones, whatever slot it was in.
      const log = await sp.execute<{ slot: number; quest_id: string }>(sql`
        select slot, quest_id from quest_log where user_id = ${userId} and day = ${day}::date order by at, slot`);
      const order = log.rows.filter((r) => SPOILS_QUEST_IDS.has(r.quest_id as QuestId)).map((r) => Number(r.slot));
      const out: string[] = [];
      for (const c of completed) {
        if (spoilsIneligible(cfg, facts, c.id, now) !== null) continue;
        const n = order.indexOf(c.slot) + 1;
        const reward = spoilsRewardFor(n);
        if (reward === null) continue;
        // The budget first: a conditional increment of the day's counter (atomic under concurrency).
        const room = await sp.execute(sql`
          insert into spoils_grant_days (day, grants) values (${day}::date, 1)
          on conflict (day) do update set grants = spoils_grant_days.grants + 1
          where spoils_grant_days.grants < ${cfg.dailyGrants}
          returning grants`);
        if (room.rows.length === 0) break;
        const id = grantIdOf(day, n, userId);
        const ins = await sp.execute(sql`
          insert into spoils_grants (grant_id, user_id, idos_user_id, quest_slot, task_slot, day, metric, quest_id, amount_hint)
          values (${id}, ${userId}, ${u.idos_user_id}, ${n}, ${c.slot}, ${day}::date, ${rankMetric(n)}, ${c.id}, ${reward})
          on conflict (grant_id) do nothing
          returning grant_id`);
        if (ins.rows.length === 0) {
          await sp.execute(sql`update spoils_grant_days set grants = grants - 1 where day = ${day}::date`);
          continue;
        }
        out.push(id);
      }
      return out;
    });
  } catch (e) {
    console.error("[spoils] enqueue failed", e);
    return [];
  }
}

type GrantRow = {
  grant_id: string;
  idos_user_id: string;
  quest_slot: number;
  metric: string;
  status: SpoilsGrantStatus;
  attempts: number;
  sent_day: string | null;
};

export interface FlushSummary {
  /** Grants this flush moved to claimed / iou / failed. */
  claimed: number;
  iou: number;
  failed: number;
  /** Why it stopped early (the remaining grants wait for the next ticket). */
  stopped?: "invalid_session" | "unavailable" | "not_configured" | "daily_cap";
}

/**
 * Sends the open grants of `userId` with the player's live iDos `ticket`. Safe to call concurrently:
 * a grant is owned by one flush at a time (lease).
 */
export async function flushSpoilsGrants(
  db: Db,
  userId: string,
  ticket: string,
  opts: SpoilsCallOptions & { now?: Date; cfg?: SpoilsConfig } = {},
): Promise<FlushSummary> {
  const cfg = opts.cfg ?? spoilsConfig();
  const sum: FlushSummary = { claimed: 0, iou: 0, failed: 0 };
  if (!cfg.enabled) return sum;
  const now = opts.now ?? new Date();
  const today = questDay(now.getTime());
  const leaseTo = new Date(now.getTime() + SPOILS_LEASE_MS);
  const awardKey = opts.awardKey !== undefined ? opts.awardKey : cfg.awardKey;
  if (!awardKey) return { ...sum, stopped: "not_configured" };

  // Lease the oldest open grants; a pending grant waits while its slot already went out today.
  const picked = await db.execute<GrantRow>(sql`
    with pick as (
      select g.grant_id from spoils_grants g
      where g.user_id = ${userId} and g.status in ('pending', 'sent')
        and (g.lease_until is null or g.lease_until < ${now})
        and (g.status = 'sent' or not exists (
          select 1 from spoils_grants o
          where o.user_id = g.user_id and o.quest_slot = g.quest_slot and o.quest_slot <> 0 and o.sent_day = ${today}::date and o.grant_id <> g.grant_id))
      order by g.day, g.quest_slot
      limit ${SPOILS_FLUSH_BATCH}
      for update skip locked)
    update spoils_grants s set lease_until = ${leaseTo}
    from pick where s.grant_id = pick.grant_id
    returning s.grant_id, s.idos_user_id, s.quest_slot, s.metric, s.status, s.attempts, s.sent_day::text as sent_day`);
  const rows = picked.rows
    .map((r) => ({ ...r, quest_slot: Number(r.quest_slot), attempts: Number(r.attempts) }))
    .sort((a, b) => a.grant_id.localeCompare(b.grant_id));

  const release = (ids: string[]) =>
    ids.length === 0
      ? Promise.resolve()
      : db.execute(sql`update spoils_grants set lease_until = null where grant_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`);
  const set = (id: string, patch: ReturnType<typeof sql>) =>
    db.execute(sql`update spoils_grants set ${patch}, lease_until = null, updated_at = now() where grant_id = ${id}`);

  // One pending grant per slot a flush (two from different days would close the same iDos quest).
  const slotsTaken = new Set<number>();
  const queue: GrantRow[] = [];
  const later: string[] = [];
  for (const r of rows) {
    if (r.status === "pending" && r.quest_slot !== SOCIAL_QUEST_SLOT && slotsTaken.has(r.quest_slot)) later.push(r.grant_id);
    else {
      if (r.status === "pending") slotsTaken.add(r.quest_slot);
      queue.push(r);
    }
  }
  await release(later);

  const fail = async (g: GrantRow, error: string, keep: "pending" | "sent") => {
    const attempts = g.attempts + 1;
    const dead = attempts >= SPOILS_MAX_ATTEMPTS;
    if (dead) sum.failed++;
    await set(g.grant_id, sql`status = ${dead ? "failed" : keep}, attempts = ${attempts}, last_error = ${error.slice(0, 300)}`);
  };

  for (let i = 0; i < queue.length; i++) {
    const g = queue[i]!;
    const stop = async (why: NonNullable<FlushSummary["stopped"]>) => {
      sum.stopped = why;
      await release(queue.slice(i).map((x) => x.grant_id));
    };
    let sentDay = g.sent_day;
    if (g.status === "pending") {
      const ex = await executeAward(ticket, g.idos_user_id, { grantId: g.grant_id, metric: g.metric, value: 1 }, { ...opts, awardKey });
      if (ex.kind === "invalid_session" || ex.kind === "unavailable" || ex.kind === "not_configured") {
        await stop(ex.kind);
        return sum;
      }
      if (ex.kind === "daily_cap") {
        await db.execute(sql`update spoils_grants set last_error = 'daily_cap', lease_until = null where grant_id = ${g.grant_id}`);
        await stop("daily_cap");
        return sum;
      }
      if (ex.kind === "script_error") {
        await fail(g, ex.error, "pending");
        continue;
      }
      // awarded / duplicate: the iDos quest of this slot is complete for today's cycle.
      sentDay = today;
      await db.execute(sql`update spoils_grants set status = 'sent', sent_day = ${today}::date, last_error = null, updated_at = now() where grant_id = ${g.grant_id}`);
    }
    const cl = await claimReward(ticket, g.idos_user_id, g.metric, { ...opts, permanent: g.quest_slot === SOCIAL_QUEST_SLOT });
    switch (cl.kind) {
      case "claimed":
      case "iou":
        sum[cl.kind]++;
        await set(g.grant_id, sql`status = ${cl.kind}, amount_hint = ${Math.round(cl.amount)}, last_error = null`);
        break;
      case "already_claimed":
        sum.claimed++;
        await set(g.grant_id, sql`status = 'claimed', last_error = 'already claimed on iDos (amount unknown)'`);
        break;
      case "not_ready":
        if (g.quest_slot !== SOCIAL_QUEST_SLOT && sentDay !== null && sentDay < today) {
          // Sent on an earlier iDos day and never claimed: that quest cycle is over.
          sum.failed++;
          await set(g.grant_id, sql`status = 'failed', last_error = ${`quest cycle ended before the claim: ${cl.error}`.slice(0, 300)}`);
        } else await fail(g, cl.error, "sent");
        break;
      case "refused":
        await fail(g, cl.error, "sent");
        break;
      default:
        await stop(cl.kind);
        return sum;
    }
  }
  return sum;
}

/** Whether `userId` has grants waiting for an iDos ticket (a cheap check before a flush). */
export async function hasOpenSpoilsGrants(db: Db, userId: string): Promise<boolean> {
  const r = await db.execute(sql`select 1 from spoils_grants where user_id = ${userId} and status in ('pending', 'sent') limit 1`);
  return r.rows.length > 0;
}

/** The tasks sheet's SPOILS facts, or null when the feature is off. */
export async function spoilsQuestInfo(
  db: Db,
  userId: string,
  day: string,
  slots: readonly QuestSlotDto[],
  level: number,
  now: Date = new Date(),
  cfg: SpoilsConfig = spoilsConfig(),
): Promise<SpoilsQuestInfo | null> {
  if (!cfg.enabled) return null;
  const u = (await db.execute<UserFacts>(sql`select idos_user_id, created_at from users where id = ${userId}`)).rows[0];
  if (!u) return null;
  const facts = { linked: !!u.idos_user_id, level, createdAt: new Date(u.created_at) };
  const today: SpoilsQuestInfo["today"] = {};
  let waiting = 0;
  let iou = 0;
  if (facts.linked) {
    const g = await db.execute<{ task_slot: number; status: SpoilsGrantStatus; day: string; amount_hint: number | null }>(sql`
      select task_slot, status, day::text as day, amount_hint from spoils_grants
      where user_id = ${userId} and (day = ${day}::date or status in ('pending', 'sent', 'iou'))`);
    for (const r of g.rows) {
      if (r.day === day && Number(r.task_slot) >= 0) today[Number(r.task_slot)] = { status: r.status, spoils: r.amount_hint === null ? null : Number(r.amount_hint) };
      if (r.status === "pending" || r.status === "sent") waiting++;
      if (r.status === "iou") iou++;
    }
  }
  // Eligible tasks finished today, any slot: the next one is rank done + 1.
  const done = await db.execute<{ quest_id: string }>(sql`select quest_id from quest_log where user_id = ${userId} and day = ${day}::date`);
  const doneToday = done.rows.filter((r) => SPOILS_QUEST_IDS.has(r.quest_id as QuestId)).length;
  const why = spoilsIneligible(cfg, facts, [...SPOILS_QUEST_IDS][0]!, now);
  return {
    enabled: true,
    linked: facts.linked,
    nextReward: spoilsRewardFor(doneToday + 1),
    minLevel: cfg.minLevel,
    minAgeH: cfg.minAgeH,
    eligibleNow: why === null,
    why,
    slots: slots.filter((s) => s.slot < QUEST.SLOTS && SPOILS_QUEST_IDS.has(s.id)).map((s) => s.slot),
    today,
    waiting,
    iou,
  };
}
