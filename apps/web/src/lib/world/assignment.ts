/**
 * GET /api/world/assignment (HW §5.4; the whole contract is WP-7's, plan §0.3): what a host polls every
 * SERVER.ASSIGNMENT_POLL_MS — its tiles and their cycles (open or not, how many rooms the cycle already
 * had, the yard set), the live state of the neighbours behind its gates, hops into its rooms (WP-8),
 * event plans (WP-10) and new world feed lines (WP-14 feedSince).
 *
 * Who runs a cycle: the running cycle — world_tiles.host_id; the next one — next_host_id when a move is
 * scheduled (bluegreen.sh move), else host_id. raids/open of the next host flips host_id to it (openTileRoom).
 * A cycle is `open` when its owner is this host, the tile is open by the server's level at the cycle's
 * prewarm (tileOpenState: a change waits for the tile's wipe), and the maintenance window is not
 * `closing` at that prewarm (HW §15, plan §5 p. 115: in `closing` no tile opens after its wipe; in
 * `deploying` they open again).
 *
 * A host whose world meta digest differs from W's gets `layout_mismatch` (409, an alert in the log) and
 * opens nothing: its maps would not be the maps the web and the clients know.
 */
import { sql } from "drizzle-orm";
import {
  PROTOCOL_V,
  gateNeighbours,
  hexLayout,
  openLevelAt,
  tileCycleNow,
  tileCycleOf,
  tileOpenState,
  tileSeatCap,
  worldMetaFile,
  type AssignedTile,
  type NeighbourState,
  type WorldAssignment,
} from "@extract/shared";
import type { Db } from "../inventory/db";
import { cyclePlan, plansForHost } from "./event-planner";
import { feedLinesSince } from "./feed-lines";
import { maintenancePhaseAt, readMaintenance } from "./flags";
import { levelSource } from "./open-level";
import { ensureWorld, heartbeatFresh, heldSeats, tileLiveStates, type TileLive } from "./world-state";
import { hopsInto } from "../inventory/hop";
import { guildLeftEntries } from "./resource-events";

export interface AssignmentQuery {
  host: string;
  world: string;
  /** The host's world meta digest (worldMetaFile(layout).worldDigest). */
  digest?: string;
  feedAfter?: number | null;
}

export type AssignmentResult =
  | { ok: true; body: WorldAssignment }
  | { ok: false; status: number; error: "layout_mismatch" | "unknown_layout" | "server_closed" };

