/**
 * Phone aim assist and auto-fire (touch mode only; the desktop mouse is never assisted). The aim
 * stick aims; the client pulls the aim it SENDS toward an enemy close to the stick's line and pulls
 * the trigger by itself while that aim line is on an enemy, releasing it as soon as it is not. The
 * server stays authoritative: it receives an ordinary aim angle and fire=true inputs as from a
 * pressed trigger, and its own rules (spread, reload, roll, ammo, fire interval, party friendly fire
 * off) apply as usual.
 *
 * "On an enemy" (autoFireTarget), all of:
 * - a living entity the client is currently drawing (in its synced state and faded in by the fog,
 *   i.e. what the player actually sees: never one behind the fog or out of view);
 * - not a party mate (S2C.PARTY, game/party.ts), never the player itself;
 * - its centre within the active weapon's range (the distance a bullet flies);
 * - the aim ray passes within its body circle (PLAYER.RADIUS, the server's bullet hit circle) plus
 *   AUTO_FIRE_SLACK_PX of tolerance (half a body radius): a near-miss still counts, a ray clearly
 *   beside the body does not;
 * - no bullet-blocking solid (SOLID.SHOT, shared DDA ray) between the player and the point where the
 *   ray passes the target. Windows (MOVE|VAULT) and fences (MOVE|SIGHT) do not block bullets, so they
 *   do not block auto-fire either.
 * The nearest such target along the ray wins.
 *
 * Aim assist (aimAssistPick + AimAssist), the same visibility, mate and range rules, plus:
 * - the cone: the target's direction is within AIM_ASSIST.NPC_CONE_DEG of the stick for an NPC
 *   (every NPC is hostile), HUMAN_CONE_DEG for another raider; a target so close that the stick's
 *   ray already touches its body counts at any angle (as auto-fire alone did);
 * - the point aimed at is the target led along its drawn velocity (it is drawn in the past and the
 *   bullet flies), and the line to that point is clear of bullet-blocking solids;
 * - among several, the smallest angular error (in cones) plus a little distance wins; the target
 *   already locked keeps the lock out to KEEP_MUL × its cone and gets a bonus, so it does not flicker.
 * The pull is an offset added to the stick's angle that eases in and out (FOLLOW / RELEASE_TAU_MS):
 * the stick still turns the aim one to one, the pull follows a moving target smoothly, and the
 * trigger waits until the pulled line is actually on the body. The crosshair marks the locked target.
 * Every tunable lives in AIM_ASSIST.
 */

import { PLAYER, SOLID, raycastSolidsDDA, type CollisionIndex } from "@extract/shared";

/** Extra px beyond the body radius in which the aim ray still counts as on target. */
export const AUTO_FIRE_SLACK_PX = PLAYER.RADIUS / 2;
/** A mate whose players-map id is not known yet: a human this close to its marker is treated as that mate. */
export const AUTO_FIRE_MATE_NEAR_PX = PLAYER.RADIUS * 2;

/** Phone aim assist tuning (module comment). */
export const AIM_ASSIST = {
  /** Half-angle (degrees) of the cone around the aim stick in which an NPC pulls the aim… */
  NPC_CONE_DEG: 10,
  /** …and another raider (narrower: PvP stays mostly the player's aim). */
  HUMAN_CONE_DEG: 6,
  /** The locked target keeps the lock out to this multiple of its cone. */
  KEEP_MUL: 1.5,
  /** Score bonus (in cones) of the locked target over a new one. */
  KEEP_BONUS: 0.25,
  /** Share of the weapon's range (bullet flight distance) the assist reaches. */
  RANGE_FRAC: 1,
  /** Score = angular error / cone + this × distance / range; the lowest wins. */
  DIST_WEIGHT: 0.35,
  /** Time constants (ms) of the pull toward a target and of the ease back to the bare stick. */
  FOLLOW_TAU_MS: 45,
  RELEASE_TAU_MS: 70,
  /** Lead: share of the target's predicted travel aimed ahead (0 = aim at the drawn body)… */
  LEAD: 0.8,
  /** …over at most this long (ms: drawn lag + bullet flight) and this far (px). */
  LEAD_MAX_MS: 500,
  LEAD_MAX_PX: 120,
} as const;

const DEG = Math.PI / 180;

export interface AutoFireCandidate {
  id: string;
  x: number;
  y: number;
  alive: boolean;
  /** Drawn by the client this frame (synced and not faded out by the fog). */
  visible: boolean;
  /** A party mate (never fired at). */
  mate: boolean;
  /** Body radius; default PLAYER.RADIUS. */
  r?: number;
}

