import { sql } from "drizzle-orm";
import { CHAT, SANCTION_SCOPE, type SanctionKind } from "@extract/shared";
import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { noteOf, readBody, writerOnly } from "@/lib/integrity/admin-route";
import { listSanctions, revokeSanction } from "@/lib/integrity/sanctions";
import { chatAppeals, decideChatAppeal } from "@/lib/chat/appeals";
import {
  adminChatSanction,
  adminLines,
  channelList,
  chatStats,
  decideReports,
  flaggedNames,
  reportQueue,
  resetName,
  searchLines,
  setChannel,
} from "@/lib/chat/moderation";
import { ADMIN_CHAT_KINDS } from "@/lib/chat/sanctions";
import { notifyCtl } from "@/lib/chat/send";
import { parseChatChannel } from "@extract/shared";

export const dynamic = "force-dynamic";

const ids = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((x) => Number.isSafeInteger(x) && x > 0) : []);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID_RE.test(v);
/** Sanctions this page revokes: the chat's own (season sanctions and bans are revoked in /admin/integrity, with their flag). */
const CHAT_REVOCABLE: ReadonlySet<SanctionKind> = new Set<SanctionKind>([...ADMIN_CHAT_KINDS, "strike"]);

/**
 * GET /api/admin/moderation?tab=reports|appeals|sanctions|search|channels|names|stats[&q=] (HW §11.5). Admins
 * read; opening Search (a player's last 200 lines) is an admin_audit row every time.
 */
export async function GET(req: Request) {
  return adminRoute(async (admin) => {
    const url = new URL(req.url);
    switch (url.searchParams.get("tab")) {
      case "appeals":
        return adminJson({ appeals: await chatAppeals(db, { status: url.searchParams.get("status") === "all" ? "all" : "open" }) });
      case "sanctions": {
        const all = await listSanctions(db, { filter: "live", limit: 500 });
        return adminJson({ sanctions: all.filter((s) => SANCTION_SCOPE[s.kind] === "chat" || s.kind === "strike" || s.kind === "name_reset") });
      }
      case "search":
        return adminJson({ result: await searchLines(db, admin, url.searchParams.get("q") ?? "") });
      case "channels":
        return adminJson({ channels: await channelList(db) });
      case "names":
        return adminJson({ names: await flaggedNames(db) });
      case "stats":
        return adminJson({ stats: await chatStats(db) });
      default:
        return adminJson({ groups: await reportQueue(db, { status: "open" }) });
    }
  });
}

/**
 * POST /api/admin/moderation — INTEGRITY_WRITERS only (GS §8.6), each an admin_audit row:
 *   { action: "reports", ids, decision: "confirmed" | "rejected", deleteLines?, note? }
 *   { action: "lines", ids, op: "hide" | "unhide" | "delete", note? }
 *   { action: "channel", channel, slowMs?, locked? }
 *   { action: "sanction", userId, kind, reason, minutes?, global? }   (minutes absent — until revoked)
 *   { action: "revoke", id, note? }   (the chat's own kinds only: ADMIN_CHAT_KINDS and strikes)
 *   { action: "appeal", appealId, status: "upheld" | "granted", note? }   (chat sanctions only; the player gets a system line)
 *   { action: "name_reset", userId }
 */
export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const b = await readBody(req);
    switch (b?.action) {
      case "reports": {
        if (b.decision !== "confirmed" && b.decision !== "rejected") return adminJson({ error: "bad_body" }, 400);
        const r = await decideReports(db, admin, ids(b.ids), b.decision, { deleteLines: b.deleteLines === true, note: noteOf(b.note) });
        return adminJson(r, r.ok ? 200 : 404);
      }
      case "lines": {
        if (b.op !== "hide" && b.op !== "unhide" && b.op !== "delete") return adminJson({ error: "bad_body" }, 400);
        return adminJson({ ok: true, changed: await adminLines(db, admin, ids(b.ids), b.op, noteOf(b.note)) });
      }
      case "channel": {
        const channel = typeof b.channel === "string" ? b.channel : "";
        const p = parseChatChannel(channel);
        if (!p || p.kind === "feed") return adminJson({ error: "bad_channel" }, 400);
        const slowMs = b.slowMs === undefined || b.slowMs === null || b.slowMs === "" ? undefined : Number(b.slowMs);
        if (slowMs !== undefined && !(slowMs >= 0 && slowMs <= CHAT.SLOW.MANUAL_MAX_MS)) return adminJson({ error: "bad_slow" }, 400);
        return adminJson({ ok: true, settings: await setChannel(db, admin, channel, { slowMs, locked: typeof b.locked === "boolean" ? b.locked : undefined }) });
      }
      case "sanction": {
        const kind = b.kind as SanctionKind;
        if (!isUuid(b.userId) || !ADMIN_CHAT_KINDS.includes(kind) || typeof b.reason !== "string" || !b.reason.trim()) {
          return adminJson({ error: "bad_body", message: "Нужны userId, kind (чатовый), reason." }, 400);
        }
        const minutes = b.minutes === undefined || b.minutes === null || b.minutes === "" ? null : Number(b.minutes);
        if (minutes !== null && !(minutes > 0)) return adminJson({ error: "bad_until" }, 400);
        const id = await adminChatSanction(db, admin, {
          userId: b.userId,
          kind,
          reason: b.reason.trim().slice(0, 500),
          until: minutes === null ? null : new Date(Date.now() + minutes * 60_000),
          chatScope: b.global === true ? "g" : null,
        });
        return id === null ? adminJson({ error: "unknown_user" }, 404) : adminJson({ ok: true, id });
      }
      case "revoke": {
        const id = Number(b.id);
        if (!Number.isSafeInteger(id) || id <= 0) return adminJson({ error: "bad_body" }, 400);
        const k = await db.execute<{ kind: SanctionKind }>(sql`select kind from user_sanctions where id = ${id}`);
        if (!k.rows[0]) return adminJson({ ok: false, error: "not_found" }, 404);
        if (!CHAT_REVOCABLE.has(k.rows[0].kind)) {
          return adminJson({ ok: false, error: "not_chat", message: "Не санкция чата: снимается в /admin/integrity." }, 409);
        }
        const r = await revokeSanction(db, admin, id, noteOf(b.note));
        if (r.ok) await notifyCtl(db, { ctx: r.sanction.userId.toLowerCase() });
        return adminJson(r, r.ok ? 200 : r.error === "not_found" ? 404 : 409);
      }
      case "appeal": {
        const id = Number(b.appealId);
        if (!Number.isSafeInteger(id) || (b.status !== "upheld" && b.status !== "granted")) return adminJson({ error: "bad_body" }, 400);
        const r = await decideChatAppeal(db, admin, id, b.status, noteOf(b.note));
        return adminJson(r, r.ok ? 200 : r.error === "not_found" ? 404 : 409);
      }
      case "name_reset": {
        if (!isUuid(b.userId)) return adminJson({ error: "bad_body" }, 400);
        const r = await resetName(db, admin, b.userId);
        return adminJson(r, r.ok ? 200 : 404);
      }
      default:
        return adminJson({ error: "bad_body", message: "action: reports | lines | channel | sanction | revoke | appeal | name_reset" }, 400);
    }
  });
}
