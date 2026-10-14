/**
 * The guild's home server (GS §5.6, P-9; BASE.HOME_SERVER): event resources count for points only there.
 *   - default: the server of the guild's first session after it was founded (`claimDefaultHome`, called by
 *     raids/enter of a tile room); home_set_at stays null, so the leader's first change is not throttled;
 *   - the leader changes it at most every BASE.HOME_SERVER.CHANGE_EVERY_DAYS days, only to a server at least
 *     SERVER_MIN_AGE_DAYS old with active_fill ≥ MIN_ACTIVE_FILL (the mean of the last day's samples), or to
 *     the only server (the only `open` one: a `starting` or `draining` server does not count); frozen from the
 *     roster lock (T − SEASON_RULES.ROSTER_LOCK_DAYS).
 */
import { sql } from "drizzle-orm";
import { BASE, SEASON_RULES, SERVER } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { seasonNow } from "../season/config";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;
const DAY = 86_400_000;

/** raids/enter of a tile room: the guild's first session picks its home server (no-op once set). */
export async function claimDefaultHome(db: Q, guildId: string, worldId: string): Promise<void> {
  await db.execute(sql`update guilds set home_server_id = ${worldId} where id = ${guildId} and home_server_id is null`);
}

export type HomeServerCode = "not_leader" | "no_server" | "too_soon" | "frozen" | "server_young" | "server_quiet" | "same";
export type HomeServerResult = { ok: true; serverId: string } | { ok: false; code: HomeServerCode; retryAt?: number };

/** Mean active_fill of a server over the last day (world_fill_samples), 0 without samples. */
export async function dayActiveFill(db: Q, worldId: string, now: number): Promise<number> {
  const r = await db.execute<{ a: number | null }>(sql`
    select avg(active)::float8 as a from world_fill_samples where world_id = ${worldId} and at > ${new Date(now - DAY)} and at <= ${new Date(now)}`);
  return Number(r.rows[0]?.a ?? 0) / SERVER.CAPACITY;
}

/** POST /api/guild/home-server {serverId}: the leader's change (GS §5.6). */
export async function setHomeServer(db: Db, userId: string, serverId: string, now: number, seasonEndsAtIn?: number | null): Promise<HomeServerResult> {
  // The seasons table (a cold process has no S1 dates in env — season-v1.test.ts guards the env fallback).
  const seasonEndsAt = seasonEndsAtIn === undefined ? (await seasonNow(db, now)).endsAt : seasonEndsAtIn;
  return db.transaction(async (tx) => {
    const g = await tx.execute<{ guild_id: string; role: string; home_server_id: string | null; home_set_at: Date | string | null }>(sql`
      select m.guild_id, m.role, g.home_server_id, g.home_set_at from guild_members m join guilds g on g.id = m.guild_id
      where m.user_id = ${userId} and g.disbanded_at is null for update of g`);
    const row = g.rows[0];
    if (!row || row.role !== "leader") return { ok: false, code: "not_leader" } as const;
    const servers = await tx.execute<{ id: string; created_at: Date | string; opened_at: Date | string | null; status: string }>(sql`
      select id, created_at, opened_at, status from world_servers where status <> 'closed'`);
    const target = servers.rows.find((s) => s.id === serverId);
    if (!target || target.status === "starting") return { ok: false, code: "no_server" } as const;
    if (row.home_server_id === serverId) return { ok: false, code: "same" } as const;
    if (seasonEndsAt !== null && now >= seasonEndsAt - SEASON_RULES.ROSTER_LOCK_DAYS * DAY) return { ok: false, code: "frozen" } as const;
    const h = BASE.HOME_SERVER;
    if (row.home_set_at) {
      const next = new Date(row.home_set_at).getTime() + h.CHANGE_EVERY_DAYS * DAY;
      if (now < next) return { ok: false, code: "too_soon", retryAt: next } as const;
    }
    // GS §5.6 "or if the server is the only one": the only server players can be on — the only `open` one. A new
    // server still `starting` (its hosts not up) or one `draining` away does not end the exception.
    const live = servers.rows.filter((s) => s.status === "open");
    if (!(live.length === 1 && target.status === "open")) {
      const born = new Date(target.opened_at ?? target.created_at).getTime();
      if (now - born < h.SERVER_MIN_AGE_DAYS * DAY) return { ok: false, code: "server_young" } as const;
      if ((await dayActiveFill(tx, serverId, now)) < h.MIN_ACTIVE_FILL) return { ok: false, code: "server_quiet" } as const;
    }
    await tx.execute(sql`update guilds set home_server_id = ${serverId}, home_set_at = ${new Date(now)} where id = ${row.guild_id}`);
    return { ok: true, serverId } as const;
  });
}
