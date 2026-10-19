/**
 * Game server ↔ web API payloads (HMAC-signed, headers in constants.ts HEADERS) and the personal
 * outcome message. WORLD v6 flow (spec §2.6; no matchmaking):
 *   web: POST /api/world/join locks the loadout → JoinTicket{loadoutId, matchId, entryId}
 *   directory opens a shard → POST /api/raids/open (ShardOpenRequest, idempotent per matchId)
 *   battle room admission → POST /api/raids/enter (EntryRequest, idempotent per entryId)
 *   each human leaving the map → POST /api/raids/exit (PlayerExitReport keyed by entryId)
 *   event boss killed → POST /api/world/event (WorldEventReport)
 *   wipe → POST /api/raids/end (MatchEndReport)
 * Every unique uid appears in exactly one report per life (server ledger invariant). One uid may
 * live several lives in one match (extract X, re-enter with X).
 */

import type { ExitTelemetry } from "./integrity-rules.js";
import type { InflightHop, LegBossHit, LegKill } from "./hop.js";
import type { WorldPhase } from "./constants.js";
import type { XpLine } from "./economy.js";
import type { InvErrCode, LoadoutEntry, LoadoutErrCode, SlotKey } from "./inventory.js";
import { BOSS_KINDS, type BossKind, type MapId } from "./map/types.js";
import type { MintClass } from "./tile-loot.js";

/**
 * How a human left the map. "timeout" = legacy roster matches only; "mia" = WORLD v6: still on the
 * map (connected or not) at the wipe — everything carried is destroyed (loot v2, HW §10.12).
 */
export type ExitType = "extract" | "dead" | "timeout" | "mia";

/** One item in a report or snapshot (uid "" = fungible). Replaces v1 ItemRef. */
export interface SettledItem {
  uid: string;
  def: string;
  qty: number;
  rarity: number;
  /** Weapons 0..100 %, armor absorb points (convert with armorPct at the API boundary). */
  dur: number;
  /** Dog tag: victim nickname. */
  label?: string;
  /** Dog tag: victim level. */
  lvl?: number;
  /** Dog tag: victim userId (resolved by the server from InvItem.ref; absent for guest victims). */
  victim?: string;
  /**
   * WORLD v6 (D22) dog tag: the killer's userId (server-resolved). Full price only when it equals
   * the extracting user; anyone else gets DOG_TAG.NON_KILLER_MULT.
   */
  by?: string;
  /**
   * GS P-2 on a fungible line of an extract (junk; resources with WP-10): how many of `qty` units the extractor first
   * took from the game this session (game-server sim/found.ts). Absent = an older server: every unit counts.
   */
  foundQty?: number;
}

/** A locked loadout as accepted by raids/enter (EntryResponse.snapshot). */
export interface LoadoutSnapshot {
  loadoutId: string;
  userId: string;
  /** Player level at raid start (dog tag value, XP). */
  level: number;
  /**
   * `bound` (loot v2, HW §10.5): the item is bound (Worn find, repaired, ration, pre-v2 trader gear),
   * so it never counts toward the stake (stakeCentsOf). Absent from an older web = not bound.
   */
  entries: Array<SettledItem & { key: SlotKey; bound?: boolean }>;
}

export type RaidMode = "live" | "demo";

/** One spawned boss and its pool slots (legacy v4/v5 allocation: planAllocation, sim harness). */
export interface RaidBossSlots {
  kind: BossKind;
  /** One entry per slot: the minimum uniqueTierScore wanted (fallback: best available). */
  slots: number[];
}

/** containerLoot key of a boss's pool items (legacy v4 allocation and the sim harness; the older key was "boss"). */
export type BossLootKey = `boss:${BossKind}`;
export function bossLootKey(kind: BossKind): BossLootKey {
  return `boss:${kind}`;
}
/** The boss kind of a containerLoot key, or null for container keys / the legacy "boss". */
export function bossKindOfLootKey(key: string): BossKind | null {
  if (!key.startsWith("boss:")) return null;
  const k = key.slice(5);
  return (BOSS_KINDS as readonly string[]).includes(k) ? (k as BossKind) : null;
}

/** Game server → web at process boot (POST /api/raids/void-orphans, HMAC-signed). */
export interface GameServerBoot {
  /** Stable id of this deployment (env GAME_SERVER_ID, default "default"). */
  serverId: string;
  /** Random per process: raids of the same serverId with another instanceId are orphans. */
  instanceId: string;
  /** Wall-clock ms of the boot. */
  bootedAt: number;
}

export interface VoidOrphansResponse {
  voided: string[];
}

