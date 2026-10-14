/**
 * Season points v1 (WP-11, docs/GUILD_SEASON_RULES.md §2, P-1…P-10): the rows one raid session writes, decided
 * by the rules book (@extract/shared season-rules.ts) — pure functions over a SessionSummary
 * (session-summary.ts) and the counts the award read from the journal (award.ts). Every row is written, also
 * when it counts 0: `raw` is what it would have been, `points` what counts, `reason` (zero_reason, GS §2.12)
 * why not all of it, or why the guild does not get it.
 *
 * P-1 (whose points): the session's guild is the lobby snapshot, kept only while the player is still in
 * that membership (a rejoin mid-raid is a new membership: `guild_changed`). A row of a player without a
 * guild at the entry (`no_guild`), who changed guilds mid-raid (`guild_changed`) or is below MIN_LEVEL
 * (`level`) is personal only (guild_id null, the points stay for the personal board); staff (`staff`) and a
 * sanctioned account (`sanctioned`: no_points / ban of this season) get 0.
 * P-10: a row above rowCap is written with 0 (`row_cap`) and an alert. P-11 (the weekly account limit) is
 * applied by the award in row order against season_user_weeks.
 *
 * The board reads (seasonLeaderboard, guildSeasonStanding, boardTopGuildIds) live in board.ts and are
 * re-exported here for the callers of the preseason module.
 */
import {
  SEASON_RULES,
  bossPoints,
  extractPoints,
  p1Reason,
  pvpCounts,
  pvpVictimStakeMin,
  rowCap,
  sumPoints,
  verifiedDaily,
  deepestTier,
  type PointSource,
  type PointsResult,
  type TileTier,
  type ZeroReason,
} from "@extract/shared";
import { tierMsOf, type SessionKill, type SessionSummary } from "./session-summary";

export { boardTopGuildIds, guildSeasonStanding, seasonLeaderboard } from "./board";

/** One season_points row before the write. */
export interface PointRowDraft {
  source: PointSource;
  ref: string;
  raw: number;
  points: number;
  reason: ZeroReason | null;
  /** The guild the row counts for (null: personal only). */
  guildId: string | null;
  tier: TileTier | null;
  legNo: number | null;
  /** Wall ms of the row (a kill: the kill's time). */
  at: number;
  victimGuildId?: string | null;
}

/** P-1 verdict of a session. */
export interface P1Verdict {
  /** The guild the session's rows count for; null — personal rows only. */
  guildId: string | null;
  /** Why not the guild (no_guild, guild_changed, level) or why nothing (staff, sanctioned). */
  reason: ZeroReason | null;
  /** staff / sanctioned: every row counts 0. */
  zero: boolean;
}

/**
 * GS P-1 (+ §5.8 staff, §8.4 a season sanction): `member` — the player's live membership now (guild and
 * join time). The snapshot counts only while the player is in that same membership: joined it at or before
 * the entry.
 */
export function p1Verdict(i: {
  entryGuildId: string | null;
  member: { guildId: string; joinedAt: number } | null;
  enteredAt: number;
  level: number;
  staff: boolean;
  sanctioned: boolean;
}): P1Verdict {
  if (i.sanctioned && !i.staff) return { guildId: null, reason: "sanctioned", zero: true };
  const same = !!i.member && !!i.entryGuildId && i.member.guildId.toLowerCase() === i.entryGuildId.toLowerCase() && i.member.joinedAt <= i.enteredAt;
  const reason = p1Reason({
    entryGuildId: i.entryGuildId ? i.entryGuildId.toLowerCase() : null,
    guildIdNow: same ? i.entryGuildId!.toLowerCase() : i.member ? "another" : null,
    level: i.level,
    staff: i.staff,
  });
  if (reason === "staff") return { guildId: null, reason, zero: true };
  if (reason) return { guildId: null, reason, zero: false };
  return { guildId: i.entryGuildId!.toLowerCase(), reason: null, zero: false };
}

/** A row's result under the session's P-1 verdict. */
export function withP1(r: PointsResult, p1: P1Verdict): { raw: number; points: number; reason: ZeroReason | null; guildId: string | null } {
  if (p1.zero) return { raw: r.raw, points: 0, reason: p1.reason, guildId: null };
  if (p1.reason) return { raw: r.raw, points: r.points, reason: p1.reason, guildId: null };
  return { raw: r.raw, points: r.points, reason: r.reason, guildId: p1.guildId };
}

/** P-10: a row above its ceiling counts 0 (`row_cap`); the caller alerts. */
export function capRow(d: PointRowDraft): PointRowDraft {
  const cap = rowCap(d.source, (d.tier ?? 4) as TileTier);
  if (d.raw <= cap) return d;
  return { ...d, points: 0, reason: "row_cap" };
}

const floorRow = (r: PointsResult): PointsResult => ({ raw: Math.floor(r.raw + 1e-9), points: Math.floor(r.points + 1e-9), reason: r.reason });

