/**
 * Chat lines between the database, NOTIFY and the client (docs/HEX_WORLD.md §11): the row select, the
 * NOTIFY payload (≤ CHAT.NOTIFY_MAX_BYTES, else a stub the bus fetches), and what one viewer sees of a line:
 *  - a `queued` feed line — nobody (it waits for its gap, feed.ts);
 *  - a line for one account (`to_user`, an appeal decision) — only that account;
 *  - `shadow` — only its author (a shadow mute, a spam wave);
 *  - a blocked author's line — never (cut on the server, HW §11.5);
 *  - `hidden` — the author and admins read it, everyone else CHAT.HIDDEN_LABEL;
 *  - `deleted` — the text is gone for everyone (CHAT.DELETED_LABEL with the officer in Guild).
 * A line a viewer must not see still moves that viewer's cursor (poll.ts).
 */
import { sql } from "drizzle-orm";
import { CHAT, type FeedKind } from "@extract/shared";
import type { ChatLineState } from "../../db/schema";
import type { RingLine } from "./ring";

/** Columns of a chat_messages row `m` (with the deleting officer `d`), as RingLine fields. */
export const LINE_SELECT = sql`
  select m.id, m.rev, m.channel, m.user_id::text as user_id, m.nickname, m.tag, m.kind, m.body, m.meta,
    m.mentions::text[] as mentions, m.state, m.to_user::text as to_user, d.nickname as deleted_by, m.created_at
  from chat_messages m left join users d on d.id = m.deleted_by`;

export type LineRow = {
  id: number | string;
  rev: number | string;
  channel: string;
  user_id: string | null;
  nickname: string;
  tag: string | null;
  kind: RingLine["kind"];
  body: string;
  meta: Record<string, unknown> | null;
  mentions: string[] | null;
  state: ChatLineState;
  to_user: string | null;
  deleted_by: string | null;
  created_at: Date | string;
};

const low = (s: string | null) => (s ? s.toLowerCase() : null);

export function lineFromRow(r: LineRow): RingLine {
  return {
    id: Number(r.id),
    rev: Number(r.rev),
    channel: r.channel,
    userId: low(r.user_id),
    nick: r.nickname,
    tag: r.tag,
    kind: r.kind,
    body: r.body,
    meta: r.meta ?? null,
    mentions: r.mentions ? r.mentions.map((x) => x.toLowerCase()) : null,
    state: r.state,
    toUser: low(r.to_user),
    deletedBy: r.deleted_by,
    at: new Date(r.created_at).getTime(),
  };
}

/** The NOTIFY payload of a line (short keys); a stub `{i, r, c, big}` when it would pass CHAT.NOTIFY_MAX_BYTES. */
export function notifyPayload(l: RingLine): string {
  const full = JSON.stringify({
    i: l.id, r: l.rev, c: l.channel, u: l.userId, n: l.nick, t: l.tag, k: l.kind, b: l.body, m: l.meta, x: l.mentions, s: l.state,
    o: l.toUser, d: l.deletedBy, a: l.at,
  });
  if (Buffer.byteLength(full, "utf8") <= CHAT.NOTIFY_MAX_BYTES) return full;
  return JSON.stringify({ i: l.id, r: l.rev, c: l.channel, big: 1 });
}

/** A line from a NOTIFY payload; `{ stub }` — fetch it by id (too big for the payload); null — not a line. */
export function lineFromNotify(payload: string): RingLine | { stub: { id: number; rev: number; channel: string } } | null {
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof p.i !== "number" || typeof p.r !== "number" || typeof p.c !== "string") return null;
  if (p.big) return { stub: { id: p.i, rev: p.r, channel: p.c } };
  return {
    id: p.i,
    rev: p.r,
    channel: p.c,
    userId: typeof p.u === "string" ? p.u : null,
    nick: typeof p.n === "string" ? p.n : "",
    tag: typeof p.t === "string" ? p.t : null,
    kind: (p.k as RingLine["kind"]) ?? "msg",
    body: typeof p.b === "string" ? p.b : "",
    meta: p.m && typeof p.m === "object" ? (p.m as Record<string, unknown>) : null,
    mentions: Array.isArray(p.x) ? (p.x as string[]) : null,
    state: (p.s as ChatLineState) ?? "ok",
    toUser: typeof p.o === "string" ? p.o : null,
    deletedBy: typeof p.d === "string" ? p.d : null,
    at: typeof p.a === "number" ? p.a : Date.now(),
  };
}

/** Who reads: the account, whether it is an admin, whom it blocked. */
export interface Viewer {
  userId: string;
  admin: boolean;
  blocked: ReadonlySet<string>;
}

/** One line as the client gets it. */
export interface ChatLineDto {
  id: number;
  rev: number;
  kind: RingLine["kind"];
  nick: string;
  tag: string | null;
  text: string;
  at: number;
  /** hidden — pending review (the text is CHAT.HIDDEN_LABEL unless it is yours); deleted — gone (Guild shows who removed it). */
  state?: "hidden" | "deleted";
  /** The officer who deleted it (Guild). */
  by?: string;
  mine?: true;
  /** Server badge by role (HW §11.3): STAFF. */
  staff?: true;
  /** Season pass holder (✓). */
  verified?: true;
  /** The line @mentions the viewer. */
  mention?: true;
  /** A feed line's kind. */
  feed?: FeedKind;
}

/** What `viewer` sees of `line`; null — nothing (the cursor still moves past it). */
export function lineDto(l: RingLine, v: Viewer): ChatLineDto | null {
  if (l.state === "queued") return null;
  const me = v.userId.toLowerCase();
  const mine = l.userId !== null && l.userId === me;
  if (l.toUser && l.toUser !== me) return null;
  if (l.state === "shadow" && !mine) return null;
  if (l.userId && !mine && v.blocked.has(l.userId)) return null;
  const dto: ChatLineDto = { id: l.id, rev: l.rev, kind: l.kind, nick: l.nick, tag: l.tag, text: l.body, at: l.at };
  if (mine) dto.mine = true;
  if (l.meta?.staff === true) dto.staff = true;
  if (l.meta?.verified === true) dto.verified = true;
  if (l.kind === "feed" && typeof l.meta?.feed === "string") dto.feed = l.meta.feed as FeedKind;
  if (l.mentions?.includes(me) && !mine) dto.mention = true;
  if (l.state === "hidden") {
    dto.state = "hidden";
    if (!mine && !v.admin) dto.text = CHAT.HIDDEN_LABEL;
  } else if (l.state === "deleted") {
    dto.state = "deleted";
    dto.text = l.deletedBy ? CHAT.DELETED_LABEL.replace("{nick}", l.deletedBy) : "";
    if (l.deletedBy) dto.by = l.deletedBy;
    delete dto.mention;
  }
  return dto;
}

/** `g:eu1@123,sys:eu1@45` (GET /api/chat/poll `after` / `seen`) → channel → revision (-1 for a bad one). At most 8 channels. */
export function parseCursors(raw: string | null): Map<string, number> {
  const out = new Map<string, number>();
  if (!raw) return out;
  for (const part of raw.split(",").slice(0, 8)) {
    const at = part.lastIndexOf("@");
    if (at <= 0) continue;
    const key = part.slice(0, at);
    const rev = Number(part.slice(at + 1));
    out.set(key, Number.isSafeInteger(rev) && rev >= -1 ? rev : -1);
  }
  return out;
}
