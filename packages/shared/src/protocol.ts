/**
 * Room messages v2. Client → server inputs are validated on the server (never trusted).
 * Server → client: one batched `ev` message per client per tick (EventsMsg), built per recipient by
 * the server's audience routing so nothing leaks positions the client cannot see. The standalone
 * v1 SHOT / HIT / KILL / CHEST broadcasts are gone. State (through StateView) is the truth.
 */

import type { SlotKey } from "./inventory.js";
import type { KillWeapon, WeaponId } from "./items.js";
import type { SoundMsg } from "./sound.js";
import type { RaidXpKey } from "./economy.js";
import type { BossKind } from "./map/types.js";
import type { EmoteEvMsg, PingEvMsg } from "./comms.js";
import type { GateDeny } from "./world-rules.js";

/**
 * Wire protocol of the hex world (docs/HEX_WORLD.md §14, §15): `raids.protocol_v` of every tile room,
 * `/api/client-config` and the hex join. The lobby and the gates send a client only into rooms of
 * its own version; a shell older than this gets `Update required` instead of PLAY (the ticket is not
 * spent). The Steppe (before the hexes) is version 1. Bump on any breaking change of the room
 * schema, the messages or the map hash of a layout.
 */
export const PROTOCOL_V = 2;

/**
 * The world digests (worldMetaFile(layout).worldDigest, map/hex/world-meta.ts) the shells of each PROTOCOL_V
 * ship — append-only (HW §12.2 "stale shell: protocolV or layout hash → Update required"). A shell with the
 * web's PROTOCOL_V therefore has the web's maps, and the version checks (the hex join's 426, the hosts'
 * admission, the gates) cover the map hash too. A generator or layout change moves a digest: protocol.test.ts
 * fails until PROTOCOL_V is bumped and its row added here. Never edit an older version's row.
 */
export const PROTOCOL_WORLD_DIGESTS: Readonly<Record<number, Readonly<Record<string, string>>>> = Object.freeze({
  2: Object.freeze({ s1a: "07b7bf78" }),
});

/** Colyseus room names. */
export const ROOMS = {
  /** One room per match. Join by id with BattleJoinOptions. */
  BATTLE: "battle",
} as const;

/** Options of joinById(battleRoomId, …). */
export interface BattleJoinOptions {
  /** JSON JoinTicket (or a guest ticket). */
  ticket: unknown;
  /** mapHash(map) computed by the client; the server logs / rejects a mismatch (generator drift). */
  mapHash: string;
  /**
   * The client runs touch controls (phones). Self-declared; the server only echoes it into the exit
   * report (PlayerExitReport.touch) for the Alpha Pass "phone" tester task, a cosmetic.
   */
  touch?: boolean;
}

/**
 * WebSocket close codes the rooms use when kicking a client. Above 4100: Colyseus reserves
 * 4000–4010 (e.g. 4002 = WS_CLOSE_WITH_ERROR).
 */
export const CLOSE_CODES = {
  /** The same user connected again from another tab / device; the old connection is dropped. */
  JOINED_ELSEWHERE: 4103,
  /** raids/enter rejected this player's loadout (not locked / expired / wrong user). */
  LOADOUT_REJECTED: 4104,
  /** WORLD v6: the map was wiped (sent 8 s after the end report). */
  WIPED: 4105,
  /** WORLD v6: this connection has no runtime on this map (entry gone / settled). */
  NOT_IN_WORLD: 4109,
  /** The client sent far more frames than any honest client (battle-room.ts frame budget); it may rejoin. */
  FLOODED: 4110,
  /** This client's state patch could not be encoded whole (rooms/view-patches.ts); it rejoins with a fresh state. */
  RESYNC: 4111,
  /**
   * Hex world (WP-8, HW §7.6 step 6): the session crossed a gate — sent right after S2C.TRANSIT. Not a lost
   * connection and not an outcome: the client joins room B with the transit ticket.
   */
  TRANSIT: 4106,
} as const;

/**
 * Hex world (WP-8, plan §5 п. 570): the close reason that goes with CLOSE_CODES.NOT_IN_WORLD to a raider frozen in a gate
 * whose hop W committed and then closed with room B before the arrival (B ended or was voided first, or the snapshot did
 * not add up): the raid is settled there — no transit ticket, no crossing.
 */
export const HOP_CROSSING_CLOSED = "not_in_world:crossing_closed";

