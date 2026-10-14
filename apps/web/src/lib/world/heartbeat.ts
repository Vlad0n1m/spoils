/**
 * POST /api/world/heartbeat (HW §5.4): every SERVER.HEARTBEAT_MS a host upserts one row per room into
 * the unlogged room_heartbeats. The raids table is never touched (no lock fights with reserve / enter).
 * A server whose rooms heartbeat for the first time leaves `starting` (the picker shows it open) and the
 * world feed says `Server EU-2 is open` on every server (server_opened, lib/world/feed-post.ts).
 * Only rooms of running tile rows of that host are accepted: a stray report of a voided room or of
 * another host's room changes nothing.
 */
import { sql } from "drizzle-orm";
import { worldServerName, type HostHeartbeat } from "@extract/shared";
import type { Db } from "../inventory/db";
import { postFeedSafe } from "./feed-post";

export interface HeartbeatResult {
  accepted: number;
  ignored: number;
}

const clampInt = (v: number, max: number) => Math.max(0, Math.min(max, Math.floor(Number.isFinite(v) ? v : 0)));

export async function recordHeartbeat(db: Db, hb: HostHeartbeat, now: number): Promise<HeartbeatResult> {
  if (hb.rooms.length === 0) return { accepted: 0, ignored: 0 };
  const ids = hb.rooms.map((r) => r.matchId);
  const own = await db.execute<{ match_id: string }>(sql`
    select match_id from raids
    where kind = 'tile' and status = 'running' and server_id = ${hb.serverId} and world_id = ${hb.worldId}
      and match_id in (${sql.join(ids.map((m) => sql`${m}::uuid`), sql`, `)})`);
  const mine = new Set(own.rows.map((r) => r.match_id));
  let accepted = 0;
  for (const r of hb.rooms) {
    if (!mine.has(r.matchId)) continue;
    const bySide: Record<string, number> = {};
    for (const [k, v] of Object.entries(r.bySide ?? {}).slice(0, 64)) bySide[k.slice(0, 64)] = clampInt(v, 999);
    await db.execute(sql`
      insert into room_heartbeats (match_id, server_id, instance_id, world_id, tile_key, tile_cycle, at, seat_holders, humans,
        bodies, runtimes_left, step_p99, by_side, active, asleep, evac_left)
      values (${r.matchId}, ${hb.serverId}, ${hb.instanceId}, ${hb.worldId}, ${r.tileKey}, ${r.tileCycle}, ${new Date(now)},
        ${clampInt(r.seatHolders, 999)}, ${clampInt(r.humans, 999)}, ${clampInt(r.bodies, 999)}, ${clampInt(r.runtimesLeft, 9999)},
        ${Number.isFinite(r.stepP99) ? Math.max(0, r.stepP99) : 0}, ${JSON.stringify(bySide)}::jsonb, ${clampInt(r.active, 999)},
        ${r.asleep === true}, ${clampInt(r.evacLeft, 99)})
      on conflict (match_id) do update set
        server_id = excluded.server_id, instance_id = excluded.instance_id, at = excluded.at,
        seat_holders = excluded.seat_holders, humans = excluded.humans, bodies = excluded.bodies,
        runtimes_left = excluded.runtimes_left, step_p99 = excluded.step_p99, by_side = excluded.by_side,
        active = excluded.active, asleep = excluded.asleep, evac_left = excluded.evac_left`);
    accepted++;
  }
  if (accepted > 0) {
    const opened = await db.execute<{ id: string }>(sql`
      update world_servers set status = 'open', opened_at = ${new Date(now)} where id = ${hb.worldId} and status = 'starting'
      returning id`);
    if (opened.rows[0]) {
      // HW §11.1: `Server EU-2 is open` in the feed (and Global) of every server, once — the picker offers it from now.
      const all = await db.execute<{ id: string }>(sql`select id from world_servers where status <> 'closed' order by sort, id`);
      await postFeedSafe(db, { kind: "server_opened", world: hb.worldId, fields: { server: worldServerName(hb.worldId) }, worlds: all.rows.map((r) => r.id) }, now);
    }
  }
  return { accepted, ignored: hb.rooms.length - accepted };
}

/** Heartbeat rows of rooms long gone (W's world minute): kept a day for the stale void and debugging. */
export async function pruneHeartbeats(db: Pick<Db, "execute">, now: number): Promise<number> {
  const r = await db.execute(sql`delete from room_heartbeats where at < ${new Date(now - 86_400_000)}`);
  return r.rowCount ?? 0;
}
