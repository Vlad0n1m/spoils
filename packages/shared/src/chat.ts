/**
 * Rules book, chat and the world feed (docs/HEX_WORLD.md §11): channels, limits, the filter numbers,
 * slow mode, reports and sanctions thresholds, the feed kinds. No free text inside a raid: a raid
 * gets pings, emotes and the feed ticker only. Transport is a fetch long-poll over Postgres
 * LISTEN/NOTIFY (no SSE: the iDos frame sends the session as a Bearer header). WP-14 implements it.
 */
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

export type ChatChannelKind = "global" | "guild" | "party" | "feed";
export const CHAT_CHANNEL_KINDS: readonly ChatChannelKind[] = ["global", "guild", "party", "feed"];

/** World feed lines (`sys:<world>`). */
export type FeedKind =
  | "boss_killed" | "event_announced" | "event_done" | "legendary_extracted" | "base_level" | "season_top3"
  | "sector_closes" | "server_opened" | "maintenance";

/** Feed kinds the room writes into the raid ticker itself (`Tile`, HW §11.1): no channel, not stored, W not involved. */
export type TileTickerKind = "event_soon" | "airdrop" | "boss_awake";

/** Who writes in Global (HW §11.4); one object for the rule and its label. */
const GLOBAL_WRITE = { ACCOUNT_AGE_MS: DAY, MIN_LEVEL: 3 } as const;