/**
 * WORLD v6: ServerError messages of the battle room's static onAuth (admission), sent as "<code>" or
 * "<code>:<detail>" (e.g. "loadout_rejected:not_locked").
 */
export const WORLD_JOIN_ERR = {
  INVALID_TICKET: "invalid_ticket",
  MAP_MISMATCH: "map_mismatch",
  MAP_GONE: "map_gone",
  ENTRY_CLOSED: "entry_closed",
  WORLD_FULL: "world_full",
  EXIT_SETTLING: "exit_settling",
  IN_RAID: "in_raid",
  ENTRY_LIMIT: "entry_limit",
  LOADOUT_REJECTED: "loadout_rejected",
  WEB_UNAVAILABLE: "web_unavailable",
  /** Hex world (WP-7): W refused the seat (`tile_full`, `side_full:<detail>`) or the tile is sealed. */
  TILE_FULL: "tile_full",
  SIDE_FULL: "side_full",
  /**
   * Hex world (WP-8, HW §7.6 step 4): the user's session is frozen in a gate of this room (its hop is in flight).
   * The client asks /api/world/join {rejoinOnly} again: the hop's state decides where it lands.
   */
  IN_TRANSIT: "in_transit",
} as const;
export type WorldJoinErrCode = (typeof WORLD_JOIN_ERR)[keyof typeof WORLD_JOIN_ERR];

/** Client → server message names. */
export const C2S = {
  /** InputSample (movement + aim + trigger + roll + walk), every INPUT_DT_MS. */
  INPUT: "input",
  /** {} — F: open the nearest container / corpse (search), else pick up the nearest ground item. */
  INTERACT: "interact",
  /** {} — reload the active weapon. */
  RELOAD: "reload",
  /** SwitchMsg */
  SWITCH: "switch",
  /** HealMsg */
  HEAL: "heal",
  /** {} — close the current search. */
  SEARCH_CLOSE: "search_close",
  /** InvMoveMsg */
  INV_MOVE: "inv_move",
  /** {} — take every revealed takeable item of the current search (T). */
  INV_TAKE_ALL: "inv_take_all",
  /**
   * InvDropMsg — own item (bag, pockets or equipped: weapon, armor, an empty backpack) → the ground
   * at the dropper's feet, where anyone (the dropper too) picks it up with F; FREE items just vanish.
   * Server-checked: alive, the uid/def stale-click guard, qty, the op token bucket ("rate") and
   * GROUND_DROPS_PER_USER ("ground_full"); refusals come back as INV_ERR.
   */
  INV_DROP: "inv_drop",
  /** { t: number } — latency probe, answered with PONG. */
  PING: "ping",
  /** ThrowMsg — Weapons v2: throw one hand grenade (G / 5, touch THROW button). */
  THROW: "throw",
  /**
   * SpectateReqMsg — after your death / extraction: watch a party mate who is still on the map
   * ({key} = the mate's PartyMatePos.key from S2C.PARTY), or stop watching ({key: null}). Answered
   * with S2C.SPECTATE. The server refuses anyone but a living mate of a dead / extracted member.
   */
  SPECTATE: "spectate",
  /**
   * PingReqMsg (comms.ts) — a ping for the party (quick ping / ping wheel). Rate-limited by the
   * server (COMMS.PING_MAX per PING_WINDOW_MS); relayed to the pinger and the party mates only
   * (EventsMsg.pings). "mark", because PING is the latency probe.
   */
  MARK: "mark",
  /** EmoteReqMsg (comms.ts) — a preset bubble over the head (COMMS.EMOTE_COOLDOWN_MS; EventsMsg.emotes). */
  EMOTE: "emote",
  /**
   * GateMsg — hex world (WP-8, HW §7.3): start the gate channel of `slot` (Interact inside its half-circle).
   * `mapHash` = the client's hash of the destination map (a stale one is refused `update_required` in A).
   * Refusals come back as EventsMsg.gate; the running channel is SelfState.gateChannelAt / gateChannelSlot.
   */
  GATE: "gate",
  /** {} — hex world (WP-8, HW §7.1): the first frame in this room is drawn; the arrival shield ends GATE.SHIELD_READY_MS later. */
  READY: "ready",
} as const;

