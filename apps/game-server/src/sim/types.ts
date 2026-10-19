/**
 * Types shared by the simulation modules. Everything here is plain data: the Colyseus room is a
 * thin wrapper around the simulation, so nothing in sim/ may depend on networking.
 *
 * Routing is by rosterIndex everywhere (critique "Event and sound recipients"): sessionIds change on
 * reconnect, roster indexes never do. Messages that go to clients still carry sessionIds (that is
 * what the client knows entities by).
 */

import type { FoundBook } from "./found.js";
import type { GateChannel, TransitHold } from "./gates.js";
import type { FirstCrossingState } from "./first-crossing.js";
import type { Trail } from "./lag-comp.js";
import type { HitRing } from "./recap.js";
import type {
  BoomMsg,
  BossEvMsg,
  LegBossHit,
  EmoteEvMsg,
  PingEvMsg,
  DeathRecap,
  EvacEvMsg,
  ObjMsg,
  XpMsg,
  BossKind,
  GrenadeMsg,
  HitMsg,
  InputSample,
  InvErrMsg,
  ItemLike,
  KillMsg,
  LoadoutSnapshot,
  MatchEndReport,
  MatchSummaryMsg,
  OutcomeMsg,
  Player,
  PlayerExitReport,
  SelfState,
  ShotMsg,
  SlotKey,
  SoundKind,
  SettledItem,
  SoundMsg,
  WeaponId,
  ReplayWorldEv,
  GateEvMsg,
  LegKill,
  TransitMsg,
  TransitSnapshot,
  ResEvMsg,
} from "@extract/shared";

/**
 * One human seat of a match (NPC MODEL v5: the roster is humans only; NPCs are created by the match
 * itself from the map's boss spots and NPC posts and never appear here).
 */
export interface RosterEntry {
  /** The player's userId (null only in pre-v5 rosters). */
  userId: string | null;
  nickname: string;
  /**
   * @deprecated v5 has no player-bots. Absent or false; battle-room.sanitizeRoster rejects a roster
   * with `isBot: true` and Match skips such entries (pre-v5 benches / tools).
   */
  isBot?: boolean;
  /** Locked loadout id from the JoinTicket; "" = free kit. */
  loadoutId?: string;
}

/**
 * Where a known unique uid came from (ledger, inventory memo §2.6). Loot v2 (sim/mint.ts): "mint" = a
 * unique the room's tradable budget paid for, "field" = a Worn field find outside the budget; both are
 * reported in PlayerExitReport.finds when extracted, so the web creates them. "first_raid" = minted for
 * a first raider's personal crate (first-raid.ts): reported in PlayerExitReport.firstRaidFound only
 * when that raider extracts it (the web creates it bound). "pool" = a legacy roster allocation (tests,
 * the harness); "minted" = a demo-mode CHEST_TABLES roll (never persisted).
 */
export type UidOrigin = "loadout" | "pool" | "minted" | "mint" | "field" | "first_raid";
/**
 * How one life of a known uid left the match; every life ends in exactly one of these.
 * "expired" = vanished with a corpse / player-dropped ground item (MatchEndReport.expired; addendum
 * A6; loot v2: destroyed on the web). "destroyed" = armor at 0 or a weapon worn to 0 on the way out.
 */
export type UidResolution = "extract" | "lost" | "destroyed" | "left" | "expired"
  /** Hex world (WP-8, HW §7.6 H3): it left through a gate with its carrier (W moved it to room B). */
  | "transferred";

