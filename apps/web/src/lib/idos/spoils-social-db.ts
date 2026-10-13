/**
 * Social tasks "Earn SPOILS", the DB and network side (rules in spoils-social.ts; tables
 * social_task_progress, social_tg_links, spoils_social_days in migration 022).
 *
 * - listSocialTasks: GET /api/social/tasks.
 * - startSocialTask: Open (visit timer, Telegram deep-link code, X post code). Eligible players only.
 * - verifySocialTask: the check of the task's kind, then completeSocialTask (one transaction: the
 *   title's social budget, the spoils_grants row `social:{task}:{user}`, the progress row → done). The
 *   grant goes out with the next live iDos ticket (flushSpoilsGrants).
 * - handleTelegramUpdate: the bot webhook; `/start <code>` binds the Telegram user to the account.
 */
import { sql } from "drizzle-orm";
import { levelForXp, questDay } from "@extract/shared";
import type { Db } from "../inventory/db";
import { spoilsConfig, type SpoilsConfig, type SpoilsGrantStatus } from "./spoils-rules";
import {
  SOCIAL_QUEST_SLOT,
  SOCIAL_TASK_SLOT,
  configuredTask,
  configuredTasks,
  newTgCode,
  oembedAuthor,
  oembedHasCode,
  parseStartCommand,
  parseXStatusUrl,
  socialEnv,
  socialGrantId,
  socialIneligible,
  tgDeepLink,
  tgIsMember,
  visitRemainingMs,
  xCodeOf,
  xIntentUrl,
  type ConfiguredTask,
  type SocialEnv,
  type SocialIneligible,
  type SocialTaskDto,
  type SocialTaskId,
  type SocialTasksDto,
} from "./spoils-social";

type Env = Record<string, string | undefined>;

export interface SocialDeps {
  now?: Date;
  cfg?: SpoilsConfig;
  env?: Env;
  fetchImpl?: typeof fetch;
}

export type SocialErr =
  | SocialIneligible
  | "unknown_task"
  | "already_done"
  | "not_started"
  | "too_early"
  | "tg_not_bound"
  | "tg_not_member"
  | "bad_url"
  | "post_not_found"
  | "code_missing"
  | "post_used"
  | "author_used"
  | "budget"
  | "unavailable";

export const SOCIAL_ERR: Readonly<Record<SocialErr, { status: number; message: string }>> = {
  disabled: { status: 404, message: "SPOILS tasks are not available." },
  not_linked: { status: 403, message: "Link your iDos account to earn SPOILS." },
  guest: { status: 403, message: "Register to earn SPOILS." },
  low_level: { status: 403, message: "Reach the required level to earn SPOILS." },
  too_new: { status: 403, message: "Your account is too new to earn SPOILS yet." },
  unknown_task: { status: 404, message: "No such task." },
  already_done: { status: 409, message: "Task already done." },
  not_started: { status: 409, message: "Open the task first." },
  too_early: { status: 409, message: "Not yet. Finish the task, then verify." },
  tg_not_bound: { status: 409, message: "Open our bot in Telegram and press Start first." },
  tg_not_member: { status: 409, message: "You haven't joined the channel yet." },
  bad_url: { status: 400, message: "Paste the link to your post (x.com/…/status/…)." },
  post_not_found: { status: 409, message: "Couldn't find that post. Is it public?" },
  code_missing: { status: 409, message: "Your code isn't in that post." },
  post_used: { status: 409, message: "That post was already used." },
  author_used: { status: 409, message: "That X account was already used by another player." },
  budget: { status: 409, message: "Today's SPOILS budget is used up. Verify again tomorrow." },
  unavailable: { status: 503, message: "Couldn't check right now. Try again in a minute." },
};

type Facts = { linked: boolean; idosUserId: string | null; level: number; createdAt: Date };

async function factsOf(db: Db, userId: string): Promise<Facts | null> {
  const r = await db.execute<{ idos_user_id: string | null; created_at: Date | string; xp: number | string }>(
    sql`select idos_user_id, created_at, xp from users where id = ${userId}`,
  );
  const u = r.rows[0];
  if (!u) return null;
  return { linked: !!u.idos_user_id, idosUserId: u.idos_user_id, level: levelForXp(Number(u.xp)), createdAt: new Date(u.created_at) };
}