/** Server → client message names. */
export const S2C = {
  /** JoinedMsg, sent once to the joining client. */
  JOINED: "joined",
  /** EventsMsg, at most one per client per tick, only when non-empty. */
  EV: "ev",
  /**
   * InvErrMsg (types.ts), to one client. Also the answer to INTERACT on a ground item that does not
   * fit: {code: "full", item: <def>} (the client toasts "Bag full — no room for <name>").
   */
  INV_ERR: "inv_err",
  /** OutcomeMsg (types.ts), to one client: their personal result. */
  OUTCOME: "outcome",
  /** MatchSummaryMsg (types.ts), broadcast at the end. */
  SETTLED: "settled",
  /** { t } echo of PING. */
  PONG: "pong",
  /**
   * PartyMsg (party.ts), sent at PARTY.POS_HZ to each party member while a party mate shares the
   * shard: {mates: [{key, id, name, x, y, alive}]}, the mates only (never the member, never anyone
   * outside the party). A member whose mates are all gone gets one empty list.
   */
  PARTY: "party",
  /**
   * SpectateMsg, to one client: whom it now watches (the mate's key, Player id and name), or
   * {key: null, reason} when spectating was refused or ended (mate down / out, wipe, stopped).
   */
  SPECTATE: "spectate",
  /**
   * TransitMsg (hop.ts), to one client — hex world (WP-8, HW §7.6 step 6): the hop is committed; the room closes
   * the socket with CLOSE_CODES.TRANSIT and the client joins `roomId` on `hostPath` with `ticket`.
   */
  TRANSIT: "transit",
} as const;

/** C2S.GATE body. */
export interface GateMsg {
  slot: number;
  mapHash: string;
}

/** C2S.SPECTATE: the party mate to watch (PartyMatePos.key), null = stop. */
export interface SpectateReqMsg {
  key: string | null;
}

/** Why S2C.SPECTATE says {key: null}. */
export type SpectateEndReason = "refused" | "stopped" | "mate_down" | "mate_out" | "wipe";

/**
 * S2C.SPECTATE. While `key` is set the client's state view mirrors that mate's (their Player, the
 * players their published vision row holds, their AOI ring) and its `ev` batches carry what the
 * mate gets (shots, hits, sounds as heard by the mate…); its own kill feed and XP stay its own.
 * `id` is the mate's key in state.players; a mate who reconnects gets a new one (sent again).
 */
export interface SpectateMsg {
  key: string | null;
  id?: string;
  name?: string;
  reason?: SpectateEndReason;
}

export interface SwitchMsg {
  slot: "w1" | "w2";
}

export interface HealMsg {
  kind: "bandage" | "medkit";
}

/**
 * Weapons v2: throw a hand grenade (GRENADE in items.ts). The server throws from the player's
 * current position; refused while rolling or reloading, within GRENADE.COOLDOWN_MS of the last
 * throw, or without a grenade in the inventory.
 */
export interface ThrowMsg {
  /** Throw direction, radians. */
  a: number;
  /** 0..1: distance between GRENADE.MIN_PX and MAX_PX (grenadeThrowPx). */
  d: number;
  /**
   * Seq of the client's newest input sent before the throw: the server throws right after applying
   * that input (input order, post-input position). Absent: after the newest input received so far.
   */
  q?: number;
}

export interface JoinedMsg {
  sessionId: string;
  matchId: string;
  /** This client's key in BattleState.self ("p<rosterIndex>"). */
  selfKey: string;
  /** WORLD v6: this stay's entry id (minted by the web at join). */
  entryId?: string;
  /** WORLD v6: the cycle of this map. */
  cycleId?: number;
}

/** Move one item (or part of a stack) into the player's own inventory. */
export interface InvMoveMsg {
  /** "self" = rearrange own slots; "loot" = take from the current search. */
  from: "self" | "loot";
  /** Source key: own SlotKey, or the loot slot index ("0".."total-1"). */
  key: string;
  /** Stale-click guard: what the client believes is in `key` (uid "" for stacks). */
  uid: string;
  def: string;
  /** Target slot in own inventory; omitted = auto-place (planPlace). */
  to?: SlotKey;
  /** Partial stack move; omitted = whole stack. */
  qty?: number;
}

export interface InvDropMsg {
  key: SlotKey;
  uid: string;
  def: string;
  qty?: number;
}

export interface ShotMsg {
  /** Shooter sessionId; "" when the shooter is hidden and the tracer was clipped to the view circle. */
  s: string;
  w: WeaponId;
  /** Muzzle position (where tracers start); for clipped shots the entry point into the view circle. */
  x: number;
  y: number;
  /** Shooter centre (wall test origin); equals x/y for clipped shots. */
  cx: number;
  cy: number;
  /** Angle of every pellet. */
  a: number[];
}