/** WORLD v6 (spec §3.4): one admitted entry (web raids/enter accepted) to put on the map. */
export interface EntryInit {
  entryId: string;
  userId: string;
  nickname: string;
  /** "" = free kit. */
  loadoutId: string;
  guest: boolean;
  level: number;
  snapshot: LoadoutSnapshot | null;
  /**
   * Party (shared party.ts, JoinTicket.partyId): no damage between runtimes of the same party,
   * S2C.PARTY positions. Absent / "" = solo.
   */
  partyId?: string;
  /** Party drop this entry follows (JoinTicket.dropId): spawn next to the drop's first member (spawn.ts). */
  dropId?: string;
  /**
   * Alpha (JoinTicket.tutorial): the player's first raid ever — the first-raid quest chain
   * (first-raid.ts; a solo entry also gets a quiet spawn, spawn.ts pickFirstRaidSpawn).
   */
  tutorial?: boolean;
  /** Equipped skin id (JoinTicket.skin) → Player.skin. */
  skin?: string;
  /** Guild tag (EntryResponse.guild) → Player.guild: "[TAG] Nick" over the head, in the kill feed. */
  guild?: string;
  /** Hex world (WP-7): the session's side (EntryResponse.side), counted by side in the heartbeat. */
  side?: string;
  /** Hex world (HW §10.5): tiers this session was credited on already (WP-8: from the TransitSnapshot). */
  creditedTiers?: number;
  /** Hex world (WP-8, HW §7.2, §8.5): the newcomer's gate flags from raids/enter (SelfState.gateFlags). */
  gateFlags?: number;
  /** `First crossing` runs for this session (EntryResponse.firstCrossing). */
  firstCrossing?: boolean;
  /** The session's guild snapshot (EntryResponse.guildId): carried in the TransitSnapshot. */
  guildId?: string;
}

/**
 * Per-player server-only bookkeeping (input queue, trigger edges, report lists). The public Player
 * and the owner-only SelfState are referenced directly: a reconnect re-keys the Player inside
 * state.players but keeps the same instance, and the self entry key (p<rosterIndex>) never changes.
 */
export interface PlayerRuntime {
  /** Current key in state.players: the client's sessionId once connected, "pending<i>" before; NPCs "npc<i>". */
  id: string;
  rosterIndex: number;
  /** BattleState.self key: selfKeyOf(rosterIndex). */
  selfKey: string;
  userId: string | null;
  nickname: string;
  /** Boss, guard or marauder (Player.role != NPC_ROLE.NONE): no client, no reports, never a "player". */
  isNpc: boolean;
  /** @deprecated alias of isNpc (pre-v5 benches read it); v5 has no player-bots. */
  isBot: boolean;
  /**
   * NPC dormancy (npc.ts, NPC.WAKE_PX): no living human near and no squad alert, so the NPC does
   * not think, move, listen or run vision as a viewer (it stays a target). Always false for humans.
   */
  dormant: boolean;
  /**
   * NPC viewers: sight cap of their vision row (npc.ts sets it each decision): NPC.VIEW_RANGE_CAP
   * while calm, NPC.VIEW_RANGE_ALERT while its squad is alerted or it is under fire. Humans: unused.
   * The value is a calm / alert flag: the sight shape is NPC_SIGHT_CALM / NPC_SIGHT_ALERT (vision.ts).
   */
  viewCap: number;
  connected: boolean;
  /**
   * Humans: wall ms (Match.now) since the runtime has been without a client — its admission until the
   * first attach, or its last detach; -1 while connected. Bounds how long it holds a seat (WORLD.IDLE_SEAT_MS).
   */
  idleSince: number;
  /** Match clock of the last damage this runtime dealt or took (disconnect shelter: "in combat"). */
  combatAt: number;
  /**
   * Disconnect shelter (WORLD.DISCONNECT_SHELTER_MS, Match.detach): match clock when it ends, or -1
   * when not sheltered. A sheltered human is hidden from every vision row, takes no damage, does not
   * stop bullets and its extraction channel is paused.
   */
  shelterUntil: number;
  /** Match clock of the last INV_ERR "rate" sent to this client (at most one per second, security audit). */
  rateErrAt: number;
  loadoutId: string;
  /** Player level at raid start (LoadoutSnapshot.level; 0 for free kit / NPCs): dog tag value, XP. */
  level: number;
  pub: Player;
  self: SelfState;

