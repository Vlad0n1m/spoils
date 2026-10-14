import { INTEGRITY, SEASON_RULES } from "@extract/shared";
import { weekKey, seasonKey, type FlagDraft } from "../flags";
import { DAY_MS, tableExists, type Detector, type DetectorContext } from "./types";

/**
 * Detectors over the hex world's events, resources, trophies, donations and hops (GS §8.3). Their data
 * comes with later packages — world_events / resource_units / guild_donations (WP-10, WP-12), raid_hops
 * (WP-8) — so each rule is a pure function over the summaries the owning package will hand in, tested
 * on synthetic rows now. Until the table exists the detector finds nothing (`dataFrom` in the summary);
 * the package that creates the table adds its loader here (one function each).
 *
 *  A-3  coexist (SOFT_ALLIANCE)  two sides of one event: together ≥ A3.TOGETHER_MS in the yard + zone
 *       without damage between them; side B starts carrying ≤ A3.FOLLOW_MS after side A left with the
 *       quota, no damage between them; a mixed squad held the event; neighbours without a fight on
 *       ≥ A3.NEIGHBOR_EVENTS events.
 *  A-4  afk_hold  A4.ROUNDS pump rounds in a row of one holder without a shot and moving < A4.MOVE_PX.
 *  A-5  feeder  trophies from a victim that did no damage to the killer's side, ≥ A5.PER_PAIR_WEEK a pair a week.
 *  A-6  uncontested_share  more than A6.SHARE of a guild's week points from uncontested events.
 *  A-8  ground_pickup  more than A8.SHARE of a player's resource units picked up from the ground.
 *  A-12 late_spike  a donation in the last A12.LAST_HOURS of the season above A12.MEDIAN_MULT × the guild's median.
 *  A-13 transit_conservation  a hop whose items do not add up (WP-8's nightly check reports the hop).
 *  A-15 sparring  two qualified sides: all mutual damage within A15.WINDOW_MS, no deaths between them,
 *       both carried ≥ A15.QUOTA_SHARE of their quota, ≤ A15.DMG_MULT × CONTEST_DMG exchanged; ≥ A15.PER_PAIR
 *       such events of a pair in A15.WINDOW_DAYS. Confirmed: compensating rows ×1.0 → ×0.5 for both (P-4 p. 5).
 */

const pairKey = (a: string, b: string) => (a < b ? `${a}:${b}` : `${b}:${a}`);

// ---------------------------------------------------------------- A-3

/** Two sides of one event, as WP-10's event summary sees them. */
export interface SidePairSummary {
  eventId: string;
  at: number;
  a: string;
  b: string;
  togetherMs: number;
  dmgBetween: number;
  /** ms from A leaving with its quota to B starting to carry (null: did not happen). */
  followMs: number | null;
  mixedSquadHeld: boolean;
}

export function coexistDrafts(pairs: readonly SidePairSummary[], now: number, seasonId: string): FlagDraft[] {
  const a = INTEGRITY.A3;
  const byPair = new Map<string, { events: Set<string>; reasons: Set<string>; quiet: Set<string>; guilds: [string, string] }>();
  for (const p of pairs) {
    const key = pairKey(p.a, p.b);
    let e = byPair.get(key);
    if (!e) byPair.set(key, (e = { events: new Set(), reasons: new Set(), quiet: new Set(), guilds: p.a < p.b ? [p.a, p.b] : [p.b, p.a] }));
    const hit = (reason: string) => {
      e!.events.add(p.eventId);
      e!.reasons.add(reason);
    };
    if (p.dmgBetween === 0) e.quiet.add(p.eventId);
    if (p.dmgBetween === 0 && p.togetherMs >= a.TOGETHER_MS) hit("together");
    if (p.dmgBetween === 0 && p.followMs !== null && p.followMs <= a.FOLLOW_MS) hit("follow");
    if (p.mixedSquadHeld) hit("mixed_squad");
  }
  const out: FlagDraft[] = [];
  for (const [key, e] of byPair) {
    if (e.quiet.size >= a.NEIGHBOR_EVENTS) e.reasons.add("neighbours");
    if (e.reasons.size === 0) continue;
    out.push({
      detector: "coexist",
      subjectKind: "guild",
      subjectId: key,
      side: "self",
      windowKey: weekKey(now),
      userIds: [],
      guildId: e.guilds[0],
      seasonId,
      evidence: { reasons: [...e.reasons].sort(), events: [...e.events].sort(), quietEvents: e.quiet.size },
    });
  }
  return out;
}

// ---------------------------------------------------------------- A-4

export interface HolderRound {
  eventId: string;
  userId: string;
  round: number;
  shots: number;
  movedPx: number;
}