/** Per-raid stats for XP / quests. */
export interface RaidStats {
  shotsFired: number;
  dmgDealt: number;
  containersSearched: number;
  corpsesSearched: number;
  bossKills: number;
  /** NPC MODEL v5: marauders + guards killed (bosses count in bossKills). Optional for older servers. */
  npcKills?: number;
  /** The guards among npcKills (XP_GUARD instead of XP_NPC). Optional for older servers (then 0). */
  guardKills?: number;
  /**
   * WORLD v6: the containersSearched (within XP.CONTAINER_MAX) searched inside an active hot zone;
   * their container XP pays × HOT.XP_MULT. Optional for older servers (then 0).
   */
  hotContainers?: number;
  /**
   * In-raid objectives done this entry (objectives.ts): rooms unlocked, safes cracked, hidden caches
   * opened; XP.OBJECTIVE each up to XP.OBJECTIVE_MAX. Optional for older servers (then 0).
   */
  objectives?: number;
}

/** Sent once per human as soon as they leave the map. */
export interface PlayerExitReport {
  matchId: string;
  userId: string;
  exit: ExitType;
  atMs: number;
  kills: number;
  /** Player level at raid start (echo of LoadoutSnapshot.level; XP). */
  level: number;
  /** Extract only: everything carried (non-FREE), incl. junk and dog tags. */
  extracted: SettledItem[];
  /** Death: uniques that broke. Timeout / MIA: everything carried. Loot v2: all of them are destroyed. */
  lost: SettledItem[];
  /** Durability hit 0 during the raid (armor fully absorbed). */
  destroyed: SettledItem[];
  stats: RaidStats;
  /**
   * WORLD v6: this entry (one stay of one user on the map, minted by the web). World matches always
   * set it; the web settles only reports that carry it (no entryId → 409 unknown_entry). Optional
   * because legacy roster matches (sim tests, the loot-yield harness) build reports without it.
   */
  entryId?: string;
  /** WORLD v6: cycle clock at admission (onMapMs = atMs − enteredAtMs). */
  enteredAtMs?: number;
  /** WORLD v6: userIds of humans this entry killed (guests included; the web filters). */
  victims?: string[];
  /** @deprecated pre-v2 servers only (the lost pool's unplaced entry items); loot v2 never sends it. */
  unplaced?: SettledItem[];
  /** The entry joined on touch controls (BattleJoinOptions.touch): the Alpha Pass "phone" tester task. */
  touch?: boolean;
  /**
   * Bosses this entry killed, or helped kill as a party mate of the killer who damaged it
   * (BOSS_FIGHT): the web grants bossTrophyId(kind) at settlement. Optional for older servers.
   */
  bossTrophies?: BossKind[];
  /**
   * Death only: who killed this entry (a human's nickname or an NPC's role display key) and the
   * killer's NPC_ROLE (0 = human), for the after-raid card's "Killed by" line. Optional.
   */
  killedBy?: string;
  killedByRole?: number;
  /**
   * @deprecated pre-v2 servers (ALPHA LOOT): uids in `extracted` the server minted this match. Loot v2
   * sends `finds`; the web creates an alphaFound uid without a `finds` entry BOUND (unbudgeted).
   */
  alphaFound?: string[];
  /**
   * Loot v2 (HW §10.5–§10.8, §10.16): the uniques in `extracted` the game created this match — budget
   * mints and Worn field finds — with their find record. They have no web item row yet: the web
   * creates them in the extractor's stash (origin 'mint'), bound when `cls` is "worn" or past the
   * player's BUDGET.DAILY_TRADABLE_SOFT_CAP. Optional for older servers.
   */
  finds?: ExitFind[];
  /**
   * Loot v2 (HW §10.12): uids of the weapons in `extracted` that fired this raid; their durability in
   * `extracted` already carries ITEM_SINKS.WEAPON_WEAR_PER_RAID. A weapon worn to 0 is in `destroyed`
   * and listed in `wornOut` instead. Optional for older servers.
   */
  fired?: string[];
  /** Loot v2: uids in `destroyed` that wore out (weapon wear to 0, item_events reason wear_zero). */
  wornOut?: string[];
  /**
   * First raid (first-raid.ts): uids in `extracted` the server minted for THIS entry's personal crates
   * (the starter gun, the basic backpack). Never listed for anyone else who extracts them. No web item
   * row yet: the web creates them in the extractor's stash BOUND (never listed on the market).
   * Optional for older servers.
   */
  firstRaidFound?: string[];
  /**
   * First raid (first-raid.ts): the entry ran the quest chain; QUEST_STEPS index of the step it was
   * on when it left (0 = the starter crate not even searched … 4 = only the extract left; with exit
   * "extract" the chain is complete). FTUE funnel only. Absent for every other entry.
   */
  firstRaid?: number;
  /**
   * Integrity (WP-13, GS §8.3 A-11): the entry's input, aim, reaction, accuracy and route counters
   * (sim/telemetry.ts), stored in raid_exits.telemetry. Optional for older servers.
   */
  telemetry?: ExitTelemetry;
  // ---- Hex world (WP-8, HW §7.5): a report holds only ITS leg (the room's own counters); W sums the legs.
  /**
   * The kills of this leg with the victim's session and the kill time (GS P-7 reads them instead of guessing the
   * victim's entry from its death report; raid_kills rows). Absent from an older server: `victims` only.
   */
  victimKills?: LegKill[];
  /** The session's leg in this room (raid_entries.leg_no at the arrival; 0 = the lobby entry). */
  legNo?: number;
  /** Ms on tiles T1..T4 in this leg. */
  tierMs?: [number, number, number, number];
  /** Boss damage shares of this leg (P-5). */
  bossHits?: LegBossHit[];
  /**
   * `First crossing` (HW §8.5): the quest's step when the session left (3 = done: crossed to T2, opened the marked
   * containers, came back to T1 and extracted — the web grants one bound evac flare once). Absent = not running.
   */
  firstCrossing?: number;
  // ---- Hex world resources (WP-10, HW §9.8–§9.9): resource stacks never ride in extracted / lost (they are not items).
  /** Extract: the resource stacks carried out, each with its units by seq and provenance (in_raid → in_stash). */
  resources?: import("./resource-events.js").ResStack[];
  /** Death: the units that broke (BREAK_CHANCE_ON_DEATH each; → destroyed `break`). The rest stay in the body. */
  resBroken?: Array<{ ev: string; seqs: number[] }>;
}

