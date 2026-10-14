/**
 * Writing chat lines (docs/HEX_WORLD.md §11.2–§11.5). Every write of a channel — a new line, a line
 * hidden, deleted or unhidden — takes the channel's advisory lock first and then its revision from
 * chat_rev_seq, and announces the line with pg_notify('spoils_chat', …) in the same transaction: the
 * revisions of a channel commit in order, so every process's ring (ring.ts) stays a gapless suffix.
 *
 * POST /api/chat/send (sendLine), in order: the write state (guest, mute or ban with its end and the
 * sanction for Appeal, Global's rule for new accounts, an admin's lock); the filter (filter.ts; a hard-list
 * word in Global is refused with a strike); under the author's lock (sanctions.ts AUTHOR_LOCK_CLASS) the limits
 * (limits.ts; none for admins) — a refused send never takes the channel's lock; then, under the channel lock, the
 * line's state — `shadow` for a shadow mute or a spam wave (CHAT.FILTER.WAVE, filter step 9 of HW
 * §11.3 in every channel — Global, Guild and Party: the same text from ≥ ACCOUNTS accounts within WINDOW_MS in
 * the channel — the third and later lines, with an automatic `spam` report),
 * `hidden` while an auto hide runs (CHAT.AUTO.HIDE_MS); mentions resolved to accounts; the STAFF badge by role
 * and the verified mark; then Global's auto slow mode.
 */
import { sql } from "drizzle-orm";
import { CHAT, parseChatChannel, type ChatChannelKind } from "@extract/shared";
import type { ChatLineState } from "../../db/schema";
import type { Db, Tx } from "../inventory/db";
import { codePoints, filterChat, type WriteKind } from "./filter";
import { effectiveGapMs, writeState, type ChannelSettings, type ChatContext } from "./channels";
import { LINE_SELECT, lineDto, lineFromRow, notifyPayload, type ChatLineDto, type LineRow } from "./lines";
import { limitDecision, readLimits, updateAutoSlow } from "./limits";
import type { RingLine } from "./ring";
import { addStrike, lockAuthor } from "./sanctions";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

/** Advisory lock class of chat channels (the key is hashtext(channel)). */
export const CHANNEL_LOCK_CLASS = 727_140;

export const NOTIFY_CHANNEL = "spoils_chat";
export const NOTIFY_CTL = "spoils_chat_ctl";

const CKIND: Readonly<Record<ChatChannelKind, "g" | "guild" | "party" | "sys">> = { global: "g", guild: "guild", party: "party", feed: "sys" };