  queue: InputSample[];
  /** Highest seq ever queued; older or repeated samples are replays and are dropped. */
  lastQueuedSeq: number;
  /** Movement time the player has earned but not yet spent (anti speed-hack budget). */
  allowanceMs: number;

  triggerHeld: boolean;
  /** A trigger press (rising edge) not yet turned into a shot; expires after PRESS_BUFFER_MS. */
  pressPending: boolean;
  pressAt: number;
  nextFireAt: number;
  /**
   * Match clock of the last shot (vision: muzzle flash / bush reveal). A weapon without a flash
   * (crossbow) sets it VISION.FLASH_MS in the past: the bush reveal applies, the flash never does.
   */
  lastShotAt: number;
  /** Weapons v2: earliest match clock of the next grenade throw (GRENADE.COOLDOWN_MS). */
  nextThrowAt: number;
  /**
   * Weapons v2: a C2S.THROW waiting for its place in the input stream (Match.requestThrow): it runs
   * right after the input `seq` is applied (or once the queue drains), from the post-input position,
   * exactly where the client's prediction threw it.
   */
  pendingThrow: { a: number; d: number; seq: number } | null;
  /** Match clock when the player's position last changed (NPCs / vision: "standing still in a bush"). */
  movedAt: number;
  /** Position at the start of the current step (vision lead eye: velocity). */
  prevX: number;
  prevY: number;
  vx: number;
  vy: number;
  /**
   * Lag compensation (lag-comp.ts): NPCs keep their recent end-of-tick positions (null until the
   * first one), and a human's last applied input says how far back its client drew the world.
   */
  trail: Trail | null;
  rewindMs: number;
  /** Non-roll travel since the last footstep sound (sound.ts). */
  stepAcc: number;
  /** Part of stepAcc covered by non-walk inputs: a step is quiet only when all of it was walked. */
  stepRunAcc: number;
  /**
   * Facing the server vision cone uses (vision.ts): follows input aim at most VIEW_TURN_PER_INPUT
   * per input, so flipping aim every input cannot sweep the cone around the whole circle.
   */
  viewAim: number;
  /** Player.aim value viewAim last followed (an aim set outside the input path snaps the cone). */
  viewAimSrc: number;
  /** Human exit report held back while this player's own bullets are still in flight (match.ts). */
  exitHeld: boolean;
  /** Last other player who damaged this one, and when (NPCs return fire during the peace window). */
  lastHitBy: PlayerRuntime | null;
  lastHitAt: number;
  /** Weapon slot the running reload belongs to (the active slot when it started). */
  reloadKey: SlotKey | "";
  nextExtractSoundAt: number;
  nextSearchSoundAt: number;
  /** Search session (WP-B containers.ts); null = not searching. */
  search: { key: string; readyAt: number } | null;
  /** INV_* token bucket (SEARCH.OPS_PER_SEC). */
  opsBucket: { tokens: number; at: number };

  /** Uniques that hit 0 durability during the raid (armor fully used up). */
  destroyed: ItemLike[];
  /** Death: uniques that survived the break roll and stay on the map for others. */
  dropped: ItemLike[];
  /** RaidStats: bossKills = bosses killed, npcKills = marauders + guards killed, guardKills = the guards among them (v5). */
  stats: { shotsFired: number; dmgDealt: number; containersSearched: number; corpsesSearched: number; bossKills: number; npcKills: number; guardKills: number; hotContainers?: number; objectives?: number };
  killedBy: string;
  /** Set once the player left the map (extract / death / timeout). NPCs get one too (never posted). */
  exitReport: PlayerExitReport | null;
  outcome: OutcomeMsg | null;