export const CHAT = {
  /**
   * Channels: key prefix, keep, max chars, min gap between own lines, lines per minute. Global is per
   * server (one, no language channels), Guild is shared by every server, Feed is written only by W.
   */
  CHANNELS: {
    global: { prefix: "g:", keepMs: 7 * DAY, maxChars: 140, gapMs: 4_000, perMin: 8 },
    // deletedKeepMs: a line an officer deletes stays readable to admins this long (HW §11.5).
    guild: { prefix: "guild:", keepRows: 500, deletedKeepMs: 30 * DAY, maxChars: 200, gapMs: 2_000, perMin: 30 },
    party: { prefix: "party:", keepMs: DAY, maxChars: 200, gapMs: 1_000, perMin: 30 },
    feed: { prefix: "sys:", keepMs: 30 * DAY },
  },
  /**
   * Feed kinds, their text templates, whether they also go to Global and whether they go to EVERY
   * server (the feed and, with `global`, Global of each one) instead of the server where they happened.
   */
  FEED: {
    boss_killed: { text: "{tag} {nick} killed the {boss} on {tile} ({tier})", global: true, allServers: false },
    event_announced: { text: "{event} on {tile} ({tier}) in {time}", global: false, allServers: false },
    event_done: { text: "{tag} took the most {units} on {tile}", global: true, allServers: false },
    legendary_extracted: { text: "{nick} extracted a legendary {item}", global: false, allServers: false },
    base_level: { text: "{tag} base reached level {level}", global: true, allServers: false },
    season_top3: { text: "{tag} moved to #{place} in {season}", global: true, allServers: false },
    sector_closes: { text: "Sector {sector} closes — low population", global: false, allServers: false },
    server_opened: { text: "Server {server} is open", global: true, allServers: true },
    // A maintenance window (HW §15 step 1): posted once per window from its bannerFrom, to every server (fields:
    // world-rules.ts maintenanceFeedFields; poster: web lib/maintenance/feed.ts in W's world minute).
    maintenance: { text: "Update on {day} at {at} UTC: new drops close at {close} UTC", global: true, allServers: true },
  } as Readonly<Record<FeedKind, { text: string; global: boolean; allServers: boolean }>>,
  /** Raid ticker lines of the room itself (`Tile`): "Oil pump starts in 1:00", "Supply drop incoming", "Boss is awake". */
  TILE_TICKER: {
    event_soon: "{event} starts in {time}",
    airdrop: "Supply drop incoming",
    boss_awake: "Boss is awake",
  } as Readonly<Record<TileTickerKind, string>>,
  /** Feed limits: ≤ 1 line per 10 s per server (same events merged); ≤ 1 system line per 60 s in Global. */
  FEED_GAP_MS: 10_000,
  GLOBAL_SYS_GAP_MS: 60_000,
  /**
   * A feed line that comes inside the gap waits in a queue (WP-14): published as soon as the gap allows
   * (the next postFeed, the hosts' assignment poll, a chat poll or the retention cron), dropped when it
   * waited longer than TTL_MS (the feed) or GLOBAL_TTL_MS (its Global copy) — a late line is no news.
   * FEED_PAGE — feed lines per assignment answer (feedSince).
   */
  FEED_QUEUE: { TTL_MS: 10 * MIN, GLOBAL_TTL_MS: 5 * MIN, FLUSH_EVERY_MS: 2_000 },
  FEED_PAGE: 20,
  HIDE_NAME_AS: "A raider",
  /**
   * Raid ticker: 1 line (3 on PC), 4 s each, ≤ 3 queued, lines older than 10 s are dropped. WP-14 client: a line's age
   * counts from its event, end to end — W's feed line from its event on W (a merged «×2» revision from the merge), the
   * room's own line from its moment; the host relays a feed line only while it is younger than DROP_OLDER_MS by W's clock
   * (the assignment's serverTime) and at most QUEUE of them per poll, the room sends each line with its age (`a`), and the
   * client drops a waiting line once that age plus the time since it arrived reaches DROP_OLDER_MS; MAX_CHARS cuts a
   * line's text. SOON_MS — the room's `event_soon` line goes this long before the event starts ("Oil pump starts in
   * 1:00"). SEEN_MS — a feed line the ticker showed is not shown again for this long: W merges a repeated event into the
   * line («… ×2», a new revision of the same id, inside FEED_GAP_MS), and the revision only replaces the line while it is up.
   */
  TICKER: { LINES: 1, LINES_PC: 3, HOLD_MS: 4_000, QUEUE: 3, DROP_OLDER_MS: 10_000, MAX_CHARS: 160, SOON_MS: 60_000, SEEN_MS: 30_000 },
  /** NOTIFY payload limit. */
  NOTIFY_MAX_BYTES: 1_024,
  /** Ring per channel in each web process: 100 lines, ≤ 2 000 channels, LRU, evicted after 10 min idle. */
  RING: { LINES: 100, CHANNELS: 2_000, IDLE_EVICT_MS: 10 * MIN },
  /**
   * Long-poll: wait ≤ 25 s, coalesce 250 ms; one waiting poll per user; ≤ 5 000 waiters per process
   * (then retryInMs 5 000); behind the ring — read the DB (limit 100), more missed — newest 50 + gap.
   * Client: next poll ≥ 1 s after the previous start; errors back off 2–30 s; LISTEN reconnects 1–30 s.
   * CLIENT_FOLDED_GAP_MS (WP-14): the PC dock folded (it shows only the newest Global line and the badges)
   * starts a poll at most this often — in a busy Global its line is up to that late, in a quiet one a new line
   * still wakes the waiting poll at once; unfolding polls at once. Keeps a folded dock (every PC player in the
   * lobby) at ≤ 1 request per this gap instead of one per Global line (HW §11.7 «Нагрузка»).
   */
  POLL: {
    WAIT_MAX_MS: 25_000, COALESCE_MS: 250, MAX_WAITERS: 5_000, RETRY_IN_MS: 5_000, DB_LIMIT: 100, GAP_NEWEST: 50,
    CLIENT_MIN_GAP_MS: 1_000, CLIENT_FOLDED_GAP_MS: 5_000, CLIENT_BACKOFF_MS: [2_000, 30_000], LISTEN_BACKOFF_MS: [1_000, 30_000],
    /** The dock shows `offline` after this many network failures in a row (or at once when the device says it is offline). */
    CLIENT_OFFLINE_AFTER: 3,
  },
  /** Filter (HW §11.3, in this order). */
  FILTER: {
    /** Zero-width and bidi code points cut out after NFC. */
    ZERO_WIDTH: [[0x200b, 0x200f], [0x2060, 0x2060], [0xfeff, 0xfeff]],
    BIDI: [[0x202a, 0x202e], [0x2066, 0x2069]],
    /** Runs of one character are cut to this length. */
    REPEAT_MAX: 4,
    /** CAPS: ≥ 12 letters and ≥ 70 % upper case → lower case. */
    CAPS_MIN_LETTERS: 12,
    CAPS_SHARE: 0.7,
    /** Wallet addresses: base58 of 32–44 chars, 0x + 40 hex. */
    BASE58_LEN: [32, 44],
    HEX_ADDR_LEN: 40,
    /** Links allowed in Global (rendered as in-app buttons). */
    ALLOWED_LINKS: ["spoils.gg/g/", "spoils.gg/season"],
    MENTIONS_MAX: 2,
    /** Same text as one of the last 3 own lines within 120 s → chat_repeat. */
    REPEAT_LINES: 3,
    REPEAT_WINDOW_MS: 120_000,
    /** Wave: the same text ≥ 20 chars from ≥ 3 accounts in 10 min → 3rd and later lines shadowed + auto report "spam". */
    WAVE: { MIN_CHARS: 20, ACCOUNTS: 3, WINDOW_MS: 10 * MIN },
    /** Name roots banned after normalisation (nicknames, guest renames, iDos names). */
    RESERVED_ROOTS: ["admin", "mod", "staff", "spoils", "idos", "support", "official", "system"],
  },
  /**
   * Error codes of POST /api/chat/send and nickname checks. chat_muted — a live chat_mute / chat_ban
   * (the answer carries its end and the sanction id for Appeal); chat_locked — an admin locked the channel.
   */
  ERRORS: ["chat_empty", "chat_link", "chat_address", "chat_blocked", "chat_repeat", "chat_slow", "chat_locked_new", "name_filtered", "chat_muted", "chat_locked"],
  /** Slow mode (Global only): L lines in 60 s ≥ 30 → 10 s, ≥ 60 → 20 s; off when L < 20 for 2 min; manual 0–120 s or locked. */
  SLOW: { WINDOW_MS: 60_000, STEPS: [[30, 10_000], [60, 20_000]], RELEASE_BELOW: 20, RELEASE_HOLD_MS: 2 * MIN, MANUAL_MAX_MS: 120_000 },
  /** Who writes in Global: (account ≥ 24 h AND level ≥ 3) OR verified, without an active mute/ban for g or chat. */
  GLOBAL_WRITE,
  LOCKED_NEW_LABEL: `Global chat unlocks at level ${GLOBAL_WRITE.MIN_LEVEL} and ${GLOBAL_WRITE.ACCOUNT_AGE_MS / HOUR} h after sign-up (or with the Season Pass).`,
  GUEST_LABEL: "Register to chat",
  HIDDEN_LABEL: "Hidden pending review",
  /** Blocks per user. */
  BLOCK_MAX: 200,
  /** Reports: ≤ 10 an hour, one per line, ±10 lines of context copied. */
  REPORT: { PER_HOUR: 10, CONTEXT_LINES: 10, REASONS: ["Spam", "Abuse", "Scam", "Cheating", "Other"] },
  /** Lines a hidden or deleted message shows instead of its text (HW §11.5); `{nick}` — the officer. */
  DELETED_LABEL: "Removed by officer {nick}",
  STAFF_BADGE: "STAFF",
  /** The appeal decision, a system line only its author sees (HW §11.5). */
  APPEAL_DECIDED: {
    upheld: "Your appeal was reviewed: the restriction stays.",
    granted: "Your appeal was granted: the restriction is lifted.",
  },
  /**
   * Flood guard of POST /api/chat/send per account and web process (WP-14): a token bucket of BURST sends refilled one
   * per REFILL_MS, over it 429 rate_limited before any database work. Far above what the channel limits let through
   * (Party 1 s, Guild 2 s, Global 4 s apart: < 2 lines a second in all), it only stops a script hammering the route.
   */
  SEND_FLOOD: { BURST: 10, REFILL_MS: 400 },
  /** Per-process caches of the web (WP-14): a user's channels and write state, a channel's settings, a user's blocks. */
  CACHE: { CHANNELS_MS: 10_000, SETTINGS_MS: 5_000, BLOCKS_MS: 60_000 },
  /** chat-retention cron: rows deleted per statement (a long delete would hold the table). */
  RETENTION_BATCH: 5_000,
  /**
   * Auto action on reports: ≥ 3 different reporter groups (a guild; all guildless = one group; one
   * account cluster = one reporter) on one author's lines in 15 min; a reporter is ≥ 7 days old and
   * level ≥ 5. Default: hide the lines; a 30 min Global mute only with ≥ 2 trusted reporters
   * (≥ 3 confirmed reports in 60 days and ≤ 20 % rejected). ≤ 1 auto action per author per 24 h.
   * HIDE_MS (WP-14 default): the hide also covers the author's new lines this long (a chat_hide
   * sanction), so a reported flood stops at once while it waits for review; the author still sees them.
   */
  AUTO: {
    GROUPS: 3, WINDOW_MS: 15 * MIN, REPORTER_MIN_AGE_MS: 7 * DAY, REPORTER_MIN_LEVEL: 5,
    MUTE_MS: 30 * MIN, TRUSTED_NEEDED: 2, TRUSTED_CONFIRMED: 3, TRUSTED_WINDOW_MS: 60 * DAY, TRUSTED_MAX_REJECTED: 0.2,
    PER_AUTHOR_MS: DAY, HIDE_MS: 15 * MIN,
  },
  /** Strikes: 3 in 24 h → auto mute 1 h; repeated auto mutes in 30 days: 1 h → 24 h → 7 days. */
  STRIKE: { COUNT: 3, WINDOW_MS: DAY, MUTES_MS: [HOUR, DAY, 7 * DAY], ESCALATE_WINDOW_MS: 30 * DAY },
  /** Report abuser: ≥ 10 rejected reports in 7 days → reports_ignored for IGNORE_MS (WP-14 default; an admin revokes earlier). */
  ABUSER: { REJECTED: 10, WINDOW_MS: 7 * DAY, IGNORE_MS: 30 * DAY },
  /** One appeal per sanction, ≤ 500 chars (a textarea + Send, no <form>). */
  APPEAL_MAX_CHARS: 500,
  /**
   * UI: PC dock 380 × 44 folded, 380 × 420 open; phone drawer 340 px; targets ≥ 44 px, text ≥ 13 px; ≤ 150 lines in the DOM.
   * KEYBOARD_MIN_PX — the visible viewport this much shorter than the layout: the on-screen keyboard is up (the Guild
   * panel's chat then follows visualViewport, HW §11.6).
   */
  UI: { DOCK_FOLDED: [380, 44], DOCK_OPEN: [380, 420], DRAWER_PX: 340, TOUCH_MIN_PX: 44, TEXT_MIN_PX: 13, DOM_MAX_LINES: 150, BADGE_CAP: 99, KEYBOARD_MIN_PX: 120 },
} as const;

