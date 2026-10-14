import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { loadChatContext } from "@/lib/chat/channels";
import { chatError } from "@/lib/chat/errors";
import { bodyOf, chatCaller, chatNow, hub, sendLimiter } from "@/lib/chat/route";
import { sendLine } from "@/lib/chat/send";

export const dynamic = "force-dynamic";

/**
 * POST /api/chat/send `{ channel, text }` (docs/HEX_WORLD.md §11.2–§11.4): the line, filtered and limited in
 * the database (lib/chat/send.ts). Sanctions are read fresh from the database on every send. Errors:
 * 403 guest | no_channel | chat_muted (`until`, `sanctionId` for Appeal) | chat_locked_new | chat_locked;
 * 400 chat_empty | chat_link | chat_address | chat_blocked | chat_repeat; 429 chat_slow with Retry-After; 429
 * rate_limited — the flood guard (CHAT.SEND_FLOOD, before any database work).
 */
export async function POST(req: Request) {
  const c = await chatCaller({ registered: true, limit: sendLimiter });
  if ("res" in c) return c.res;
  const b = await bodyOf(req);
  const channel = typeof b?.channel === "string" ? b.channel : "";
  const now = chatNow();
  const h = hub();
  const ctx = await loadChatContext(db, c.who, now);
  const r = await sendLine(db, ctx, channel, b?.text, await h.settings(channel), now);
  if (!r.ok) {
    if (r.error === "chat_muted") h.dropContext(c.who.userId);
    return chatError(r.error, { retryAfterMs: r.retryAfterMs, until: r.until, sanctionId: r.sanctionId });
  }
  if (r.slowChanged !== null) h.dropSettings(channel);
  return json({ ok: true, line: r.line, cursor: r.raw.rev });
}