/** One created unique a player extracted (PlayerExitReport.finds; items.found_* columns). */
export interface ExitFind {
  uid: string;
  /** "mint": the room's tradable budget (HW §10.5); "field": a Worn field find outside it (§10.8). */
  src: "mint" | "field";
  /** Fixed at the first human pick-up (§10.8); field finds are always "worn". */
  cls: MintClass;
  /** The room's tier (Steppe: STEPPE_BUDGET.TIER): items.found_tier, the regulator's class. */
  tier: number;
  /** userId of the first human who picked it up (items.found_by), and that human's entry. */
  by: string;
  entry?: string;
  /** Match clock of that pick-up. */
  atMs: number;
}

/** Loot v2: the room's tradable budget at the wipe (MatchEndReport.mint; nightly mint_conservation). */
export interface MintSummary {
  /** B, slots (BUDGET / STEPPE_BUDGET with the room's mint_mult). */
  budget: number;
  /** Slots spent (Σ slotPrice of the budget mints and their reserves). */
  spent: number;
  /** Budget mints created (≤ BUDGET.HARD_CAP_PER_ROOM). */
  minted: number;
  /** Legendaries minted on the room's token (≤ BUDGET.LEGENDARY_PER_T4_ROOM). */
  legendary: number;
  /** The room hit HARD_CAP_PER_ROOM (logged as mint_overflow). */
  overflow?: boolean;
}

export interface MatchEndParticipant {
  /** null only in reports of pre-v5 servers (bots). */
  userId: string | null;
  nickname: string;
  /** v5: participants are humans only, so always false (kept for older reports and the DB column). */
  isBot: boolean;
  exitType: ExitType;
  kills: number;
}

export interface MatchEndReport {
  matchId: string;
  mapId: MapId;
  matchSeed: number;
  startedAt: number;
  endedAt: number;
  participants: MatchEndParticipant[];
  /** Uniques still on the map: corpses, containers, ground (loot v2: destroyed, reason expire). */
  leftOnMap: SettledItem[];
  /** Demo mode only: uniques the server rolled itself (must be empty in live mode). */
  minted: SettledItem[];
  /**
   * NPC MODEL v5: NPCs that spawned and how many of them humans killed. Optional for older servers.
   */
  npcSummary?: NpcSummary;
  /**
   * @deprecated v5 never produces it (NPCs never break items: noBreak). Still parsed for one release
   * (in-flight / orphan reports of older servers): uniques that broke on a BOT's death → lost pool.
   */
  botLost?: SettledItem[];
  /** @deprecated v5 never produces it (NPCs never wear pool armor). Uniques destroyed on a bot → destroyed. */
  botDestroyed?: SettledItem[];
  /** WORLD v6: the cycle of this shard (worldCycleOf). */
  cycleId?: number;
  /** WORLD v6: shard index within the cycle (0 at launch). */
  shard?: number;
  /** WORLD v6: every materialized entryId of this shard (the web voids unlisted active entries). */
  entries?: string[];
  /**
   * WORLD v6 (addendum A6): uniques that vanished with an expired player corpse or as loose ground
   * items a player dropped / spilled (WORLD.GROUND_EXPIRE_MS / CORPSE_EXPIRE_MS). Loot v2: destroyed
   * (item_events reason `expire`, ref = matchId). Fungibles are destroyed, not listed.
   */
  expired?: SettledItem[];
  /**
   * @deprecated pre-v2 servers: pool items that vanished with an NPC corpse. Loot v2 lists every
   * expired unique in `expired` (destroyed alike).
   */
  expiredToPool?: SettledItem[];
  /** Loot v2: the room's tradable budget account (nightly mint_conservation). Optional for older servers. */
  mint?: MintSummary;
  /**
   * Hex world (WP-8, HW §7.6 «Конец комнаты A с хопами в полёте»): sessions frozen in a gate at the end. The room
   * never turns them MIA itself: W expires a reserved hop (MIA by the attached leg, or void when commit / abort did
   * not reach W for HOP.ABORT_AFTER_MS) and answers a committed one with its transit ticket.
   */
  inflight?: InflightHop[];
  /**
   * Hex world (WP-10, HW §9.9): resource units that expired on the ground or with a body (`expire`); every other unit
   * still in this room at its end is destroyed `mia` (W: all in_raid with match_id = the room).
   */
  resExpired?: Array<{ ev: string; seqs: number[] }>;
}