export interface AimAssistCandidate extends AutoFireCandidate {
  /** An NPC (Player.role ≠ 0): the wider cone. */
  npc: boolean;
  /** Drawn velocity (world px/s) for the lead; absent = standing. */
  vx?: number;
  vy?: number;
}

/** Where the assist aims from and with what. */
export interface AimAssistShooter {
  x: number;
  y: number;
  /** The active weapon's range (bullet flight distance, px). */
  range: number;
  /** The active weapon's bullet speed (px/s) for the lead; absent / 0 = no flight time. */
  bulletSpeed?: number;
  /** How far the drawn enemies lag the server's present (interpolation delay + round trip), ms. */
  lagMs?: number;
}

export interface AimAssistPick<T> {
  target: T;
  /** The point aimed at: the target led along its velocity. */
  x: number;
  y: number;
  /** Angle from the shooter to that point. */
  angle: number;
}

export interface AimAssistResult<T> {
  /** The aim to send: the stick's angle plus the eased pull. */
  angle: number;
  /** The enemy the aim is pulled toward (the crosshair marks it), null = none. */
  target: T | null;
  /** Auto-fire: the line along `angle` is on an enemy. */
  fire: boolean;
}

/** The enemy the aim ray from (ox, oy) along `angle` is on, or null (see the module comment). */
export function autoFireTarget<T extends AutoFireCandidate>(
  idx: CollisionIndex | null,
  ox: number,
  oy: number,
  angle: number,
  range: number,
  candidates: Iterable<T>,
): T | null {
  if (!Number.isFinite(angle) || !Number.isFinite(ox) || !Number.isFinite(oy) || !(range > 0)) return null;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  let best: T | null = null;
  let bestAlong = Infinity;
  for (const t of candidates) {
    if (!t.alive || !t.visible || t.mate) continue;
    const dx = t.x - ox;
    const dy = t.y - oy;
    const along = dx * c + dy * s;
    if (!(along > 0) || along >= bestAlong) continue;
    if (dx * dx + dy * dy > range * range) continue;
    const perp = Math.abs(dx * s - dy * c);
    if (perp > (t.r ?? PLAYER.RADIUS) + AUTO_FIRE_SLACK_PX) continue;
    if (idx && raycastSolidsDDA(idx, ox, oy, ox + c * along, oy + s * along, SOLID.SHOT) !== Infinity) continue;
    best = t;
    bestAlong = along;
  }
  return best;
}

/** a − b wrapped to (−π, π]. */
export function angleDelta(a: number, b: number): number {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  else if (d <= -Math.PI) d += Math.PI * 2;
  return d;
}

/**
 * The target the aim stick at `stick` is pulled toward, or null (module comment). `keepId`: the
 * target locked so far (wider cone, score bonus).
 */
export function aimAssistPick<T extends AimAssistCandidate>(
  idx: CollisionIndex | null,
  shooter: AimAssistShooter,
  stick: number,
  candidates: Iterable<T>,
  keepId: string | null = null,
): AimAssistPick<T> | null {
  const { x: ox, y: oy } = shooter;
  const reach = shooter.range * AIM_ASSIST.RANGE_FRAC;
  if (!Number.isFinite(stick) || !Number.isFinite(ox) || !Number.isFinite(oy) || !(reach > 0)) return null;
  const lagS = Math.max(0, shooter.lagMs ?? 0) / 1000;
  const speed = shooter.bulletSpeed ?? 0;
  let best: AimAssistPick<T> | null = null;
  let bestScore = Infinity;
  for (const t of candidates) {
    if (!t.alive || !t.visible || t.mate) continue;
    const dx = t.x - ox;
    const dy = t.y - oy;
    const d = Math.hypot(dx, dy);
    if (!(d > 1) || d > reach) continue;
    const base = (t.npc ? AIM_ASSIST.NPC_CONE_DEG : AIM_ASSIST.HUMAN_CONE_DEG) * DEG;
    const keep = t.id === keepId;
    const err = Math.abs(angleDelta(Math.atan2(dy, dx), stick));
    // A body this close covers more than the cone: the bare stick is already on it.
    const body = Math.asin(Math.min(1, ((t.r ?? PLAYER.RADIUS) + AUTO_FIRE_SLACK_PX) / d));
    if (err > Math.max(base * (keep ? AIM_ASSIST.KEEP_MUL : 1), body)) continue;
    const score = err / base + (AIM_ASSIST.DIST_WEIGHT * d) / reach - (keep ? AIM_ASSIST.KEEP_BONUS : 0);
    if (score >= bestScore) continue;
    const [ax, ay] = leadPoint(t, d, lagS, speed);
    if (idx && raycastSolidsDDA(idx, ox, oy, ax, ay, SOLID.SHOT) !== Infinity) continue;
    best = { target: t, x: ax, y: ay, angle: Math.atan2(ay - oy, ax - ox) };
    bestScore = score;
  }
  return best;
}