type ProgressRow = { task_id: string; status: "started" | "done"; started_at: Date | string; proof: string | null };

/** GET /api/social/tasks: the configured tasks with the caller's state. */
export async function listSocialTasks(db: Db, userId: string, deps: SocialDeps = {}): Promise<SocialTasksDto | null> {
  const now = deps.now ?? new Date();
  const cfg = deps.cfg ?? spoilsConfig();
  const env = deps.env ?? process.env;
  const se = socialEnv(env);
  if (!cfg.enabled) return { enabled: false, ineligible: "disabled", minLevel: cfg.minLevel, minAgeH: cfg.minAgeH, tasks: [], serverTime: now.getTime() };
  const f = await factsOf(db, userId);
  if (!f) return null;
  const tasks = configuredTasks(env);
  const prog = await db.execute<ProgressRow>(sql`select task_id, status, started_at, proof from social_task_progress where user_id = ${userId}`);
  const byTask = new Map(prog.rows.map((p) => [p.task_id, p]));
  const grants = await db.execute<{ metric: string; status: SpoilsGrantStatus }>(
    sql`select metric, status from spoils_grants where user_id = ${userId} and quest_slot = ${SOCIAL_QUEST_SLOT}`,
  );
  const grantOf = new Map(grants.rows.map((g) => [g.metric, g.status]));
  const tg = se.tg ? (await db.execute<{ code: string; tg_user_id: string | null }>(sql`select code, tg_user_id from social_tg_links where user_id = ${userId}`)).rows[0] : undefined;
  const code = xCodeOf(userId);

  const out: SocialTaskDto[] = tasks.map((t) => {
    const p = byTask.get(t.id);
    const dto: SocialTaskDto = {
      id: t.id,
      kind: t.kind,
      platform: t.platform,
      title: t.title,
      hint: t.hint,
      reward: t.reward,
      url: t.url,
      state: p ? (p.status === "done" ? "done" : "started") : "open",
      remainingMs: p && p.status === "started" && t.kind === "visit" ? visitRemainingMs(new Date(p.started_at), now) : 0,
      grant: grantOf.get(t.id) ?? null,
    };
    if (t.kind === "x_post" && se.xHandle) {
      dto.xCode = code;
      dto.intentUrl = xIntentUrl(code, se.xHandle);
      if (p?.status === "done" && p.proof) dto.proof = p.proof;
    }
    if (t.kind === "telegram" && se.tg) {
      if (tg) dto.tgLink = tgDeepLink(se.tg.botUsername, tg.code);
      dto.tgBound = !!tg?.tg_user_id;
    }
    return dto;
  });
  return { enabled: true, ineligible: socialIneligible(cfg, f, now), minLevel: cfg.minLevel, minAgeH: cfg.minAgeH, tasks: out, serverTime: now.getTime() };
}

/**
 * Guests (Vlad 13.10: the Earn tasks are visible to everyone, so it shows tokens can be earned):
 * the configured tasks and rewards, all open, ineligible "guest"; no links, codes or per-user state.
 */
export function previewSocialTasks(deps: Pick<SocialDeps, "now" | "cfg" | "env"> = {}): SocialTasksDto {
  const now = deps.now ?? new Date();
  const cfg = deps.cfg ?? spoilsConfig();
  const env = deps.env ?? process.env;
  if (!cfg.enabled) return { enabled: false, ineligible: "disabled", minLevel: cfg.minLevel, minAgeH: cfg.minAgeH, tasks: [], serverTime: now.getTime() };
  const tasks: SocialTaskDto[] = configuredTasks(env).map((t) => ({
    id: t.id,
    kind: t.kind,
    platform: t.platform,
    title: t.title,
    hint: t.hint,
    reward: t.reward,
    url: "",
    state: "open",
    remainingMs: 0,
    grant: null,
  }));
  return { enabled: true, ineligible: "guest", minLevel: cfg.minLevel, minAgeH: cfg.minAgeH, tasks, serverTime: now.getTime() };
}

type Gate = { ok: true; task: ConfiguredTask; facts: Facts } | { ok: false; code: SocialErr };