/** Channel key: "g:eu1", "guild:<id>", "party:<id>", "sys:eu1". */
export function chatChannelKey(kind: ChatChannelKind, id: string): string {
  return `${CHAT.CHANNELS[kind].prefix}${id}`;
}

/** Kind and id of a channel key, or null. */
export function parseChatChannel(key: string): { kind: ChatChannelKind; id: string } | null {
  if (typeof key !== "string") return null;
  for (const kind of CHAT_CHANNEL_KINDS) {
    const p = CHAT.CHANNELS[kind].prefix;
    if (key.startsWith(p) && key.length > p.length && key.length <= p.length + 64) return { kind, id: key.slice(p.length) };
  }
  return null;
}

/**
 * Auto slow mode of Global (HW §11.3): the gap a channel gets for `linesLastMin` lines in the last
 * 60 s. Below RELEASE_BELOW the current mode is kept until `quietForMs` reaches RELEASE_HOLD_MS.
 */
export function chatSlowMs(currentMs: number, linesLastMin: number, quietForMs: number): number {
  let target = 0;
  for (const [lines, ms] of CHAT.SLOW.STEPS) if (linesLastMin >= lines) target = ms;
  if (target >= currentMs) return target;
  if (linesLastMin < CHAT.SLOW.RELEASE_BELOW && quietForMs >= CHAT.SLOW.RELEASE_HOLD_MS) return 0;
  return currentMs;
}

