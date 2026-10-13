import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { playerCard } from "@/lib/admin/players";
import { adminRoute } from "@/lib/admin/server";

export const dynamic = "force-dynamic";

/** GET /api/admin/players/:id: the read-only player card (PlayerCard) of an account or guest id. Admins only (else 404). */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  return adminRoute(async () => {
    const { id } = await params;
    const card = await playerCard(db, id);
    return card ? adminJson(card) : adminJson({ error: "not_found", message: "Игрок не найден." }, 404);
  });
}