async function gate(db: Db, userId: string, taskId: string, now: Date, cfg: SpoilsConfig, env: Env): Promise<Gate> {
  if (!cfg.enabled) return { ok: false, code: "disabled" };
  const task = configuredTask(taskId, env);
  if (!task) return { ok: false, code: "unknown_task" };
  const f = await factsOf(db, userId);
  if (!f) return { ok: false, code: "not_linked" };
  const why = socialIneligible(cfg, f, now);
  if (why) return { ok: false, code: why };
  return { ok: true, task, facts: f };
}

export type StartResult =
  | { ok: true; url: string; remainingMs: number; tgLink?: string; intentUrl?: string; xCode?: string }
  | { ok: false; code: SocialErr };

/** Open: records the start (a repeat keeps the first start time) and returns what to open. */
export async function startSocialTask(db: Db, userId: string, taskId: string, deps: SocialDeps = {}): Promise<StartResult> {
  const now = deps.now ?? new Date();
  const cfg = deps.cfg ?? spoilsConfig();
  const env = deps.env ?? process.env;
  const g = await gate(db, userId, taskId, now, cfg, env);
  if (!g.ok) return g;
  const t = g.task;
  await db.execute(sql`
    insert into social_task_progress (user_id, task_id, status, started_at) values (${userId}, ${t.id}, 'started', ${now})
    on conflict (user_id, task_id) do nothing`);
  const p = (await db.execute<ProgressRow>(sql`select task_id, status, started_at, proof from social_task_progress where user_id = ${userId} and task_id = ${t.id}`)).rows[0]!;
  if (p.status === "done") return { ok: false, code: "already_done" };
  const se = socialEnv(env);
  if (t.kind === "telegram" && se.tg) {
    // One code per account; a clash with another account's code (vanishingly rare) just retries.
    for (let i = 0; i < 3; i++) {
      const r = await db.execute(sql`insert into social_tg_links (user_id, code) values (${userId}, ${newTgCode()}) on conflict do nothing`);
      if (r.rowCount && r.rowCount > 0) break;
      const has = await db.execute(sql`select 1 from social_tg_links where user_id = ${userId}`);
      if (has.rows.length > 0) break;
    }
    const link = (await db.execute<{ code: string }>(sql`select code from social_tg_links where user_id = ${userId}`)).rows[0];
    if (!link) return { ok: false, code: "unavailable" };
    return { ok: true, url: t.url, remainingMs: 0, tgLink: tgDeepLink(se.tg.botUsername, link.code) };
  }
  if (t.kind === "x_post" && se.xHandle) {
    const xCode = xCodeOf(userId);
    return { ok: true, url: t.url, remainingMs: 0, xCode, intentUrl: xIntentUrl(xCode, se.xHandle) };
  }
  return { ok: true, url: t.url, remainingMs: visitRemainingMs(new Date(p.started_at), now) };
}

export type VerifyResult = { ok: true; reward: number } | { ok: false; code: SocialErr; remainingMs?: number };

const TG_API = "https://api.telegram.org";

async function fetchJson(fetchImpl: typeof fetch, url: string, timeoutMs: number, init: RequestInit = {}): Promise<{ status: number; body: unknown } | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: ctrl.signal });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Bot API getChatMember: member / not_member / unavailable (network, bad token, bot not in the chat). */
export async function tgCheckMember(se: SocialEnv, tgUserId: string, fetchImpl: typeof fetch = fetch): Promise<"member" | "not_member" | "unavailable"> {
  if (!se.tg) return "unavailable";
  const q = new URLSearchParams({ chat_id: se.tg.chatId, user_id: tgUserId });
  const r = await fetchJson(fetchImpl, `${TG_API}/bot${se.tg.botToken}/getChatMember?${q}`, 8_000);
  const b = r?.body as { ok?: unknown; result?: unknown; description?: unknown } | null;
  if (!r || !b) return "unavailable";
  if (b.ok === true) return tgIsMember(b.result) ? "member" : "not_member";
  // 400 "user not found" / "PARTICIPANT_ID_INVALID": the user was never in the chat.
  if (r.status === 400 && /user not found|participant/i.test(String(b.description ?? ""))) return "not_member";
  return "unavailable";
}

