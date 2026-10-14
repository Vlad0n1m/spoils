/**
 * Reports and moderation (docs/HEX_WORLD.md §11.5):
 *  - Report: a reason of CHAT.REPORT.REASONS; ≤ CHAT.REPORT.PER_HOUR an hour per reporter, one per line; not
 *    on one's own, a system or a feed line; the line's ±CHAT.REPORT.CONTEXT_LINES of context are copied. The
 *    reporter's group (guild id, or `none` for every guildless one) and whether the report counts (account
 *    ≥ CHAT.AUTO.REPORTER_MIN_AGE_MS, level ≥ REPORTER_MIN_LEVEL, not `reports_ignored`) are fixed on filing.
 *  - The auto action, built so it cannot be aimed at rivals: counting reports on one author's lines within
 *    CHAT.AUTO.WINDOW_MS from ≥ CHAT.AUTO.GROUPS different groups, where accounts directly linked
 *    (account_links, GS §8.2 — pairs, no components) count as one reporter. By default the author's lines of
 *    that window become `hidden` and a `chat_hide` runs CHAT.AUTO.HIDE_MS (new lines hidden too); the
 *    author's group of reports goes to the top of the queue. A CHAT.AUTO.MUTE_MS Global mute only when ≥
 *    CHAT.AUTO.TRUSTED_NEEDED of the counted reporters are trusted (≥ TRUSTED_CONFIRMED confirmed reports in
 *    TRUSTED_WINDOW_MS, ≤ TRUSTED_MAX_REJECTED of them rejected). ≤ 1 auto action per author per
 *    CHAT.AUTO.PER_AUTHOR_MS; then only an admin decides.
 *  - Admin decisions (/admin/moderation, INTEGRITY_WRITERS only, each an admin_audit row): confirm or reject
 *    reports; a rejection unhides the lines, and an auto action whose reports are all rejected is lifted (its
 *    chat_hide and Global mute revoked, every line it hid back — not only the reported ones);
 *    CHAT.ABUSER.REJECTED rejected reports within ABUSER.WINDOW_MS → `reports_ignored` for ABUSER.IGNORE_MS. Line hide / unhide / delete; channel slow mode and lock;
 *    chat sanctions; a player's last 200 lines (each opening journaled); nickname resets.
 *  - An officer (or the leader) deletes a guild line: `deleted`, members see CHAT.DELETED_LABEL; the text
 *    stays for admins CHAT.CHANNELS.guild.deletedKeepMs (retention.ts); the act is an admin_audit row.
 */
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { CHAT, chatChannelKey, type SanctionKind } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import type { AdminUser } from "../admin/types";
import { SYSTEM_ACTOR, writeAudit } from "../integrity/audit";
import { bumpEpoch, noteEpoch } from "../integrity/session-gate";
import { canRead, type ChatContext } from "./channels";
import { nameAllowed } from "./filter";
import { AUTO_REASON, insertChatSanction } from "./sanctions";
import { contextOf, notifyCtl, setLineState } from "./send";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