/** Where to aim at `t`, `d` px away: ahead along its velocity by the lag plus the bullet's flight. */
function leadPoint(t: AimAssistCandidate, d: number, lagS: number, bulletSpeed: number): [number, number] {
  const vx = t.vx ?? 0;
  const vy = t.vy ?? 0;
  if ((vx === 0 && vy === 0) || !(AIM_ASSIST.LEAD > 0)) return [t.x, t.y];
  const secs = Math.min(AIM_ASSIST.LEAD_MAX_MS / 1000, lagS + (bulletSpeed > 0 ? d / bulletSpeed : 0));
  let lx = vx * secs * AIM_ASSIST.LEAD;
  let ly = vy * secs * AIM_ASSIST.LEAD;
  const len = Math.hypot(lx, ly);
  if (len > AIM_ASSIST.LEAD_MAX_PX) {
    lx *= AIM_ASSIST.LEAD_MAX_PX / len;
    ly *= AIM_ASSIST.LEAD_MAX_PX / len;
  }
  return [t.x + lx, t.y + ly];
}

/** The ray from (ox, oy) along `angle` passes ahead within `rad` px of (px, py). */
function rayNear(ox: number, oy: number, angle: number, px: number, py: number, rad: number): boolean {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const dx = px - ox;
  const dy = py - oy;
  return dx * c + dy * s > 0 && Math.abs(dx * s - dy * c) <= rad;
}

/**
 * The held aim stick's assist state (module comment): the locked target and the eased pull. Step
 * it with the stick's angle whenever the aim is needed (each frame, each input sample); it eases by
 * the clock, so extra calls at the same time change nothing. reset() when the stick is released.
 */
export class AimAssist<T extends AimAssistCandidate = AimAssistCandidate> {
  /** The pull: sent aim − stick angle (radians). */
  private offset = 0;
  private at = Number.NaN;
  private lockId: string | null = null;

  reset(): void {
    this.offset = 0;
    this.at = Number.NaN;
    this.lockId = null;
  }

  step(now: number, stick: number, idx: CollisionIndex | null, shooter: AimAssistShooter, candidates: readonly T[]): AimAssistResult<T> {
    if (!Number.isFinite(stick)) return { angle: stick, target: null, fire: false };
    const dt = Number.isFinite(this.at) ? Math.max(0, now - this.at) : 0;
    this.at = now;
    const pick = aimAssistPick(idx, shooter, stick, candidates, this.lockId);
    this.lockId = pick ? pick.target.id : null;
    const want = pick ? angleDelta(pick.angle, stick) : 0;
    const tau = pick ? AIM_ASSIST.FOLLOW_TAU_MS : AIM_ASSIST.RELEASE_TAU_MS;
    this.offset += (want - this.offset) * (1 - Math.exp(-dt / tau));
    if (Math.abs(want - this.offset) < 1e-4) this.offset = want;
    const angle = angleDelta(stick + this.offset, 0);
    const onLock = !!pick && rayNear(shooter.x, shooter.y, angle, pick.x, pick.y, (pick.target.r ?? PLAYER.RADIUS) + AUTO_FIRE_SLACK_PX);
    const fire = onLock || autoFireTarget(idx, shooter.x, shooter.y, angle, shooter.range, candidates) !== null;
    return { angle, target: pick?.target ?? null, fire };
  }
}

/**
 * Whether a players-map entity is a party mate: its id is one of the mates' ids (S2C.PARTY; ids
 * seen this raid are kept, so a stale party message never turns a mate into a target), or, for a
 * mate whose id is not known, a human standing right at that mate's marker. NPCs are never mates.
 */
export function isPartyMate(
  id: string,
  x: number,
  y: number,
  role: number,
  mateIds: ReadonlySet<string>,
  mates: ReadonlyArray<{ id: string; x: number; y: number }>,
): boolean {
  if (role !== 0) return false;
  if (mateIds.has(id)) return true;
  for (const m of mates) {
    if (m.id) continue;
    if ((m.x - x) ** 2 + (m.y - y) ** 2 <= AUTO_FIRE_MATE_NEAR_PX ** 2) return true;
  }
  return false;
}
