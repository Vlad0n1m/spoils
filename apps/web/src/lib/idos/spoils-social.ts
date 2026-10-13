/**
 * Social tasks "Earn SPOILS" (Zealy/Galxe-style board), the pure rules. A fixed catalog, one-time per
 * account; a task is hidden while its URL env is empty. A verified task becomes a spoils_grants row
 * (grant_id `social:{task}:{user}`, metric = quest id = the task id, quest_slot 0) sent by the same flush
 * as the daily-task grants (lib/idos/spoils-grants.ts): Cloud Code `spoilsAward` adds progress to the
 * iDos PERMANENT quest of that id, then ClaimQuestReward without a CycleID.
 *
 * Verification:
 * - visit: Open (server stores started_at) → Verify allowed ≥ SOCIAL_VISIT_WAIT_MS later (server time).
 * - telegram: the bot binds the Telegram user to the account on `/start <code>` (webhook), Verify asks
 *   the Bot API getChatMember of the channel.
 * - x_post: a post with the account's code; Verify reads the public oEmbed of the pasted post URL.
 *
 * DB side: spoils-social-db.ts; routes /api/social/tasks/**, /api/social/telegram/webhook.
 * Client-safe: no node imports (the Earn tab imports the types and the code helpers).
 */
import { tooNew, type SpoilsConfig, type SpoilsGrantStatus, type SpoilsIneligible } from "./spoils-rules";

export type SocialTaskKind = "visit" | "telegram" | "x_post";
export type SocialPlatform = "x" | "tiktok" | "youtube" | "idos" | "telegram";

export const SOCIAL_TASK_IDS = [
  "social_x_follow",
  "social_tiktok_follow",
  "social_youtube_sub",
  "social_idos_like",
  "social_idos_follow",
  "social_tg_join",
  "social_x_post",
] as const;
export type SocialTaskId = (typeof SOCIAL_TASK_IDS)[number];

/** The SPOILS title page on iDos Games (like / follow tasks). */
export const IDOS_TITLE_PAGE_URL = "https://idosgames.com/app/8YECHSD4/";
/** Linked in the X post text. */
export const SPOILS_SITE_URL = "https://spoils.gg";

interface SocialTaskDef {
  id: SocialTaskId;
  kind: SocialTaskKind;
  platform: SocialPlatform;
  title: string;
  hint: string;
  /** SPOILS paid; must match the Main reward of the iDos permanent quest of the same id. */
  reward: number;
  /** Env holding the link; null = the fixed `fixedUrl`. */
  urlEnv: string | null;
  fixedUrl?: string;
}

/** The catalog. Rewards decided by Vlad 10.10 (50 per visit task, 300 for Telegram and the X post). */
export const SOCIAL_TASKS: readonly SocialTaskDef[] = [
  { id: "social_x_follow", kind: "visit", platform: "x", title: "Follow SPOILS on X", hint: "Open our X page and follow.", reward: 50, urlEnv: "SOCIAL_X_URL" },
  { id: "social_tiktok_follow", kind: "visit", platform: "tiktok", title: "Follow SPOILS on TikTok", hint: "Open our TikTok and follow.", reward: 50, urlEnv: "SOCIAL_TIKTOK_URL" },
  { id: "social_youtube_sub", kind: "visit", platform: "youtube", title: "Subscribe on YouTube", hint: "Open our channel and subscribe.", reward: 50, urlEnv: "SOCIAL_YOUTUBE_URL" },
  { id: "social_idos_like", kind: "visit", platform: "idos", title: "Like SPOILS on iDos Games", hint: "Open the SPOILS page on iDos Games and tap Like.", reward: 50, urlEnv: null, fixedUrl: IDOS_TITLE_PAGE_URL },
  { id: "social_idos_follow", kind: "visit", platform: "idos", title: "Follow SPOILS on iDos Games", hint: "Open the SPOILS page on iDos Games and tap Follow.", reward: 50, urlEnv: null, fixedUrl: IDOS_TITLE_PAGE_URL },
  { id: "social_tg_join", kind: "telegram", platform: "telegram", title: "Join our Telegram", hint: "Start our bot, join the channel, then verify.", reward: 300, urlEnv: "SOCIAL_TG_URL" },
  { id: "social_x_post", kind: "x_post", platform: "x", title: "Post about SPOILS on X", hint: "Post with your code, then paste the post link.", reward: 300, urlEnv: "SOCIAL_X_URL" },
];

const BY_ID = new Map<string, SocialTaskDef>(SOCIAL_TASKS.map((t) => [t.id, t]));

export function isSocialTaskId(v: unknown): v is SocialTaskId {
  return typeof v === "string" && BY_ID.has(v);
}