export interface HitMsg {
  /**
   * Target sessionId. "" on the shooter's copy of a hit on someone they do not see, a "hit
   * confirmed" with d 0 and ar false: for a grenade x/y is the blast centre, for a bullet the point
   * where the shooter's own tracer stops.
   */
  t: string;
  /** Shooter sessionId ("" if the target cannot see the shooter). */
  s: string;
  x: number;
  y: number;
  /** HP actually lost. */
  d: number;
  /** Armor absorbed something. */
  ar: boolean;
  /** Target's own copy only: angle target → shooter (damage-direction arc), quantised to 2π/64. */
  fa?: number;
}

/**
 * Broadcast to everyone ("names only" per critique: no positions). The sessionIds carry no
 * position either; the client only uses them to find an entity it already renders (death
 * animation) or to tell "you killed" / "you died".
 */
export interface KillMsg {
  /** Victim nickname / sessionId. */
  victim: string;
  victimId: string;
  /** Killer nickname / sessionId ("" when not killed by a player). */
  killer: string;
  killerId: string;
  /** Gun, "grenade" (Weapons v2), or "" (no weapon). */
  weapon: KillWeapon | "";
  /**
   * NPC MODEL v5: NPC_ROLE of the killer / victim (absent = 0, a human; optional for older
   * servers). Marauder and guard deaths go only to their killer; boss and human deaths broadcast.
   */
  killerRole?: number;
  victimRole?: number;
  /** Guild tags of a human killer / victim (guild.ts), absent = none: the feed shows "[TAG] Nick". */
  killerTag?: string;
  victimTag?: string;
}

/** A static container was opened (lid / sound cue) — MapData.containers index. */
export interface ChestEvent {
  idx: number;
  /** Opener sessionId, only when the recipient sees the opener. */
  by?: string;
}

/**
 * Weapons v2: a hand grenade in flight / on the ground. Sent once, at the throw (in full to the
 * thrower and to recipients that see the thrower), or as a resting grenade when it lands (to
 * recipients that see the landing point but not the thrower: `s` = "", `p` = the resting point).
 * The client moves it along `p` and shows the warning ring before `fuse`; the blast itself is a
 * BoomMsg (authoritative) and its audio the SoundKind.explosion entry of `snd`.
 */
export interface GrenadeMsg {
  /** Grenade id (unique per match). */
  id: number;
  /** Thrower sessionId, "" when the recipient does not see the thrower. */
  s: string;
  /** Polyline, stride 3: [x, y, t, …], t = ms after the throw (the last point is where it rests). */
  p: number[];
  /** Explosion time, ms after the throw. */
  fuse: number;
  /** ms after the throw at which this message describes the grenade (0 = the throw itself; landing copies: the landing time). */
  at: number;
}

/** Weapons v2: a hand grenade exploded at x/y (recipients that got its GrenadeMsg or see the point). */
export interface BoomMsg {
  id: number;
  x: number;
  y: number;
}