  // ---- WORLD v6 (spec §3.4). Legacy roster humans and NPCs: "", 0, false, [], null, [], 0, false.
  /** Entry id minted by the web (one stay of one user on the map); "" for roster humans and NPCs. */
  entryId: string;
  /** Match clock at admission (roster humans 0): NPC peace window, XP onMapMs, extract arm. */
  enteredAtMs: number;
  /** Guest entry (no dog tag on death, DOG_TAG.GUEST_TAG). */
  guest: boolean;
  /** userIds of humans this runtime killed (PlayerExitReport.victims). */
  victims: string[];
  /** userId of the human who killed this one (dog tag SettledItem.by); null otherwise. */
  killerUserId: string | null;
  /** Loot v2 weapon wear: uids of the weapons that fired this raid (extraction.ts applyWeaponWear). */
  firedUids: Set<string>;
  /** Loot v2: uids of the weapons that wore out to 0 on the way out (PlayerExitReport.wornOut). */
  wornOut: string[];
  /** GS P-2: fungible units this human found here (sim/found.ts; created on the first find). */
  found?: FoundBook;
  /** The web applied this entry's exit (the room merges the receipt into the outcome). */
  exitSettled: boolean;
  /**
   * Party of this entry from its admission ticket ("" = solo, NPCs, roster humans). Runtimes with the
   * same non-empty partyId never damage each other (partyMates) and get S2C.PARTY. A rejoin keeps it.
   */
  partyId: string;
  /** Party drop this entry was admitted with ("" = none). */
  dropId: string;
  /** Alpha: admitted for the player's first raid (JoinTicket.tutorial): the quest chain runs (first-raid.ts). */
  firstRaid: boolean;
  /** Alpha: a client of this entry joined on touch controls (PlayerExitReport.touch). */
  touch: boolean;
  /**
   * Hex world (WP-7, HW §7.8): how many runtimes this index had before this one (0 = its first). A
   * reused index suffixes the sessionId, corpse id and dog tag ref with it.
   */
  life?: number;
  /** Hex world (HW §9.4): the session's side from raids/enter (EntryResponse.side): seats by side in the heartbeat. */
  side?: string;
  /** Hex world: match clock of the last paid-extract refusal notice (no flare / used up), one per EVAC_NOTICE_MS. */
  paidNoticeAt?: number;
  /** Hex world (HW §5.2, §7.4): wall ms (Match.now) of the last input, admission or attach — seat holding and active sessions. */
  lastInputAt?: number;
  /**
   * Hex world (HW §10.5): tiers whose budget this session was credited on (bit 1 << tier); a second tile
   * of the same tier adds nothing. WP-8 carries it across gates (TransitSnapshot.creditedTiers).
   */
  creditedTiers?: number;
  /** Walking speed multiplier of an NPC's inputs (1; the Warden's dash, boss-fight.ts). Humans: always 1. */
  moveMult: number;
  /** Bosses whose trophy this human earned this raid (PlayerExitReport.bossTrophies). */
  bossTrophies: Set<BossKind>;
  /** Bosses only: humans who damaged it this life (party trophy, boss-fight.ts). */
  bossDamagers: Set<PlayerRuntime> | null;
  /** Death recap (recap.ts): ring buffer of the last hits taken (created on the first hit). */
  hits: HitRing | null;
  /** Death recap of this human's death (recap.ts buildRecap), put into the OutcomeMsg. */
  recap: DeathRecap | null;
  // ---- Hex world, gates and hops (WP-8, docs/HEX_WORLD.md §7). Absent = none (NPCs, the Steppe).
  /** The running gate channel (sim/gates.ts). */
  gate?: GateChannel | null;
  /** Frozen in a gate: the hop is being committed (hidden, unhurt, no input; not in the rejoin maps). */
  transit?: TransitHold | null;
  /** Left through a gate (its hop committed): no participant of this room, its index parked. */
  hopped?: boolean;
  /** The session's leg in this room (raid_entries.leg_no at its arrival; 0 = the lobby entry). */
  legNo?: number;
  /** Time on the map of the session's earlier legs (TransitSnapshot.sessionMs), ms. */
  sessionMsBefore?: number;
  /** This leg's kills with the victims' sessions (PlayerExitReport.victimKills; raid_kills). */
  victimKills?: LegKill[];
  /**
   * This leg's boss lives (TransitLeg.bossHits / PlayerExitReport.bossHits; raid_boss_hits): the bosses this human
   * killed with their damage shares (death.ts: rt.bossDmg; share 1 for a kill without a damage book).
   */
  bossHits?: LegBossHit[];
  /** The session's gate arrivals so far (TransitSnapshot.arrivals, `<tile>#<cycle>`): GATE.MAX_ARRIVALS locally. */
  arrivals?: string[];
  /**
   * The in-raid XP counts of the session's earlier legs (TransitSnapshot.xp): xp.ts caps containers, objectives and the
   * kills of one victim over the whole session, as the web settles it (plan §5 п. 565).
   */
  xpBase?: { containers: number; objectives: number; victims: string[] };
  /** Match clock of the last damage between this human and another human (GATE.COMBAT_LOCK_MS). */
  pvpAt?: number;
  /** C2S.READY seen (the arrival shield counts GATE.SHIELD_READY_MS from it, once). */
  readySeen?: boolean;
  /** The gate slot this runtime arrived through (Gate watch: no watcher of its own gate); undefined = the lobby. */
  arrivedSlot?: number;
  /** Slot of the last gate refusal (the commit's "failed" goes to the same gate). */
  lastGateSlot?: number;
  /** `First crossing` (sim/first-crossing.ts). */
  fc?: FirstCrossingState | null;
  /** The session's guild snapshot (EntryResponse.guildId / TransitSnapshot.guildId). */
  guildId?: string | null;
  /** The newcomer's gate flags at the lobby entry (carried across gates). */
  arrivalSnapshot?: TransitSnapshot | null;
  // ---- Hex world resources (WP-10, HW §9.8–§9.9)
  /** Death: the resource units that broke (PlayerExitReport.resBroken). */
  resBroken?: Array<{ ev: string; seqs: number[] }>;
  /** Bosses only: the damage of each human to this HP life (GS P-6 shares, LegBossHit.dmgBps); cleared by the HP reset. */
  bossDmg?: Map<PlayerRuntime, number> | null;
  /**
   * An event object standing as a brainless NPC (the convoy truck, the vault drill; sim/resource-events.ts): shootable,
   * but its death is the event's — no kill credit, no XP, no body (death.ts).
   */
  eventObject?: boolean;
  /** WP-10: an event object's hit radius (EVENT_OBJECT.hitR: bullets meet the drawn truck / drill), else PLAYER.RADIUS. */
  hitR?: number;
}

