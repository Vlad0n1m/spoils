import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { chatError } from "@/lib/chat/errors";
import { bodyOf, chatCaller, hub } from "@/lib/chat/route";

export const dynamic = "force-dynamic";

/** POST /api/chat/settings `{ feedHideName }`: «Hide my name in the world feed» (HW §11.1) — the feed says CHAT.HIDE_NAME_AS. */
export async function POST(req: Request) {
  const c = await chatCaller({ registered: true, limit: true });
  if ("res" in c) return c.res;
  const b = await bodyOf(req);
  if (typeof b?.feedHideName !== "boolean") return chatError("bad_body");
  await db.execute(sql`update users set feed_hide_name = ${b.feedHideName} where id = ${c.who.userId}::uuid`);
  hub().dropContext(c.who.userId);
  return json({ ok: true, feedHideName: b.feedHideName });
}