/** Slow mode line over the Global input (HW §11.3), from the gap chatSlowMs gives: "Slow mode: 10s"; null when off. */
export function slowModeLabel(gapMs: number): string | null {
  if (!(gapMs > 0)) return null;
  return `Slow mode: ${Math.ceil(Math.min(gapMs, CHAT.SLOW.MANUAL_MAX_MS) / 1000)}s`;
}

const fillTemplate = (tpl: string, fields: Readonly<Record<string, string | number>>): string =>
  tpl.replace(/\{(\w+)\}/g, (_, k: string) => (fields[k] === undefined ? "" : String(fields[k]))).replace(/\s+/g, " ").trim();

/** Fills a feed template ("{tag} base reached level {level}"); unknown fields stay empty. */
export function feedText(kind: FeedKind, fields: Readonly<Record<string, string | number>>): string {
  return fillTemplate(CHAT.FEED[kind].text, fields);
}

/** Fills a raid ticker line of the room ("{event} starts in {time}" → "Oil pump starts in 1:00"). */
export function tileTickerText(kind: TileTickerKind, fields: Readonly<Record<string, string | number>> = {}): string {
  return fillTemplate(CHAT.TILE_TICKER[kind], fields);
}

/** A raid ticker line's kind: a world feed line (FeedKind) or a line of the room itself (TileTickerKind). */
export type TickerKind = FeedKind | TileTickerKind;