/** The public oEmbed of an X post: html + author, or why not. */
export async function fetchXOembed(canonical: string, fetchImpl: typeof fetch = fetch): Promise<{ html: string; author: string | null } | "not_found" | "unavailable"> {
  const url = `https://publish.twitter.com/oembed?url=${encodeURIComponent(canonical)}&omit_script=1`;
  const r = await fetchJson(fetchImpl, url, 8_000, { headers: { accept: "application/json" } });
  if (!r) return "unavailable";
  if (r.status === 404 || r.status === 403) return "not_found";
  const html = (r.body as { html?: unknown } | null)?.html;
  if (r.status !== 200 || typeof html !== "string") return r.status >= 500 || r.status === 429 ? "unavailable" : "not_found";
  return { html, author: oembedAuthor(r.body) };
}

/** Verify: the check of the task's kind, then the grant. `body.url` for x_post. */
export async function verifySocialTask(db: Db, userId: string, taskId: string, body: { url?: unknown } | null, deps: SocialDeps = {}): Promise<VerifyResult> {
  const now = deps.now ?? new Date();
  const cfg = deps.cfg ?? spoilsConfig();
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const g = await gate(db, userId, taskId, now, cfg, env);
  if (!g.ok) return g;
  const t = g.task;
  const se = socialEnv(env);
  const p = (await db.execute<ProgressRow>(sql`select task_id, status, started_at, proof from social_task_progress where user_id = ${userId} and task_id = ${t.id}`)).rows[0];
  if (p?.status === "done") return { ok: false, code: "already_done" };

  let proof: string | null = null;
  let xStatusId: string | null = null;
  let xAuthor: string | null = null;
  if (t.kind === "visit") {
    if (!p) return { ok: false, code: "not_started" };
    const left = visitRemainingMs(new Date(p.started_at), now);
    if (left > 0) return { ok: false, code: "too_early", remainingMs: left };
  } else if (t.kind === "telegram") {
    const link = (await db.execute<{ tg_user_id: string | null }>(sql`select tg_user_id::text as tg_user_id from social_tg_links where user_id = ${userId}`)).rows[0];
    if (!link?.tg_user_id) return { ok: false, code: "tg_not_bound" };
    const m = await tgCheckMember(se, link.tg_user_id, fetchImpl);
    if (m !== "member") return { ok: false, code: m === "not_member" ? "tg_not_member" : "unavailable" };
    proof = `tg:${link.tg_user_id}`;
  } else {
    const ref = parseXStatusUrl(body?.url);
    if (!ref) return { ok: false, code: "bad_url" };
    const used = await db.execute(sql`select 1 from social_task_progress where x_status_id = ${ref.statusId} and user_id <> ${userId}`);
    if (used.rows.length > 0) return { ok: false, code: "post_used" };
    const o = await fetchXOembed(ref.canonical, fetchImpl);
    if (o === "unavailable") return { ok: false, code: "unavailable" };
    if (o === "not_found") return { ok: false, code: "post_not_found" };
    if (!oembedHasCode(o.html, xCodeOf(userId))) return { ok: false, code: "code_missing" };
    if (o.author) {
      const a = await db.execute(sql`select 1 from social_task_progress where x_author = ${o.author} and user_id <> ${userId} and status = 'done'`);
      if (a.rows.length > 0) return { ok: false, code: "author_used" };
    }
    proof = ref.canonical;
    xStatusId = ref.statusId;
    xAuthor = o.author;
  }
  return completeSocialTask(db, userId, t, g.facts.idosUserId!, { proof, xStatusId, xAuthor }, now, socialEnv(env).dailyGrants);
}