/** Counts per NPC kind (MatchEndReport.npcSummary). */
export interface NpcCounts {
  boss: number;
  guard: number;
  marauder: number;
}

export interface NpcSummary {
  spawned: NpcCounts;
  killedByHumans: NpcCounts;
}

/**
 * Issued by the web API (POST /api/world/join) and verified by the game server in onAuth.
 * `sig` = hex HMAC-SHA256 over joinTicketPayload() with GAME_SERVER_HMAC_SECRET.
 */
export interface JoinTicket {
  userId: string;
  nickname: string;
  issuedAt: number;
  /** Locked loadout id; "" = free kit. */
  loadoutId: string;
  /** WORLD v6: the shard (match) this ticket admits to. */
  matchId?: string;
  /** WORLD v6: the entry minted by the web at join. */
  entryId?: string;
  /** Party drop this join follows (spawn together, party.ts). Signed; never without partyId. */
  dropId?: string;
  /** The caller's party (≥ PARTY.MIN_SIZE members): no friendly fire, S2C.PARTY. Signed. */
  partyId?: string;
  /**
   * Members of the drop (PARTY.MIN_SIZE..PARTY.MAX_SIZE), only with dropId: the game server holds
   * exactly this many seats for the drop instead of PARTY.MAX_SIZE. Signed.
   */
  dropSize?: number;
  /**
   * Alpha: the player's first raid ever (an account with no settled exit, a guest id with no raid
   * entry): the game server runs the first-raid quest chain for this entry (first-raid.ts: starter
   * crate, marked crates, extract open from the entry). The name predates the chain. Signed.
   */
  tutorial?: boolean;
  /** Equipped character skin (economy.ts COSMETICS kind "skin"): drawn as the raider's tint. Signed. */
  skin?: string;
  /**
   * Hex world (WP-7, HW §8.3, §14): the world server and the tile key ("q,r") of the room the ticket
   * admits to, and the client's protocol version (PROTOCOL_V). Appended at the end and signed only
   * when present, so Steppe tickets keep their exact payload. WP-8 appends `hopId`.
   */
  worldId?: string;
  tileKey?: string;
  protoV?: number;
  /**
   * Hex world (WP-8, HW §7.6 step 6): a one-time transit ticket — the committed hop it admits (nonce = hopId; it lives
   * HOP.TICKET_TTL_MS). Appended last and signed only when present.
   */
  hopId?: string;
  sig: string;
}

/**
 * Payload string that a JoinTicket signature covers:
 * `${userId}.${nickname}.${issuedAt}.${loadoutId}.${matchId ?? ""}.${entryId ?? ""}`, and only when the
 * ticket has party fields, `.${dropId ?? ""}.${partyId ?? ""}` appended after them, and only when it
 * has a drop size, `.${dropSize}` after those. A ticket without party fields signs exactly the old
 * string, so tickets issued before parties stay valid (and party tickets from before dropSize too).
 */
export function joinTicketPayload(t: Omit<JoinTicket, "sig">): string {
  const base = `${t.userId}.${t.nickname}.${t.issuedAt}.${t.loadoutId}.${t.matchId ?? ""}.${t.entryId ?? ""}`;
  const party = !t.dropId && !t.partyId ? base : `${base}.${t.dropId ?? ""}.${t.partyId ?? ""}`;
  const sized = t.dropSize !== undefined && (t.dropId || t.partyId) ? `${party}.${t.dropSize}` : party;
  // Alpha extras: signed only when present, so older tickets keep their exact payload.
  const extras = !t.tutorial && !t.skin ? sized : `${sized}|x.${t.tutorial ? 1 : 0}.${t.skin ?? ""}`;
  // Hex world (WP-7): the room's world and tile and the client's protocol, signed only when present.
  const world = t.worldId === undefined && t.tileKey === undefined && t.protoV === undefined
    ? extras
    : `${extras}|w.${t.worldId ?? ""}.${t.tileKey ?? ""}.${t.protoV ?? ""}`;
  // WP-8: the transit ticket's hop, signed only when present (every older ticket keeps its payload).
  return t.hopId === undefined ? world : `${world}|h.${t.hopId}`;
}

