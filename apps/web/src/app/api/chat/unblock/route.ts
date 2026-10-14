import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { unblockUser } from "@/lib/chat/blocks";
import { chatError } from "@/lib/chat/errors";
import { bodyOf, chatCaller, hub } from "@/lib/chat/route";

export const dynamic = "force-dynamic";

/** POST /api/chat/unblock `{ nickname }`. */
export async function POST(req: Request) {
  const c = await chatCaller({ registered: true, limit: true });
  if ("res" in c) return c.res;
  const b = await bodyOf(req);
  const r = await unblockUser(db, c.who.userId, typeof b?.nickname === "string" ? b.nickname : "");
  if (!r.ok) return chatError(r.error);
  hub().dropContext(c.who.userId);
  return json({ ok: true, nickname: r.nickname, message: `${r.nickname} is unblocked.` });
}
