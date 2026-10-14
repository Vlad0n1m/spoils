import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { noteOf, readBody, writerOnly } from "@/lib/integrity/admin-route";
import { goProvisional } from "@/lib/season/final";
import { FINAL_MESSAGE, REVIEW_MESSAGE, endSeason } from "@/lib/season/payout-route";
import { applySisterRule, markReviewCheck, removeGuild, restoreGuild, reviewState, writeDraftResults } from "@/lib/season/review";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * GET /api/admin/season/review[?season=] — the review of the season that ended last (GS §7.4, WP-16): the end
 * timeline and phase, the checklist of every guild of the top 10 with its data and marks, the removals, the confirmed
 * Z-9 pairs. Admins read.
 * POST — INTEGRITY_WRITERS only (403 read_only), each write an admin_audit row:
 *   { action: "check", guildId, check, ok, note? }                     a mark on one item (GS §7.4);
 *   { action: "remove", guildId, rule, flagId?, note?, replayRoutes? } Removed: rule N (Z-9 by a confirmed pair; any
 *                                                                      other rule — a confirmed flag of the guild and A-14);
 *   { action: "restore", guildId, note? }                              undo a removal;
 *   { action: "sisters" }                                              Z-9 for every confirmed pair at once;
 *   { action: "draft" }                                                rewrite the draft results now (from T+24 h);
 *   { action: "provisional" }                                          Provisional (from T+5 d, the checklist complete).
 */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const now = Date.now();
    const season = await endSeason(db, now, new URL(req.url).searchParams.get("season"));
    if (!season) return adminJson({ error: "no_season", message: "Нет закончившегося сезона." }, 404);
    return adminJson(await reviewState(db, season, now));
  });
}

export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const b = await readBody(req);
    const now = new Date();
    const season = await endSeason(db, now.getTime(), typeof b?.seasonId === "string" ? b.seasonId : null);
    if (!season) return adminJson({ error: "no_season", message: "Нет закончившегося сезона." }, 404);
    const guildId = typeof b?.guildId === "string" ? b.guildId : "";
    const note = noteOf(b?.note);
    const fail = (r: { error: string; missing?: string[] }) =>
      adminJson({ ...r, message: (REVIEW_MESSAGE[r.error] ?? FINAL_MESSAGE[r.error] ?? r.error) + (r.missing?.length ? ` Не хватает: ${r.missing.join(", ")}.` : "") }, 400);
    switch (b?.action) {
      case "check": {
        if (typeof b.ok !== "boolean" || typeof b.check !== "string") return adminJson({ error: "bad_body", message: "check и ok (true / false)." }, 400);
        const r = await markReviewCheck(db, admin, season, { guildId, check: b.check, ok: b.ok, note }, now);
        return r.ok ? adminJson(r) : fail(r);
      }
      case "remove": {
        const flagId = b.flagId === undefined || b.flagId === null || b.flagId === "" ? null : Number(b.flagId);
        const r = await removeGuild(db, admin, season, { guildId, rule: typeof b.rule === "string" ? b.rule.trim() : "", flagId, note, replayRoutes: b.replayRoutes === true }, now);
        return r.ok ? adminJson(r) : fail(r);
      }
      case "restore": {
        const r = await restoreGuild(db, admin, season, { guildId, note }, now);
        return r.ok ? adminJson(r) : fail(r);
      }
      case "sisters": {
        const r = await applySisterRule(db, admin, season, now);
        return r.ok ? adminJson(r) : fail(r);
      }
      case "draft": {
        if (season.endsAt === null || now.getTime() < season.endsAt) return fail({ error: "not_in_review" });
        const rows = await db.transaction((tx) => writeDraftResults(tx, season, now));
        return adminJson({ ok: true, rows });
      }
      case "provisional": {
        const r = await goProvisional(db, admin, season, now);
        return r.ok ? adminJson(r) : fail(r);
      }
      default:
        return adminJson({ error: "bad_body", message: "action: check | remove | restore | sisters | draft | provisional" }, 400);
    }
  });
}