// ---------------------------------------------------------------- WORLD v6: game server → web (HMAC-signed)

/** The event boss of a shard: kind and the MapData zone id of its boss spot. */
export interface WorldBossRef {
  kind: BossKind;
  zone: string;
}

/** POST raids/open: a shard (one Colyseus battle room = one Match = one raids row, kind 'world'). */
export interface ShardOpenRequest {
  matchId: string;
  cycleId: number;
  shard: number;
  roomId: string;
  mode: RaidMode;
  mapId: MapId;
  matchSeed: number;
  /** Wall ms. */
  startsAt: number;
  entryClosesAt: number;
  endsAt: number;
  boss: WorldBossRef | null;
  nextBoss: WorldBossRef | null;
  serverId: string;
  instanceId: string;
  /**
   * Hex world (WP-7, HW §5.4, §5.5, §14): a tile room carries the tile part; a Steppe shard has none.
   * The room key is (worldId, tileKey, tileCycle, reopen); `mapId` is the tile's "hex/<layout>/<q>/<r>"
   * and `cycleId` = `tileCycle`. W checks `mapHash` against the world meta (`layout_mismatch`) and
   * `reopen`: a cycle that already had a room opens again only as `reopen_empty` (HW §5.5).
   */
  tile?: TileOpenFields;
}
/** ShardOpenRequest.tile: the hex part of raids/open (WP-7). */
export interface TileOpenFields {
  worldId: string;
  tileKey: string;
  tileCycle: number;
  layoutId: string;
  mapHash: string;
  /** SITE_KINDS name of the yard set this cycle runs (the planned event's yard, "idle" in a cycle without one). */
  siteKind: string;
  /** 0 = the cycle's first room; n > 0 = the n-th reopen after a host crash (always empty). */
  reopen: number;
  reopenEmpty: boolean;
  protocolV: number;
  /** Public path of the host ("/h1"), where the clients reach the room (raids.host_path). */
  hostPath: string;
}
export interface ShardOpenResponse {
  status: "opened" | "exists";
  autosellMult: number;
  /**
   * Loot v2 (HW §10.15): the regulator's mint_mult for the room's tier (economy_params mint_mult_t<N>;
   * the Steppe: STEPPE_BUDGET.TIER). Absent from an older web = 1.
   */
  mintMult?: number;
  /**
   * Loot v2 (HW §10.5): this room may mint one legendary (BUDGET.LEGENDARY_PER_SERVER_DAY a UTC day,
   * counted by the web). null / absent = none: a legendary draw comes out epic. A replay of the same
   * open returns the same token.
   */
  legendaryToken?: string | null;
  /** Hex world (WP-7): paid extracts left this cycle (T2, EVAC.PAID_PER_CYCLE − uses); absent elsewhere. */
  evacLeft?: number;
  /** Hex world (WP-10): the event plan of the room's cycle (null = no event). */
  plan?: import("./resource-events.js").WorldEventPlan | null;
}

/** POST raids/enter: admission of one entry (idempotent per entryId; replays return the stored response). */
export interface EntryRequest {
  matchId: string;
  entryId: string;
  userId: string;
  /** "" = free kit. */
  loadoutId: string;
  /** Cycle clock at admission (stored; replays reuse it). */
  atMs: number;
  /** Match.poolTargetCount(). */
  targets: number;
  /** The event boss of this shard is alive. */
  bossAlive: boolean;
  /** Hex world (WP-7): the ticket's signed party (raid_entries.party_id, the side of a guildless member). */
  partyId?: string;
}
export type EntryRejectReason =
  | "not_locked" | "wrong_user" | "expired" | "already_active" | "entry_limit" | "shard_closed"
  /** Hex world (WP-7, HW §7.4): no seat on the tile, or the side's quota is used up. */
  | "tile_full" | "side_full";
