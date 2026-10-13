import { sql, type SQL } from "drizzle-orm";
import { worldCycleAt } from "@extract/shared";
import type { Db } from "../inventory/db";
import { worldNow } from "../world/clock";
import {
  NPC_KILL_BUCKETS,
  ON_MAP_BUCKETS,
  SHARD_FILL_BUCKETS,
  bucketize,
  extractRateByLevel,
  heatGrid,
  killerGroup,
  type KillerGroup,
  type LevelRateRow,
} from "./buckets";
import { countedActorUnless } from "./exclude";
import { fillDays, type AdminPeriod } from "./period";

/**
 * /admin/gameplay over a 7 / 30 / 90-day UTC window (lib/admin/period.ts). Our own traffic is left out
 * unless ?internal=1 (lib/admin/exclude.ts). Carried guest extractions (raid_exits.carried_from, a
 * second settlement of a guest's exit for the account it registered) are skipped everywhere, so no raid
 * counts twice. Index use:
 * - exits by day, level, NPC kills, killers: raid_exits_at_cover_idx range on `at` (the report jsonb and
 *   carried_from come from the heap, bounded by the window);
 * - first raids: the same range plus, per exit, raid_exits_user_idx (user_id, at) for "an earlier exit";
 * - load heatmap: raid_entries_cycle_user_idx (cycle_id range of the window) + created_at;
 * - bosses and shard occupancy: raids_world_cycle_idx (kind, cycle_id range) and raid_entries_match_idx.
 */

export interface GameplayKiller {
  name: string;
  group: KillerGroup;
  n: number;
}

export interface AdminGameplay {
  generatedAt: number;
  days: number;
  internal: boolean;
  dayKeys: string[];
  outcomes: { extract: number[]; dead: number[]; mia: number[] };
  totals: { exits: number; extract: number; dead: number; mia: number; actors: number; avgOnMapMs: number | null };
  firstRaids: {
    total: number;
    guests: number;
    extract: number;
    dead: number;
    mia: number;
    /** on_map_ms of first raids that ended in death. */
    deathTime: Array<{ label: string; value: number }>;
    /** on_map_ms of every first raid. */
    allTime: Array<{ label: string; value: number }>;
    killers: Array<{ label: string; value: number }>;
  };
  /** Deaths in the window by killer group (PlayerExitReport.killedByRole). */
  killerGroups: Array<{ group: KillerGroup; n: number }>;
  /** Top killers by name (NPC display names and players' nicknames). */
  topKillers: GameplayKiller[];
  /** Deaths whose report carries no killer (older game servers). */
  deathsNoKiller: number;
  byLevel: LevelRateRow[];
  bosses: {
    killsByDay: number[];
    byKind: Array<{ kind: string; spawned: number; killed: number; byRaider: number }>;
  };
  npc: { perRaidByDay: Array<number>; dist: Array<{ label: string; value: number }>; avg: number | null };
  /** [weekday 0 = Monday][UTC hour] world entries. */
  heat: number[][];
  occupancy: {
    cycles: number;
    shardCycles: number;
    maxShards: number;
    avgShardsPerCycle: number | null;
    avgPlayersPerShard: number | null;
    emptyShardCycles: number;
    fill: Array<{ label: string; value: number }>;
    /** Per day: the most shards one cycle ran. */
    maxShardsByDay: number[];
  };
}

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

