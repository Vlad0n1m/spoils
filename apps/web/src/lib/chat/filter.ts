/**
 * The chat text filter (docs/HEX_WORLD.md §11.3, in this order) and the nickname filter. Pure: the steps
 * that need the database (the same text as one of the last own lines — chat_repeat; a spam wave from
 * several accounts) are in limits.ts and send.ts.
 *  1. NFC; control, zero-width (CHAT.FILTER.ZERO_WIDTH) and bidi (CHAT.FILTER.BIDI) code points cut out
 *     (also the soft hyphen and the invisible math operators: they hide a word the same way).
 *  2. Whitespace collapsed; nothing left — chat_empty. Length in code points (cut to the channel's maxChars).
 *  3. A run of one character cut to CHAT.FILTER.REPEAT_MAX; CAPS (≥ CAPS_MIN_LETTERS letters, ≥ CAPS_SHARE
 *     upper case) → lower case.
 *  4. Links (a scheme, `www.`, `t.me/`, `discord.gg`, a domain with a known TLD): in Global — chat_link;
 *     `spoils.gg/g/<TAG>` and `spoils.gg/season` (CHAT.FILTER.ALLOWED_LINKS) pass and render as in-app
 *     buttons; in Guild and Party a link stays plain, never clickable, text.
 *  5. Wallet addresses (base58 of 32–44, `0x` + 40 hex) in Global — chat_address.
 *  6. Profanity masked word by word (lib/guild/name-filter.ts maskProfanity roots) with Latin↔Cyrillic
 *     (and Greek) look-alikes folded both ways; the hard list in Global — chat_blocked and a strike.
 *  7. At most CHAT.FILTER.MENTIONS_MAX `@Nick` count as mentions (the rest stay plain text).
 * Nicknames (registration, a guest's rename, the name iDos gives): the profanity check with look-alikes
 * and the reserved roots CHAT.FILTER.RESERVED_ROOTS after normalisation — `name_filtered`.
 */
import { CHAT, type ChatChannelKind } from "@extract/shared";
import { hasProfanity, normalizeForFilter } from "../guild/name-filter";

export type WriteKind = Exclude<ChatChannelKind, "feed">;
export type FilterCode = "chat_empty" | "chat_link" | "chat_address" | "chat_blocked";

export type FilterResult =
  | { ok: true; text: string; mentions: string[] }
  /** `strike` — the hard list in Global: the send route adds a strike (sanctions.ts addStrike). */
  | { ok: false; code: FilterCode; strike?: true };

const inRanges = (cp: number, ranges: readonly (readonly number[])[]) => ranges.some(([a, b]) => cp >= a! && cp <= b!);

/** Invisible format characters outside the spec's lists that hide a word just as well. */
const EXTRA_INVISIBLE: readonly (readonly [number, number])[] = [
  [0x00ad, 0x00ad], // soft hyphen
  [0x034f, 0x034f], // combining grapheme joiner
  [0x115f, 0x1160], // Hangul fillers
  [0x17b4, 0x17b5],
  [0x180e, 0x180e], // Mongolian vowel separator
  [0x2061, 0x2064], // invisible math operators
  [0x206a, 0x206f], // deprecated format characters
  [0x3164, 0x3164], // Hangul filler
  [0xfff9, 0xfffb], // interlinear annotation
];

/** Step 1: NFC, control / zero-width / bidi code points cut; tabs and line breaks become spaces. */
export function stripInvisible(raw: string): string {
  let out = "";
  for (const ch of raw.normalize("NFC")) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x2028 || cp === 0x2029) {
      out += " ";
      continue;
    }
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue;
    if (inRanges(cp, CHAT.FILTER.ZERO_WIDTH) || inRanges(cp, CHAT.FILTER.BIDI) || inRanges(cp, EXTRA_INVISIBLE)) continue;
    out += ch;
  }
  return out;
}

/** Step 2: whitespace runs → one space, trimmed. */
export const collapseSpaces = (s: string): string => s.replace(/\s+/gu, " ").trim();

/** Length in code points (what the limits count). */
export const codePoints = (s: string): number => [...s].length;

const cutCodePoints = (s: string, n: number): string => {
  const cps = [...s];
  return cps.length <= n ? s : cps.slice(0, n).join("").trimEnd();
};

/** Step 3a: a run of one character longer than CHAT.FILTER.REPEAT_MAX is cut to it. */
export function squashRepeats(s: string): string {
  const max = CHAT.FILTER.REPEAT_MAX;
  return s.replace(/(.)\1+/gsu, (run, ch: string) => ([...run].length > max ? ch.repeat(max) : run));
}

