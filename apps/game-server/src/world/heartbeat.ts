/**
 * The host's heartbeat (WP-7; HW §5.4, §7.4, §5.2): every SERVER.HEARTBEAT_MS one POST /api/world/heartbeat
 * with a row per registered room — seat holders (HW §7.4), living humans and bodies without a client,
 * runtime indexes left (HW §7.8), tick p99, seats by side, active sessions (SERVER.ACTIVE: the
 * active_fill metric), asleep, paid extracts left (T2). W upserts it into the unlogged room_heartbeats;
 * the seat rule, the world map, open levels and the stale void read it there.
 */
import { SEAT, SERVER, type HostHeartbeat, type RoomHeartbeat } from "@extract/shared";
import type { Match } from "../sim/match.js";
import { stakeCentsOfRuntime } from "../sim/stake.js";
import type { PlayerRuntime } from "../sim/types.js";

/** Seat holders of one room by HW §7.4: connected with input within SEAT.INPUT_HOLD_MS, or a body without a client < SEAT.IDLE_SEAT_MS. */
export function roomSeats(m: Pick<Match, "allRuntimes" | "boundUids" | "ledger" | "mint">, now: number): { holders: number; humans: number; bodies: number; bySide: Record<string, number>; active: number } {
  let holders = 0, humans = 0, bodies = 0, active = 0;
  const bySide: Record<string, number> = {};
  for (const rt of m.allRuntimes()) {
    if (rt.isNpc || !rt.pub.alive) continue;
    humans++;
    if (!rt.connected) bodies++;
    // Admission and every (re)attach count as input (Match sets lastInputAt), so a fresh raider holds its seat.
    const input = rt.lastInputAt ?? -Infinity;
    const holds = rt.connected ? now - input < SEAT.INPUT_HOLD_MS : rt.idleSince >= 0 && now - rt.idleSince < SEAT.IDLE_SEAT_MS;
    if (holds) {
      holders++;
      const side = rt.side ?? `u:${rt.userId ?? rt.id}`;
      bySide[side] = (bySide[side] ?? 0) + 1;
    }
    if (isActiveSession(m as Match, rt, now)) active++;
  }
  return { holders, humans, bodies, bySide, active };
}

/** SERVER.ACTIVE: level ≥ MIN_LEVEL, stake ≥ MIN_STAKE_CENTS (the room's stake of what is worn), input within INPUT_WITHIN_MS. */
export function isActiveSession(m: Match, rt: PlayerRuntime, now: number): boolean {
  const A = SERVER.ACTIVE;
  if (rt.isNpc || !rt.pub.alive || rt.level < A.MIN_LEVEL) return false;
  if (!(now - (rt.lastInputAt ?? -Infinity) <= A.INPUT_WITHIN_MS)) return false;
  return stakeCentsOfRuntime(m, rt) >= A.MIN_STAKE_CENTS;
}

/** One room of a heartbeat. */
export interface HeartbeatRoom {
  matchId: string;
  tileKey: string;
  tileCycle: number;
  match: Pick<Match, "allRuntimes" | "boundUids" | "ledger" | "mint" | "runtimesLeft" | "asleep" | "paidEvacLeft">;
  /** Tick time p99 since the last heartbeat (BattleRoom.takeStepP99), ms. */
  stepP99: number;
}

/** The heartbeat body of a host at `now` (only rooms that registered and still run: the caller filters). */
export function heartbeatBody(id: { serverId: string; instanceId: string; worldId: string }, rooms: readonly HeartbeatRoom[], now: number): HostHeartbeat {
  const out: RoomHeartbeat[] = rooms.map((r) => {
    const s = roomSeats(r.match, now);
    return {
      matchId: r.matchId,
      tileKey: r.tileKey,
      tileCycle: r.tileCycle,
      seatHolders: s.holders,
      humans: s.humans,
      bodies: s.bodies,
      runtimesLeft: r.match.runtimesLeft(),
      stepP99: r.stepP99,
      bySide: s.bySide,
      active: s.active,
      asleep: r.match.asleep,
      evacLeft: r.match.paidEvacLeft,
    };
  });
  return { serverId: id.serverId, instanceId: id.instanceId, worldId: id.worldId, at: now, rooms: out };
}
