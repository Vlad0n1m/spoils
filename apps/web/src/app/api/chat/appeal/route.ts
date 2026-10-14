import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { appealChat } from "@/lib/chat/appeals";
import { chatError } from "@/lib/chat/errors";
import { bodyOf, chatCaller, chatNow } from "@/lib/chat/route";

export const dynamic = "force-dynamic";

/**
 * POST /api/chat/appeal `{ sanctionId, text }` (HW §11.5): one appeal per chat sanction, by its owner,
 * ≤ CHAT.APPEAL_MAX_CHARS; the decision comes back as a system line only you see.
 */
export async function POST(req: Request) {
  const c = await chatCaller({ registered: true, limit: true });
  if ("res" in c) return c.res;
  const b = await bodyOf(req);
  const r = await appealChat(db, c.who.userId, Number(b?.sanctionId), b?.text, chatNow());
  if (!r.ok) return chatError(r.error);
  return json({ ok: true, message: "Appeal sent. You'll get the answer in chat." });
}