export interface EntryResponse {
  status: "accepted" | "rejected";
  reason?: EntryRejectReason;
  /** null = free kit. */
  snapshot: LoadoutSnapshot | null;
  /** Always the user's level (0 for guests): dog tags, XP. */
  level: number;
  guest: boolean;
  /** @deprecated the lost pool's release (D18); loot v2 always sends [] (old servers read it). */
  pool: SettledItem[];
  /** @deprecated the lost pool's boss bag (D19); loot v2 always sends []. */
  bossFill: SettledItem[];
  autosellMult: number;
  /**
   * The user's first raid ever, decided at admission (no exit, no other entry that was not voided):
   * the game server runs the first-raid chain only when the ticket asked for it AND this is true.
   * Absent = not a first raid (or an older web).
   */
  firstRaid?: boolean;
  /** The user's guild tag at admission (guild.ts GUILD_TAG_RE), drawn before the nickname. Absent = none. */
  guild?: string;
  /**
   * Hex world (WP-7, HW §9.4): the session's side — its guild id, else the guild of a party mate it
   * dropped with, else "u:<userId>". The host counts seat holders by side for the heartbeat (`by_side`).
   */
  side?: string;
  /** `entry_limit` on a hex tile (ENTRY.FREE_KIT_LIMIT): ms until the next free-kit entry. */
  waitMs?: number;
  /**
   * Hex world (WP-8, HW §7.2, §8.5): the newcomer's gate flags (GATE_FLAG: FIRST_RAID — no gate until the first
   * extraction; NEWBIE — fewer than NEWBIE.RAIDS counted raids). Absent = none.
   */
  gateFlags?: number;
  /** `First crossing` runs for this session (the first extraction is done, the quest's flare not granted yet). */
  firstCrossing?: boolean;
  /**
   * Hex world (WP-8): the session's guild snapshot (raid_entries.guild_id, GS P-1). The host carries it in the
   * TransitSnapshot; W refuses a snapshot whose guild is not the entry's. Absent = none.
   */
  guildId?: string;
}
/** POST /api/world/event. */
export interface WorldEventReport {
  matchId: string;
  cycleId: number;
  kind: "boss_killed";
  boss: BossKind;
  /** Killer nickname ("" = not killed by a raider). */
  by: string;
  /**
   * userId of the killer when a registered raider (a non-guest entry of this shard) killed it; absent
   * for a guest, an NPC or no killer. The web records boss kills on chain under this id only after
   * checking it against the shard's entries (never by nickname alone).
   */
  byUserId?: string;
  atMs: number;
}

// ---------------------------------------------------------------- WORLD v6: web → client

export interface WorldBossDto {
  kind: BossKind;
  name: string;
  zone: string;
  zoneName: string;
  tier: number;
  guards: number;
  status: "alive" | "killed";
  killedBy: string | null;
}
/**
 * GET /api/world/status (public, CDN-cached). Describes the open cycle (the one accepting entries:
 * worldCycleAt, so `phase` is "open" whenever a map runs), plus `closing` = the previous cycle while
 * its map still runs for those already on it (overlapping maps, its last ENTRY_CLOSE_MS).
 */
export interface WorldStatusDto {
  v: 1;
  serverTime: number;
  cycle: number;
  mapNumber: number;
  phase: WorldPhase;
  openAt: number;
  entryClosesAt: number;
  wipeAt: number;
  /** A running world raids row (shard) exists for this cycle. */
  online: boolean;
  /** Active entries of this cycle, over all its shards. */
  humans: number;
  /** Running shards of this cycle (0 while none registered yet). */
  shards: number;
  /** WORLD.CAPACITY × max(1, shards): seats of the maps running now (WORLD.MAX_SHARDS caps shards). */
  capacity: number;
  /**
   * The cycle's event boss (same kind on every shard; each shard runs its own instance): "killed"
   * once it died on every running shard, `killedBy` = the first killer.
   */
  boss: WorldBossDto | null;
  /** The cycle after this one; its map opens when entry here closes (its boss is revealed then). */
  next: {
    cycle: number;
    mapNumber: number;
    openAt: number;
  };
  /** The previous cycle while its map still runs (no new entries; it wipes at `wipeAt`), else null. */
  closing: {
    cycle: number;
    mapNumber: number;
    wipeAt: number;
    /** Raiders still on it (active entries). */
    humans: number;
  } | null;
  last: {
    cycle: number;
    mapNumber: number;
    extracted: number;
    died: number;
    mia: number;
    topKiller: { nickname: string; kills: number } | null;
    bossKilledBy: string | null;
  } | null;
  /**
   * Hex world (WP-7, economy_params world_hex): the world servers instead of Steppe shards. Then
   * `online` = a server takes lobby entries, `humans` = seats held over every server, `shards` = running
   * tile rooms, `capacity` = SERVER.CAPACITY × open servers; boss, closing and last stay null (WP-9 / WP-10
   * replace the card).
   */
  hex?: {
    servers: Array<{ id: string; name: string; status: string; players: number; capacity: number; level: number; rooms: number }>;
  };
}
/** POST /api/world/join success body. */
export interface WorldJoinResponse {
  ticket: JoinTicket;
  roomId: string;
  matchId: string;
  cycle: number;
  wipeAt: number;
  entryClosesAt: number;
  rejoin: boolean;
  serverTime: number;
  loadoutId: string;
  entries: LoadoutEntry[];
  pruned: boolean;
  /**
   * Party (party.ts), absent for a solo join or a rejoin: the ticket's partyId, and its dropId when
   * this join follows (or, for the leader, started) a live party drop.
   */
  party?: WorldJoinParty;
  /** Hex world (WP-7, HW §8.3): the room's server, tile, map, its hash, the protocol and the host path. */
  hex?: WorldJoinHex;
}
/** WorldJoinResponse.hex. */
export interface WorldJoinHex {
  worldId: string;
  tileKey: string;
  mapId: string;
  mapHash: string;
  protocolV: number;
  /** "/h1": the client connects to `${gameServerUrl}${hostPath}`. */
  hostPath: string;
  tileCycle: number;
}
/** WorldJoinResponse.party. `dropExpiresAt`: wall ms the drop stays open for members (null = no drop). */
export interface WorldJoinParty {
  partyId: string;
  dropId: string | null;
  dropExpiresAt: number | null;
  leader: boolean;
}
/** Error body of /api/world/join: { error, message, serverTime, openAt?, retryInMs?, settlesAt?, key? }. */
export type WorldJoinError =
  | "unauthenticated" | "entry_closed" | "world_starting" | "in_raid" | "entry_limit" | LoadoutErrCode
  /** Hex world (WP-7): HW §5.3, §7.4, §8.3, §15. */
  | "no_server" | "server_full" | "server_closed" | "bad_tile" | "tile_closed" | "tile_full" | "side_full"
  | "update_required" | "maintenance" | "not_on_map"
  /** Hex world (WP-8, HW §7.6 step 10): the session is frozen in a gate (its hop is reserved): ask again in `retryInMs`. */
  | "in_transit";