/** Step 3b: shouting (≥ CAPS_MIN_LETTERS letters, ≥ CAPS_SHARE of them upper case) → lower case. */
export function calmCaps(s: string): string {
  let letters = 0;
  let upper = 0;
  for (const ch of s) {
    if (!/\p{L}/u.test(ch)) continue;
    letters++;
    if (/\p{Lu}/u.test(ch)) upper++;
  }
  return letters >= CHAT.FILTER.CAPS_MIN_LETTERS && upper / letters >= CHAT.FILTER.CAPS_SHARE ? s.toLowerCase() : s;
}

// ---------------------------------------------------------------- links and addresses

/** TLDs a bare domain is a link with (a word with a dot and one of these). */
const TLDS = [
  "com", "net", "org", "io", "gg", "xyz", "ru", "me", "co", "app", "dev", "tv", "ly", "link", "site", "online", "shop",
  "top", "info", "biz", "cc", "to", "us", "uk", "de", "fr", "kz", "ua", "by", "cn", "jp", "ai", "so", "fun", "live",
  "pro", "club", "win", "bet", "cash", "money", "finance", "exchange", "games", "game", "gift", "click", "store",
  "space", "tech", "vip", "icu", "ws", "su", "eu", "sol", "art", "lol", "page", "gl", "sh", "is", "im", "fm", "one",
];
const LINK_RES: readonly RegExp[] = [
  /\b[a-z][a-z0-9+.-]{1,15}:\/\/\S+/iu,
  /\bwww\.\S+/iu,
  /\b(?:t|telegram)\.me\/?\S*/iu,
  /\bdiscord(?:app)?\.(?:gg|com\/invite)\S*/iu,
  new RegExp(String.raw`(?:^|[^\p{L}\p{N}@_-])[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9-]+)*\.(?:${TLDS.join("|")})(?![\p{L}\p{N}])`, "iu"),
];
/** The in-app links Global allows: `spoils.gg/g/<TAG>` (a guild page) and `spoils.gg/season`. */
export const IN_APP_LINK_RE = /\b(?:https?:\/\/)?(?:www\.)?spoils\.gg\/(?:g\/([A-Za-z0-9]{2,4})|season)\b\/?/giu;

/** The text holds a link other than the allowed in-app ones. */
export function hasForeignLink(s: string): boolean {
  const rest = s.replace(IN_APP_LINK_RE, " ");
  return LINK_RES.some((re) => re.test(rest));
}

const BASE58_RE = new RegExp(String.raw`(?<![1-9A-HJ-NP-Za-km-z])[1-9A-HJ-NP-Za-km-z]{${CHAT.FILTER.BASE58_LEN[0]},${CHAT.FILTER.BASE58_LEN[1]}}(?![1-9A-HJ-NP-Za-km-z])`, "u");
const HEX_ADDR_RE = new RegExp(String.raw`0x[0-9a-fA-F]{${CHAT.FILTER.HEX_ADDR_LEN}}(?![0-9a-fA-F])`, "u");

/** A wallet address: base58 of 32–44 (with a digit — a long word is no address) or 0x + 40 hex. */
export function hasWalletAddress(s: string): boolean {
  if (HEX_ADDR_RE.test(s)) return true;
  const m = s.match(new RegExp(BASE58_RE.source, "gu")) ?? [];
  return m.some((t) => /\d/.test(t) && /[A-Za-z]/.test(t));
}

// ---------------------------------------------------------------- profanity with look-alikes

const CYR_TO_LAT: Readonly<Record<string, string>> = {
  а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x",
  і: "i", ј: "j", ѕ: "s", ԁ: "d", ӏ: "l", ԛ: "q", ԝ: "w", ү: "y", һ: "h",
  // Greek
  α: "a", β: "b", ε: "e", η: "n", ι: "i", κ: "k", μ: "m", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ς: "c",
};
const LAT_TO_CYR: Readonly<Record<string, string>> = {
  a: "а", b: "в", e: "е", k: "к", m: "м", h: "н", o: "о", p: "р", c: "с", t: "т", y: "у", x: "х", i: "і", "3": "з", "6": "б",
};

const mapChars = (s: string, map: Readonly<Record<string, string>>) => {
  let out = "";
  for (const ch of s.toLowerCase()) out += map[ch] ?? ch;
  return out;
};

/** The word read as Latin and as Cyrillic (look-alikes folded): "хуй" with a Latin x is still caught. */
export function lookAlikes(word: string): string[] {
  return [word, mapChars(word, CYR_TO_LAT), mapChars(word, LAT_TO_CYR)];
}