/** Seconds a visit task must stay open before Verify (server time). */
export const SOCIAL_VISIT_WAIT_MS = 30_000;
/** spoils_grants.quest_slot of social grants: a permanent iDos quest, not a daily rank. */
export const SOCIAL_QUEST_SLOT = 0;
/** spoils_grants.task_slot of social grants (no daily-task slot). */
export const SOCIAL_TASK_SLOT = -1;

/** The grant id of social task `taskId` of `userId` (the idempotency key here, the script's dedup key there). */
export function socialGrantId(taskId: SocialTaskId, userId: string): string {
  return `social:${taskId}:${userId}`;
}

type Env = Record<string, string | undefined>;
const envStr = (env: Env, k: string) => (env[k] ?? "").trim();

export interface SocialEnv {
  dailyGrants: number;
  xHandle: string | null;
  tg: { url: string; chatId: string; botToken: string; botUsername: string } | null;
  webhookSecret: string | null;
}

/** SPOILS_SOCIAL_DAILY_GRANTS (500), the X handle (from SOCIAL_X_URL), the Telegram bot settings. */
export function socialEnv(env: Env = process.env): SocialEnv {
  const n = Number(envStr(env, "SPOILS_SOCIAL_DAILY_GRANTS"));
  const tgUrl = envStr(env, "SOCIAL_TG_URL");
  const chatId = envStr(env, "SOCIAL_TG_CHAT_ID");
  const botToken = envStr(env, "TELEGRAM_BOT_TOKEN");
  const botUsername = envStr(env, "TELEGRAM_BOT_USERNAME").replace(/^@/, "");
  const secret = envStr(env, "TELEGRAM_WEBHOOK_SECRET");
  return {
    dailyGrants: envStr(env, "SPOILS_SOCIAL_DAILY_GRANTS") !== "" && Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 500,
    xHandle: xHandleOf(envStr(env, "SOCIAL_X_URL")),
    tg: tgUrl && chatId && botToken && /^[A-Za-z0-9_]{5,32}$/.test(botUsername) ? { url: tgUrl, chatId, botToken, botUsername } : null,
    webhookSecret: secret.length > 0 ? secret : null,
  };
}

export interface ConfiguredTask extends SocialTaskDef {
  url: string;
}