export interface Bullet {
  owner: PlayerRuntime;
  weapon: WeaponId;
  x: number;
  y: number;
  dx: number;
  dy: number;
  speed: number;
  remaining: number;
  damage: number;
  /** Rarity of the weapon that fired it (death recap). */
  rarity: number;
  /** NPCs are tested where the shooter's client drew them, this long ago (lag-comp.ts; 0 = now). */
  rewindMs: number;
}

/**
 * Sim → room events. audience.ts turns the routable ones (shot / hit / kill / chest / sound / snd)
 * into one EventsMsg per client per tick; the rest are personal sends or web reports.
 */
export type MatchEvent =
  /** `src` = shooter rosterIndex. */
  | { type: "shot"; src: number; msg: ShotMsg }
  /**
   * `src` = shooter rosterIndex or -1; `fa` = angle target → shooter (target's copy only); `area` =
   * the blast centre of an area hit (grenade): an attacker who does not see the target gets only a
   * position-less "hit confirmed" copy (audience.ts), never the target's id or spot.
   */
  | { type: "hit"; src: number; target: number; msg: HitMsg; fa: number | undefined; area?: { x: number; y: number } }
  /** `src` = killer rosterIndex or -1 (audience: NPC deaths below boss go to the killer only). */
  | { type: "kill"; src: number; msg: KillMsg }
  /** A static container (MapData.containers index) was opened by roster `src`. */
  | { type: "chest"; src: number; idx: number }
  /** A raw sound at a world position (sound.ts emitSound); radius before env.hear. */
  | { type: "sound"; src: number; kind: SoundKind; x: number; y: number; radius: number; variant: number }
  /** A per-listener sound payload built by deliverSounds (WP3). */
  | { type: "snd"; to: number; msg: SoundMsg }
  /** Weapons v2: a grenade for one recipient (grenade.ts already applied the visibility rules). */
  | { type: "nade"; to: number; msg: GrenadeMsg }
  /** Boss fight beat (phase 2, reinforcement call) for one human in the boss's arena (boss-fight.ts). */
  | { type: "boss"; to: number; msg: BossEvMsg }
  /** Weapons v2: a grenade blast for one recipient. */
  | { type: "boom"; to: number; msg: BoomMsg }
  /** In-raid XP the recipient earned (xp.ts creditRaidXp): personal, to that player only. */
  | { type: "xp"; to: number; msg: XpMsg }
  /** In-raid objective notice (objectives.ts): personal, to that player only. */
  | { type: "obj"; to: number; msg: ObjMsg }
  /** Hex world (WP-7): a paid T2 extract notice for one recipient (extraction.ts chose them). */
  | { type: "evac"; to: number; msg: EvacEvMsg }
  /** Hex world (WP-8): a gate refusal for one raider (sim/gates.ts). */
  | { type: "gate"; to: number; msg: GateEvMsg }
  /** Hex world (WP-10): a personal resource notice (sim/resource-events.ts: a grant, no room, the quota, a channel). */
  | { type: "res"; to: number; msg: ResEvMsg }
  /** Hex world (WP-8): Gate watch dots for a shielded newcomer (sim/gates.ts). */
  | { type: "gatewatch"; to: number; pts: number[] }
  /** WP-10 (HW §9.5 OIL.SPOTLIGHT): the contested pump's holders through the fog, to one recipient in its reach. */
  | { type: "spotlight"; to: number; pts: number[] }
  /** Hex world (WP-8): the hop is committed — S2C.TRANSIT to that raider, then close 4106 (battle-room.ts). */
  | { type: "transit"; to: number; userId: string; msg: TransitMsg }
  /**
   * Hex world (WP-8, plan §5 п. 570): W closed the hop before room B placed the session (B ended or was voided first,
   * or the snapshot did not add up) — no ticket; the client is closed NOT_IN_WORLD `crossing_closed` (battle-room.ts).
   */
  | { type: "hopSettled"; to: number; userId: string }
  /** Add / remove a `loot` entry to / from one client's StateView (WP-B search sessions). */
  | { type: "view"; to: number; op: "add" | "remove"; key: string }
  | { type: "outcome"; to: number; msg: OutcomeMsg }
  /** A human left the map: POST /api/raids/exit. */
  | { type: "exit"; report: PlayerExitReport }
  | { type: "invErr"; to: number; msg: InvErrMsg }
  /**
   * WORLD v6: the event boss died (POST /api/world/event). `by` = killer nickname, "" if not a human;
   * byUserId = the killer's userId when a registered (non-guest) human, else null.
   */
  | { type: "world"; kind: "boss_killed"; boss: BossKind; by: string; byUserId: string | null }
  /** WORLD v6 map event transition (world-events.ts): replay only, clients read BattleState.wev. */
  | { type: "wev"; ev: ReplayWorldEv; n: number; x: number; y: number; r: number; zone: string }
  /** WORLD v6 combat signals for one listener (world-events.ts already quantized them): [sector, band]…. */
  | { type: "fight"; to: number; msg: number[] }
  /** A party ping by roster `src` (comms.ts): the pinger and its party mates only (audience.ts). */
  | { type: "ping"; src: number; msg: PingEvMsg }
  /** An emote by roster `src` (comms.ts): itself, those who see it, its party mates (audience.ts). */
  | { type: "emote"; src: number; msg: EmoteEvMsg }
  | { type: "ended"; report: MatchEndReport; summary: MatchSummaryMsg };

/** Accepted loadouts by userId (legacy roster mode; world entries come through addHuman). */
export type LoadoutMap = ReadonlyMap<string, LoadoutSnapshot>;
