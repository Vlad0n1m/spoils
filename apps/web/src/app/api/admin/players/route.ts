import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { listPlayers, parsePlayerQuery } from "@/lib/admin/players";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/admin/players?q=&kind=all|registered|guests&sort=last|level|raids|created&page=&internal=1:
 * the player list (PlayerList). Read-only. Admins only (else 404).
 */
export async function GET(req: Request) {
  return adminRoute(async () => adminJson(await listPlayers(db, parsePlayerQuery(new URL(req.url).searchParams))));
}
