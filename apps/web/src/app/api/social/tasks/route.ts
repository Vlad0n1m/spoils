import { db } from "@/db/client";
import { caller, json } from "@/lib/lobby/route-helpers";
import { listSocialTasks, previewSocialTasks } from "@/lib/idos/spoils-social-db";
import { questCaller, questError } from "@/lib/quests/route";

export const dynamic = "force-dynamic";

/**
 * GET /api/social/tasks (SocialTasksDto, lib/idos/spoils-social.ts): the Earn SPOILS tasks whose links
 * are configured, with the caller's state (open / started + countdown / done + grant status), the
 * reward and why the caller can't start yet. `enabled:false` while SPOILS_REWARDS_ENABLED is off.
 * Registered players; a guest gets the preview (previewSocialTasks: tasks and rewards, ineligible
 * "guest"). No-store.
 */
export async function GET() {
  const c = await caller();
  if (c.kind === "guest") return json(previewSocialTasks());
  const who = await questCaller({ limit: false });
  if ("res" in who) return who.res;
  try {
    const dto = await listSocialTasks(db, who.userId);
    if (!dto) return questError("no_user");
    return json(dto);
  } catch (e) {
    console.error("[social-tasks] list failed", e);
    return questError("internal");
  }
}
