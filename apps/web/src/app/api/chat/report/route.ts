import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { loadChatContext } from "@/lib/chat/channels";
import { chatError } from "@/lib/chat/errors";
import { fileReport } from "@/lib/chat/moderation";
import { bodyOf, chatCaller, chatNow } from "@/lib/chat/route";

export const dynamic = "force-dynamic";

/**
 * POST /api/chat/report `{ id, reason }` — reason one of Spam / Abuse / Scam / Cheating / Other (HW §11.5): one
 * report per line, CHAT.REPORT.PER_HOUR an hour, not on your own or a system line; the context is copied for
 * the admins; enough reports from different groups hide the author's lines pending review (lib/chat/moderation.ts).
 */
export async function POST(req: Request) {
  const c = await chatCaller({ registered: true, limit: true });
  if ("res" in c) return c.res;
  const b = await bodyOf(req);
  const now = chatNow();
  const ctx = await loadChatContext(db, c.who, now);
  const r = await fileReport(db, ctx, Number(b?.id), b?.reason, now);
  if (!r.ok) return chatError(r.error);
  return json({ ok: true, message: "Reported. Thanks — the admins will look at it." });
}
