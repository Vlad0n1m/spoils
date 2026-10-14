import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { loadChatContext } from "@/lib/chat/channels";
import { chatError } from "@/lib/chat/errors";
import { deleteLine } from "@/lib/chat/moderation";
import { bodyOf, chatCaller, chatNow } from "@/lib/chat/route";

export const dynamic = "force-dynamic";

/**
 * POST /api/chat/delete `{ id }`: your own line anywhere, or — an officer or the leader — any line of your
 * guild (members then see «Removed by officer <Nick>»; the text stays for admins CHAT.CHANNELS.guild.deletedKeepMs).
 */
export async function POST(req: Request) {
  const c = await chatCaller({ registered: true, limit: true });
  if ("res" in c) return c.res;
  const b = await bodyOf(req);
  const now = chatNow();
  const ctx = await loadChatContext(db, c.who, now);
  const r = await deleteLine(db, ctx, Number(b?.id), now);
  if (!r.ok) return chatError(r.error);
  return json({ ok: true, message: "Message deleted." });
}
