/**
 * SPOILS for daily tasks (knowledge/iDos/Раздача SPOILS из reward pool.md, «Что делаем мы в коде»):
 * the pure rules. A task finished on our server becomes a `spoils_grants` row (migration 019); when the
 * player is next in the iDos client with a live ticket, our server runs the Title's Cloud Code handler
 * `spoilsAward` with that ticket (it adds progress to the iDos daily quest of the slot) and claims the
 * quest's reward (lib/idos/spoils-award.ts, lib/idos/spoils-grants.ts). The amount is the iDos quest's
 * reward: we never decide or promise an amount here.
 *
 * Mapping: our slot s (0..2) ↔ iDos metric and quest `spoils_slot{s+1}` (each quest listens to its own
 * metric: one metric would close every quest that listens to it). Daily cycle on both sides, so a
 * slot pays at most once a day; the grant id `{day}:{slot}:{userId}` (slot 1..3) is the idempotency
 * key on our side and the script's dedup key on theirs.
 */
import type { QuestId } from "@extract/shared";

/** iDos Cloud Code handler name (whitelisted in the Title's Handlers). */
export const SPOILS_AWARD_FUNCTION = "spoilsAward";
/** iDos quest cycle of the SPOILS quests (`CycleID is required for cyclic quest`). */
export const SPOILS_QUEST_CYCLE = "daily";
/** iDos crypto currency of the token, and the IOU it pays while the reward pool is empty. */
export const SPOILS_CURRENCY = "Main";
export const SPOILS_IOU_CURRENCY = "Main_IOU";

/**
 * Tasks that may earn SPOILS: the non-PvP ones (QUEST_POOL has no PvP task; a pair of alt accounts
 * could close one together). An allowlist, so a task added to the pool later earns nothing until it
 * is checked and added here.
 */
export const SPOILS_QUEST_IDS: ReadonlySet<QuestId> = new Set<QuestId>([
  "extract_twice",
  "containers_10",
  "marauders_3",
  "junk_300",
  "bodies_2",
  "long_stay",
]);

/** Failed tries (script error, refusal) before a grant is given up as `failed`. */
export const SPOILS_MAX_ATTEMPTS = 8;
/** How long one flush owns a grant (lease_until) before another may pick it up. */
export const SPOILS_LEASE_MS = 180_000;
/** Grants sent per flush (a flush makes two iDos calls per grant). */
export const SPOILS_FLUSH_BATCH = 6;

export type SpoilsGrantStatus = "pending" | "sent" | "claimed" | "iou" | "failed";

/** iDos metric = iDos quest id of our slot 0..2. */
export function slotMetric(slot: number): string {
  return `spoils_slot${slot + 1}`;
}

/** The grant id of `slot` (0..2) finished by `userId` on UTC `day` ("YYYY-MM-DD"). */
export function grantIdOf(day: string, slot: number, userId: string): string {
  return `${day}:${slot + 1}:${userId}`;
}

export interface SpoilsConfig {
  enabled: boolean;
  /** Level the player must have reached (levelForXp after the exit). */
  minLevel: number;
  /** Age of our account, hours. */
  minAgeH: number;
  /** Grants a UTC day, title-wide. */
  dailyGrants: number;
  /** Shared key the Cloud Code handler checks; null = not configured (nothing is sent). */
  awardKey: string | null;
}

function intEnv(v: string | undefined, dflt: number, min = 0): number {
  const t = (v ?? "").trim();
  if (t === "") return dflt;
  const n = Number(t);
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : dflt;
}

/** SPOILS_REWARDS_ENABLED (default off), SPOILS_REWARD_MIN_LEVEL (3), SPOILS_REWARD_MIN_AGE_H (24), SPOILS_REWARD_DAILY_GRANTS (300), IDOS_CC_AWARD_KEY. */
export function spoilsConfig(env: Record<string, string | undefined> = process.env): SpoilsConfig {
  const flag = (env.SPOILS_REWARDS_ENABLED ?? "").trim().toLowerCase();
  const key = (env.IDOS_CC_AWARD_KEY ?? "").trim();
  return {
    enabled: flag === "1" || flag === "true",
    minLevel: intEnv(env.SPOILS_REWARD_MIN_LEVEL, 3, 1),
    minAgeH: intEnv(env.SPOILS_REWARD_MIN_AGE_H, 24),
    dailyGrants: intEnv(env.SPOILS_REWARD_DAILY_GRANTS, 300),
    awardKey: key.length > 0 ? key : null,
  };
}

export type SpoilsIneligible = "disabled" | "not_linked" | "low_level" | "too_new" | "pvp_task";

export interface SpoilsPlayerFacts {
  /** users.idos_user_id is set (an account made by the iDos sign-in bridge). */
  linked: boolean;
  level: number;
  createdAt: Date;
}

/** Why the player's finished `questId` earns no SPOILS grant, or null when it does (the title budget is checked in the DB). */
export function spoilsIneligible(cfg: SpoilsConfig, p: SpoilsPlayerFacts, questId: QuestId, now: Date): SpoilsIneligible | null {
  if (!cfg.enabled) return "disabled";
  if (!p.linked) return "not_linked";
  if (!SPOILS_QUEST_IDS.has(questId)) return "pvp_task";
  if (p.level < cfg.minLevel) return "low_level";
  if (now.getTime() - p.createdAt.getTime() < cfg.minAgeH * 3_600_000) return "too_new";
  return null;
}

/** What the tasks sheet shows about SPOILS (GET /api/quests `spoils`). */
export interface SpoilsQuestInfo {
  enabled: true;
  /** The account came from iDos (users.idos_user_id): it can earn. */
  linked: boolean;
  /** Below these the player earns nothing yet ("Reach level N"). */
  minLevel: number;
  eligibleNow: boolean;
  /** Slots 0..2 of today whose task may earn SPOILS. */
  slots: number[];
  /** This day's grants by slot 0..2. */
  today: Partial<Record<number, SpoilsGrantStatus>>;
  /** Grants still waiting for an iDos session (pending or sent), any day. */
  waiting: number;
  /** Grants paid as IOU (the pool was empty), all time. */
  iou: number;
}