export async function hostAssignment(db: Db, q: AssignmentQuery, now: number): Promise<AssignmentResult> {
  const server = await ensureWorld(db, q.world, q.host, now);
  if (server.status === "closed") return { ok: false, status: 409, error: "server_closed" };
  const meta = worldMetaFile(server.layoutId);
  if (!meta) return { ok: false, status: 409, error: "unknown_layout" };
  if (q.digest !== undefined && q.digest !== meta.worldDigest) {
    console.error(`[world/assignment] layout_mismatch: host ${q.host} digest ${q.digest}, web ${meta.worldDigest} (${server.layoutId}) — the host opens nothing`);
    return { ok: false, status: 409, error: "layout_mismatch" };
  }
  const layout = hexLayout(server.layoutId);
  const src = await levelSource(db, server.id);
  const maint = await readMaintenance(db);
  const live = await tileLiveStates(db, server.id, server.layoutId, now);
  const mine = [...live.values()].filter((t) => t.hostId === q.host || t.nextHostId === q.host);

  const keys = mine.map((t) => t.key);
  const rows = new Map<string, number>();
  if (keys.length) {
    const r = await db.execute<{ tile_key: string; tile_cycle: number; n: number }>(sql`
      select tile_key, tile_cycle, count(*)::int as n from raids
      where kind = 'tile' and world_id = ${server.id}
        and tile_key in (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})
        and tile_cycle >= ${Math.min(...mine.map((t) => tileCycleNow(t.phase, now).cycle))}
      group by tile_key, tile_cycle`);
    for (const x of r.rows) rows.set(`${x.tile_key}#${x.tile_cycle}`, Number(x.n));
  }

  const tiles: AssignedTile[] = [];
  for (const t of mine) {
    const lt = layout.byKey.get(t.key)!;
    const cur = tileCycleNow(t.phase, now);
    const cycles: AssignedTile["cycles"] = [];
    // open: the level at the running cycle's prewarm; nextOpen: the level at min(now, next prewarm).
    const state = tileOpenState(src, t.key, now, layout);
    for (const c of [cur, tileCycleOf(t.phase, cur.cycle + 1)]) {
      const owner = c.cycle === cur.cycle ? t.hostId : (t.nextHostId ?? t.hostId);
      const levelOpen = c.cycle === cur.cycle ? !!state?.open : !!state?.nextOpen;
      const closing = maintenancePhaseAt(maint, c.prewarmAt) === "closing";
      const plan = await cyclePlan(db, server.id, t.key, c.cycle);
      cycles.push({
        cycle: c.cycle,
        open: owner === q.host && levelOpen && !closing,
        rows: rows.get(`${t.key}#${c.cycle}`) ?? 0,
        siteKind: plan.siteKind,
      });
    }
    tiles.push({ key: t.key, mapId: lt.mapId, tier: lt.tier, cycles });
  }

  const nkeys = new Set<string>();
  for (const t of mine) for (const n of gateNeighbours(layout, t.key)) nkeys.add(n);
  const neighbours: NeighbourState[] = [];
  for (const k of [...nkeys].sort()) {
    const t = live.get(k)!;
    const lt = layout.byKey.get(k)!;
    const cur = tileCycleNow(lt.phase, now);
    const state = tileOpenState(src, k, now, layout)!;
    neighbours.push({
      key: k,
      alive: heartbeatFresh(t.room, now),
      sealed: !state.open,
      cycle: cur.cycle,
      wipeAt: cur.wipeAt,
      held: heldSeats(t),
      cap: tileSeatCap(lt.tier),
      ...heldSides(t),
      protocolV: t.room?.protocolV ?? 0,
      matchId: t.room?.matchId ?? null,
      hostPath: t.room?.hostPath ?? null,
    });
  }

  return {
    ok: true,
    body: {
      worldId: server.id,
      layoutId: server.layoutId,
      worldDigest: meta.worldDigest,
      protocolV: PROTOCOL_V,
      serverTime: now,
      level: openLevelAt(src, now),
      maintenance: maintenancePhaseAt(maint, now),
      tiles,
      neighbours,
      // WP-8 (HW §7.6 step 9): open hops into this host's rooms — a reserve wakes B, a committed hop older than
      // HOP.ARRIVE_GRACE_MS B claims itself (a body without a client).
      hops: await hopsInto(db, server.id, keys),
      plans: await plansForHost(db, server.id, q.host, now),
      feed: await feedLinesSince(db, server.id, q.feedAfter, now),
      // WP-10 (HW §9.4): sessions whose player left the session's guild — solo sides from now on.
      guildLeft: await guildLeftEntries(db, server.id),
    },
  };
}

/** A neighbour lists at most this many sides (the biggest first). */
const NEIGHBOUR_SIDES_MAX = 32;

/**
 * NeighbourState.sides (HW §7.4, §7.6 step 1): seats held per guild or party side on a neighbour — heartbeat by_side plus
 * live claims, the solo `u:` keys left out (a solo side never meets a side quota) — so room A refuses a channel locally
 * (`guild_limit`) before its reserve; W's tileSeats decides.
 */
function heldSides(t: TileLive): { sides?: Record<string, number> } {
  const sum = new Map<string, number>();
  for (const src of [t.room?.hb?.bySide ?? {}, t.claims.bySide]) {
    for (const [k, v] of Object.entries(src)) {
      if (k.startsWith("u:")) continue;
      const n = Math.max(0, Math.floor(Number(v) || 0));
      if (n > 0) sum.set(k, (sum.get(k) ?? 0) + n);
    }
  }
  if (sum.size === 0) return {};
  const top = [...sum.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, NEIGHBOUR_SIDES_MAX);
  return { sides: Object.fromEntries(top) };
}