/** The tasks whose links are configured (each hidden while its URL env is empty). */
export function configuredTasks(env: Env = process.env): ConfiguredTask[] {
  const se = socialEnv(env);
  const out: ConfiguredTask[] = [];
  for (const t of SOCIAL_TASKS) {
    const url = t.urlEnv ? envStr(env, t.urlEnv) : (t.fixedUrl ?? "");
    if (!/^https:\/\//i.test(url)) continue;
    if (t.kind === "telegram" && !se.tg) continue;
    if (t.kind === "x_post" && !se.xHandle) continue;
    out.push({ ...t, url });
  }
  return out;
}

export function configuredTask(id: string, env: Env = process.env): ConfiguredTask | null {
  return configuredTasks(env).find((t) => t.id === id) ?? null;
}

/** Ms left before a visit task started at `startedAt` can be verified (0 = now). */
export function visitRemainingMs(startedAt: Date, now: Date): number {
  return Math.max(0, startedAt.getTime() + SOCIAL_VISIT_WAIT_MS - now.getTime());
}

/** "guest": a guest sees the tasks and their rewards (previewSocialTasks) but must register first. */
export type SocialIneligible = Exclude<SpoilsIneligible, "pvp_task"> | "guest";

/** Why the player may not start social tasks (same gate as the daily-task SPOILS), or null. */
export function socialIneligible(cfg: SpoilsConfig, p: { linked: boolean; level: number; createdAt: Date }, now: Date): SocialIneligible | null {
  if (!cfg.enabled) return "disabled";
  if (!p.linked) return "not_linked";
  if (p.level < cfg.minLevel) return "low_level";
  if (tooNew(cfg, p.createdAt, now)) return "too_new";
  return null;
}

// ---------------------------------------------------------------------------- X

/** `@handle` of an X profile URL (x.com / twitter.com), or null. */
export function xHandleOf(url: string): string | null {
  const m = /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/?(?:[?#].*)?$/i.exec(url.trim());
  if (!m) return null;
  const h = m[1]!;
  return /^(i|home|intent|search|explore|share)$/i.test(h) ? null : h;
}

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

/** The account's stable post code, e.g. `SPOILS-7K2Q9F` (a hash of the id; uniqueness comes from the post id). */
export function xCodeOf(userId: string): string {
  // FNV-1a, 32 bit, twice with different seeds: 6 chars of 5 bits each.
  const fnv = (seed: number) => {
    let h = seed >>> 0;
    for (let i = 0; i < userId.length; i++) {
      h ^= userId.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
  };
  const a = fnv(0x811c9dc5);
  const b = fnv(0x2f0a1b3c);
  let out = "";
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[((i < 3 ? a : b) >>> ((i % 3) * 5)) & 31];
  return `SPOILS-${out}`;
}

/** The prefilled "post on X" link: the code, the @handle and the site. */
export function xIntentUrl(code: string, handle: string): string {
  const text = `Looting the dead and trading the living in @${handle}, a free extraction shooter on Solana. ${SPOILS_SITE_URL} ${code}`;
  return `https://x.com/intent/post?text=${encodeURIComponent(text)}`;
}

export interface XStatusRef {
  statusId: string;
  /** For the oEmbed call and the proof. */
  canonical: string;
}

/** A pasted X post URL (x.com / twitter.com …/status/<id>), or null. */
export function parseXStatusUrl(input: unknown): XStatusRef | null {
  if (typeof input !== "string") return null;
  const s = input.trim();
  if (s.length > 300) return null;
  const m =
    /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:([A-Za-z0-9_]{1,15})|i(?:\/web)?)\/status(?:es)?\/(\d{1,20})(?:\/[A-Za-z0-9_/]*)?\/?(?:[?#][^\s]*)?$/i.exec(s);
  if (!m) return null;
  const handle = m[1] && !/^i$/i.test(m[1]) ? m[1] : "i";
  const statusId = m[2]!.replace(/^0+(?=\d)/, "");
  return { statusId, canonical: `https://twitter.com/${handle}/status/${statusId}` };
}

/** Whether the oEmbed `html` (the post text) carries `code` as a whole token, any case. */
export function oembedHasCode(html: unknown, code: string): boolean {
  if (typeof html !== "string") return false;
  // The post body is the first <p> of the blockquote; tags are stripped so markup can't split the code.
  const text = html.replace(/<[^>]*>/g, " ").replace(/&[a-z]+;|&#\d+;/gi, " ");
  const esc = code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9-])${esc}($|[^A-Za-z0-9-])`, "i").test(text);
}

/** The post author's profile (oEmbed author_url → lowercased `x.com/<handle>`), or null. */
export function oembedAuthor(body: unknown): string | null {
  const u = (body as { author_url?: unknown } | null)?.author_url;
  if (typeof u !== "string") return null;
  const m = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/?$/i.exec(u.trim());
  return m ? `x.com/${m[1]!.toLowerCase()}` : null;
}

// ---------------------------------------------------------------------------- Telegram

/** A fresh deep-link code (`start` parameter: [A-Za-z0-9_-], ≤ 64). */
export function newTgCode(): string {
  const b = new Uint8Array(12);
  globalThis.crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += CODE_ALPHABET[x & 31];
  return s;
}

export function tgDeepLink(botUsername: string, code: string): string {
  return `https://t.me/${botUsername}?start=${encodeURIComponent(code)}`;
}

/** The code of a `/start <code>` message (also `/start@Bot <code>`), or null. */
export function parseStartCommand(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const m = /^\/start(?:@[A-Za-z0-9_]+)?\s+([A-Za-z0-9_-]{4,64})\s*$/.exec(text.trim());
  return m ? m[1]! : null;
}

/** getChatMember's result: is this user in the channel? */
export function tgIsMember(result: unknown): boolean {
  const r = result as { status?: unknown; is_member?: unknown } | null;
  if (!r || typeof r !== "object") return false;
  if (r.status === "member" || r.status === "administrator" || r.status === "creator") return true;
  return r.status === "restricted" && r.is_member === true;
}

// ---------------------------------------------------------------------------- DTO

export type SocialTaskState = "open" | "started" | "done";

export interface SocialTaskDto {
  id: SocialTaskId;
  kind: SocialTaskKind;
  platform: SocialPlatform;
  title: string;
  hint: string;
  reward: number;
  url: string;
  state: SocialTaskState;
  /** visit, started: ms until Verify is allowed. */
  remainingMs: number;
  /** done: the grant's status (null = none yet, e.g. no budget left that day). */
  grant: SpoilsGrantStatus | null;
  /** x_post: the account's code and the prefilled post link. */
  xCode?: string;
  intentUrl?: string;
  /** telegram: the bot deep link (after start) and whether the bot bound a Telegram account. */
  tgLink?: string;
  tgBound?: boolean;
  /** x_post done: the post. */
  proof?: string;
}

/** GET /api/social/tasks. */
export interface SocialTasksDto {
  enabled: boolean;
  /** null = the player can start tasks. */
  ineligible: SocialIneligible | null;
  minLevel: number;
  /** Account age the env asks for, hours (0 = none; the "too_new" copy). */
  minAgeH: number;
  tasks: SocialTaskDto[];
  serverTime: number;
}
