import { POINT_SOURCES, type PointSource } from "@extract/shared";
import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { noteOf, readBody, writerOnly } from "@/lib/integrity/admin-route";
import { seasonNow } from "@/lib/season/config";
import { holdPoints, releasePaused, releasePoints, setPointsPaused, voidPoints, type MarkError, type MarkSelection } from "@/lib/season/marks";

export const dynamic = "force-dynamic";

const MESSAGE: Record<MarkError, string> = {
  bad_selection: "Нужна гильдия, аккаунт или id строк (и при желании неделя YYYY-MM-DD и источник).",
  needs_flag: "Hold и void — только со ссылкой на флаг (GS §8.6).",
  unknown_flag: "Флага нет.",
  flag_not_theirs: "Флаг не про эту гильдию или не про эти аккаунты (GS §8.6).",
  nothing_selected: "Под выбор не попала ни одна строка.",
  bad_rule: "Правило — номер вида P-7, A-2, Z-9 или §8.7.",
  flag_dismissed: "Флаг отклонён (dismissed): по нему можно только вернуть удержанное (release).",
  flag_not_confirmed: "Void — только по подтверждённому флагу (confirmed, GS §7.4 п. 1, A-2).",
  guild_sanction:
    "Void всей гильдии — санкция против гильдии: нужно A-14 (лидер или офицер либо ≥ 3 участника с подтверждёнными флагами и улика с её стороны). Иначе — её PvP от одной гильдии жертв (victimGuildId), строки PvP от жертв (флаг стороны жертвы, A-2) или строки аккаунтов.",
};

/**
 * POST /api/admin/season/marks — season points hold / release / void and the global pause (GS §8.6–§8.7,
 * WP-11). INTEGRITY_WRITERS only (403 read_only for other admins), each write an admin_audit row:
 *   { action: "hold" | "release" | "void", flagId, rule, note?, guildId? | userId? | pointIds?, week?, source?, victimGuildId?, replayRoutes? }
 *     — a guild's rows need a flag of that guild, an account's rows a flag about that account; a victim-side flag takes
 *     only its guild's PvP rows from its victims (A-2); a void needs a confirmed flag, a void of a whole guild (not narrowed
 *     to its PvP from one victim guild, `victimGuildId`) also A-14
 *     (`replayRoutes: true` — the reviewer saw agreed routes in a replay, A-14 evidence); a dismissed flag only releases;
 *   { action: "pause" | "resume", reason } — economy_params.season_points_paused and a public changelog line;
 *   { action: "release_paused", reason, seasonId? } — after the resume, lift the pause's holds of the whole season
 *     (no flag: a global hold, GS §8.6; rows held since with a flag stay held), a public changelog line.
 */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const b = await readBody(req);
    const season = await seasonNow(db);
    if (b?.action === "pause" || b?.action === "resume") {
      const reason = noteOf(b.reason);
      if (!reason) return adminJson({ error: "bad_body", message: "Нужна причина (она публична)." }, 400);
      return adminJson(await setPointsPaused(db, admin, b.action === "pause", { seasonId: season.pointsId, reason }));
    }
    if (b?.action === "release_paused") {
      const reason = noteOf(b.reason);
      if (!reason) return adminJson({ error: "bad_body", message: "Нужна причина (она публична)." }, 400);
      const seasonId = typeof b.seasonId === "string" && b.seasonId ? b.seasonId : season.pointsId;
      const r = await releasePaused(db, admin, { seasonId, reason });
      if (!r.ok) {
        const message = r.error === "still_paused" ? "Сначала снимите паузу: пока она включена, новые строки снова удерживаются." : "Строк, удержанных паузой, нет.";
        return adminJson({ ...r, message }, 400);
      }
      return adminJson(r);
    }
    if (b?.action !== "hold" && b?.action !== "release" && b?.action !== "void") {
      return adminJson({ error: "bad_body", message: "action: hold | release | void | pause | resume | release_paused" }, 400);
    }
    const flagId = b.flagId === undefined || b.flagId === null || b.flagId === "" ? null : Number(b.flagId);
    const source = typeof b.source === "string" && POINT_SOURCES.includes(b.source as PointSource) ? (b.source as PointSource) : null;
    const selection: MarkSelection = {
      seasonId: typeof b.seasonId === "string" && b.seasonId ? b.seasonId : season.pointsId,
      guildId: typeof b.guildId === "string" && b.guildId ? b.guildId : null,
      userId: typeof b.userId === "string" && b.userId ? b.userId : null,
      week: typeof b.week === "string" && b.week ? b.week : null,
      source,
      pointIds: Array.isArray(b.pointIds) ? b.pointIds.map(Number) : null,
      victimGuildId: typeof b.victimGuildId === "string" && b.victimGuildId ? b.victimGuildId : null,
    };
    const input = {
      selection,
      flagId: flagId !== null && Number.isSafeInteger(flagId) ? flagId : null,
      rule: typeof b.rule === "string" ? b.rule.trim() : "",
      note: noteOf(b.note),
      attested: b.replayRoutes === true ? (["replay_routes"] as const) : [],
    };
    const r = b.action === "hold" ? await holdPoints(db, admin, input) : b.action === "release" ? await releasePoints(db, admin, input) : await voidPoints(db, admin, input);
    if (!r.ok) {
      const missing = r.missing?.length ? ` Не хватает: ${r.missing.map((m) => (m === "involvement" ? "участия её стороны" : "улики с её стороны")).join(", ")}.` : "";
      return adminJson({ ...r, message: MESSAGE[r.error] + missing }, r.error === "unknown_flag" ? 404 : 400);
    }
    return adminJson(r);
  });
}