export function afkHoldDrafts(rounds: readonly HolderRound[], now: number, seasonId: string): FlagDraft[] {
  const a = INTEGRITY.A4;
  const by = new Map<string, HolderRound[]>();
  for (const r of rounds) {
    const k = `${r.eventId}|${r.userId}`;
    const l = by.get(k);
    if (l) l.push(r);
    else by.set(k, [r]);
  }
  const out: FlagDraft[] = [];
  for (const [k, l] of by) {
    l.sort((x, y) => x.round - y.round);
    let run = 0;
    let best = 0;
    for (let i = 0; i < l.length; i++) {
      const idle = l[i]!.shots === 0 && l[i]!.movedPx < a.MOVE_PX;
      if (!idle) run = 0;
      else run = i > 0 && run > 0 && l[i]!.round === l[i - 1]!.round + 1 ? run + 1 : 1;
      best = Math.max(best, run);
    }
    if (best < a.ROUNDS) continue;
    const [eventId, userId] = k.split("|") as [string, string];
    out.push({ detector: "afk_hold", subjectKind: "user", subjectId: `${userId}@${eventId}`, side: "self", windowKey: weekKey(now), userIds: [userId], seasonId, evidence: { eventId, idleRounds: best } });
  }
  return out;
}

// ---------------------------------------------------------------- A-5

export interface TrophyRow {
  killerGuild: string;
  victimId: string;
  /** Damage the victim dealt to the killer's side in that fight. */
  victimDmgToSide: number;
  at: number;
}

export function feederDrafts(trophies: readonly TrophyRow[], now: number, seasonId: string): FlagDraft[] {
  const from = now - SEASON_RULES.WEEK_DAYS * DAY_MS;
  const n = new Map<string, number>();
  for (const t of trophies) {
    if (t.at < from || t.at > now || t.victimDmgToSide > 0) continue;
    const k = `${t.killerGuild}>${t.victimId}`;
    n.set(k, (n.get(k) ?? 0) + 1);
  }
  const out: FlagDraft[] = [];
  for (const [k, c] of n) {
    if (c < INTEGRITY.A5.PER_PAIR_WEEK) continue;
    const [g, v] = k.split(">") as [string, string];
    out.push({ detector: "feeder", subjectKind: "guild", subjectId: k, side: "killer", windowKey: weekKey(now), userIds: [v], guildId: g, seasonId, evidence: { victim: v, trophies: c } });
  }
  return out;
}

// ---------------------------------------------------------------- A-6

export function uncontestedDrafts(
  weeks: ReadonlyArray<{ guildId: string; week: string; points: number; uncontested: number }>,
  seasonId: string,
): FlagDraft[] {
  return weeks
    .filter((w) => w.points > 0 && w.uncontested / w.points > INTEGRITY.A6.SHARE)
    .map((w) => ({
      detector: "uncontested_share" as const,
      subjectKind: "guild" as const,
      subjectId: w.guildId,
      side: "self" as const,
      windowKey: `w:${w.week}`,
      userIds: [],
      guildId: w.guildId,
      seasonId,
      evidence: { points: w.points, uncontested: w.uncontested, share: Math.round((w.uncontested / w.points) * 1000) / 1000 },
    }));
}

// ---------------------------------------------------------------- A-8

export function groundPickupDrafts(units: ReadonlyArray<{ userId: string; units: number; ground: number }>, now: number, seasonId: string): FlagDraft[] {
  return units
    .filter((u) => u.units > 0 && u.ground / u.units > INTEGRITY.A8.SHARE)
    .map((u) => ({
      detector: "ground_pickup" as const,
      subjectKind: "user" as const,
      subjectId: u.userId,
      side: "self" as const,
      windowKey: weekKey(now),
      userIds: [u.userId],
      seasonId,
      evidence: { units: u.units, ground: u.ground, share: Math.round((u.ground / u.units) * 1000) / 1000 },
    }));
}

// ---------------------------------------------------------------- A-12