export async function adminGameplay(db: Db, p: AdminPeriod, worldNowMs: number = worldNow()): Promise<AdminGameplay> {
  const since = new Date(p.sinceMs);
  const now = new Date(p.nowMs);
  const ex = (col: SQL) => countedActorUnless(p.internal, col);
  // World cycles of the window (one cycle of slack each side; the world clock may carry a dev offset).
  const c0 = worldCycleAt(worldNowMs - (p.nowMs - p.sinceMs)).cycle - 1;
  const c1 = worldCycleAt(worldNowMs).cycle + 1;

  const [outcomes, actors, first, killers, levels, bossDays, bosses, npcDays, npcDist, heat, occ] = await Promise.all([
    db.execute<{ day: string; exit: string; n: number; on_map: number }>(sql`
      select to_char(rx.at at time zone 'UTC', 'YYYY-MM-DD') as day, rx.exit, count(*)::int as n,
        coalesce(sum(rx.on_map_ms), 0)::float8 as on_map
      from raid_exits rx
      where rx.at >= ${since} and rx.at <= ${now} and rx.carried_from is null and ${ex(sql`rx.user_id`)}
      group by 1, 2`),
    db.execute<{ n: number }>(sql`
      select count(distinct rx.user_id)::int as n from raid_exits rx
      where rx.at >= ${since} and rx.at <= ${now} and rx.carried_from is null and ${ex(sql`rx.user_id`)}`),
    // An actor's first raid: no earlier settled exit of the same id, and for an account registered from
    // a guest (users.guest_origin) no exit of that guest either (the person's first raid was the guest's).
    db.execute<{ exit: string; on_map_ms: number; guest: boolean; role: string | null; killer: string | null }>(sql`
      select rx.exit, rx.on_map_ms, rx.guest, rx.report->>'killedByRole' as role, rx.report->>'killedBy' as killer
      from raid_exits rx
      where rx.at >= ${since} and rx.at <= ${now} and rx.carried_from is null and ${ex(sql`rx.user_id`)}
        and not exists (
          select 1 from raid_exits q
          where q.user_id = rx.user_id and q.carried_from is null
            and (q.at < rx.at or (q.at = rx.at and q.entry_id < rx.entry_id)))
        and not exists (
          select 1 from users u join raid_exits g on g.user_id = u.guest_origin
          where u.id = rx.user_id and g.at <= rx.at)`),
    db.execute<{ role: string | null; killer: string | null; n: number }>(sql`
      select rx.report->>'killedByRole' as role, rx.report->>'killedBy' as killer, count(*)::int as n
      from raid_exits rx
      where rx.at >= ${since} and rx.at <= ${now} and rx.exit = 'dead' and rx.carried_from is null and ${ex(sql`rx.user_id`)}
      group by 1, 2`),
    db.execute<{ level: number; exit: string; n: number }>(sql`
      select coalesce((rx.report->>'level')::int, 0) as level, rx.exit, count(*)::int as n
      from raid_exits rx
      where rx.at >= ${since} and rx.at <= ${now} and rx.carried_from is null and ${ex(sql`rx.user_id`)}
      group by 1, 2`),
    db.execute<{ day: string; v: number }>(sql`
      select to_char(rx.at at time zone 'UTC', 'YYYY-MM-DD') as day, sum(rx.boss_kills)::int as v
      from raid_exits rx
      where rx.at >= ${since} and rx.at <= ${now} and rx.boss_kills > 0 and rx.carried_from is null and ${ex(sql`rx.user_id`)}
      group by 1`),
    db.execute<{ kind: string; spawned: number; killed: number; by_raider: number }>(sql`
      select r.boss_kind as kind, count(*)::int as spawned,
        count(*) filter (where r.boss_killed_at is not null)::int as killed,
        count(*) filter (where r.boss_killed_at is not null and coalesce(r.boss_killed_by, '') <> '')::int as by_raider
      from raids r
      where r.kind = 'world' and r.cycle_id between ${c0} and ${c1} and r.boss_kind is not null
        and r.started_at >= ${since} and r.started_at <= ${now}
      group by 1 order by 1`),
    db.execute<{ day: string; kills: number; exits: number }>(sql`
      select to_char(rx.at at time zone 'UTC', 'YYYY-MM-DD') as day, sum(rx.npc_kills)::int as kills, count(*)::int as exits
      from raid_exits rx
      where rx.at >= ${since} and rx.at <= ${now} and rx.carried_from is null and ${ex(sql`rx.user_id`)}
      group by 1`),
    db.execute<{ v: number; n: number }>(sql`
      select rx.npc_kills as v, count(*)::int as n
      from raid_exits rx
      where rx.at >= ${since} and rx.at <= ${now} and rx.carried_from is null and ${ex(sql`rx.user_id`)}
      group by 1`),
    db.execute<{ dow: number; hour: number; n: number }>(sql`
      select extract(isodow from e.created_at at time zone 'UTC')::int as dow,
        extract(hour from e.created_at at time zone 'UTC')::int as hour, count(*)::int as n
      from raid_entries e
      where e.cycle_id between ${c0} and ${c1} and e.created_at >= ${since} and e.created_at <= ${now} and ${ex(sql`e.user_id`)}
      group by 1, 2`),
    db.execute<{ cycle_id: number; day: string; shard: number; players: number }>(sql`
      select r.cycle_id, to_char(r.started_at at time zone 'UTC', 'YYYY-MM-DD') as day, r.shard::int as shard,
        count(distinct e.user_id)::int as players
      from raids r
      left join raid_entries e on e.match_id = r.match_id and e.status <> 'voided' and ${ex(sql`e.user_id`)}
      where r.kind = 'world' and r.cycle_id between ${c0} and ${c1} and r.started_at >= ${since} and r.started_at <= ${now}
      group by r.cycle_id, 2, r.shard`),
  ]);

  // ---- outcomes
  const by = (kind: string) => fillDays(p.dayKeys, outcomes.rows.filter((r) => r.exit === kind).map((r) => ({ day: r.day, v: num(r.n) })));
  const extract = by("extract");
  const dead = by("dead");
  // MIA and the legacy 'timeout' both mean "still on the map at the wipe".
  const mia = fillDays(p.dayKeys, outcomes.rows.filter((r) => r.exit !== "extract" && r.exit !== "dead").map((r) => ({ day: r.day, v: num(r.n) })));
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const exits = sum(extract) + sum(dead) + sum(mia);
  const onMap = outcomes.rows.reduce((s, r) => s + num(r.on_map), 0);

  // ---- first raids
  const fr = first.rows;
  const frDeaths = fr.filter((r) => r.exit === "dead");
  const frKillers = new Map<KillerGroup, number>();
  for (const r of frDeaths) {
    const g = killerGroup(r.role, r.killer);
    frKillers.set(g, (frKillers.get(g) ?? 0) + 1);
  }

  // ---- killers
  const groups = new Map<KillerGroup, number>();
  const names = new Map<string, GameplayKiller>();
  let deathsNoKiller = 0;
  for (const r of killers.rows) {
    const g = killerGroup(r.role, r.killer);
    const n = num(r.n);
    groups.set(g, (groups.get(g) ?? 0) + n);
    if (g === "unknown") {
      deathsNoKiller += n;
      continue;
    }
    const name = r.killer?.trim() || "—";
    const key = `${g}:${name}`;
    const x = names.get(key) ?? { name, group: g, n: 0 };
    x.n += n;
    names.set(key, x);
  }

  // ---- NPC kills
  const npcByDay = new Map(npcDays.rows.map((r) => [r.day, r]));
  const npcKills = npcDays.rows.reduce((s, r) => s + num(r.kills), 0);
  const npcExits = npcDays.rows.reduce((s, r) => s + num(r.exits), 0);

  // ---- occupancy
  const cycles = new Map<number, { day: string; shards: number }>();
  let players = 0;
  for (const r of occ.rows) {
    const c = cycles.get(num(r.cycle_id)) ?? { day: r.day, shards: 0 };
    c.shards += 1;
    cycles.set(num(r.cycle_id), c);
    players += num(r.players);
  }
  const maxByDay = new Map<string, number>();
  for (const c of cycles.values()) maxByDay.set(c.day, Math.max(maxByDay.get(c.day) ?? 0, c.shards));
  const shardCycles = occ.rows.length;

  return {
    generatedAt: p.nowMs,
    days: p.days,
    internal: p.internal,
    dayKeys: p.dayKeys,
    outcomes: { extract, dead, mia },
    totals: {
      exits,
      extract: sum(extract),
      dead: sum(dead),
      mia: sum(mia),
      actors: num(actors.rows[0]?.n),
      avgOnMapMs: exits ? onMap / exits : null,
    },
    firstRaids: {
      total: fr.length,
      guests: fr.filter((r) => r.guest).length,
      extract: fr.filter((r) => r.exit === "extract").length,
      dead: frDeaths.length,
      mia: fr.filter((r) => r.exit !== "extract" && r.exit !== "dead").length,
      deathTime: bucketize(ON_MAP_BUCKETS, frDeaths.map((r) => ({ v: num(r.on_map_ms), n: 1 }))),
      allTime: bucketize(ON_MAP_BUCKETS, fr.map((r) => ({ v: num(r.on_map_ms), n: 1 }))),
      killers: [...frKillers.entries()].sort((a, b) => b[1] - a[1]).map(([g, n]) => ({ label: g, value: n })),
    },
    killerGroups: [...groups.entries()].sort((a, b) => b[1] - a[1]).map(([group, n]) => ({ group, n })),
    topKillers: [...names.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).slice(0, 15),
    deathsNoKiller,
    byLevel: extractRateByLevel(levels.rows.map((r) => ({ level: num(r.level), exit: r.exit, n: num(r.n) }))),
    bosses: {
      killsByDay: fillDays(p.dayKeys, bossDays.rows.map((r) => ({ day: r.day, v: num(r.v) }))),
      byKind: bosses.rows.map((r) => ({ kind: r.kind, spawned: num(r.spawned), killed: num(r.killed), byRaider: num(r.by_raider) })),
    },
    npc: {
      perRaidByDay: p.dayKeys.map((d) => {
        const r = npcByDay.get(d);
        return r && num(r.exits) ? Math.round((num(r.kills) / num(r.exits)) * 100) / 100 : 0;
      }),
      dist: bucketize(NPC_KILL_BUCKETS, npcDist.rows.map((r) => ({ v: num(r.v), n: num(r.n) }))),
      avg: npcExits ? npcKills / npcExits : null,
    },
    heat: heatGrid(heat.rows),
    occupancy: {
      cycles: cycles.size,
      shardCycles,
      maxShards: Math.max(0, ...[...cycles.values()].map((c) => c.shards)),
      avgShardsPerCycle: cycles.size ? shardCycles / cycles.size : null,
      avgPlayersPerShard: shardCycles ? players / shardCycles : null,
      emptyShardCycles: occ.rows.filter((r) => num(r.players) === 0).length,
      fill: bucketize(SHARD_FILL_BUCKETS, occ.rows.map((r) => ({ v: num(r.players), n: 1 }))),
      maxShardsByDay: p.dayKeys.map((d) => maxByDay.get(d) ?? 0),
    },
  };
}