/** Batched per-tick events for one client. Missing keys = nothing of that kind this tick. */
export interface EventsMsg {
  shots?: ShotMsg[];
  hits?: HitMsg[];
  kills?: KillMsg[];
  snd?: SoundMsg;
  chest?: ChestEvent[];
  /** Weapons v2: grenades thrown (or landed in view) this tick. */
  nades?: GrenadeMsg[];
  /** Weapons v2: grenades that exploded this tick. */
  booms?: BoomMsg[];
  /** In-raid XP the recipient just earned (personal: only ever sent to the earner). */
  xp?: XpMsg[];
  /** WP-14 (HW §11.1): raid ticker lines — the world feed the host relays and the room's own (game-server world/feed-relay.ts). */
  ticker?: import("./chat.js").TickerEvMsg[];
  /**
   * WORLD v6 combat signals (world-events.ts): fights within FIGHT.RADIUS of the recipient, stride 2
   * [sector, band], computed from the fight cell's centre (never a shooter's position or id).
   */
  fight?: number[];
  /** Boss fight beats (BOSS_FIGHT) for the humans in the boss's arena: no position, no HP. */
  boss?: BossEvMsg[];
  /** In-raid objectives (objectives.ts): personal channel / result notices. */
  obj?: ObjMsg[];
  /** Party pings (comms.ts): the recipient's own and its party mates' only, never anyone else's. */
  pings?: PingEvMsg[];
  /** Emotes (comms.ts) of players the recipient sees (its published vision row), itself or a party mate. */
  emotes?: EmoteEvMsg[];
  /** Hex world (WP-7): the paid T2 extract — the user's channel or refusal, the flare mark for the whole tile. */
  evac?: EvacEvMsg[];
  /** Hex world (WP-8): personal gate refusals (`ev {t:"gate", slot, deny, have?, need?, waitMs?}`, HW §7.2). */
  gate?: GateEvMsg[];
  /**
   * Hex world (WP-8, HW §7.1 «Gate watch»): while the recipient's arrival shield holds, strangers who stood within
   * GATE.WATCH_PX of its gate for GATE.WATCH_MS — minimap dots, stride 2 [x, y]. Information, not power.
   */
  gw?: number[];
  /**
   * Hex world (WP-10, HW §9.5, §14): personal resource notices — `{t:"res", def, qty}` (a grant), `{t:"res_full"}`
   * (no room for the round's unit), `{t:"res_quota"}` (the side's quota), `{t:"res_ch"}` (an event channel).
   */
  res?: import("./resource-events.js").ResEvMsg[];
  /**
   * Hex world (WP-10, HW §9.5 `OIL.SPOTLIGHT`): after OIL.SPOTLIGHT.AFTER_MS of a contested pump, every EVERY_MS, to everyone
   * within the zone + RADIUS_PX — the holders' positions through the fog, stride 2 [x, y], no HP, no ids (the latest set).
   */
  spot?: number[];
}

/**
 * A gate refusal for the raider (HW §7.2): gateDenyLabel builds the text. `kit_light` — have = stake, need =
 * GATE.KIT_CENTS of the tier; `guild_limit` — have = seats the side holds, need = its quota; `reserve_cooldown` —
 * waitMs until the next reserve.
 */
export interface GateEvMsg {
  t: "gate";
  slot: number;
  deny: GateDeny;
  have?: number;
  need?: number;
  waitMs?: number;
}

/**
 * The paid T2 extract (HW §8.1; WP-7):
 * - "start": your paid channel runs until match clock `until` (your evac flare is burnt);
 * - "flare": someone lit a flare at (x, y): the mark shows to the whole tile until `until` (EVAC.PAID.REVEAL_MS);
 * - "no_flare": you stand in the paid extract without an evac flare;
 * - "used_up": every paid extract of this tile cycle is used (`left` 0).
 */
export interface EvacEvMsg {
  e: "start" | "flare" | "no_flare" | "used_up";
  x: number;
  y: number;
  until?: number;
  left?: number;
}

/**
 * In-raid objective notice (objectives.ts), personal unless noted:
 * - "locked": F at a locked gate without its key (i = lock id) → "Requires: <key>";
 * - "unlock" / "crack": a channel started (i = lock id / container index, at = match clock it ends);
 * - "stop": the running channel broke (damage, moved, died …);
 * - "unlocked": gate i is open now (to the unlocker, those who see them, and humans that come near
 *   the gate before its public BattleState.lockState flag catches up);
 * - "cracked": safe i is cracked (to the cracker);
 * - "found": hidden cache i (1-based) is within sight for the first time (to the finder only).
 */
export interface ObjMsg {
  e: "locked" | "unlock" | "crack" | "stop" | "unlocked" | "cracked" | "found";
  i: number;
  at?: number;
}

/** A boss reached phase 2 ("phase2") or radioed for reinforcements ("call"). */
export interface BossEvMsg {
  k: BossKind;
  e: "phase2" | "call";
}

/**
 * One counted XP action of the recipient (raidXpGain): k = the XP line, xp = what it adds to the
 * in-raid estimate (0 = capped, e.g. past XP.CONTAINER_MAX containers), n = this entry's count of
 * that line so far. The running estimate is SelfState.raidXp; the settled XP comes at exit.
 */
export interface XpMsg {
  k: RaidXpKey;
  xp: number;
  n: number;
}

/** Quantise an angle to 2π/64 (HitMsg.fa): enough for a damage arc, too coarse to aim with. */
export function quantizeFa(angle: number): number {
  const step = (Math.PI * 2) / 64;
  return Math.round(angle / step) * step;
}
