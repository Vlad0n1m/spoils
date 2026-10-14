/**
 * Rules book, integrity (docs/GUILD_SEASON_RULES.md §8, docs/HEX_WORLD.md §13): the account graph
 * (direct strong edges only, no transitivity), the detector thresholds A-1…A-15, the session marks
 * (HMAC of the network prefix and the device), sanctions, replay retention and pins, the quest SPOILS
 * faucet, and the exit telemetry counters A-11 reads. The web (lib/integrity, /admin/integrity) and
 * the game server (sim/telemetry.ts) import these; no threshold is written by hand elsewhere.
 *
 * Part of the season rules (RULES_BOOK.season, SEASON_RULES_V): a change of a threshold is a change of
 * the competition and goes into the public changelog once the rules are frozen.
 *
 * Every detector only raises a flag for a human to look at (GS §8.3: no automatic bans); the account
 * links feed Z-7 and Z-9 (season-rules.ts prizeEligibleLinked, sisterGuilds).
 */
import { CHAT } from "./chat.js";
import { SEASON_RULES, type SanctionKind } from "./season-rules.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

export const INTEGRITY = {
  // ---- §8.2 account graph
  /** Two accounts are linked when the weights of their direct strong signals add up to at least this. */
  LINK_MIN_WEIGHT: 3,
  /**
   * Strong signals (a third party cannot create them) and their weights. A signal kind counts once per
   * pair however many times it was seen; `merge` — the two ids of one merged player (GS §5.7: the
   * secondary stays a node of the graph).
   */
  SIGNAL_WEIGHT: { wallet_root: 3, pass_payer: 3, dev_h: 3, handoff: 3, visitor: 2, merge: 3 },
  /** A shared device hash counts after this many distinct UTC days. */
  DEV_H_MIN_DAYS: 2,
  /**
   * handoff: the two accounts are never on together and take turns within GAP_MS on ≥ MIN_DAYS UTC days,
   * looked for in the last WINDOW_DAYS of raids.
   */
  HANDOFF: { GAP_MS: 3 * MIN, MIN_DAYS: 5, WINDOW_DAYS: 28 },
  /** Funding root: the source of the first incoming SOL before the wallet link, followed this many hops back. */
  ROOT_HOPS: 2,
  /**
   * Crowds — one funder, device hash or visitor shared by many accounts. GS §8.2 excludes only the
   * whitelisted exchanges and hot wallets, so a crowd's edges count like any others; from REVIEW_FROM
   * accounts on, the crowd is also an A-1 `link_crowd` flag (whitelist an exchange, or confirm a farm).
   * Above EDGE_MAX accounts its pairwise edges are not written (EDGE_MAX² / 2 rows a night, and such a
   * crowd is an unlisted exchange far more often than one person): the flag lists its accounts and a
   * confirmed one links them for Z-7 / Z-9 (lib/integrity/crowds.ts). A bound of the nightly work, not a
   * rule of who is linked below it.
   */
  CROWD: { REVIEW_FROM: 50, EDGE_MAX: 500 },
  /**
   * Weak signals: only a hint for the reviewer, never an automatic rule. A shared network ≥ IP_H_MIN_DAYS
   * days; P2P trades priced below P2P_PRICE_LOW or above P2P_PRICE_HIGH × the template's median (the median
   * of at least P2P_MEDIAN_MIN counted trades in the window); ≥ TILE_ENTRIES entries of two accounts into one
   * tile within TILE_ENTRY_GAP_MS of each other. Looked for in the last WINDOW_DAYS.
   */
  WEAK: { IP_H_MIN_DAYS: 5, P2P_PRICE_LOW: 0.3, P2P_PRICE_HIGH: 3, P2P_MEDIAN_MIN: 5, TILE_ENTRIES: 20, TILE_ENTRY_GAP_MS: 60_000, WINDOW_DAYS: 28 },
  /**
   * session_marks: only an HMAC (secret salt, a new salt each season) of the network prefix (IPv4 /24,
   * IPv6 /48) and of the device fingerprint, kept RETENTION_DAYS; the admin shows a match number, never
   * a value.
   */
  MARKS: { RETENTION_DAYS: 120, IPV4_PREFIX: 24, IPV6_PREFIX: 48 },
  // ---- §8.4, §8.8 sanctions and sessions
  /** caller() sees a new session epoch or a ban within this (in-process caches, like merged accounts). */
  SESSION_CACHE_MS: 30_000,
  // ---- §8.9 quest SPOILS
  /** Quest rewards: at most this many accounts per device hash in a UTC day. */
  QUEST_ACCOUNTS_PER_DEVICE_DAY: 1,
  // ---- §8.3 detectors
  /**
   * A-2 pvp_matrix: > GUILD_SHARE of a guild's PvP kills over WINDOW_DAYS from one victim guild (counted
   * from SHARE_MIN_KILLS kills of the guild on); mutual kills of two guilds ≥ MUTUAL_KILLS with the
   * ratio within RATIO_MIN…RATIO_MAX. passive_victim: the victim neither shot nor dealt damage.
   */
  A2: { GUILD_SHARE: 0.3, SHARE_MIN_KILLS: 10, MUTUAL_KILLS: 10, WINDOW_DAYS: 7, RATIO_MIN: 0.5, RATIO_MAX: 2 },
  /** A-3 coexist: two sides together ≥ TOGETHER_MS in the event yard + ZONE_EXTRA_PX without damage; B starts within FOLLOW_MS after A left with the quota; neighbours without a fight on ≥ NEIGHBOR_EVENTS events. */
  A3: { TOGETHER_MS: 60_000, ZONE_EXTRA_PX: 800, FOLLOW_MS: 60_000, NEIGHBOR_EVENTS: 5 },
  /** A-4 AFK_HOLD: ROUNDS pump rounds in a row without a shot and moving less than MOVE_PX. */
  A4: { ROUNDS: 5, MOVE_PX: 200 },
  /** A-5 FEEDER: trophies from a victim that did no damage to the killer's side, ≥ PER_PAIR_WEEK a pair a week. */
  A5: { PER_PAIR_WEEK: 2 },
  /** A-6: more than SHARE of a guild's week points from uncontested events. */
  A6: { SHARE: 0.5 },
  /** A-7 roster_churn: ≥ JOINS joins in WINDOW_DAYS (not in the guild's first NEW_GUILD_DAYS); a player in ≥ GUILDS_PER_SEASON guilds a season; kicks of contributors in KICK_DAYS. */
  A7: { JOINS: 10, WINDOW_DAYS: 7, NEW_GUILD_DAYS: 7, GUILDS_PER_SEASON: 3, KICK_DAYS: 30 },
  /** A-8: more than SHARE of a player's resource units picked up from the ground. */
  A8: { SHARE: 0.2 },
  /** A-9 ration_min: ≥ DAYS UTC days in a row whose only session lasted SESSION_MIN_MS…SESSION_MAX_MS without loot and damage. */
  A9: { DAYS: 5, SESSION_MIN_MS: 8 * MIN, SESSION_MAX_MS: 9 * MIN },
  /**
   * A-10 void_rate: ≥ VOIDS voided entries in WINDOW_DAYS; ≥ DISCONNECTS disconnects a week within
   * DISCONNECT_AFTER_HIT_MS of taking damage; a process crash within CRASH_AFTER_MSG_MS of one player's
   * message (the room keeps the last CRASH_RING messages with their userId for the crash log).
   */
  A10: { VOIDS: 2, WINDOW_DAYS: 7, DISCONNECTS: 5, DISCONNECT_AFTER_HIT_MS: 3_000, CRASH_AFTER_MSG_MS: 10_000, CRASH_RING: 50 },
  /**
   * A-11 bot_stats: median reaction < REACTION_MS over ≥ REACTION_FIGHTS reactions; σ of the input
   * interval (between presses, on the client's sample clock — ExitTelemetry.pressSigmaMs) < INPUT_SIGMA_MS
   * over ≥ INPUT_SPAN_MS; more than DAY_ACTIVE_MS or ≥ DAY_SESSIONS sessions in
   * a UTC day; ≥ ROUTE_REPEAT of a session's route repeated from an earlier one — routes of at least
   * ROUTE_MIN_CELLS cells, in ≥ ROUTE_REPEATS sessions of the window (one favourite path is not a bot).
   */
  A11: {
    REACTION_MS: 150,
    REACTION_FIGHTS: 20,
    INPUT_SIGMA_MS: 1,
    INPUT_SPAN_MS: 5 * MIN,
    DAY_ACTIVE_MS: 14 * HOUR,
    DAY_SESSIONS: 30,
    ROUTE_REPEAT: 0.8,
    ROUTE_MIN_CELLS: 16,
    ROUTE_REPEATS: 3,
  },
  /** A-12 late_spike: a donation in the last LAST_HOURS of the season above MEDIAN_MULT × the guild's median. */
  A12: { LAST_HOURS: 72, MEDIAN_MULT: 3 },
  /**
   * A-14: a sanction against a GUILD (its points or place, never only some of its PvP rows) needs evidence
   * from the guild's own side — its leader or an officer, or at least MIN_MEMBERS confirmed members, AND at
   * least one of GUILD_EVIDENCE (guildSanctionAllowed). Alts dying to a rival on purpose can cost the rival
   * only those PvP rows (A-2), never its place.
   */
  A14: { MIN_MEMBERS: 3 },
  /**
   * A-15 SPARRING: all mutual damage of two qualified sides in one window ≤ WINDOW_MS, no deaths between
   * them, both carried out ≥ QUOTA_SHARE of their quota, ≤ 2 × CONTEST_DMG exchanged; ≥ PER_PAIR such
   * events of a pair in WINDOW_DAYS.
   */
  A15: { WINDOW_MS: 60_000, QUOTA_SHARE: 0.8, DMG_MULT: 2, PER_PAIR: 3, WINDOW_DAYS: 14 },
  // ---- HW §13, GS §8.5 replays
  /**
   * Unpinned replays live RETENTION_DAYS; a replay with a flag stays pinned to the season end +
   * FLAG_PIN_DAYS; each week the WEEKLY_PINS best sessions of every member of the top
   * SEASON_RULES.TOP_PLACES guilds are pinned. At DISK_ALERT of the replay disk budget an alert, at
   * DISK_PURGE the oldest unpinned replays are deleted (pinned ones never).
   */
  REPLAYS: { RETENTION_DAYS: 60, FLAG_PIN_DAYS: 30, WEEKLY_PINS: 3, DISK_ALERT: 0.7, DISK_PURGE: 0.85 },
  // ---- telemetry (A-11): counters only, in raid_exits.telemetry
  /**
   * AIM_BUCKETS directions of the circle for the distinct aim count; input intervals above
   * INPUT_GAP_MS are pauses (not in σ); gaps above ACTIVE_GAP_MS are idle time; hit range bands split at
   * RANGE_BANDS_PX; the route is the first ROUTE_MAX distinct ROUTE_CELL_PX cells; reactions keep
   * REACTION_SAMPLES samples for the median; accuracy keeps WEAPONS_MAX weapons.
   */
  TELEMETRY: {
    AIM_BUCKETS: 256,
    INPUT_GAP_MS: 1_000,
    ACTIVE_GAP_MS: 30_000,
    RANGE_BANDS_PX: [300, 700],
    ROUTE_CELL_PX: 512,
    ROUTE_MAX: 64,
    REACTION_SAMPLES: 64,
    WEAPONS_MAX: 12,
  },
} as const;