/** One word holds a profanity root in any of its look-alike readings. */
export function wordProfane(word: string): boolean {
  return lookAlikes(word).some((w) => hasProfanity(w));
}

/**
 * The hard list (Global: chat_blocked and a strike): slurs and hate, not plain swearing — that is masked.
 * Matched on the normalised look-alike readings like the mask roots. Only roots no common word contains
 * (a strike on "жидкость" or "kkkk" laughter would punish the innocent; those stay masked, not blocked).
 * HARD_PHRASES are matched over the whole line with the spaces dropped ("heil hitler").
 */
const HARD_ROOTS = ["nigger", "nigga", "faggot", "kike", "пидор", "пидар", "pidor", "pidar"];
const HARD_PHRASES = ["heilhitler", "siegheil"];

export function wordHard(word: string): boolean {
  return lookAlikes(word).some((w) => {
    const n = normalizeForFilter(w);
    return n.length > 0 && HARD_ROOTS.some((r) => n.includes(r));
  });
}

/** The line holds a hard root in a word, or a hard phrase across words. */
export function textHard(text: string): boolean {
  if (text.split(/\s+/u).some(wordHard)) return true;
  return lookAlikes(text).some((w) => {
    const n = normalizeForFilter(w);
    return HARD_PHRASES.some((p) => n.includes(p));
  });
}

/** Every word with a profanity root (any reading) becomes asterisks; the rest is kept as typed. */
export function maskWords(text: string): string {
  return text.replace(/\S+/gu, (w) => (wordProfane(w) ? "*".repeat(Math.min(8, Math.max(3, [...w].length))) : w));
}

// ---------------------------------------------------------------- mentions

const MENTION_RE = /(^|[^\p{L}\p{N}_])@([A-Za-z0-9_]{2,16})(?![A-Za-z0-9_])/gu;

/** The first CHAT.FILTER.MENTIONS_MAX distinct `@Nick` (lower case); more stay plain text. */
export function mentionsOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(MENTION_RE)) {
    const nick = m[2]!.toLowerCase();
    if (!out.includes(nick)) out.push(nick);
    if (out.length >= CHAT.FILTER.MENTIONS_MAX) break;
  }
  return out;
}

// ---------------------------------------------------------------- the whole filter

/**
 * Steps 1–7 for a line in a channel of `kind`. Returns the text to store (masked, squashed, cut to the
 * channel's maxChars) and its mentions, or the error code.
 */
export function filterChat(raw: unknown, kind: WriteKind): FilterResult {
  if (typeof raw !== "string") return { ok: false, code: "chat_empty" };
  // A runaway paste is cut before the per-character work (the limit is in code points, 4 bytes at most each).
  let text = collapseSpaces(stripInvisible(raw.slice(0, 4_000)));
  if (!text) return { ok: false, code: "chat_empty" };
  text = calmCaps(squashRepeats(text));
  const global = kind === "global";
  if (global && hasForeignLink(text)) return { ok: false, code: "chat_link" };
  if (global && hasWalletAddress(text)) return { ok: false, code: "chat_address" };
  if (global && textHard(text)) return { ok: false, code: "chat_blocked", strike: true };
  text = cutCodePoints(maskWords(text), CHAT.CHANNELS[kind].maxChars);
  if (!text) return { ok: false, code: "chat_empty" };
  return { ok: true, text, mentions: mentionsOf(text) };
}

// ---------------------------------------------------------------- nicknames

/** Tokens of a nickname: split at `_`, digits and camelCase humps ("ModRook" → mod, rook). */
function nameTokens(nick: string): string[] {
  return nick
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z]+|\s+/)
    .map((t) => t.toLowerCase())
    .filter(Boolean);
}

/**
 * A nickname passes the chat filter (HW §11.3 «Ники»): no profanity in any look-alike reading, none of the
 * reserved roots after normalisation (lower case, leetspeak mapped, separators dropped: "4dm1n", "Ad_min").
 * Roots shorter than 4 letters ("mod") are matched as a whole token so "Modest" and "Commodore" pass.
 */
export function nameAllowed(nick: string): boolean {
  const clean = stripInvisible(nick);
  if (wordProfane(clean) || wordHard(clean)) return false;
  const norm = lookAlikes(clean).map(normalizeForFilter);
  const tokens = nameTokens(clean.replace(/[0-9]/g, (d) => ({ "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t" })[d] ?? " "));
  return !CHAT.FILTER.RESERVED_ROOTS.some((root) =>
    root.length < 4 ? tokens.some((t) => t === root || t === `${root}s`) : norm.some((n) => n.includes(root)),
  );
}