/** The verified task's grant and done row, in one transaction (exported for tests). */
export async function completeSocialTask(
  db: Db,
  userId: string,
  t: { id: SocialTaskId; reward: number },
  idosUserId: string,
  proof: { proof: string | null; xStatusId: string | null; xAuthor: string | null },
  now: Date,
  dailyGrants: number,
): Promise<VerifyResult> {
  const day = questDay(now.getTime());
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`
        insert into social_task_progress (user_id, task_id, status, started_at) values (${userId}, ${t.id}, 'started', ${now})
        on conflict (user_id, task_id) do nothing`);
      const cur = (await tx.execute<{ status: string }>(sql`select status from social_task_progress where user_id = ${userId} and task_id = ${t.id} for update`)).rows[0];
      if (cur?.status === "done") return { ok: false, code: "already_done" } as const;
      if (dailyGrants <= 0) return { ok: false, code: "budget" } as const;
      const room = await tx.execute(sql`
        insert into spoils_social_days (day, grants) values (${day}::date, 1)
        on conflict (day) do update set grants = spoils_social_days.grants + 1
        where spoils_social_days.grants < ${dailyGrants}
        returning grants`);
      if (room.rows.length === 0) return { ok: false, code: "budget" } as const;
      await tx.execute(sql`
        insert into spoils_grants (grant_id, user_id, idos_user_id, quest_slot, task_slot, day, metric, quest_id, amount_hint)
        values (${socialGrantId(t.id, userId)}, ${userId}, ${idosUserId}, ${SOCIAL_QUEST_SLOT}, ${SOCIAL_TASK_SLOT}, ${day}::date, ${t.id}, ${t.id}, ${t.reward})
        on conflict (grant_id) do nothing`);
      await tx.execute(sql`
        update social_task_progress set status = 'done', done_at = ${now}, proof = ${proof.proof},
          x_status_id = ${proof.xStatusId}, x_author = ${proof.xAuthor}
        where user_id = ${userId} and task_id = ${t.id}`);
      return { ok: true, reward: t.reward } as const;
    });
  } catch (e) {
    // The unique x_status_id: the same post verified by another account at the same moment.
    if ((e as { code?: string })?.code === "23505" || (e as { cause?: { code?: string } })?.cause?.code === "23505") return { ok: false, code: "post_used" };
    throw e;
  }
}

// ---------------------------------------------------------------------------- Telegram webhook

export type TgBindResult = "bound" | "already" | "taken" | "unknown_code" | "ignored";

/** Binds Telegram user `tgUserId` to the account of deep-link `code` (one Telegram user per account and back). */
export async function bindTelegram(db: Db, code: string, tgUserId: number, now: Date = new Date()): Promise<Exclude<TgBindResult, "ignored">> {
  const link = (await db.execute<{ user_id: string; tg_user_id: string | null }>(sql`select user_id, tg_user_id::text as tg_user_id from social_tg_links where code = ${code}`)).rows[0];
  if (!link) return "unknown_code";
  if (link.tg_user_id !== null) return link.tg_user_id === String(tgUserId) ? "already" : "taken";
  const other = await db.execute(sql`select 1 from social_tg_links where tg_user_id = ${tgUserId}`);
  if (other.rows.length > 0) return "taken";
  try {
    const r = await db.execute(sql`update social_tg_links set tg_user_id = ${tgUserId}, bound_at = ${now} where code = ${code} and tg_user_id is null`);
    return r.rowCount && r.rowCount > 0 ? "bound" : "taken";
  } catch (e) {
    if ((e as { code?: string })?.code === "23505" || (e as { cause?: { code?: string } })?.cause?.code === "23505") return "taken";
    throw e;
  }
}

const TG_REPLY: Readonly<Record<Exclude<TgBindResult, "ignored">, string>> = {
  bound: "Your Telegram is linked to SPOILS. Join our channel, then go back to the game and tap Verify.",
  already: "Already linked. Join our channel, then tap Verify in the game.",
  taken: "This Telegram account is already linked to another SPOILS account (or yours is linked to another Telegram).",
  unknown_code: "This link has expired. Open the Telegram task in SPOILS again.",
};

/** One Telegram update: `/start <code>` in a private chat binds and answers; anything else is ignored. */
export async function handleTelegramUpdate(db: Db, update: unknown, deps: { env?: Env; fetchImpl?: typeof fetch; now?: Date } = {}): Promise<TgBindResult> {
  const msg = (update as { message?: { text?: unknown; from?: { id?: unknown; is_bot?: unknown }; chat?: { id?: unknown; type?: unknown } } } | null)?.message;
  const from = msg?.from;
  if (!msg || !from || typeof from.id !== "number" || from.is_bot === true || msg.chat?.type !== "private") return "ignored";
  const code = parseStartCommand(msg.text);
  if (!code) return "ignored";
  const r = await bindTelegram(db, code, from.id, deps.now);
  const se = socialEnv(deps.env ?? process.env);
  if (se.tg && typeof msg.chat?.id === "number") {
    // Best effort: the binding stands whether or not the reply goes out.
    await fetchJson(deps.fetchImpl ?? fetch, `${TG_API}/bot${se.tg.botToken}/sendMessage`, 5_000, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: msg.chat.id, text: `${TG_REPLY[r]}\n${se.tg.url}` }),
    });
  }
  return r;
}