export interface LastRaidDto {
  entryId: string;
  cycle: number;
  mapNumber: number;
  exit: ExitType;
  at: number;
  onMapMs: number;
  xp: number;
  xpLines: XpLine[];
  credits: number;
  levelBefore: number;
  level: number;
  kills: { players: number; npcs: number; bosses: number };
  /** Boss trophy titles earned this raid (COSMETICS names, e.g. "Foreman Slayer"); absent = none. */
  trophies?: string[];
  /** Death: who killed you (nickname or NPC role display key) and their NPC_ROLE (0 = human). */
  killedBy?: string;
  killedByRole?: number;
}
/** GET /api/me/world (private). */
export interface MeWorldDto {
  serverTime: number;
  activeEntry: { matchId: string; entryId: string; cycle: number; wipeAt: number; rejoinable: boolean } | null;
  lastRaid: LastRaidDto | null;
  /**
   * Guests only: their newest exit is an extraction on the first-raid quest chain (within the guest
   * carry window) and the lobby has not asked yet: the "Keep your loot" sheet. `kept` = the uniques
   * brought out. POST /api/me/guest-save marks it asked.
   */
  guestSave?: { entryId: string; kept: number };
  /**
   * Hex world (HW §5.5): the caller's last session was voided by a host crash (its room voided: void-orphans or a
   * stale heartbeat) — the gear is back in the stash, the finds are lost. The lobby says SERVER_RESTARTED_LABEL
   * once per `at`. Absent otherwise.
   */
  restarted?: { at: number; tileKey: string | null };
}
export type LeaderboardBoard = "level" | "kills" | "npc";
export type LeaderboardPeriod = "map" | "week" | "all";
export interface LeaderboardDto {
  board: LeaderboardBoard;
  period: LeaderboardPeriod;
  cycle: number | null;
  updatedAt: number;
  /** ≤ 100 rows, ties share a rank. */
  rows: Array<{ rank: number; nickname: string; level: number; value: number; tag?: string }>;
}
export type LeaderboardMeDto = { rank: number; value: number } | null;
export interface WorldEventDto {
  id: string;
  at: number;
  cycle: number;
  mapNumber: number;
  kind: "boss_spawned" | "boss_killed" | "wiped";
  boss?: { kind: BossKind; name: string; zoneName: string };
  by?: string;
  stats?: { entries: number; extracted: number; died: number; mia: number };
}
export interface WorldEventsDto {
  events: WorldEventDto[];
}

/** Autosell receipt line (web fills it after applyExit; the server sends lines at mult 1). */
export interface SoldLine {
  def: string;
  qty: number;
  cr: number;
  label?: string;
}

/**
 * Death recap ("who killed you and with what"): a snapshot taken at the moment of death, never
 * updated afterwards (no live position of anyone after death). Fog-safe: only what the dead player
 * is entitled to — the killer's name and weapon are in the kill feed already; the distance only
 * when the victim saw the killer at the time; the killer's HP only when the victim hit them within
 * the window; other human attackers are never named.
 */
