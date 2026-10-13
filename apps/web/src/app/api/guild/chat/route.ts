import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { chatLimiter, listChat, postChat } from "@/lib/guild/chat";
import { guildCaller, guildError } from "@/lib/guild/route";
import { cleanChatText } from "@/lib/guild/rules";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/** GET /api/guild/chat?after=<id> (GuildChatDto): lines after `after`, newest page first time; marks them read. */
export async function GET(req: Request) {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  const after = Number(new URL(req.url).searchParams.get("after") ?? 0);
  const r = await listChat(db, who.userId, Number.isFinite(after) ? after : 0, worldNow());
  if (!r.ok) return guildError(r.code);
  return json(r.chat);
}

/**
 * POST /api/guild/chat `{ text }`: one line (≤ 200 chars, profanity masked). Throttled per player:
 * one line per 2 s, 30 a minute (429 chat_slow with Retry-After).
 */
export async function POST(req: Request) {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { text?: unknown } | null;
  const text = cleanChatText(body?.text);
  if (!text) return guildError("bad_text");
  const gate = chatLimiter.take(who.userId);
  if (!gate.ok) return guildError("chat_slow", { retryAfterSec: gate.retryAfterSec });
  const r = await postChat(db, who.userId, who.nickname, text, worldNow());
  if (!r.ok) return guildError(r.code);
  return json({ ok: true, id: r.id, message: "Sent." });
}