/** P-3: the extract row of an extract (ref = the entry). Null for any other exit (deaths write no extract row). */
export function extractRow(s: SessionSummary, p1: P1Verdict): PointRowDraft | null {
  if (!s.extracted) return null;
  const tierMs = tierMsOf(s);
  const r = extractPoints({ extracted: true, onMapMs: s.onMapMs, tierMs, lootValue: s.lootValue, lowStake: s.lowStake });
  return capRow({ source: "extract", ref: s.entryId, ...withP1(r, p1), tier: deepestTier(tierMs), legNo: s.legs.at(-1)?.no ?? 1, at: s.exitAt });
}

/**
 * P-6: one boss row of the session (ref = the entry): its hits summed and rounded down once (sumPoints,
 * P-10), the reason of the first hit that lost points. Null without hits.
 */
export function bossRow(s: SessionSummary, p1: P1Verdict): PointRowDraft | null {
  if (s.bossHits.length === 0) return null;
  const hits = s.bossHits.map((h) => bossPoints({ tier: h.tier, share: h.share, extracted: s.extracted, chemist: h.chemist }));
  const sum = sumPoints(hits);
  const reason = hits.find((h) => h.points < h.raw)?.reason ?? null;
  const tier = s.bossHits.reduce<TileTier>((t, h) => (h.tier > t ? h.tier : t), 1);
  return capRow({ source: "boss", ref: s.entryId, ...withP1({ ...sum, reason }, p1), tier, legNo: s.bossHits[0]!.legNo, at: s.exitAt });
}

/** What the award read from the journal for one kill (P-7). */
export interface KillContext {
  /** The kill's time (the victim's death, else the killer's exit). */
  killedAt: number;
  /** The victim's session guild (the snapshot of the entry the kill ended), its age at the kill, its counted non-PvP points of the 7 days before. */
  victimGuildId: string | null;
  victimGuildAgeMs: number;
  victimGuildNonPvp7d: number;
  victimLevel: number;
  victimAccountAgeMs: number;
  /** The victim's entry took the free kit (Steppe: no stake). */
  victimFreeKit: boolean;
  victimOnMapMs: number;
  /** Counted (points > 0) in the kill's UTC day: deaths of this victim, kills of this killer, kills of the killer's guild on the victim's guild. */
  victimCountedToday: number;
  killerCountedToday: number;
  pairGuildCountedToday: number;
}

/** The victim's stake (P-7) in the Steppe adapter: the free kit = none, any other entry = the tier's minimum. */
function stakeOf(k: KillContext, tier: TileTier): number {
  return k.victimFreeKit ? 0 : pvpVictimStakeMin(tier);
}

/** P-7: the row of one kill (ref `kill:<id>`, at = the kill). */
export function pvpRow(s: SessionSummary, kill: SessionKill, k: KillContext, p1: P1Verdict): PointRowDraft {
  const p = SEASON_RULES.PVP;
  const r = pvpCounts({
    tier: kill.tier,
    killerExtracted: s.extracted,
    killerGuildId: p1.guildId ?? s.entryGuildId,
    victimGuildId: k.victimGuildId,
    victimGuildAgeMs: k.victimGuildAgeMs,
    victimGuildNonPvp7d: k.victimGuildNonPvp7d,
    // The ranked rule (level, account age, pair kills) was decided when the kill was recorded.
    victimLevel: kill.ranked ? Math.max(k.victimLevel, p.VICTIM_MIN_LEVEL) : 0,
    victimAccountAgeMs: kill.ranked ? Math.max(k.victimAccountAgeMs, p.VICTIM_ACCOUNT_MIN_AGE_MS) : 0,
    pairKills24h: 0,
    teammates: false,
    victimStakeCents: stakeOf(k, kill.tier),
    victimOnMapMs: k.victimOnMapMs,
    victimCountedToday: k.victimCountedToday,
    killerCountedToday: k.killerCountedToday,
    pairGuildCountedToday: k.pairGuildCountedToday,
  });
  return capRow({
    source: "pvp",
    ref: `kill:${kill.killId}`,
    ...withP1(floorRow(r), p1),
    tier: kill.tier,
    legNo: kill.legNo,
    at: k.killedAt,
    victimGuildId: k.victimGuildId,
  });
}

/** P-8: the verified daily bonus row (counted ref `<season>:<day>:<user>`; a zero row keeps the entry in its ref). */
export function verifiedRow(
  s: SessionSummary,
  i: { passAtEntry: boolean; tenureMsAtEntry: number; guildVerifiedToday: number; ref: string },
  p1: P1Verdict,
): PointRowDraft {
  const r = verifiedDaily({
    session8m: s.onMapMs >= SEASON_RULES.MIN_SESSION_MS,
    passAtEntry: i.passAtEntry,
    tenureMsAtEntry: i.tenureMsAtEntry,
    guildVerifiedToday: i.guildVerifiedToday,
  });
  const row = withP1(r, p1);
  return capRow({
    source: "verified_daily",
    ref: row.points > 0 ? i.ref : `${i.ref}:${s.entryId.toLowerCase()}`,
    ...row,
    tier: null,
    legNo: null,
    at: s.exitAt,
  });
}
