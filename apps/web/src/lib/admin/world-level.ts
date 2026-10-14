/**
 * The open level of a hex world server by hand (HW §4.2 «Ручная правка»; WP-7): what /api/admin/world/level
 * and apps/web/scripts/world-level.ts run. One change row of world_tile_open (source 'override' — the
 * public changelog) through overrideOpenLevel, plus an admin_audit row when an admin did it from /admin.
 * Takes effect at each tile's next prewarm (a tile opens or is sealed only on its own wipe); refused in the
 * last OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS of the season.
 *
 * Only Vlad's account writes (HW §4.2 «пишет только аккаунт Влада»): the user ids of WORLD_LEVEL_WRITERS
 * (comma-separated uuids, like INTEGRITY_WRITERS; unset → nobody). Every admin reads. The CLI names its
 * writer (`--as <uuid>`), so every override row carries that account in `by`.
 */
import { sql } from "drizzle-orm";
import { OPEN_LEVEL, openLevelAt, type OpenLevel } from "@extract/shared";
import { adminAudit } from "../../db/schema";
import type { Db } from "../inventory/db";
import { seasonNow } from "../season/config";
import { levelHistory, overrideOpenLevel } from "../world/open-level";
import type { AdminUser } from "./types";

export interface WorldLevelRow {
  serverId: string;
  name: string;
  status: string;
  level: OpenLevel;
  changes: Array<{ at: number; level: number; prev: number | null; source: string; reason: string | null; by: string | null }>;
}

/** GET: every server that is not closed, its level now and its last changes (newest first). */
export async function worldLevels(db: Db, now: number, limit = 20): Promise<WorldLevelRow[]> {
  const servers = await db.execute<{ id: string; name: string; status: string }>(sql`
    select id, name, status from world_servers where status <> 'closed' order by sort, id`);
  const out: WorldLevelRow[] = [];
  for (const s of servers.rows) {
    const h = await db.execute<{ at: Date | string; level: number; prev_level: number | null; source: string; reason: string | null; by: string | null }>(sql`
      select at, level, prev_level, source, reason, by from world_tile_open where world_id = ${s.id} order by at desc, id desc limit ${Math.max(1, Math.min(200, limit))}`);
    out.push({
      serverId: s.id,
      name: s.name,
      status: s.status,
      level: openLevelAt({ levels: await levelHistory(db, s.id) }, now),
      changes: h.rows.map((r) => ({
        at: new Date(r.at).getTime(),
        level: Number(r.level),
        prev: r.prev_level === null ? null : Number(r.prev_level),
        source: r.source,
        reason: r.reason,
        by: r.by,
      })),
    });
  }
  return out;
}

export type SetWorldLevelResult =
  | { ok: true; serverId: string; from: OpenLevel; to: OpenLevel }
  | { ok: false; error: "bad_body" | "bad_level" | "season_end" | "no_server" | "not_writer"; message: string };

type Env = Readonly<Record<string, string | undefined>>;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The accounts that may change the open level by hand (WORLD_LEVEL_WRITERS; anything but a uuid is dropped). */
export function worldLevelWriters(env: Env = process.env): Set<string> {
  return new Set(
    (env.WORLD_LEVEL_WRITERS ?? "")
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter((s) => UUID_RE.test(s)),
  );
}

export function isWorldLevelWriter(userId: string | null | undefined, env: Env = process.env): boolean {
  return !!userId && worldLevelWriters(env).has(userId.toLowerCase());
}

/** Parses `{ serverId, level, reason }` (POST body / CLI args). */
export function parseWorldLevelBody(raw: unknown): { serverId: string; level: OpenLevel; reason: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const serverId = typeof b.serverId === "string" ? b.serverId.trim() : "";
  const level = Number(b.level);
  const reason = typeof b.reason === "string" ? b.reason.trim() : "";
  if (!/^[a-z0-9]{1,16}$/.test(serverId) || !Number.isInteger(level) || reason.length === 0) return null;
  if (level < 0 || level >= OPEN_LEVEL.LEVELS.length) return null;
  return { serverId, level: level as OpenLevel, reason: reason.slice(0, 200) };
}

const MESSAGE: Record<"bad_level" | "season_end" | "no_server" | "not_writer", string> = {
  bad_level: "Уровень — от 0 до 3.",
  season_end: "В последние дни сезона ручные правки уровня запрещены.",
  no_server: "Нет такого открытого сервера.",
  not_writer: "Уровень меняет только аккаунт из WORLD_LEVEL_WRITERS (HW §4.2: аккаунт Влада).",
};

/**
 * Sets the level of `serverId` from `now` (source 'override'; `by` = the writer's user id: the admin's from
 * /admin, the `--as` account from the CLI). Refused (`not_writer`) unless `by` is in WORLD_LEVEL_WRITERS.
 * With an admin: an admin_audit row (world_level_set, old → new, the reason as the note).
 */
export async function setWorldLevel(
  db: Db,
  a: { serverId: string; level: OpenLevel; reason: string; by: string; admin?: AdminUser; now: number; seasonEndsAt?: number | null; env?: Env },
): Promise<SetWorldLevelResult> {
  if (!isWorldLevelWriter(a.by, a.env)) return { ok: false, error: "not_writer", message: MESSAGE.not_writer };
  const r = await overrideOpenLevel(db, {
    worldId: a.serverId,
    level: a.level,
    reason: a.reason,
    by: a.by,
    now: a.now,
    // The seasons table (a cold process has no S1 dates in env — season-v1.test.ts guards the env fallback).
    seasonEndsAt: a.seasonEndsAt === undefined ? (await seasonNow(db, a.now)).endsAt : a.seasonEndsAt,
  });
  if (!r.ok) return { ok: false, error: r.code, message: MESSAGE[r.code] };
  if (a.admin) {
    await db.insert(adminAudit).values({
      adminId: a.admin.id,
      adminNickname: a.admin.nickname,
      action: "world_level_set",
      target: `world_tile_open.${a.serverId}`,
      oldValue: r.from,
      newValue: r.to,
      note: a.reason,
      at: new Date(a.now),
    });
  }
  return { ok: true, serverId: a.serverId, from: r.from, to: r.to };
}
