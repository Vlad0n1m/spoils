import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { listChat, postChat } from "@/lib/guild/chat";
import { guildCaller, guildError } from "@/lib/guild/route";
import { chatError } from "@/lib/chat/errors";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * GET /api/guild/chat?after=<id> (GuildChatDto): lines after `after`, newest page first time; marks them read.
 * A wrapper over the chat (lib/guild/chat.ts) kept for the old shell's guild panel until shell build #1.
 */
export async function GET(req: Request) {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  const after = Number(new URL(req.url).searchParams.get("after") ?? 0);
  const r = await listChat(db, who.userId, Number.isFinite(after) ? after : 0, worldNow());
  if (!r.ok) return guildError(r.code);
  return json(r.chat);
}

/**
 * POST /api/guild/chat `{ text }`: one line through the chat's send (docs/HEX_WORLD.md §11.3): the filter,
 * limits in the database (one line per CHAT.CHANNELS.guild.gapMs, perMin a minute → 429 chat_slow with
 * Retry-After), chat sanctions (403 chat_muted).
 */
export async function POST(req: Request) {
  const who = await guildCaller({ limit: false });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { text?: unknown } | null;
  const r = await postChat(db, who.userId, who.nickname, body?.text, worldNow());
  if (!r.ok) {
    if (r.error === "no_guild") return guildError("no_guild");
    return chatError(r.error, { retryAfterMs: r.retryAfterMs, until: r.until, sanctionId: r.sanctionId });
  }
  return json({ ok: true, id: r.line.id, message: "Sent." });
}
