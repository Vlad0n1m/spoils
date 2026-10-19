/**
 * The hop protocol (WP-8; docs/HEX_WORLD.md §7.5–§7.6): one raid session moves from room A to room B through a
 * gate exactly once. A — the source room (game server), W — the web and its database (the only arbiter), B — the
 * destination room, C — the client.
 *
 *   A: channel 0 s → reserve at HOP.RESERVE_AT_MS → (channel end) freeze → commit (retries) → TRANSIT, close 4106
 *   W: reserve (seats, stake, limits) → commit (moves items, the entry, the legs; issues the transit ticket)
 *   C: joins B with the transit ticket   B: arrive (one time, the snapshot) → the runtime stands at a gate
 *
 * Hop states: reserved → committed → arrived; from reserved — aborted or expired. Only a commit moves items and the
 * session. The key of every call is `hopId` (idempotent: a repeat gets the stored answer). This module is pure: the
 * wire shapes of the four W calls, the TransitSnapshot and its itemsHash, and the decisions of the state machine
 * that the web (lib/inventory/hop.ts, inside its transactions) and the game server's in-process tests share.
 */
import type { BossKind } from "./map/types.js";
import type { ExitTelemetry } from "./integrity-rules.js";
import { TIER_KEYS, tierKeyDef } from "./item-defs.js";
import type { JoinTicket, PlayerExitReport, RaidStats } from "./types.js";
import { HOP, type EdgeSlot, type GateDeny, type HopState, type TileTier } from "./world-rules.js";

// ---------------------------------------------------------------- the snapshot (HW §7.6 «TransitSnapshot v1»)

/**
 * Where an item of the snapshot came from: "loadout" — it has a web row in_raid in room A (the entry's gear, an
 * item a hop already carried); "mint" — a find the game created in a room (budget mint or Worn field find, no row
 * yet: the commit creates it); "alpha" — a pre-v2 find; "first_raid" — a first raider's own crate find; "store" —
 * fungible gear (no uid).
 */
export type TransitOrigin = "loadout" | "mint" | "alpha" | "first_raid" | "store";

/** One item the raider carries, with its slot (SelfState.slots key). */
export interface TransitItem {
  key: string;
  /** Uniques: the uid (= items.id); fungibles: absent. */
  uid?: string;
  def: string;
  qty: number;
  rarity: number;
  /** In-raid durability (weapons %, armor absorb points). */
  dur: number;
  maxDur?: number;
  /** Rounds in the magazine (weapons). */
  mag?: number;
  /** ITEM_FLAG bits (FREE kit, RATION). */
  flags?: number;
  /** Dog tag: victim nickname and level; victim / killer userIds (never a room-local ref, HW §7.6 «Жетоны»). */
  label?: string;
  lvl?: number;
  victim?: string;
  by?: string;
  /** Loot v2: never in the stake (stakeCentsOf). */
  bound?: boolean;
  origin: TransitOrigin;
  /** Created finds (origin mint): budget mint or field find, the class fixed at the first pick-up. */
  src?: "mint" | "field";
  mintClass?: "tradable" | "worn";
  foundBy?: string;
  foundEntryId?: string;
  foundTier?: number;
  /** Room clock of the first pick-up (the room where it was found). */
  foundAtMs?: number;
  /**
   * Fungible lines (junk, GS P-2; HW §7.5 «хлам … несут foundBy на стаке»): units of `qty` this session found itself (the
   * room's FoundBook, sim/found.ts) — B rebuilds the book from it, so junk found in an earlier leg still counts at the exit
   * (plan §5 п. 573).
   */
  foundQty?: number;
  /**
   * A tile key (key_t2..t4, HW §10.7): its ref `<tileKey>@<tileCycle>#<lockId>` (Objectives.keyRef) as is — it opens its
   * own locked room on its own tile in its own cycle only, so a key carried out and back within the cycle still opens it,
   * and one on another tile or past its tile's wipe opens nothing (plan WP-8 «От WP-7», §5 п. 572). No other ref crosses a
   * gate.
   */
  ref?: string;
}

