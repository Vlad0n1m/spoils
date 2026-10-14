import { db } from "@/db/client";
import { coreEnv } from "@/lib/env";
import { handleCrashReport } from "@/lib/integrity/crash";
import { seasonNow } from "@/lib/season/config";

export const dynamic = "force-dynamic";

/**
 * Game server (rooms/message-ring.ts) → web: a crash report (@extract/shared CrashReport), HMAC-signed with
 * GAME_SERVER_HMAC_SECRET. The account whose message came last before the crash gets an A-10
 * `crash_after_msg` flag (lib/integrity/crash.ts); nothing else happens.
 */
export async function POST(req: Request) {
  return handleCrashReport(req, db, coreEnv().GAME_SERVER_HMAC_SECRET, (await seasonNow(db)).pointsId);
}
