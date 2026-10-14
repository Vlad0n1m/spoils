import { CHAT } from "@extract/shared";
import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { listBlocks } from "@/lib/chat/blocks";
import { chatCaller } from "@/lib/chat/route";

export const dynamic = "force-dynamic";

/** GET /api/chat/blocks: the accounts you blocked (newest first, ≤ CHAT.BLOCK_MAX). */
export async function GET() {
  const c = await chatCaller({ registered: true });
  if ("res" in c) return c.res;
  return json({ blocks: await listBlocks(db, c.who.userId), max: CHAT.BLOCK_MAX });
}