export function lateSpikeDrafts(
  donations: ReadonlyArray<{ guildId: string; userId: string; bp: number; at: number }>,
  seasonEndsAt: number,
  seasonId: string,
): FlagDraft[] {
  const a = INTEGRITY.A12;
  const lateFrom = seasonEndsAt - a.LAST_HOURS * 3_600_000;
  const byGuild = new Map<string, number[]>();
  for (const d of donations) {
    if (d.at >= lateFrom) continue;
    const l = byGuild.get(d.guildId);
    if (l) l.push(d.bp);
    else byGuild.set(d.guildId, [d.bp]);
  }
  const med = (xs: number[]) => {
    const s = [...xs].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length === 0 ? 0 : s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
  };
  const out = new Map<string, FlagDraft>();
  for (const d of donations) {
    if (d.at < lateFrom || d.at > seasonEndsAt) continue;
    const m = med(byGuild.get(d.guildId) ?? []);
    if (!(m > 0) || d.bp <= a.MEDIAN_MULT * m) continue;
    const prev = out.get(d.guildId);
    const spikes = ((prev?.evidence.spikes as unknown[]) ?? []).concat([{ userId: d.userId, bp: d.bp, at: new Date(d.at).toISOString() }]);
    out.set(d.guildId, {
      detector: "late_spike",
      subjectKind: "guild",
      subjectId: d.guildId,
      side: "self",
      windowKey: seasonKey(seasonId),
      userIds: [...new Set([...(prev?.userIds ?? []), d.userId])],
      guildId: d.guildId,
      seasonId,
      evidence: { medianBp: m, spikes },
    });
  }
  return [...out.values()];
}

// ---------------------------------------------------------------- A-13 transit

export function transitDrafts(hops: ReadonlyArray<{ hopId: string; userId: string; missing: number; extra: number }>, now: number, seasonId: string): FlagDraft[] {
  return hops
    .filter((h) => h.missing !== 0 || h.extra !== 0)
    .map((h) => ({
      detector: "transit_conservation" as const,
      subjectKind: "user" as const,
      subjectId: `${h.userId}@${h.hopId}`,
      side: "self" as const,
      windowKey: weekKey(now),
      userIds: [h.userId],
      seasonId,
      evidence: { hopId: h.hopId, missing: h.missing, extra: h.extra },
    }));
}

// ---------------------------------------------------------------- A-15

export interface SparringSummary {
  eventId: string;
  at: number;
  a: string;
  b: string;
  /** Both sides qualified (qualifiedRival) — the only pairs that can make ×1.0. */
  qualified: boolean;
  /** Span of all mutual damage between them (first to last hit), ms. */
  dmgSpanMs: number;
  deathsBetween: number;
  quotaShareA: number;
  quotaShareB: number;
  exchanged: number;
}

/** One event looks like a sparring of the pair (pure). */
export function sparringEvent(s: SparringSummary): boolean {
  const a = INTEGRITY.A15;
  return (
    s.qualified &&
    s.exchanged > 0 &&
    s.dmgSpanMs <= a.WINDOW_MS &&
    s.deathsBetween === 0 &&
    s.quotaShareA >= a.QUOTA_SHARE &&
    s.quotaShareB >= a.QUOTA_SHARE &&
    s.exchanged <= a.DMG_MULT * SEASON_RULES.CONTEST_DMG
  );
}

export function sparringDrafts(events: readonly SparringSummary[], now: number, seasonId: string): FlagDraft[] {
  const a = INTEGRITY.A15;
  const from = now - a.WINDOW_DAYS * DAY_MS;
  const by = new Map<string, string[]>();
  for (const e of events) {
    if (e.at < from || e.at > now || !sparringEvent(e)) continue;
    const k = pairKey(e.a, e.b);
    const l = by.get(k);
    if (l) l.push(e.eventId);
    else by.set(k, [e.eventId]);
  }
  const out: FlagDraft[] = [];
  for (const [k, ids] of by) {
    if (ids.length < a.PER_PAIR) continue;
    const [g] = k.split(":") as [string];
    out.push({ detector: "sparring", subjectKind: "guild", subjectId: k, side: "self", windowKey: weekKey(now), userIds: [], guildId: g, seasonId, evidence: { events: ids.sort() } });
  }
  return out;
}

// ---------------------------------------------------------------- detectors (data from later packages)

/** A detector whose table does not exist yet: finds nothing, says which package brings the data. */
function waiting(name: Detector["name"], table: string, dataFrom: string): Detector {
  return {
    name,
    dataFrom,
    async run(ctx: DetectorContext) {
      if (!(await tableExists(ctx.db, table))) return [];
      // The package that creates `table` adds the loader of this rule (the pure rule above is ready).
      return [];
    },
  };
}

export const coexistDetector = waiting("coexist", "world_events", "WP-10");
export const afkHoldDetector = waiting("afk_hold", "world_events", "WP-10");
export const feederDetector = waiting("feeder", "world_events", "WP-10");
export const uncontestedDetector = waiting("uncontested_share", "world_events", "WP-10/WP-11");
export const groundPickupDetector = waiting("ground_pickup", "resource_units", "WP-10");
export const lateSpikeDetector = waiting("late_spike", "guild_donations", "WP-10/WP-12");
export const transitDetector = waiting("transit_conservation", "raid_hops", "WP-8");
export const sparringDetector = waiting("sparring", "world_events", "WP-10");