/** Takes the advisory locks of `channels` (sorted: two writers of the same pair never deadlock). */
export async function lockChannels(tx: Q, channels: readonly string[]): Promise<void> {
  for (const ch of [...new Set(channels)].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(${CHANNEL_LOCK_CLASS}, hashtext(${ch}))`);
  }
}

export async function notifyLine(q: Q, line: RingLine): Promise<void> {
  await q.execute(sql`select pg_notify(${NOTIFY_CHANNEL}, ${notifyPayload(line)})`);
}

/** A control message to every process (supersede, block cache, settings): `{sup}`, `{blk}`, `{cfg}`. */
export async function notifyCtl(q: Q, msg: Record<string, unknown>): Promise<void> {
  await q.execute(sql`select pg_notify(${NOTIFY_CTL}, ${JSON.stringify(msg)})`);
}

export interface NewLine {
  channel: string;
  userId: string | null;
  nickname: string;
  tag: string | null;
  kind: RingLine["kind"];
  body: string;
  meta?: Record<string, unknown> | null;
  mentions?: string[] | null;
  state?: ChatLineState;
  toUser?: string | null;
}

/**
 * Inserts one line inside `tx` (the channel lock taken here unless the caller holds it) and announces it.
 * A `queued` line (a feed line waiting for its gap) is not announced.
 */
export async function insertLine(tx: Q, l: NewLine, now: number, opts: { locked?: boolean } = {}): Promise<RingLine> {
  const p = parseChatChannel(l.channel);
  if (!p) throw new Error(`chat: bad channel ${l.channel}`);
  if (!opts.locked) await lockChannels(tx, [l.channel]);
  const mentions = l.mentions && l.mentions.length ? `{${l.mentions.join(",")}}` : null;
  const r = await tx.execute<{ id: string; rev: string }>(sql`
    insert into chat_messages (channel, ckind, user_id, nickname, tag, kind, body, meta, mentions, state, to_user, created_at)
    values (${l.channel}, ${CKIND[p.kind]}, ${l.userId}, ${l.nickname}, ${l.tag}, ${l.kind}, ${l.body},
      ${l.meta ? JSON.stringify(l.meta) : null}::jsonb, ${mentions}::uuid[], ${l.state ?? "ok"}, ${l.toUser ?? null}, ${new Date(now)})
    returning id::text as id, rev::text as rev`);
  const line: RingLine = {
    id: Number(r.rows[0]!.id),
    rev: Number(r.rows[0]!.rev),
    channel: l.channel,
    userId: l.userId ? l.userId.toLowerCase() : null,
    nick: l.nickname,
    tag: l.tag,
    kind: l.kind,
    body: l.body,
    meta: l.meta ?? null,
    mentions: l.mentions && l.mentions.length ? l.mentions.map((x) => x.toLowerCase()) : null,
    state: l.state ?? "ok",
    toUser: l.toUser ? l.toUser.toLowerCase() : null,
    deletedBy: null,
    at: now,
  };
  if (line.state !== "queued") await notifyLine(tx, line);
  return line;
}

/**
 * Changes the state of lines inside `tx` (hide, unhide, delete, publish a queued feed line): each changed
 * line takes a new revision and is announced again. `deletedBy` — the officer or admin of a deletion.
 * Only lines currently in one of `from` change. Returns the changed lines.
 */
export async function setLineState(
  tx: Q,
  ids: readonly number[],
  state: ChatLineState,
  opts: { from: readonly ChatLineState[]; deletedBy?: string | null; now: number },
): Promise<RingLine[]> {
  const list = [...new Set(ids.filter((x) => Number.isSafeInteger(x) && x > 0))];
  if (list.length === 0) return [];
  const idArr = `{${list.join(",")}}`;
  const chs = await tx.execute<{ channel: string }>(sql`select distinct channel from chat_messages where id = any(${idArr}::bigint[])`);
  await lockChannels(tx, chs.rows.map((x) => x.channel));
  const from = sql.join(opts.from.map((s) => sql`${s}`), sql`, `);
  const deleting = state === "deleted";
  const r = await tx.execute<{ id: string }>(sql`
    update chat_messages m set state = ${state}, rev = nextval('chat_rev_seq'),
      deleted_by = ${deleting ? (opts.deletedBy ?? null) : null}, deleted_at = ${deleting ? new Date(opts.now) : null}
    where m.id in (select id from chat_messages where id = any(${idArr}::bigint[]) and state in (${from}) order by rev)
    returning m.id::text as id`);
  if (r.rows.length === 0) return [];
  const rows = await tx.execute<LineRow>(sql`${LINE_SELECT} where m.id = any(${`{${r.rows.map((x) => x.id).join(",")}}`}::bigint[]) order by m.rev`);
  const lines = rows.rows.map(lineFromRow);
  for (const l of lines) if (l.state !== "queued") await notifyLine(tx, l);
  return lines;
}

/** Rewrites a line's text and meta inside `tx` (a merged feed line "… ×2"): a new revision, announced again. */
export async function updateLineBody(tx: Q, id: number, body: string, meta: Record<string, unknown> | null): Promise<RingLine | null> {
  const ch = await tx.execute<{ channel: string }>(sql`select channel from chat_messages where id = ${id}`);
  const channel = ch.rows[0]?.channel;
  if (!channel) return null;
  await lockChannels(tx, [channel]);
  await tx.execute(sql`
    update chat_messages set body = ${body}, meta = ${meta ? JSON.stringify(meta) : null}::jsonb, rev = nextval('chat_rev_seq')
    where id = ${id}`);
  const row = await tx.execute<LineRow>(sql`${LINE_SELECT} where m.id = ${id}`);
  const line = row.rows[0] ? lineFromRow(row.rows[0]) : null;
  if (line && line.state !== "queued") await notifyLine(tx, line);
  return line;
}

// ---------------------------------------------------------------- POST /api/chat/send

export type SendError =
  | "guest" | "no_channel" | "chat_muted" | "chat_locked_new" | "chat_locked"
  | "chat_empty" | "chat_link" | "chat_address" | "chat_blocked" | "chat_slow" | "chat_repeat";

export type SendResult =
  | { ok: true; line: ChatLineDto; raw: RingLine; slowChanged: number | null }
  | { ok: false; error: SendError; status: number; retryAfterMs?: number; until?: number | null; sanctionId?: number };

const STATUS: Readonly<Record<SendError, number>> = {
  guest: 403, no_channel: 403, chat_muted: 403, chat_locked_new: 403, chat_locked: 403,
  chat_empty: 400, chat_link: 400, chat_address: 400, chat_blocked: 400, chat_slow: 429, chat_repeat: 400,
};
const fail = (error: SendError, extra: Partial<Extract<SendResult, { ok: false }>> = {}): SendResult => ({ ok: false, error, status: STATUS[error], ...extra });

/** Accounts behind `@nick` mentions (lower-case nicknames), at most CHAT.FILTER.MENTIONS_MAX. */
async function resolveMentions(q: Q, nicks: readonly string[], self: string): Promise<string[]> {
  if (nicks.length === 0) return [];
  const r = await q.execute<{ id: string }>(sql`
    select id::text as id from users where lower(nickname) in (${sql.join(nicks.map((n) => sql`${n}`), sql`, `)})
      and merged_into is null and id <> ${self}::uuid
    limit ${CHAT.FILTER.MENTIONS_MAX}`);
  return r.rows.map((x) => x.id.toLowerCase());
}

/** The spam wave (CHAT.FILTER.WAVE): other accounts that wrote the same text in the channel within WINDOW_MS. */
async function waveOthers(q: Q, channel: string, self: string, text: string, now: number): Promise<number> {
  const r = await q.execute<{ n: number }>(sql`
    select count(distinct user_id)::int as n from chat_messages
    where channel = ${channel} and created_at > ${new Date(now - CHAT.FILTER.WAVE.WINDOW_MS)} and kind = 'msg'
      and user_id is not null and user_id <> ${self}::uuid and lower(body) = lower(${text})`);
  return Number(r.rows[0]?.n ?? 0);
}

/** ±CHAT.REPORT.CONTEXT_LINES lines around a line of its channel (a report's copy, for the admins). */
export async function contextOf(q: Q, channel: string, id: number): Promise<Array<{ id: number; nick: string; text: string; at: number }>> {
  const n = CHAT.REPORT.CONTEXT_LINES;
  const r = await q.execute<{ id: string; nickname: string; body: string; created_at: Date | string }>(sql`
    (select id::text as id, nickname, body, created_at from chat_messages where channel = ${channel} and id < ${id} and state <> 'queued' order by chat_messages.id desc limit ${n})
    union all
    (select id::text as id, nickname, body, created_at from chat_messages where channel = ${channel} and id >= ${id} and state <> 'queued' order by chat_messages.id asc limit ${n + 1})`);
  return r.rows
    .map((x) => ({ id: Number(x.id), nick: x.nickname, text: x.body, at: new Date(x.created_at).getTime() }))
    .sort((a, b) => a.id - b.id);
}

/**
 * One line from `ctx` into `channel`. A strike for a hard-list word is written even though the line is
 * refused. `settings` — the channel's (cached) settings. Returns the stored line as the author sees it.
 */
export async function sendLine(db: Db, ctx: ChatContext, channel: string, raw: unknown, settings: ChannelSettings, now: number): Promise<SendResult> {
  const ws = writeState(ctx, channel, settings, now);
  if (!ws.ok) {
    if (ws.why === "guest") return fail("guest");
    if (ws.why === "readonly" || ws.why === "no_channel") return fail("no_channel");
    if (ws.why === "banned" || ws.why === "muted") return fail("chat_muted", { until: ws.until ?? null, sanctionId: ws.sanctionId });
    return fail(ws.why === "locked_new" ? "chat_locked_new" : "chat_locked");
  }
  const kind = parseChatChannel(channel)!.kind as WriteKind;
  const f = filterChat(raw, kind);
  if (!f.ok) {
    if (f.strike) {
      const mute = await db.transaction((tx) => addStrike(tx, ctx.userId, new Date(now)));
      if (mute) return fail("chat_muted", { until: mute.until.getTime(), sanctionId: mute.id });
    }
    return fail(f.code);
  }
  const text = f.text;
  const r = await db.transaction(async (tx): Promise<SendResult> => {
    // The limits need only the author's own lines: they run under the author's lock, and the channel's lock comes
    // after them — a flood of refused sends never holds up the other writers of the channel (Global is one lock).
    await lockAuthor(tx, ctx.userId);
    if (!ctx.admin) {
      const d = limitDecision(await readLimits(tx, ctx.userId, channel, text, now), kind, effectiveGapMs(kind, settings), now);
      if (!d.ok) return d.code === "chat_slow" ? fail("chat_slow", { retryAfterMs: d.retryAfterMs }) : fail("chat_repeat");
    }
    const mentions = await resolveMentions(tx, f.mentions, ctx.userId);
    // The wave counts the other accounts' lines under the channel's lock: senders racing with the same text see each other.
    await lockChannels(tx, [channel]);
    let state: ChatLineState = "ok";
    let wave = false;
    if (ctx.restrictions.shadow) state = "shadow";
    else if (codePoints(text) >= CHAT.FILTER.WAVE.MIN_CHARS && (await waveOthers(tx, channel, ctx.userId, text, now)) >= CHAT.FILTER.WAVE.ACCOUNTS - 1) {
      state = "shadow";
      wave = true;
    } else if (ctx.restrictions.hide) state = "hidden";
    const meta: Record<string, unknown> = {};
    if (ctx.admin) meta.staff = true;
    if (ctx.verified) meta.verified = true;
    const line = await insertLine(
      tx,
      {
        channel,
        userId: ctx.userId,
        nickname: ctx.nickname,
        tag: ctx.tag,
        kind: "msg",
        body: text,
        meta: Object.keys(meta).length ? meta : null,
        mentions,
        state,
      },
      now,
      { locked: true },
    );
    if (wave) {
      await tx.execute(sql`
        insert into chat_reports (message_id, channel, reporter_id, author_id, author_nickname, body, reason, context, counts, auto, created_at)
        values (${line.id}, ${channel}, null, ${ctx.userId}::uuid, ${ctx.nickname}, ${text}, 'spam',
          ${JSON.stringify(await contextOf(tx, channel, line.id))}::jsonb, false, true, ${new Date(now)})`);
    }
    const slowChanged = kind === "global" ? await updateAutoSlow(tx, channel, now) : null;
    if (slowChanged !== null) await notifyCtl(tx, { cfg: channel });
    const dto = lineDto(line, { userId: ctx.userId, admin: ctx.admin, blocked: ctx.blocked })!;
    return { ok: true, line: dto, raw: line, slowChanged };
  });
  return r;
}