const TILE_KEY_DEFS: ReadonlySet<string> = new Set(TIER_KEYS.map((k) => tierKeyDef(k.tier)));
/** TransitItem.ref of a tile key: `<tileKey>@<tileCycle>#<lockId>`. */
export const TILE_KEY_REF_RE = /^[^\s@#]{1,8}@\d{1,12}#\d{1,4}$/;

/** The ref a carried item keeps across a gate (TransitItem.ref): a tile key's own, well formed; else undefined. */
export function transitRefOf(def: string, ref: string | undefined): string | undefined {
  return ref && TILE_KEY_DEFS.has(def) && TILE_KEY_REF_RE.test(ref) ? ref : undefined;
}

/** A resource stack (HW §9.9, WP-10): units of one event by seq. Empty until WP-10 lands its book. */
export interface TransitResource {
  ev: string;
  seqs: number[];
  def: string;
  mu: number;
  mg: number;
  acq: string;
  tk?: string;
  tv?: string;
  tg?: string;
  kid?: string;
}

/** One kill a leg made (raid_kills row; P-7 reads the victim's session from it, never guesses). */
export interface LegKill {
  victimUserId: string;
  /** The victim's session (raid_entries.entry_id); absent for a victim the room knew no entry of. */
  victimEntryId?: string;
  /** Room clock of the kill. */
  atMs: number;
  /** Tier of the tile of the kill. */
  tier: TileTier;
  /** stakeCentsOf of the victim at death (P-7 minimum stake). */
  victimStakeCents: number;
  /** The victim's time in this room before the kill (its whole session: W adds its earlier legs). */
  victimOnMapMs: number;
  /** Damage the victim dealt in this room (A-5 FEEDER). */
  victimDmgDealt: number;
}

/**
 * A boss this leg's session hit (GS P-6; raid_boss_hits row (entry_id, leg_no, boss_id)): the boss's life in this room and
 * the session's damage share of that life. Until WP-10's damage shares, a room reports the bosses the session killed,
 * share 1 (10 000 bps) — the Steppe adapter's reading of a boss kill. One boss life is one hit for the session: W merges
 * the hits of every leg by `bossId` (the highest share), so a boss listed by two legs never counts twice.
 */
export interface LegBossHit {
  /** `<matchId>#<runtime id>` of the boss's life in its room (unique per room and life). */
  bossId: string;
  kind?: BossKind;
  tier: TileTier;
  /** Share of the boss's HP life in basis points (0..10 000). */
  dmgBps: number;
}

/** One gate arrival of a session (TransitSnapshot.arrivals): the tile and its cycle. */
export function arrivalKey(tileKey: string, tileCycle: number): string {
  return `${tileKey}#${tileCycle}`;
}

/** The bossId of a boss life in room `matchId` (LegBossHit.bossId). */
export function bossLifeId(matchId: string, runtimeId: string): string {
  return `${matchId.toLowerCase()}#${runtimeId}`;
}

/** The report of one leg (one stay of the session in one room): the room's own counters only. */
export interface TransitLeg {
  legNo: number;
  matchId: string;
  tileKey: string;
  tier: TileTier;
  /** Room clock of the arrival (the lobby entry for leg 0) and of the freeze. */
  enteredAtMs: number;
  leftAtMs: number;
  stats: RaidStats;
  /** Ms spent on tiles T1..T4 this leg (one of them non-zero). */
  tierMs: [number, number, number, number];
  /** userIds of humans killed this leg (guests too; the web filters). */
  victims: string[];
  kills: LegKill[];
  bossHits: LegBossHit[];
  bossTrophies?: BossKind[];
  telemetry?: ExitTelemetry;
}

/**
 * The session's in-raid XP estimate across its legs (TransitSnapshot.xp): the running SelfState.raidXp and the counts of
 * the legs before the next one that raidXpGain and the ranked-PvP guess cap by (containers within XP.CONTAINER_MAX,
 * objectives within XP.OBJECTIVE_MAX, kills of one victim within XP.PVP_PAIR_PER_DAY) — the whole session, not the leg.
 */
export interface TransitXp {
  raidXp: number;
  containers: number;
  objectives: number;
  /** userIds of the humans the session killed in its earlier legs (with repeats). */
  victims: string[];
}

/** The personal quest state that crosses a gate (`First crossing`, HW §8.5). */
export interface TransitQuest {
  /** 0 cross to T2, 1 marked containers, 2 back to T1 and extract, 3 done. */
  step: number;
  opened: number;
}

/**
 * TransitSnapshot v1 (W keeps it canonical with `v`; a green host reads v and v − 1). Everything room B needs to put
 * the raider back on the map — and nothing room-local (no runtime index, no dog-tag ref, no sessionId; a tile key's ref
 * names its tile and cycle, not the room: TransitItem.ref).
 */
export interface TransitSnapshot {
  v: 1;
  hopId: string;
  entryId: string;
  /** The leg in room A (raid_entries.leg_no before the commit). */
  legNo: number;
  userId: string;
  nickname: string;
  /** The session's guild (raid_entries.guild_id snapshot): W refuses a snapshot with another one. */
  guildId: string | null;
  /** Guild tag over the head (EntryResponse.guild), side for seats (EntryResponse.side). */
  guild?: string;
  side?: string;
  level: number;
  guest: boolean;
  loadoutId: string;
  partyId?: string;
  dropId?: string;
  skin?: string;
  touch?: boolean;
  /** Tile key of A and the gate slot in A the raider crossed. */
  fromTile: string;
  fromSlot: EdgeSlot;
  /** Session time on the map before this hop (all legs so far, ms): extracts arm from the session start. */
  sessionMs: number;
  hp: number;
  /** Healing in progress: kind and ms left (restarts in B). */
  heal?: { kind: "bandage" | "medkit"; leftMs: number };
  /** Active weapon slot ("w1" / "w2"). */
  active?: string;
  items: TransitItem[];
  res: TransitResource[];
  /** Uniques destroyed in A on the way (armor worn to 0): W destroys their rows at the commit (armor_zero). */
  destroyed?: TransitItem[];
  /**
   * Loot v2 weapon wear: uids of the weapons that fired this session so far (the wear is paid once, at the exit) — the
   * carried ones first, at most TRANSIT_FIRED_MAX (W refuses a longer list).
   */
  fired?: string[];
  /** Tiers whose budget credited this session (bit 1 << tier, HW §10.5). */
  creditedTiers: number;
  /** The newcomer flags at the lobby entry (SelfState.gateFlags) and `First crossing`. */
  gateFlags: number;
  firstCrossing?: TransitQuest;
  /**
   * The session's gate arrivals so far as `<tileKey>#<tileCycle>` (one per arrival, in order): A refuses a channel locally
   * once the destination's current cycle has GATE.MAX_ARRIVALS of them (`arrivals_limit`); W counts its own hops.
   */
  arrivals?: string[];
  /**
   * The in-raid XP estimate of the session so far (HUD only: SelfState.raidXp and the counts raidXpGain caps by), so B
   * goes on from it instead of 0 (plan §5 п. 565). W never reads it: the settled XP is the sum of the legs at the exit.
   */
  xp?: TransitXp;
  leg: TransitLeg;
  /** fnv1a of the canonical uid and resource-seq list (itemsHash). */
  itemsHash: string;
}

/** TransitSnapshot.fired holds at most this many uids (W's wire schema; the host keeps the carried weapons first). */
export const TRANSIT_FIRED_MAX = 64;

/** 32-bit FNV-1a as 8 hex digits. */
export function fnv1aHex(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** The canonical list itemsHash covers: sorted lowercase uids, then sorted `ev:seq` of every resource unit. */
export function canonicalItemList(items: ReadonlyArray<Pick<TransitItem, "uid">>, res: ReadonlyArray<Pick<TransitResource, "ev" | "seqs">> = []): string[] {
  const uids = items.filter((i) => !!i.uid).map((i) => i.uid!.toLowerCase()).sort();
  const seqs: string[] = [];
  for (const r of res) for (const q of r.seqs) seqs.push(`${r.ev.toLowerCase()}:${q}`);
  seqs.sort();
  return [...uids, ...seqs];
}

/** itemsHash of a snapshot's items and resources (A computes it, W and B check it). */
export function itemsHashOf(items: ReadonlyArray<Pick<TransitItem, "uid">>, res: ReadonlyArray<Pick<TransitResource, "ev" | "seqs">> = []): string {
  return fnv1aHex(canonicalItemList(items, res).join(","));
}

/** Does the snapshot's itemsHash match its own items? */
export function snapshotHashOk(s: {
  items: ReadonlyArray<Pick<TransitItem, "uid">>;
  res?: ReadonlyArray<Pick<TransitResource, "ev" | "seqs">>;
  itemsHash: string;
}): boolean {
  return itemsHashOf(s.items, s.res ?? []) === s.itemsHash;
}

// ---------------------------------------------------------------- W calls (HMAC, host → W)

/** Where B is: the answer of a reserve and a commit. */
export interface HopRoute {
  toMatch: string;
  roomId: string;
  /** "/h1": the host's public path ("" = the bare game-server URL of a one-host world). */
  hostPath: string;
  tileKey: string;
  mapId: string;
  mapHash: string;
}

/** POST /api/raids/hop/reserve (HW §7.6 step 2). */
export interface HopReserveRequest {
  hopId: string;
  entryId: string;
  userId: string;
  legNo: number;
  fromMatch: string;
  toTile: string;
  slot: EdgeSlot;
  partyId?: string;
  /** Party mates within HOP.PARTY_HOLD_PX of the same gate (A counts them): the first reserve holds their seats. */
  partyNear?: number;
  /** stakeCentsOf of the raider's gear at the channel start (A); W checks it against GATE.KIT_CENTS. */
  kitCents: number;
  /** mapHash of B as the client built it (C2S.GATE): another one is `update_required` while the raider is in A. */
  clientMapHash: string;
}
export type HopReserveResponse =
  | ({ status: "reserved" } & HopRoute)
  | { status: "denied"; deny: GateDeny; have?: number; need?: number; waitMs?: number };

/** Why W refuses a commit (409) or an arrive. */
export type HopRefusal =
  | "unknown_hop" | "aborted" | "expired" | "entry_moved" | "room_ended" | "dest_closing" | "dest_offline"
  | "guild_mismatch" | "hash_mismatch" | "kit_light" | "bad_snapshot" | "not_committed" | "wrong_room";

/** POST /api/raids/hop/commit (step 5). */
export interface HopCommitRequest {
  hopId: string;
  snapshot: TransitSnapshot;
}
export type HopCommitted = { status: "committed"; ticket: JoinTicket } & HopRoute;

/**
 * Why W closed a committed hop before room B placed the session (raid_hops.reason of an `arrived` hop): B's end with the
 * session never arrived (MIA, `mia_unarrived`), B's end or void (`room_end`, `room_void`; plan §5 п. 563), a snapshot that
 * does not add up (`corrupt`, п. 568). A normal arrival leaves no reason.
 */
export const HOP_CLOSED_REASONS = ["mia_unarrived", "room_end", "room_void", "corrupt"] as const;
export type HopClosedReason = (typeof HOP_CLOSED_REASONS)[number];

/** The reason W closed hop `h` without a placement in B, or null (open, or a real arrival). */
export function hopClosedReason(h: { state: HopState; reason?: string | null }): HopClosedReason | null {
  return h.state === "arrived" && (HOP_CLOSED_REASONS as readonly string[]).includes(h.reason ?? "") ? (h.reason as HopClosedReason) : null;
}

/**
 * The answer of a commit or an abort for a hop W committed but closed before B placed the session (hopClosedReason; plan
 * §5 п. 570): what the raider carried moved to B at the commit and was settled there (MIA or void). A lets the runtime go
 * — its uids resolve `transferred`, never back on A's map — and tells the client its raid is over (close
 * NOT_IN_WORLD `crossing_closed`) instead of a ticket into a room that is gone.
 */
export interface HopSettled {
  status: "settled";
  reason: HopClosedReason;
}
export type HopCommitResponse = HopCommitted | HopSettled | { status: "refused"; reason: HopRefusal };

/** POST /api/raids/hop/abort (step 6): `entryId` / `fromMatch` let W leave a tombstone for a reserve it never saw. */
export interface HopAbortRequest {
  hopId: string;
  entryId: string;
  fromMatch: string;
}
export type HopAbortResponse = { status: "aborted" } | HopCommitted | HopSettled;

/** POST /api/raids/hop/arrive (step 8): `by` — the client's join, or B itself after HOP.ARRIVE_GRACE_MS. */
export interface HopArriveRequest {
  hopId: string;
  matchId: string;
  by: "client" | "server";
}
export type HopArriveResponse =
  | { status: "arrived"; snapshot: TransitSnapshot }
  /**
   * A repeat. `snapshot` — the same snapshot again, while the session is still active in this room on the hop's leg
   * (`legNo`) and the hop is not settled as corrupt: the first answer may have been lost on the way, and room B places
   * it only when it holds no runtime of the session on that leg (world/arrivals.ts) — never twice (plan §5 п. 562).
   */
  | { status: "already_arrived"; entryId: string; legNo: number; snapshot?: TransitSnapshot }
  | { status: "refused"; reason: HopRefusal };

/**
 * POST /api/raids/hop/corrupt (step 8, HW §7.6 «B сверяет itemsHash; расхождение — отказ и флаг severity 3»): room B got a
 * snapshot that does not add up (its itemsHash or its ids) and did not place it. W raises the A-13 flag (severity 3) and
 * voids the session (what is in B comes back; nothing of it was lost by the player). Idempotent on `hopId`.
 */
export interface HopCorruptRequest {
  hopId: string;
  matchId: string;
  reason: "items_hash" | "ids";
  /** The hash B computed and the one the snapshot carried. */
  got?: string;
  want?: string;
}
export type HopCorruptResponse = { status: "voided" | "ignored" };

/** WorldAssignment.hops: open hops into this host's rooms (B wakes on a reserve, claims a committed one after the grace). */
export interface AssignedHop {
  hopId: string;
  entryId: string;
  userId: string;
  toMatch: string;
  state: "reserved" | "committed";
  /** W ms of the commit (null while reserved). */
  committedAt: number | null;
}

/** S2C.TRANSIT (step 6): the committed hop — the one-time transit ticket and where B is. */
export interface TransitMsg extends HopRoute {
  ticket: JoinTicket;
}

/**
 * MatchEndReport.inflight (HW §7.6 «Конец комнаты A с хопами в полёте»): the frozen sessions of A at its end, with
 * the MIA report of the leg (W uses it when the hop is still reserved) and how long commit / abort did not reach W.
 */
export interface InflightHop {
  hopId: string;
  entryId: string;
  userId: string;
  legNo: number;
  /** Ms the commit / abort calls of this hop got no clear answer (≥ HOP.ABORT_AFTER_MS → void, not MIA). */
  commitUnreachableMs: number;
  /** The leg's MIA exit report (lost = everything carried). */
  report: PlayerExitReport;
}

/** raids/end answer for a hop that W had committed: A sends TRANSIT instead of WIPED. */
export interface EndTransit {
  hopId: string;
  userId: string;
  msg: TransitMsg;
}

// ---------------------------------------------------------------- the state machine (W decides; pure)

/** A reserved hop past HOP.RESERVE_TTL_MS is expired (checked under the hop's lock, never by a timer alone). */
export function hopReserveExpired(reservedAt: number, now: number): boolean {
  return reservedAt + HOP.RESERVE_TTL_MS <= now;
}

/**
 * What a commit does with the hop as it finds it (under its lock). `reason` — raid_hops.reason: a hop closed before B
 * placed the session (hopClosedReason) answers `settled`, never its stored ticket (plan §5 п. 570).
 */
export type CommitVerdict = "commit" | "replay" | "settled" | "expire" | { refuse: HopRefusal };
export function commitVerdict(h: { state: HopState; reservedAt: number; reason?: string | null } | null, now: number): CommitVerdict {
  if (!h) return { refuse: "unknown_hop" };
  switch (h.state) {
    case "committed":
      return "replay";
    case "arrived":
      return hopClosedReason(h) ? "settled" : "replay";
    case "aborted":
      return { refuse: "aborted" };
    case "expired":
      return { refuse: "expired" };
    default:
      return hopReserveExpired(h.reservedAt, now) ? "expire" : "commit";
  }
}

/**
 * What an abort does: reserved → aborted; already closed → the same `aborted`; committed → the commit's stored answer;
 * committed, then closed before B placed the session → `settled` (plan §5 п. 570).
 */
export type AbortVerdict = "abort" | "aborted" | "replay" | "settled" | "tombstone";
export function abortVerdict(h: { state: HopState; reason?: string | null } | null): AbortVerdict {
  if (!h) return "tombstone";
  if (h.state === "reserved") return "abort";
  if (h.state === "committed") return "replay";
  if (h.state === "arrived") return hopClosedReason(h) ? "settled" : "replay";
  return "aborted";
}

/** What an arrive does: committed → arrived (with the snapshot, once); arrived → already_arrived; else refused. */
export type ArriveVerdict = "arrive" | "already_arrived" | { refuse: HopRefusal };
export function arriveVerdict(h: { state: HopState; toMatch: string } | null, matchId: string): ArriveVerdict {
  if (!h) return { refuse: "unknown_hop" };
  if (h.toMatch.toLowerCase() !== matchId.toLowerCase()) return { refuse: "wrong_room" };
  if (h.state === "committed") return "arrive";
  if (h.state === "arrived") return "already_arrived";
  return { refuse: "not_committed" };
}

/**
 * Rejoin by the state of the session's last hop (step 10): reserved → `in_transit` (retry in HOP.REJOIN_RETRY_MS);
 * committed → a new transit ticket into B; arrived / aborted / expired / none → the usual rejoin into the entry's room
 * (raid_entries.match_id: B after a commit, A otherwise).
 */
export type RejoinVerdict = "in_transit" | "transit" | "normal";
export function rejoinVerdict(h: { state: HopState; reservedAt: number } | null, now: number): RejoinVerdict {
  if (!h) return "normal";
  if (h.state === "reserved") return hopReserveExpired(h.reservedAt, now) ? "normal" : "in_transit";
  if (h.state === "committed") return "transit";
  return "normal";
}

/** A transit ticket (JoinTicket with `hopId`) lives HOP.TICKET_TTL_MS, a lobby ticket JOIN_TICKET_TTL_MS. */
export function transitTicketFresh(issuedAt: number, now: number): boolean {
  return now - issuedAt <= HOP.TICKET_TTL_MS;
}