// ---------------------------------------------------------------- §8.2 links

export type LinkSignal = keyof typeof INTEGRITY.SIGNAL_WEIGHT;
export const LINK_SIGNALS = Object.keys(INTEGRITY.SIGNAL_WEIGHT) as LinkSignal[];

/** One piece of evidence of a pair (kept in account_links.evidence with its source). */
export interface LinkEvidence {
  signal: LinkSignal;
  /** What matched, without a raw value: a match number, a wallet, an intent id, a day count. */
  detail: string;
  /** Wall ms the evidence was seen. */
  at: number;
}

/** Weight of a pair: each signal kind once (GS §8.2), whatever it was seen how often. */
export function linkWeight(evidence: ReadonlyArray<Pick<LinkEvidence, "signal">>): number {
  const kinds = new Set(evidence.map((e) => e.signal));
  let w = 0;
  for (const k of kinds) w += INTEGRITY.SIGNAL_WEIGHT[k] ?? 0;
  return w;
}

/** Directly linked (§8.2): the pair's own strong signals reach LINK_MIN_WEIGHT. Never through a third account. */
export function isLinked(evidence: ReadonlyArray<Pick<LinkEvidence, "signal">>): boolean {
  return linkWeight(evidence) >= INTEGRITY.LINK_MIN_WEIGHT;
}