/**
 * One raid ticker line in an `ev` batch (EventsMsg.ticker; HW §11.1 «Лента в рейде», WP-14 client): `k` — its kind, `t` —
 * the text as W's feed (`feedText`, a hidden name already `A raider`) or the room (`tileTickerText`) wrote it. A world
 * feed line comes from the host's relay (game-server world/feed-relay.ts: the assignment's new `sys:<world>` lines go to
 * the people of every room of the host); a tile line — from the room (`tileTickerLine`). No free text: both are
 * templates of this book.
 */
export interface TickerEvMsg {
  k: TickerKind;
  t: string;
  /**
   * A world feed line's id on W. W merges a repeated event into its line (same id, new text «… ×2»); the client replaces
   * the shown or waiting line of this id and never shows one id twice (CHAT.TICKER.SEEN_MS). Absent on the room's lines.
   */
  i?: number;
  /**
   * How old the news is when the room sends it, ms: since the feed line's event on W (a merged revision — since the merge)
   * or since the room's own line's moment. The client counts CHAT.TICKER.DROP_OLDER_MS from the event, not from the line's
   * arrival (HW §11.1: lines older than 10 s are dropped — end to end). Absent — 0 (a host before this field).
   */
  a?: number;
}

/** A ticker line's age `a` as the room sends it: whole ms, never below 0. */
export function tickerAge(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
}

/** A world feed kind (the `World feed in raid` switch hides these; the room's own lines stay). */
export function isFeedKind(k: unknown): k is FeedKind {
  return typeof k === "string" && Object.prototype.hasOwnProperty.call(CHAT.FEED, k);
}

/** A kind of the room's own ticker lines (CHAT.TILE_TICKER). */
export function isTileTickerKind(k: unknown): k is TileTickerKind {
  return typeof k === "string" && Object.prototype.hasOwnProperty.call(CHAT.TILE_TICKER, k);
}

/** The room's own ticker line ("Oil pump starts in 1:00", "Boss is awake"), cut to CHAT.TICKER.MAX_CHARS. */
export function tileTickerLine(kind: TileTickerKind, fields: Readonly<Record<string, string | number>> = {}): TickerEvMsg {
  return { k: kind, t: tileTickerText(kind, fields).slice(0, CHAT.TICKER.MAX_CHARS) };
}

/**
 * A ticker line off the wire (an `ev` batch), checked: a known kind and a non-empty text, cut to MAX_CHARS, the feed
 * line's id kept when it is a positive integer on a feed kind, the age `a` when it is a number above 0 (whole ms); else
 * null.
 */
export function parseTickerLine(v: unknown): TickerEvMsg | null {
  if (!v || typeof v !== "object") return null;
  const { k, t, i, a } = v as { k?: unknown; t?: unknown; i?: unknown; a?: unknown };
  if (!(isFeedKind(k) || isTileTickerKind(k)) || typeof t !== "string") return null;
  const text = t.replace(/\s+/g, " ").trim().slice(0, CHAT.TICKER.MAX_CHARS);
  if (!text) return null;
  const out: TickerEvMsg = isFeedKind(k) && typeof i === "number" && Number.isSafeInteger(i) && i > 0 ? { k, t: text, i } : { k, t: text };
  const age = typeof a === "number" ? tickerAge(a) : 0;
  if (age > 0) out.a = age;
  return out;
}

/**
 * Channel keys a feed line of `kind` is written to: the feed of the server where it happened
 * (`sys:<world>`) and its Global (`g:<world>`) when `global`; for an `allServers` kind
 * (server_opened) the same on every server in `worlds`.
 */
export function feedChannels(kind: FeedKind, world: string, worlds: readonly string[] = [world]): string[] {
  const f = CHAT.FEED[kind];
  const targets = f.allServers ? [...new Set([world, ...worlds])] : [world];
  return targets.flatMap((w) => (f.global ? [chatChannelKey("feed", w), chatChannelKey("global", w)] : [chatChannelKey("feed", w)]));
}

/** An unread badge: the count, or "99+" over CHAT.UI.BADGE_CAP. */
export function chatBadgeText(n: number): string {
  return n > CHAT.UI.BADGE_CAP ? `${CHAT.UI.BADGE_CAP}+` : String(Math.max(0, Math.floor(n)));
}
