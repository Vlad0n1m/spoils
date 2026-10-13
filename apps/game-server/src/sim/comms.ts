/**
 * In-raid pings and emotes (shared comms.ts, docs/GUILDS.md "Слой 1b"): rate limits and the sim
 * events. Routing lives in audience.ts:
 * - `ping` → the pinger and the party mates on this shard (pingAudience: the same people S2C.PARTY
 *   goes to). Nobody outside the party gets it, so a ping never tells a stranger where a party
 *   looks, loots or extracts.
 * - `emote` → the player, everyone whose published vision row shows the player (fog of war) and the
 *   player's party mates (they see each other through fog by design).
 * Only living players on the map ping or emote. A refused request is dropped silently (the client
 * pre-checks the same limits with takeRate).
 */

import { COMMS, isEmoteId, isPingKind, partyMates, takeRate, type EmoteId, type PingKind } from "@extract/shared";
import type { Match } from "./match.js";
import type { PlayerRuntime } from "./types.js";

interface CommsState {
  pings: number[];
  emoteAt: number;
}

/** Per runtime (a re-entry is a new runtime with fresh limits). */
const states = new WeakMap<PlayerRuntime, CommsState>();

function stateOf(rt: PlayerRuntime): CommsState {
  let s = states.get(rt);
  if (!s) states.set(rt, (s = { pings: [], emoteAt: -Infinity }));
  return s;
}

export type CommsRefusal = "dead" | "bad" | "rate";

/** C2S.MARK: validate, rate-limit (COMMS.PING_MAX / PING_WINDOW_MS) and emit a `ping` event. */
export function requestPing(m: Match, rt: PlayerRuntime | undefined, kind: unknown, x: unknown, y: unknown): true | CommsRefusal {
  if (!rt || rt.isNpc || !rt.pub.alive) return "dead";
  if (!isPingKind(kind) || typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return "bad";
  if (!takeRate(stateOf(rt).pings, m.clock, COMMS.PING_MAX, COMMS.PING_WINDOW_MS)) return "rate";
  const px = Math.round(Math.max(0, Math.min(m.map.width, x)));
  const py = Math.round(Math.max(0, Math.min(m.map.height, y)));
  m.emit({ type: "ping", src: rt.rosterIndex, msg: { k: kind as PingKind, x: px, y: py, by: rt.selfKey, name: rt.nickname } });
  return true;
}

/** C2S.EMOTE: validate, one per COMMS.EMOTE_COOLDOWN_MS, emit an `emote` event. */
export function requestEmote(m: Match, rt: PlayerRuntime | undefined, e: unknown): true | CommsRefusal {
  if (!rt || rt.isNpc || !rt.pub.alive) return "dead";
  if (!isEmoteId(e)) return "bad";
  const s = stateOf(rt);
  if (m.clock - s.emoteAt < COMMS.EMOTE_COOLDOWN_MS) return "rate";
  s.emoteAt = m.clock;
  m.emit({ type: "emote", src: rt.rosterIndex, msg: { id: rt.id, e: e as EmoteId } });
  return true;
}

/**
 * Party mates of roster `src` among `recipients` (the current runtime of a user with the same
 * non-empty partyId; the S2C.PARTY rule). `src` itself is not included.
 */
export function mateRecipients(m: Match, src: number, recipients: readonly number[]): number[] {
  const from = m.rosterRuntime(src);
  if (!from || from.isNpc || !from.partyId) return [];
  const out: number[] = [];
  for (const r of recipients) {
    if (r === src) continue;
    const rt = m.rosterRuntime(r);
    if (!rt || rt.isNpc || !rt.userId || m.currentOf(rt.userId) !== rt) continue;
    if (partyMates(from.partyId, rt.partyId)) out.push(r);
  }
  return out;
}