/** Canonical order of a pair (account_links.user_lo < user_hi). */
export function linkPair(a: string, b: string): [string, string] {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? [x, y] : [y, x];
}

// ---------------------------------------------------------------- §8.3 flags

export type FlagSide = "killer" | "victim" | "self";
export const FLAG_SIDES: readonly FlagSide[] = ["killer", "victim", "self"];
export type FlagStatus = "open" | "dismissed" | "confirmed";
export const FLAG_STATUSES: readonly FlagStatus[] = ["open", "dismissed", "confirmed"];
/** What a flag is about: an account, a guild (or a guild pair `a:b`), an account pair, a crowd (`link_crowd`). */
export type FlagSubject = "user" | "guild" | "pair" | "group";

/**
 * Detectors (lib/integrity/detectors) and the rule each one raises. Raised elsewhere: Z-6 `payout_dest` —
 * a payout address set or changed after T−14 (payout-dest.ts); A-1 `link_crowd` — a crowd (graph step);
 * A-10 `crash_after_msg` — a game-server crash right after a player's message (the server's crash report,
 * POST CRASH_INGEST_PATH); Z-9 `sister_guilds` — a guild pair meeting sisterGuilds (sisters.ts).
 */
export const DETECTORS = {
  alt_link: "A-1",
  pass_payer: "A-1",
  wallet_root: "A-1",
  handoff: "A-1",
  link_crowd: "A-1",
  pvp_matrix: "A-2",
  passive_victim: "A-2",
  coexist: "A-3",
  afk_hold: "A-4",
  feeder: "A-5",
  uncontested_share: "A-6",
  roster_churn: "A-7",
  ground_pickup: "A-8",
  ration_min: "A-9",
  void_rate: "A-10",
  crash_after_msg: "A-10",
  bot_stats: "A-11",
  late_spike: "A-12",
  transit_conservation: "A-13",
  staff_link: "A-13",
  sparring: "A-15",
  payout_dest: "Z-6",
  sister_guilds: "Z-9",
} as const;
export type DetectorName = keyof typeof DETECTORS;
export type IntegrityRule = (typeof DETECTORS)[DetectorName];