export const REPORT_REASONS = ["spam", "abuse", "scam", "cheating", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** A UI reason label ("Spam") or code → the stored code. */
export function reportReasonOf(v: unknown): ReportReason | null {
  if (typeof v !== "string") return null;
  const k = v.trim().toLowerCase();
  return (REPORT_REASONS as readonly string[]).includes(k) ? (k as ReportReason) : null;
}

// ---------------------------------------------------------------- the auto action (pure)

export interface CountingReport {
  reporterId: string;
  /** Guild id, or `none` (all guildless reporters are one group). */
  group: string;
  trusted: boolean;
  at: number;
}

export type AutoAct = "none" | "hide" | "hide_mute";

/**
 * Who counts and what follows (HW §11.5): reporters in filing order, one per account, an account directly
 * linked to one already counted skipped (a cluster is one reporter); the groups of those counted; hide when
 * they reach CHAT.AUTO.GROUPS; hide and a Global mute when ≥ CHAT.AUTO.TRUSTED_NEEDED of them are trusted.
 */
export function autoActionDecision(reports: readonly CountingReport[], linked: ReadonlyArray<readonly [string, string]>): {
  act: AutoAct;
  groups: number;
  reporters: string[];
  trusted: number;
} {
  const pairs = new Set(linked.map(([a, b]) => (a < b ? `${a}|${b}` : `${b}|${a}`)));
  const isLinked = (a: string, b: string) => pairs.has(a < b ? `${a}|${b}` : `${b}|${a}`);
  const picked: CountingReport[] = [];
  for (const r of [...reports].sort((a, b) => a.at - b.at)) {
    if (picked.some((p) => p.reporterId === r.reporterId || isLinked(p.reporterId, r.reporterId))) continue;
    picked.push(r);
  }
  const groups = new Set(picked.map((p) => p.group)).size;
  const trusted = picked.filter((p) => p.trusted).length;
  const act: AutoAct = groups < CHAT.AUTO.GROUPS ? "none" : trusted >= CHAT.AUTO.TRUSTED_NEEDED ? "hide_mute" : "hide";
  return { act, groups, reporters: picked.map((p) => p.reporterId), trusted };
}

/** Trusted reporter: ≥ TRUSTED_CONFIRMED confirmed in TRUSTED_WINDOW_MS and ≤ TRUSTED_MAX_REJECTED of the decided ones rejected. */
export function isTrustedReporter(confirmed: number, rejected: number): boolean {
  if (confirmed < CHAT.AUTO.TRUSTED_CONFIRMED) return false;
  return rejected / (confirmed + rejected) <= CHAT.AUTO.TRUSTED_MAX_REJECTED;
}

/** The reporter may count for the auto action (HW §11.5). */
export function reporterCounts(c: Pick<ChatContext, "guest" | "createdAt" | "level" | "restrictions">, now: number): boolean {
  return !c.guest && !c.restrictions.reportsIgnored && now - c.createdAt >= CHAT.AUTO.REPORTER_MIN_AGE_MS && c.level >= CHAT.AUTO.REPORTER_MIN_LEVEL;
}

// ---------------------------------------------------------------- reports

export type ReportError = "no_message" | "self" | "system" | "already_reported" | "report_limit" | "bad_reason" | "guest";
export type ReportResult = { ok: true; reportId: number; auto: AutoAct } | { ok: false; error: ReportError };

/** A player reports a line they can read (POST /api/chat/report). */
export async function fileReport(db: Db, ctx: ChatContext, messageId: number, reasonRaw: unknown, now: number): Promise<ReportResult> {
  if (ctx.guest) return { ok: false, error: "guest" };
  const reason = reportReasonOf(reasonRaw);
  if (!reason) return { ok: false, error: "bad_reason" };
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return { ok: false, error: "no_message" };
  return db.transaction(async (tx) => {
    const l = await tx.execute<{ channel: string; user_id: string | null; nickname: string; body: string; kind: string; state: string; to_user: string | null }>(sql`
      select channel, user_id::text as user_id, nickname, body, kind, state, to_user::text as to_user from chat_messages where id = ${messageId}`);
    const x = l.rows[0];
    if (!x || !canRead(ctx, x.channel) || x.state === "queued" || x.state === "deleted" || x.to_user) return { ok: false as const, error: "no_message" as const };
    if (x.state === "shadow" && x.user_id?.toLowerCase() !== ctx.userId) return { ok: false as const, error: "no_message" as const };
    if (x.kind !== "msg" || !x.user_id) return { ok: false as const, error: "system" as const };
    const author = x.user_id.toLowerCase();
    if (author === ctx.userId) return { ok: false as const, error: "self" as const };
    await tx.execute(sql`select pg_advisory_xact_lock(727142, hashtext(${ctx.userId}))`);
    const n = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from chat_reports where reporter_id = ${ctx.userId}::uuid and created_at > ${new Date(now - 3_600_000)}`);
    if (Number(n.rows[0]?.n ?? 0) >= CHAT.REPORT.PER_HOUR) return { ok: false as const, error: "report_limit" as const };
    const counts = reporterCounts(ctx, now);
    const ins = await tx.execute<{ id: string }>(sql`
      insert into chat_reports (message_id, channel, reporter_id, author_id, author_nickname, body, reason, context, reporter_group, counts, created_at)
      values (${messageId}, ${x.channel}, ${ctx.userId}::uuid, ${author}::uuid, ${x.nickname}, ${x.body}, ${reason},
        ${JSON.stringify(await contextOf(tx, x.channel, messageId))}::jsonb, ${ctx.guildId ?? "none"}, ${counts}, ${new Date(now)})
      on conflict (message_id, reporter_id) do nothing
      returning id::text as id`);
    if (ins.rows.length === 0) return { ok: false as const, error: "already_reported" as const };
    const auto = counts ? await maybeAutoAction(tx, author, now) : "none";
    return { ok: true as const, reportId: Number(ins.rows[0]!.id), auto };
  });
}

/** The auto action on `author` after a counting report (inside the report's transaction). */
export async function maybeAutoAction(tx: Q, author: string, now: number): Promise<AutoAct> {
  await tx.execute(sql`select pg_advisory_xact_lock(727143, hashtext(${author}))`);
  const recent = await tx.execute(sql`
    select 1 from user_sanctions where user_id = ${author}::uuid and source = 'auto' and reason = ${AUTO_REASON.reports}
      and kind in ('chat_hide', 'chat_mute') and at > ${new Date(now - CHAT.AUTO.PER_AUTHOR_MS)} limit 1`);
  if (recent.rows.length > 0) return "none";
  const r = await tx.execute<{ reporter_id: string; reporter_group: string | null; created_at: Date | string; confirmed: number; rejected: number }>(sql`
    with rep as (
      select distinct on (reporter_id) reporter_id, reporter_group, created_at from chat_reports
      where author_id = ${author}::uuid and counts and reporter_id is not null and status <> 'rejected'
        and created_at > ${new Date(now - CHAT.AUTO.WINDOW_MS)}
      order by reporter_id, created_at)
    select rep.reporter_id::text as reporter_id, rep.reporter_group, rep.created_at,
      (select count(*)::int from chat_reports c where c.reporter_id = rep.reporter_id and c.status = 'confirmed'
         and c.decided_at > ${new Date(now - CHAT.AUTO.TRUSTED_WINDOW_MS)}) as confirmed,
      (select count(*)::int from chat_reports c where c.reporter_id = rep.reporter_id and c.status = 'rejected'
         and c.decided_at > ${new Date(now - CHAT.AUTO.TRUSTED_WINDOW_MS)}) as rejected
    from rep`);
  const reports: CountingReport[] = r.rows.map((x) => ({
    reporterId: x.reporter_id.toLowerCase(),
    group: x.reporter_group ?? "none",
    trusted: isTrustedReporter(Number(x.confirmed), Number(x.rejected)),
    at: new Date(x.created_at).getTime(),
  }));
  if (new Set(reports.map((x) => x.group)).size < CHAT.AUTO.GROUPS) return "none";
  const ids = `{${reports.map((x) => x.reporterId).join(",")}}`;
  const links = await tx.execute<{ user_lo: string; user_hi: string }>(sql`
    select user_lo::text as user_lo, user_hi::text as user_hi from account_links
    where linked and user_lo = any(${ids}::uuid[]) and user_hi = any(${ids}::uuid[])`);
  const d = autoActionDecision(reports, links.rows.map((x) => [x.user_lo.toLowerCase(), x.user_hi.toLowerCase()] as const));
  if (d.act === "none") return "none";
  const at = new Date(now);
  const lines = await tx.execute<{ id: string }>(sql`
    select id::text as id from chat_messages where user_id = ${author}::uuid and kind = 'msg' and state = 'ok'
      and created_at > ${new Date(now - CHAT.AUTO.WINDOW_MS)}`);
  await setLineState(tx, lines.rows.map((x) => Number(x.id)), "hidden", { from: ["ok"], now });
  await tx.execute(sql`update chat_reports set priority = 1 where author_id = ${author}::uuid and status = 'open'`);
  await insertChatSanction(tx, SYSTEM_ACTOR, { userId: author, kind: "chat_hide", reason: AUTO_REASON.reports, until: new Date(now + CHAT.AUTO.HIDE_MS) }, at);
  if (d.act === "hide_mute") {
    await insertChatSanction(tx, SYSTEM_ACTOR, { userId: author, kind: "chat_mute", reason: AUTO_REASON.reports, until: new Date(now + CHAT.AUTO.MUTE_MS), chatScope: "g" }, at);
  }
  await notifyCtl(tx, { ctx: author });
  return d.act;
}

/**
 * The span of an auto action: the reports that set it off (CHAT.AUTO.WINDOW_MS before it) and the lines it hid —
 * that window's and the new ones while its chat_hide ran (`until`, CHAT.AUTO.HIDE_MS).
 */
export function autoActionSpan(at: number, until: number | null): { from: number; to: number } {
  return { from: at - CHAT.AUTO.WINDOW_MS, to: Math.max(at, until ?? at + CHAT.AUTO.HIDE_MS) };
}

/**
 * Brings back what an auto hide of `author` hid (inside the caller's transaction): the author's lines of its span
 * still `hidden`, unless a confirmed report holds one. Returns how many came back.
 */
export async function restoreAutoHidden(tx: Q, author: string, at: number, until: number | null, now: number): Promise<number> {
  const s = autoActionSpan(at, until);
  const r = await tx.execute<{ id: string }>(sql`
    select m.id::text as id from chat_messages m
    where m.user_id = ${author}::uuid and m.kind = 'msg' and m.state = 'hidden'
      and m.created_at >= ${new Date(s.from)} and m.created_at <= ${new Date(s.to)}
      and not exists (select 1 from chat_reports c where c.message_id = m.id and c.status = 'confirmed')`);
  return (await setLineState(tx, r.rows.map((x) => Number(x.id)), "ok", { from: ["hidden"], now })).length;
}

/**
 * Reports were rejected (`decided` — their authors and filing times): an auto action on one of those authors whose
 * span they touch, with no report of its span left open or confirmed, had no standing. It is lifted: its chat_hide
 * and Global mute, while in force, are revoked by the admin (an admin_audit row each), every line it hid comes back
 * (restoreAutoHidden), the author's cached context drops. The once-a-day rule still counts it. Returns what was lifted.
 */
async function liftRejectedAutoActions(
  tx: Q,
  admin: AdminUser,
  decided: ReadonlyArray<{ author: string; at: number }>,
  now: number,
): Promise<Array<{ author: string; revoked: number[]; lines: number }>> {
  const spans = new Map<string, { min: number; max: number }>();
  for (const d of decided) {
    const x = spans.get(d.author);
    spans.set(d.author, x ? { min: Math.min(x.min, d.at), max: Math.max(x.max, d.at) } : { min: d.at, max: d.at });
  }
  const out: Array<{ author: string; revoked: number[]; lines: number }> = [];
  for (const [author, span] of spans) {
    const hides = await tx.execute<{ id: string; at: Date | string; until: Date | string | null }>(sql`
      select id::text as id, at, until from user_sanctions
      where user_id = ${author}::uuid and kind = 'chat_hide' and source = 'auto' and reason = ${AUTO_REASON.reports}
        and at >= ${new Date(span.min - CHAT.AUTO.HIDE_MS)} and at <= ${new Date(span.max + CHAT.AUTO.WINDOW_MS)}
      order by at`);
    for (const h of hides.rows) {
      const at = new Date(h.at).getTime();
      const until = h.until ? new Date(h.until).getTime() : null;
      const s = autoActionSpan(at, until);
      const standing = await tx.execute(sql`
        select 1 from chat_reports where author_id = ${author}::uuid and status in ('open', 'confirmed')
          and created_at >= ${new Date(s.from)} and created_at <= ${new Date(s.to)} limit 1`);
      if (standing.rows.length > 0) continue;
      const rv = await tx.execute<{ id: string; kind: SanctionKind }>(sql`
        update user_sanctions set revoked_at = ${new Date(now)}, revoked_by = ${admin.id}::uuid, revoke_note = 'reports rejected'
        where user_id = ${author}::uuid and source = 'auto' and reason = ${AUTO_REASON.reports} and revoked_at is null
          and (until is null or until > ${new Date(now)})
          and (id = ${Number(h.id)} or (kind = 'chat_mute' and at = (select x.at from user_sanctions x where x.id = ${Number(h.id)})))
        returning id::text as id, kind`);
      for (const x of rv.rows) {
        await writeAudit(tx as unknown as Db, admin, {
          action: "sanction_revoke",
          target: `user:${author}`,
          oldValue: { id: Number(x.id), kind: x.kind },
          note: "reports rejected",
        }, new Date(now));
      }
      const lines = await restoreAutoHidden(tx, author, at, until, now);
      out.push({ author, revoked: rv.rows.map((x) => Number(x.id)), lines });
    }
  }
  for (const author of new Set(out.map((x) => x.author))) await notifyCtl(tx, { ctx: author });
  return out;
}

// ---------------------------------------------------------------- officer delete (Guild)

export type DeleteError = "no_message" | "not_officer";

/** An officer or the leader deletes a line of their guild's channel (or anyone their own line). */
export async function officerDelete(db: Db, ctx: ChatContext, messageId: number, now: number): Promise<{ ok: true } | { ok: false; error: DeleteError }> {
  if (!ctx.guildId || !Number.isSafeInteger(messageId)) return { ok: false, error: "no_message" };
  const channel = chatChannelKey("guild", ctx.guildId);
  return db.transaction(async (tx) => {
    const l = await tx.execute<{ user_id: string | null; nickname: string; body: string; kind: string; state: string }>(sql`
      select user_id::text as user_id, nickname, body, kind, state from chat_messages where id = ${messageId} and channel = ${channel}`);
    const x = l.rows[0];
    if (!x || x.state === "deleted" || x.state === "queued") return { ok: false as const, error: "no_message" as const };
    const own = x.user_id?.toLowerCase() === ctx.userId;
    if (!own && ctx.guildRole !== "leader" && ctx.guildRole !== "officer") return { ok: false as const, error: "not_officer" as const };
    await setLineState(tx, [messageId], "deleted", { from: ["ok", "hidden", "shadow"], deletedBy: ctx.userId, now });
    await writeAudit(tx as unknown as Db, { id: ctx.userId, nickname: ctx.nickname }, {
      action: "chat_officer_delete",
      target: `chat:${messageId}`,
      oldValue: { channel, author: x.user_id, nickname: x.nickname, body: x.body },
    }, new Date(now));
    return { ok: true as const };
  });
}

/**
 * POST /api/chat/delete: one's own line in any channel one reads (gone for everyone, no officer label), or —
 * an officer or the leader — any line of one's guild (officerDelete).
 */
export async function deleteLine(db: Db, ctx: ChatContext, messageId: number, now: number): Promise<{ ok: true } | { ok: false; error: DeleteError }> {
  if (ctx.guest || !Number.isSafeInteger(messageId) || messageId <= 0) return { ok: false, error: "no_message" };
  const l = await db.execute<{ channel: string; user_id: string | null; state: string }>(sql`
    select channel, user_id::text as user_id, state from chat_messages where id = ${messageId}`);
  const x = l.rows[0];
  if (!x || !canRead(ctx, x.channel) || x.state === "deleted" || x.state === "queued") return { ok: false, error: "no_message" };
  if (x.user_id?.toLowerCase() === ctx.userId) {
    await db.transaction((tx) => setLineState(tx, [messageId], "deleted", { from: ["ok", "hidden", "shadow"], now }));
    return { ok: true };
  }
  if (ctx.guildId && x.channel === chatChannelKey("guild", ctx.guildId)) return officerDelete(db, ctx, messageId, now);
  return { ok: false, error: "not_officer" };
}

// ---------------------------------------------------------------- admin

export interface ReportDto {
  id: number;
  messageId: number;
  channel: string;
  reason: ReportReason;
  body: string;
  reporter: string | null;
  reporterGroup: string | null;
  counts: boolean;
  auto: boolean;
  status: "open" | "confirmed" | "rejected";
  at: number;
  lineState: string | null;
  context: Array<{ id: number; nick: string; text: string; at: number }>;
}

export interface ReportGroupDto {
  authorId: string | null;
  author: string;
  priority: number;
  reports: ReportDto[];
}

/** The report queue grouped by author: auto-acted authors first, then the oldest report. */
export async function reportQueue(q: Q, opts: { status?: "open" | "confirmed" | "rejected"; limit?: number } = {}): Promise<ReportGroupDto[]> {
  const status = opts.status ?? "open";
  const limit = Math.max(1, Math.min(500, opts.limit ?? 200));
  const r = await q.execute<{
    id: string; message_id: string; channel: string; reason: ReportReason; body: string; reporter: string | null; reporter_group: string | null;
    counts: boolean; auto: boolean; status: ReportDto["status"]; created_at: Date | string; author_id: string | null; author_nickname: string;
    priority: number; line_state: string | null; context: ReportDto["context"];
  }>(sql`
    select r.id::text as id, r.message_id::text as message_id, r.channel, r.reason, r.body, u.nickname as reporter, r.reporter_group,
      r.counts, r.auto, r.status, r.created_at, r.author_id::text as author_id, r.author_nickname, r.priority, m.state as line_state, r.context
    from chat_reports r left join users u on u.id = r.reporter_id left join chat_messages m on m.id = r.message_id
    where r.status = ${status}
    order by r.priority desc, r.created_at asc limit ${limit}`);
  const groups = new Map<string, ReportGroupDto>();
  for (const x of r.rows) {
    const key = x.author_id ?? `nick:${x.author_nickname}`;
    const g = groups.get(key) ?? { authorId: x.author_id, author: x.author_nickname, priority: 0, reports: [] };
    g.priority = Math.max(g.priority, Number(x.priority));
    g.reports.push({
      id: Number(x.id),
      messageId: Number(x.message_id),
      channel: x.channel,
      reason: x.reason,
      body: x.body,
      reporter: x.reporter,
      reporterGroup: x.reporter_group,
      counts: x.counts,
      auto: x.auto,
      status: x.status,
      at: new Date(x.created_at).getTime(),
      lineState: x.line_state,
      context: x.context ?? [],
    });
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.priority - a.priority || a.reports[0]!.at - b.reports[0]!.at);
}

export type DecideError = "no_reports";

/**
 * The admin decides reports: `confirmed` (optionally deleting the lines) or `rejected` (hidden lines come
 * back; a reporter with CHAT.ABUSER.REJECTED rejections in ABUSER.WINDOW_MS gets `reports_ignored`).
 */
export async function decideReports(
  db: Db,
  admin: AdminUser,
  ids: readonly number[],
  decision: "confirmed" | "rejected",
  opts: { deleteLines?: boolean; note?: string | null } = {},
  now: number = Date.now(),
): Promise<{ ok: true; decided: number; ignored: string[] } | { ok: false; error: DecideError }> {
  const list = [...new Set(ids.filter((x) => Number.isSafeInteger(x) && x > 0))];
  if (list.length === 0) return { ok: false, error: "no_reports" };
  const idArr = `{${list.join(",")}}`;
  return db.transaction(async (tx) => {
    const r = await tx.execute<{ id: string; message_id: string; reporter_id: string | null; author_id: string | null; created_at: Date | string }>(sql`
      update chat_reports set status = ${decision}, decided_at = ${new Date(now)}, decided_by = ${admin.id}::uuid
      where id = any(${idArr}::bigint[]) and status = 'open'
      returning id::text as id, message_id::text as message_id, reporter_id::text as reporter_id, author_id::text as author_id, created_at`);
    if (r.rows.length === 0) return { ok: false as const, error: "no_reports" as const };
    const messages = [...new Set(r.rows.map((x) => Number(x.message_id)))];
    const ignored: string[] = [];
    let lifted: Awaited<ReturnType<typeof liftRejectedAutoActions>> = [];
    if (decision === "rejected") {
      // Lines with no confirmed report left come back.
      const back = await tx.execute<{ id: string }>(sql`
        select m.id::text as id from chat_messages m where m.id = any(${`{${messages.join(",")}}`}::bigint[]) and m.state = 'hidden'
          and not exists (select 1 from chat_reports c where c.message_id = m.id and c.status = 'confirmed')`);
      await setLineState(tx, back.rows.map((x) => Number(x.id)), "ok", { from: ["hidden"], now });
      // An auto action left with no standing report is lifted: its sanctions and every line it hid, not only these.
      lifted = await liftRejectedAutoActions(
        tx,
        admin,
        r.rows.filter((x) => x.author_id).map((x) => ({ author: x.author_id!.toLowerCase(), at: new Date(x.created_at).getTime() })),
        now,
      );
      for (const rep of new Set(r.rows.map((x) => x.reporter_id?.toLowerCase()).filter((x): x is string => Boolean(x)))) {
        const n = await tx.execute<{ n: number; live: boolean }>(sql`
          select (select count(*)::int from chat_reports where reporter_id = ${rep}::uuid and status = 'rejected'
                    and decided_at > ${new Date(now - CHAT.ABUSER.WINDOW_MS)}) as n,
                 exists (select 1 from user_sanctions where user_id = ${rep}::uuid and kind = 'reports_ignored' and revoked_at is null
                    and (until is null or until > ${new Date(now)})) as live`);
        if (Number(n.rows[0]?.n ?? 0) >= CHAT.ABUSER.REJECTED && !n.rows[0]?.live) {
          await insertChatSanction(tx, SYSTEM_ACTOR, { userId: rep, kind: "reports_ignored", reason: AUTO_REASON.abuser, until: new Date(now + CHAT.ABUSER.IGNORE_MS) }, new Date(now));
          ignored.push(rep);
        }
      }
    } else if (opts.deleteLines) {
      await setLineState(tx, messages, "deleted", { from: ["ok", "hidden", "shadow"], deletedBy: admin.id, now });
    }
    await writeAudit(tx as unknown as Db, admin, {
      action: "chat_reports_decide",
      target: `chat_reports:${r.rows.map((x) => x.id).join(",")}`,
      newValue: { status: decision, deleteLines: Boolean(opts.deleteLines), messages, ignored, ...(lifted.length ? { lifted } : {}) },
      note: opts.note ?? null,
    }, new Date(now));
    return { ok: true as const, decided: r.rows.length, ignored };
  });
}

export type LineAction = "hide" | "unhide" | "delete";

/** The admin hides, unhides or deletes lines (an admin_audit row with their texts). */
export async function adminLines(db: Db, admin: AdminUser, ids: readonly number[], action: LineAction, note: string | null, now: number = Date.now()): Promise<number> {
  return db.transaction(async (tx) => {
    const changed =
      action === "hide"
        ? await setLineState(tx, ids, "hidden", { from: ["ok"], now })
        : action === "unhide"
          ? await setLineState(tx, ids, "ok", { from: ["hidden", "shadow"], now })
          : await setLineState(tx, ids, "deleted", { from: ["ok", "hidden", "shadow"], deletedBy: admin.id, now });
    if (changed.length) {
      await writeAudit(tx as unknown as Db, admin, {
        action: `chat_line_${action}`,
        target: `chat:${changed.map((l) => l.id).join(",")}`,
        oldValue: changed.map((l) => ({ id: l.id, channel: l.channel, nick: l.nick, body: l.body })),
        note,
      }, new Date(now));
    }
    return changed.length;
  });
}

/** The admin sets a channel's slow mode (0–CHAT.SLOW.MANUAL_MAX_MS) and lock; every process drops its cache. */
export async function setChannel(db: Db, admin: AdminUser, channel: string, s: { slowMs?: number; locked?: boolean }, now: number = Date.now()): Promise<{ slowMs: number; locked: boolean }> {
  const slow = s.slowMs === undefined ? undefined : Math.max(0, Math.min(CHAT.SLOW.MANUAL_MAX_MS, Math.round(s.slowMs)));
  return db.transaction(async (tx) => {
    await tx.execute(sql`insert into chat_channel_settings (channel) values (${channel}) on conflict (channel) do nothing`);
    const old = await tx.execute<{ slow_ms: number; locked: boolean }>(sql`select slow_ms, locked from chat_channel_settings where channel = ${channel} for update`);
    const next = { slowMs: slow ?? Number(old.rows[0]?.slow_ms ?? 0), locked: s.locked ?? Boolean(old.rows[0]?.locked) };
    await tx.execute(sql`
      update chat_channel_settings set slow_ms = ${next.slowMs}, locked = ${next.locked}, updated_by = ${admin.id}::uuid, updated_at = ${new Date(now)}
      where channel = ${channel}`);
    await writeAudit(tx as unknown as Db, admin, {
      action: "chat_channel",
      target: `channel:${channel}`,
      oldValue: { slowMs: Number(old.rows[0]?.slow_ms ?? 0), locked: Boolean(old.rows[0]?.locked) },
      newValue: next,
    }, new Date(now));
    await notifyCtl(tx, { cfg: channel });
    return next;
  });
}

/** Numbers the admin page shows (it imports no rule module itself). */
export function moderationLimits(): { manualSlowMaxSec: number } {
  return { manualSlowMaxSec: CHAT.SLOW.MANUAL_MAX_MS / 1000 };
}

export interface ChannelRowDto {
  channel: string;
  slowMs: number;
  locked: boolean;
  autoSlowMs: number;
  lines24h: number;
}

/** Channels with settings or traffic in the last day (Global and the feed of every server first). */
export async function channelList(q: Q, now: number = Date.now()): Promise<ChannelRowDto[]> {
  const r = await q.execute<{ channel: string; slow_ms: number | null; locked: boolean | null; auto_slow_ms: number | null; n: number }>(sql`
    with traffic as (
      select channel, count(*)::int as n from chat_messages where created_at > ${new Date(now - 86_400_000)} and ckind in ('g', 'sys') group by channel)
    select coalesce(t.channel, s.channel) as channel, s.slow_ms, s.locked, s.auto_slow_ms, coalesce(t.n, 0) as n
    from traffic t full join chat_channel_settings s on s.channel = t.channel
    order by coalesce(t.n, 0) desc limit 200`);
  return r.rows.map((x) => ({ channel: x.channel, slowMs: Number(x.slow_ms ?? 0), locked: Boolean(x.locked), autoSlowMs: Number(x.auto_slow_ms ?? 0), lines24h: Number(x.n) }));
}

/** The admin issues a chat sanction (Global-only with chatScope 'g'); the player's caches drop at once. */
export async function adminChatSanction(
  db: Db,
  admin: AdminUser,
  s: { userId: string; kind: SanctionKind; reason: string; until: Date | null; chatScope: "g" | null },
  now: number = Date.now(),
): Promise<number | null> {
  return db.transaction(async (tx) => {
    const id = await insertChatSanction(tx, admin, s, new Date(now));
    if (id !== null) await notifyCtl(tx, { ctx: s.userId.toLowerCase() });
    return id;
  });
}

export interface SearchLineDto {
  id: number;
  channel: string;
  text: string;
  state: string;
  at: number;
}

/** The last 200 lines of a player (any state; for the admin) — each opening is an admin_audit row (`chat_search`). */
export async function searchLines(db: Db, admin: AdminUser, query: string, now: number = Date.now()): Promise<{ userId: string; nickname: string; lines: SearchLineDto[] } | null> {
  const q = query.trim();
  if (!q) return null;
  const u = await db.execute<{ id: string; nickname: string }>(sql`
    select id::text as id, nickname from users
    where ${/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q) ? sql`id = ${q}::uuid` : sql`lower(nickname) = lower(${q})`} limit 1`);
  const user = u.rows[0];
  if (!user) return null;
  const r = await db.execute<{ id: string; channel: string; body: string; state: string; created_at: Date | string }>(sql`
    select id::text as id, channel, body, state, created_at from chat_messages where user_id = ${user.id}::uuid order by chat_messages.id desc limit 200`);
  await writeAudit(db, admin, { action: "chat_search", target: `user:${user.id}`, note: q.slice(0, 64) }, new Date(now));
  return { userId: user.id, nickname: user.nickname, lines: r.rows.map((x) => ({ id: Number(x.id), channel: x.channel, text: x.body, state: x.state, at: new Date(x.created_at).getTime() })) };
}

export interface ChatStatsDto {
  lines24h: Record<string, number>;
  reports7d: { open: number; confirmed: number; rejected: number; auto: number };
  autoActions7d: { hide: number; mute: number; strikeMutes: number };
  liveChatSanctions: number;
  openChatAppeals: number;
  waveShadow24h: number;
}

export async function chatStats(q: Q, now: number = Date.now()): Promise<ChatStatsDto> {
  const day = new Date(now - 86_400_000);
  const week = new Date(now - 7 * 86_400_000);
  const r = await q.execute<{
    lines: Record<string, number> | null; open: number; confirmed: number; rejected: number; auto: number; hide: number; mute: number; strike_mutes: number;
    live: number; appeals: number; wave: number;
  }>(sql`
    select
      (select json_object_agg(ckind, n) from (select ckind, count(*)::int as n from chat_messages where created_at > ${day} group by ckind) x) as lines,
      (select count(*)::int from chat_reports where status = 'open') as open,
      (select count(*)::int from chat_reports where status = 'confirmed' and decided_at > ${week}) as confirmed,
      (select count(*)::int from chat_reports where status = 'rejected' and decided_at > ${week}) as rejected,
      (select count(*)::int from chat_reports where auto and created_at > ${week}) as auto,
      (select count(*)::int from user_sanctions where kind = 'chat_hide' and source = 'auto' and at > ${week}) as hide,
      (select count(*)::int from user_sanctions where kind = 'chat_mute' and source = 'auto' and reason = ${AUTO_REASON.reports} and at > ${week}) as mute,
      (select count(*)::int from user_sanctions where kind = 'chat_mute' and source = 'auto' and reason = ${AUTO_REASON.strikes} and at > ${week}) as strike_mutes,
      (select count(*)::int from user_sanctions where scope = 'chat' and revoked_at is null and (until is null or until > ${new Date(now)})) as live,
      (select count(*)::int from sanction_appeals a join user_sanctions s on s.id = a.sanction_id where a.status = 'open' and s.scope = 'chat') as appeals,
      (select count(*)::int from chat_reports where auto and created_at > ${day}) as wave`);
  const x = r.rows[0]!;
  return {
    lines24h: x.lines ?? {},
    reports7d: { open: Number(x.open), confirmed: Number(x.confirmed), rejected: Number(x.rejected), auto: Number(x.auto) },
    autoActions7d: { hide: Number(x.hide), mute: Number(x.mute), strikeMutes: Number(x.strike_mutes) },
    liveChatSanctions: Number(x.live),
    openChatAppeals: Number(x.appeals),
    waveShadow24h: Number(x.wave),
  };
}

// ---------------------------------------------------------------- names

export interface NameRowDto {
  userId: string;
  nickname: string;
  createdAt: number;
}

/** Nicknames among the newest accounts that the chat filter refuses (created before it, or before a root was added). */
export async function flaggedNames(q: Q, scan = 2_000): Promise<NameRowDto[]> {
  const r = await q.execute<{ id: string; nickname: string; created_at: Date | string }>(sql`
    select id::text as id, nickname, created_at from users where merged_into is null order by created_at desc limit ${scan}`);
  return r.rows.filter((x) => !nameAllowed(x.nickname)).map((x) => ({ userId: x.id, nickname: x.nickname, createdAt: new Date(x.created_at).getTime() }));
}

/**
 * Resets a nickname to a free `raider_xxxxxx` with a `name_reset` sanction (admin_audit). The account's
 * sessions end (session_epoch + 1): a session carries the nickname, and the old one must leave the map too.
 */
export async function resetName(db: Db, admin: AdminUser, userId: string, now: number = Date.now()): Promise<{ ok: true; nickname: string } | { ok: false; error: "not_found" }> {
  const r = await db.transaction(async (tx) => {
    const u = await tx.execute<{ nickname: string }>(sql`select nickname from users where id = ${userId}::uuid for update`);
    const old = u.rows[0]?.nickname;
    if (old === undefined) return { ok: false as const, error: "not_found" as const };
    let nick = "";
    for (let i = 0; i < 5; i++) {
      const cand = `raider_${randomBytes(3).toString("hex")}`;
      const taken = await tx.execute(sql`select 1 from users where lower(nickname) = ${cand}`);
      if (taken.rows.length === 0) {
        nick = cand;
        break;
      }
    }
    if (!nick) throw new Error("no free nickname");
    await tx.execute(sql`update users set nickname = ${nick} where id = ${userId}::uuid`);
    await insertChatSanction(tx, admin, { userId, kind: "name_reset", reason: `name: ${old}`, until: new Date(now) }, new Date(now));
    await writeAudit(tx as unknown as Db, admin, { action: "name_reset", target: `user:${userId}`, oldValue: { nickname: old }, newValue: { nickname: nick } }, new Date(now));
    const epoch = await bumpEpoch(tx, userId, { inTx: true });
    await notifyCtl(tx, { ctx: userId.toLowerCase() });
    return { ok: true as const, nickname: nick, epoch };
  });
  if (!r.ok) return r;
  noteEpoch(userId, r.epoch);
  return { ok: true, nickname: r.nickname };
}
