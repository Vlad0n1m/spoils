import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { exitForAccountDeletion } from "@/lib/guild/members";
import { isUuid } from "@/lib/inventory/transition";
import { readBody, writerOnly } from "@/lib/integrity/admin-route";
import { writeAudit } from "@/lib/integrity/audit";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

/**
 * POST /api/admin/players/:id/guild-exit `{ confirmNickname }` — the guild step of an account deletion (GS §5.2,
 * docs/OPERATIONS.md «Удаление аккаунта»): before the personal data goes, the account leaves its guild as a
 * voluntary leave (reason account_deleted: out of the score before the roster lock, M-4), its invites and requests
 * go; the last member's guild is disbanded (archived, tag held). INTEGRITY_WRITERS only (else 403), the nickname
 * typed to confirm, an admin_audit row. Answers { ok, guildId, disbanded } (guildId null: not in a guild).
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const { id } = await params;
    // A uuid compared as a uuid (the primary key), not as text (a scan of every user).
    const u = isUuid(id)
      ? await db.execute<{ id: string; nickname: string }>(sql`select id::text as id, nickname from users where id = ${id.toLowerCase()}::uuid`)
      : { rows: [] };
    const user = u.rows[0];
    if (!user) return adminJson({ error: "not_found", message: "Игрок не найден." }, 404);
    const b = await readBody(req);
    if (b?.confirmNickname !== user.nickname) {
      return adminJson({ error: "confirm", message: "Введите ник аккаунта для подтверждения (confirmNickname)." }, 400);
    }
    const now = worldNow();
    const r = await exitForAccountDeletion(db, user.id, now);
    await writeAudit(db, admin, { action: "account_guild_exit", target: `user:${user.id}`, newValue: r, note: "account deletion (GS §5.2)" }, new Date(now));
    return adminJson({ ok: true, ...r });
  });
}