export const DEATH_RECAP = {
  /** Damage taken in this window before the death is listed. */
  WINDOW_MS: 10_000,
  /** Ring buffer of recent hits kept per runtime. */
  MAX_HITS: 32,
  /** Source lines sent at most (biggest damage first; the rest fold into the last line). */
  MAX_SOURCES: 4,
  /** Meters per world px for the distance (the HUD convention: 40 px = 1 m). */
  PX_PER_METER: 40,
} as const;

/**
 * Who a recap source is. "killer" = the killer; "party" = another member of the killer's party;
 * "raider" = another human (never named); "npc" = an NPC (named by role); "self" = your own grenade;
 * "other" = the remaining sources folded together.
 */
export type RecapWho = "killer" | "party" | "raider" | "npc" | "self" | "other";

/** One line of damage taken: per source and weapon, summed over the window. */
export interface RecapSource {
  who: RecapWho;
  /** Display name: the killer's nickname / NPC name (role display key); "" for raider / self / other. */
  name: string;
  /** NPC_ROLE of an NPC source (0 otherwise). */
  role: number;
  /** KillWeapon id, or "" (unknown / several). */
  weapon: string;
  /** Weapon rarity 0–3; -1 for grenades and folded lines. */
  rarity: number;
  /** HP lost (after armor), rounded. */
  dmg: number;
  hits: number;
}

export interface DeathRecap {
  killer: {
    /** "human" (a player), "npc", "self" (own grenade, nobody to credit) or "none". */
    kind: "human" | "npc" | "self" | "none";
    /** Nickname of a human killer, NPC role display key ("Marauder", guard / boss name); "" otherwise. */
    name: string;
    /** NPC_ROLE of the killer (0 = human). */
    role: number;
    /** Boss kind of a boss killer. */
    boss?: BossKind;
    /** The killing weapon (KillWeapon) and its rarity (-1 for a grenade). */
    weapon: string;
    rarity: number;
    /** Meters between you and the killer at the death; only when you saw the killer then. */
    distM?: number;
    /** The killer's HP at your death and their max HP; only when you hit them within the window. */
    hp?: number;
    hpMax?: number;
    /** The killer entered with a party. */
    party: boolean;
    /** The killer is a guest (no account). */
    guest?: boolean;
    /** A human killer's guild tag (guild.ts). */
    tag?: string;
  };
  /** Damage taken in the last DEATH_RECAP.WINDOW_MS, biggest first (≤ MAX_SOURCES lines). */
  sources: RecapSource[];
  /** Total HP lost in the window. */
  total: number;
  windowMs: number;
}

/** S2C.OUTCOME, to one client: their personal result (extract / death / timeout). */
export interface OutcomeMsg {
  matchId: string;
  exit: ExitType;
  /** Everything the player brought out (extract) — empty otherwise. */
  extracted: SettledItem[];
  /** Broken on death, or everything carried on timeout. */
  lost: SettledItem[];
  /** Survived the death: lies in the corpse for others. */
  dropped: SettledItem[];
  /**
   * Durability hit 0 during the raid (armor fully absorbed) / broke for good: gone, not in the
   * pool. Always set by the server (optional only so older fixtures still type-check).
   */
  destroyed?: SettledItem[];
  kills: number;
  killedBy: string;
  /** Match clock at the moment of the outcome. */
  atMs: number;
  /** junkCredits(extracted) at mult 1 (final CR comes from the web after applyExit). */
  credits: number;
  /** Receipt lines for the autosold junk. */
  sold: SoldLine[];
  /** Guests: junk is not kept ("would sell for N CR — register to keep"). */
  guest: boolean;
  /** WORLD v6: XP granted by the web for this exit (absent until settled / legacy). */
  xp?: number;
  xpLines?: XpLine[];
  /** Level after this exit. */
  level?: number;
  levelUp?: boolean;
  /** Death only: the recap card (absent for other exits and older servers). */
  recap?: DeathRecap;
  /**
   * WP-10 (HW §9.8): an extract's resources by def (they never ride in `extracted`: the book keeps them by seq); the raid
   * result prints them on their own line. Absent without resources / from an older server.
   */
  resources?: Array<{ def: string; qty: number }>;
}

/** S2C.SETTLED, broadcast at the end: scoreboard only (no user ids, no items). v5: humans only. */
export interface MatchSummaryMsg {
  matchId: string;
  participants: Array<{ nickname: string; isBot: boolean; exitType: ExitType; kills: number }>;
  /** v5: NPC totals for the outcome screen ("NPCs killed M (boss K)"). Optional for older servers. */
  npcSummary?: NpcSummary;
}

/** S2C.INV_ERR, to one client. */
export interface InvErrMsg {
  code: InvErrCode;
  key?: string;
  /** Take-all: how many were taken before stopping. */
  taken?: number;
  /**
   * "full" on F at a ground item: the def of the item that did not fit (the client says "Bag full —
   * no room for <name>"). Absent for every other refusal and from older servers.
   */
  item?: string;
}