// ---------------------------------------------------------------- §8.3 A-14 guild sanctions

/**
 * Evidence from a guild's own side (A-14): a strong edge (a direct link, §8.2) between its members and
 * the victims it scored on; agreed routes seen in a replay (the reviewer attests it); reciprocity — the
 * mutual kills of A-2 `pvp_matrix` with the other guild.
 */
export type GuildEvidence = "victim_link" | "replay_routes" | "reciprocity";
export const GUILD_EVIDENCE: readonly GuildEvidence[] = ["victim_link", "replay_routes", "reciprocity"];

export interface GuildSanctionInput {
  /** The leader or an officer of the guild is among the accounts with a confirmed flag. */
  leaderOrOfficer: boolean;
  /** Members of the guild with a confirmed flag. */
  confirmedMembers: number;
  evidence: readonly GuildEvidence[];
}

/**
 * A-14 (pure): may the review sanction the guild itself (WP-16: removal of a place, its points)? Both
 * the guild's own involvement and evidence from its side; `missing` says what is not there yet.
 */
export function guildSanctionAllowed(i: GuildSanctionInput): { ok: boolean; missing: Array<"involvement" | "evidence"> } {
  const missing: Array<"involvement" | "evidence"> = [];
  if (!(i.leaderOrOfficer || i.confirmedMembers >= INTEGRITY.A14.MIN_MEMBERS)) missing.push("involvement");
  if (!i.evidence.some((e) => GUILD_EVIDENCE.includes(e))) missing.push("evidence");
  return { ok: missing.length === 0, missing };
}

// ---------------------------------------------------------------- §8.4 sanctions

/** Where a sanction acts: the chat, the season (points and prizes), the whole account. */
export type SanctionScope = "chat" | "season" | "account";
export const SANCTION_SCOPE: Readonly<Record<SanctionKind, SanctionScope>> = {
  warn: "account",
  strike: "account",
  chat_hide: "chat",
  chat_mute: "chat",
  chat_shadow: "chat",
  chat_ban: "chat",
  name_reset: "account",
  reports_ignored: "chat",
  no_points: "season",
  no_prize: "season",
  ban: "account",
};
/** Season sanctions: only after a replay was watched and with a flag (GS §8.4). */
export const SEASON_SANCTIONS: readonly SanctionKind[] = ["no_points", "no_prize", "ban"];
/** A live sanction of these kinds closes the account's sessions in caller(). */
export const SESSION_BLOCKING_SANCTIONS: readonly SanctionKind[] = ["ban"];
/** One appeal per sanction: a chat sanction's text is as long as CHAT allows, any other as the season board's. */
export function appealMaxChars(kind: SanctionKind): number {
  return SANCTION_SCOPE[kind] === "chat" ? CHAT.APPEAL_MAX_CHARS : SEASON_RULES.BOARD.APPEAL_MAX_CHARS;
}
export type AppealStatus = "open" | "upheld" | "granted";
export const APPEAL_STATUSES: readonly AppealStatus[] = ["open", "upheld", "granted"];

