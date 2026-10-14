/**
 * A copy of a hex tile map that a test can break without touching the original (generateMap memoizes
 * maps, and the collision index, walk grid and lock layer are cached per map object — a copy rebuilds
 * them). Arrays and the nested tile data are copied; terrain is shared until a test replaces it.
 * Test-only (src/testing/** is out of the build).
 */
import type { MapData } from "../map/types.js";

export function copyTileMap(m: MapData): MapData {
  return {
    ...m,
    rects: [...m.rects],
    circles: [...m.circles],
    containers: m.containers.map((c) => ({ ...c })),
    lootSpots: m.lootSpots.map((l) => ({ ...l })),
    spawns: m.spawns.map((s) => ({ ...s })),
    extracts: m.extracts.map((e) => ({ ...e })),
    zones: m.zones.map((z) => ({ ...z })),
    roads: m.roads.map((r) => ({ ...r, pts: [...r.pts] })),
    river: [...m.river],
    buildings: [...m.buildings],
    bosses: m.bosses.map((b) => ({ ...b, guards: [...b.guards] })),
    npcPosts: (m.npcPosts ?? []).map((p) => ({ ...p, patrol: [...p.patrol] })),
    gates: m.gates!.map((g) => ({ ...g, arrivals: [...g.arrivals], covers: [...g.covers] })),
    ...(m.site
      ? {
          site: {
            ...m.site,
            sets: m.site.sets.map((s) => ({ ...s, anchors: [...s.anchors], rects: [...s.rects], circles: [...s.circles] })),
            convoyPath: [...m.site.convoyPath],
          },
        }
      : {}),
  };
}