// ---------------------------------------------------------------- A-10 crash reports

/** Web route the game server posts its crash reports to (HMAC-signed like every server post). */
export const CRASH_INGEST_PATH = "/api/integrity/crash";

/** One account that sent a non-input message shortly before a crash (the ring's frame types, never payloads). */
export interface CrashSender {
  userId: string;
  matchId: string;
  /** Wall ms of its last such message before the crash. */
  lastAt: number;
  /** Such messages within A10.CRASH_AFTER_MSG_MS. */
  msgs: number;
  /** Message type of the last one (C2S name), or the frame's first bytes in hex when it has none. */
  type: string;
}

/**
 * A game-server crash (A-10, GS §8.3): the process died of an uncaught exception (`process`, sent at the
 * next boot) or a room's tick threw (`tick`, sent at once). `senders` — accounts with a non-input message
 * within A10.CRASH_AFTER_MSG_MS before it, the most recent first (movement input arrives from everyone
 * 30 times a second and points at nobody).
 */
export interface CrashReport {
  server: string;
  at: number;
  kind: "process" | "tick";
  /** The room of a tick failure; null for a process crash (every room). */
  matchId: string | null;
  /** The error's first line, clipped. */
  error: string;
  senders: CrashSender[];
}

// ---------------------------------------------------------------- telemetry (A-11)

/** One weapon's shots and hits; hits by range band (near, mid, far — INTEGRITY.TELEMETRY.RANGE_BANDS_PX). */
export interface TelemetryAccuracy {
  w: string;
  shots: number;
  hits: [number, number, number];
}

/**
 * Exit telemetry (PlayerExitReport.telemetry → raid_exits.telemetry): counters only, no positions,
 * no inputs. The web stores what it gets after clamping (report-schemas.ts).
 */
export interface ExitTelemetry {
  v: 1;
  /** Input samples received and the INPUT messages they came in. */
  inputs: number;
  msgs: number;
  /**
   * σ (ms) of the arrival interval between INPUT messages (pauses above INPUT_GAP_MS left out) and the span
   * it covers. Network jitter is in it, and an honest client on a steady line sends as evenly as a macro:
   * evidence for the reviewer, not A-11's trigger (that is the press σ below).
   */
  inputSigmaMs: number;
  inputSpanMs: number;
  /**
   * A-11's «σ of the input interval»: presses (trigger, roll or walk pressed, or a new movement direction)
   * and the σ (ms) of the interval between consecutive presses on the CLIENT's sample clock (InputSample.seq
   * × INPUT_DT_MS — free of network jitter; intervals above INPUT_GAP_MS and gaps in the samples left out),
   * with the span those intervals cover. The clock ticks in INPUT_DT_MS steps, so σ below
   * A11.INPUT_SIGMA_MS means every interval was the same number of samples: a timer, not a hand. Absent in
   * telemetry from servers before this counter.
   */
  presses?: number;
  pressSigmaMs?: number;
  pressSpanMs?: number;
  /** Distinct aim directions of AIM_BUCKETS. */
  aimDistinct: number;
  /** First hits on a target after it came into view: how many, and their median delay. */
  reactions: number;
  reactionMedianMs: number;
  acc: TelemetryAccuracy[];
  /** Time with input (gaps above ACTIVE_GAP_MS are idle). */
  activeMs: number;
  /** Disconnects within A10.DISCONNECT_AFTER_HIT_MS of taking damage. */
  dcAfterHit: number;
  /** The first ROUTE_MAX distinct ROUTE_CELL_PX cells visited, in order (cell = row × 4096 + col). */
  route: number[];
}

/** Median of a list (the mean of the two middle values for an even count); 0 for none. */
export function median(xs: readonly number[]): number {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (s.length === 0) return 0;
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/**
 * Share of route `b` already walked in route `a`, in order (longest common subsequence of the cells
 * over the length of `b`): 1 = the same path, 0 = nothing in common. A-11's route repeat.
 */
export function routeRepeat(a: readonly number[], b: readonly number[]): number {
  if (b.length === 0 || a.length === 0) return 0;
  const prev = new Array<number>(b.length + 1).fill(0);
  const cur = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j]!;
  }
  return prev[b.length]! / b.length;
}
