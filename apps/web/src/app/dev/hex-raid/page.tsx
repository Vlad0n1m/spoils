"use client";

/**
 * /dev/hex-raid — bench for the in-raid hex UI (dev builds only), until WP-7 / WP-8 give a real hex room
 * (docs/HEX_WORLD_PLAN.md WP-9: the raid screens are verified by forcing the state, Vlad's rule). Runs the
 * real pieces on a real tile map with a forced room state instead of a server:
 *   - Pixi: the tile ground and its rim (WorldView, ground-chunks → hex-rim), the gates system (half-circles,
 *     labels, personal lines, the First crossing halo, the channel ring) and the wipe arrow (wipe-escape);
 *   - DOM: the HUD (wipe pill, banners, edge pulse, last-seconds count, arrival-shield chip, `Evac 2/4`,
 *     the F hint), the First crossing panel, the M overlay's Tile | World tabs and the `Crossing…` card.
 * Scenes (`?scene=`): gate-open, gate-warn, gate-closed, wipe, final, crossing, world, t2. The page URL's
 * `?world=mock` feeds the World tab. Nothing here talks to a game server.
 */

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Application, Container, Graphics } from "pixi.js";
import { GATE, GATE_STATE, TILE, hexLayout, paidEvacLeftLabel, tierName, type MapData } from "@extract/shared";
import { Hud } from "@/components/hud";
import { RaidWorldMap } from "@/components/raid-world-map";
import { FirstCrossingPanel } from "@/components/first-crossing-panel";
import { CrossingCard } from "@/components/crossing-card";
import { useTouchMode } from "@/components/use-touch-mode";
import { createHudStore, hexWipeView } from "@/game/hud";
import { firstCrossingView } from "@/game/first-crossing";
import { HINT_KEY, createGatesSystem, gateInteractHint, gateViews } from "@/game/gates-system";
import { createWipeEscapeSystem } from "@/game/wipe-escape";
import { loadTextures } from "@/game/assets";
import { buildTileMap } from "@/game/map-worker";
import { WorldView } from "@/game/world";
import type { GameContext, GameLayers, GameSystem } from "@/game/systems";
import type { HudSelf, HudSnapshot } from "@/game/types";

export default function HexRaidDevPage() {
  if (process.env.NODE_ENV === "production") {
    return <main className="p-8 font-mono text-sm text-white/70">Not available in production builds.</main>;
  }
  return (
    <Suspense fallback={null}>
      <HexRaidBench />
    </Suspense>
  );
}

const SCENES = ["gate-open", "gate-warn", "gate-closed", "wipe", "final", "crossing", "world", "t2"] as const;
type Scene = (typeof SCENES)[number];

interface SceneSpec {
  tile: string;
  /** Seconds left to this tile's wipe (the room clock is TILE.CYCLE_MS − left). */
  leftS: number;
  /** Where the raider stands: at gate `slot`, `depth` px inward from its edge (toward the centre). */
  at: { slot: number; depth: number; side?: number };
  /** Gate states by slot (GATE_STATE) and the destination's wipe in seconds from now. */
  gates: Record<number, { st: number; destLeftS: number }>;
  self: { gateReadyInS?: number; shield?: boolean; channelS?: number; quest?: string };
  paidEvac?: string;
  mapOpen?: boolean;
  /** The `Crossing…` card toward this tile key. */
  crossing?: string;
}

const MILL = "1,0";
const DUSTBOWL = "2,-1";
const MILL_GATES = {
  0: { st: GATE_STATE.CLOSED_WIPE, destLeftS: 0 },
  1: { st: GATE_STATE.OPEN, destLeftS: 31 * 60 + 12 },
  2: { st: GATE_STATE.WARN, destLeftS: 6 * 60 + 12 },
  3: { st: GATE_STATE.FULL, destLeftS: 22 * 60 },
  4: { st: GATE_STATE.OPEN, destLeftS: 18 * 60 + 40 },
};

const SPECS: Record<Scene, SceneSpec> = {
  // An open gate toward a T2 with the First crossing halo, the channel ring at 2.5 of 5 s, the arrival shield.
  "gate-open": { tile: MILL, leftS: 24 * 60 + 30, at: { slot: 1, depth: 120 }, gates: MILL_GATES, self: { shield: true, channelS: 2.5, quest: "fc|0|0" } },
  // `wipes in 6:12` and the personal `Gate ready in 0:14`.
  "gate-warn": { tile: MILL, leftS: 24 * 60 + 30, at: { slot: 2, depth: 520 }, gates: MILL_GATES, self: { gateReadyInS: 14 } },
  // `Closed — wipe` on the top edge, the rim beyond it.
  "gate-closed": { tile: MILL, leftS: 24 * 60 + 30, at: { slot: 0, depth: 560 }, gates: MILL_GATES, self: {} },
  // 45 s left: the red banner, the edge pulse and the wipe arrow to the way out.
  wipe: { tile: MILL, leftS: 45, at: { slot: 1, depth: 1500, side: -500 }, gates: { ...MILL_GATES, 1: { st: GATE_STATE.WARN, destLeftS: 20 * 60 } }, self: {} },
  // The last seconds: 7…
  final: { tile: MILL, leftS: 7.4, at: { slot: 1, depth: 900 }, gates: { ...MILL_GATES, 1: { st: GATE_STATE.WARN, destLeftS: 20 * 60 } }, self: {} },
  crossing: { tile: MILL, leftS: 24 * 60 + 30, at: { slot: 1, depth: 120 }, gates: MILL_GATES, self: { channelS: 4.9 }, crossing: DUSTBOWL },
  world: { tile: MILL, leftS: 24 * 60 + 30, at: { slot: 1, depth: 900 }, gates: MILL_GATES, self: {}, mapOpen: true },
  // A T2: no free extract, `Evac 2/4` on the extract pill, First crossing step 3 lights the gates back to a T1.
  t2: {
    tile: DUSTBOWL,
    leftS: 19 * 60,
    at: { slot: 4, depth: 700 },
    gates: { 0: { st: GATE_STATE.OPEN, destLeftS: 33 * 60 }, 1: { st: GATE_STATE.SEALED, destLeftS: 0 }, 2: { st: GATE_STATE.OPEN, destLeftS: 12 * 60 }, 3: { st: GATE_STATE.OPEN, destLeftS: 27 * 60 }, 4: { st: GATE_STATE.OPEN, destLeftS: 24 * 60 + 30 }, 5: { st: GATE_STATE.OPEN, destLeftS: 15 * 60 } },
    self: { quest: "fc|2|2" },
    paidEvac: paidEvacLeftLabel(2),
  },
};

function hudSelf(): HudSelf {
  return {
    alive: true, hp: 84, maxHp: 100, armor: 1, armorDur: 22, armorMax: 40,
    slots: [
      { weapon: "pistol", rarity: 0, mag: 9, magSize: 12, free: false, broken: false },
      { weapon: "shotgun", rarity: 1, mag: 4, magSize: 6, free: false, broken: false },
    ],
    active: 0, ammo: { light: 48, shell: 12, heavy: 0, bolt: 0 }, bandages: 2, medkits: 1, grenades: 1,
    reloading: null, healing: null, extracting: null, kills: 1, diedAt: 0, extractedAt: 0,
    roll: { readyAtMs: 0, cdStartMs: 0, rolling: false }, walking: false, search: null,
    bpLevel: 1, storageUsed: 6, storageCap: 14, creditsEstimate: 320, extractMask: 0xff, raidXp: 140,
  };
}

function HexRaidBench() {
  const sp = useSearchParams();
  const scene = (SCENES as readonly string[]).includes(sp?.get("scene") ?? "") ? (sp!.get("scene") as Scene) : "gate-open";
  const spec = SPECS[scene];
  const touch = useTouchMode();
  const mountRef = useRef<HTMLDivElement>(null);
  const layout = hexLayout("s1a");
  const tile = layout.byKey.get(spec.tile)!;
  const crossTo = spec.crossing ? layout.byKey.get(spec.crossing) : undefined;
  const map = useMemo<MapData>(() => buildTileMap(tile.mapId), [tile.mapId]);
  const clock = TILE.CYCLE_MS - spec.leftS * 1000;

  // The forced room state (the fields the hex systems read; BattleState / SelfState are read loosely there).
  const forced = useMemo(() => {
    const g = map.gates!.find((x) => x.slot === spec.at.slot)!;
    const cx = map.shape!.cx;
    const cy = map.shape!.cy;
    const len = Math.hypot(cx - g.x, cy - g.y) || 1;
    const nx = (cx - g.x) / len;
    const ny = (cy - g.y) / len;
    const side = spec.at.side ?? 0;
    const pos = { x: g.x + nx * spec.at.depth - ny * side, y: g.y + ny * spec.at.depth + nx * side };
    const stamp = Math.floor(clock / 1000);
    const gates = `${stamp}|${Object.entries(spec.gates)
      .map(([slot, e]) => `${slot},${e.st},${Math.max(0, stamp + e.destLeftS)},${e.st === GATE_STATE.FULL ? 4 : 2}`)
      .join(";")}`;
    const extracts = new Map(map.extracts.map((x) => [x.id, { closeAt: TILE.CYCLE_MS }] as const));
    const self = {
      gateFlags: 0,
      gateReadyAt: spec.self.gateReadyInS ? clock + spec.self.gateReadyInS * 1000 : 0,
      shieldUntil: spec.self.shield ? clock + 6_000 : 0,
      gateChannelAt: spec.self.channelS ? clock - spec.self.channelS * 1000 : 0,
      gateChannelSlot: spec.self.channelS ? spec.at.slot : -1,
      quest: spec.self.quest ?? "",
      extractMask: 0xff,
      extractArmAt: 0,
      extractedAt: 0,
      slots: new Map([["w1", { def: "pistol", qty: 1 }]]),
    };
    const state = { tile: spec.tile, gates, siteKind: "", evacLeft: spec.paidEvac ? 2 : -1, mapId: tile.mapId, extracts };
    return { pos, state, self };
  }, [map, spec, clock, tile.mapId]);

  const [store] = useState(() => createHudStore({ phase: "open", clockMs: 0, durationMs: TILE.CYCLE_MS, extractOpenAtMs: 0, wipeWarn: 0, boss: null, enteredAtMs: 0, self: null, aliveCount: 0, totalPlayers: 0, nearestExtract: null, extracts: [], interactHint: null, killFeed: [], pingMs: null }));

  useEffect(() => {
    const views = gateViews(map, forced.state.gates, clock, forced.self);
    const here = views.find((v) => v.slot === spec.at.slot) ?? null;
    const ext = map.extracts
      .map((e) => {
        const dx = e.x - forced.pos.x;
        const dy = e.y - forced.pos.y;
        return { id: e.id, name: e.name, dx, dy, dist: Math.hypot(dx, dy), open: e.kind !== "paid" };
      })
      .sort((a, b) => a.dist - b.dist);
    const near = ext[0] ? { dx: ext[0].dx, dy: ext[0].dy, dist: ext[0].dist, open: ext[0].open } : null;
    const snap: HudSnapshot = {
      phase: "open",
      clockMs: clock,
      durationMs: TILE.CYCLE_MS,
      extractOpenAtMs: 0,
      wipeWarn: 0,
      hexWipe: hexWipeView(TILE.CYCLE_MS - clock),
      hexTile: spec.tile,
      noExtract: false,
      hexShield: forced.self.shieldUntil > clock,
      paidEvac: spec.paidEvac ?? null,
      firstCrossing: firstCrossingView(forced.self.quest),
      boss: null,
      enteredAtMs: clock - 9 * 60_000,
      self: hudSelf(),
      aliveCount: 11,
      totalPlayers: 17,
      nearestExtract: near,
      extracts: ext,
      interactHint: here?.usable && spec.at.depth < GATE.R ? gateInteractHint(here) : null,
      killFeed: [],
      pingMs: 41,
      mapOpen: spec.mapOpen === true,
      pose: { x: forced.pos.x, y: forced.pos.y, aim: 0 },
    };
    store.push(snap);
  }, [store, map, forced, clock, spec]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;
    const app = new Application();
    // The one-time no-free-extract hint belongs to the first approach (gate-open); the other scenes have seen it.
    try {
      if (scene === "gate-open") localStorage.removeItem(HINT_KEY);
      else localStorage.setItem(HINT_KEY, "1");
    } catch {
      /* no storage */
    }
    const systems: GameSystem[] = [createGatesSystem(), createWipeEscapeSystem()];
    let wv: WorldView | null = null;
    void (async () => {
      await app.init({ resizeTo: mount, background: 0x0b0f0a, antialias: true, autoDensity: true, resolution: Math.min(2, window.devicePixelRatio || 1) });
      if (disposed) return app.destroy(true);
      mount.appendChild(app.canvas);
      const tex = await loadTextures();
      if (disposed) return;
      const world = new Container();
      const groundSlot = new Container();
      const layers: GameLayers = { ground: new Container(), worldFx: new Container(), worldTop: new Container(), screen: new Container() };
      wv = new WorldView(map, tex, app.renderer);
      groundSlot.addChild(wv.ground);
      const me = new Graphics().circle(0, 0, 34).fill({ color: 0xc7f04a }).stroke({ color: 0x000000, width: 8 });
      me.moveTo(0, 0).lineTo(80, 0).stroke({ color: 0x000000, width: 10 });
      me.position.set(forced.pos.x, forced.pos.y);
      world.addChild(groundSlot, layers.ground, layers.worldFx, me, wv.canopy, layers.worldTop);
      app.stage.addChild(world, layers.screen);
      const zoomOf = () => Math.sqrt(app.screen.width * app.screen.height) / 1600;
      const camera = () => ({ x: forced.pos.x, y: forced.pos.y, zoom: zoomOf(), width: app.screen.width, height: app.screen.height });
      const toScreen = (x: number, y: number) => {
        const c = camera();
        return { x: c.width / 2 + (x - c.x) * c.zoom, y: c.height / 2 + (y - c.y) * c.zoom };
      };
      const ctx = {
        app,
        room: { send: () => {}, sessionId: "bench" },
        layers,
        map: () => map,
        state: () => forced.state,
        selfKey: () => "p0",
        self: () => forced.self,
        me: () => ({ alive: true, hp: 84, act: 0 }),
        selfPos: () => forced.pos,
        aim: () => 0,
        view: () => "live" as const,
        camera,
        clockMs: () => clock,
        toScreen,
        inputBlocked: () => false,
        lastSeen: () => null,
        interactTarget: () => false,
      } as unknown as GameContext;
      for (const s of systems) await s.init?.(ctx);
      app.ticker.add((t) => {
        const c = camera();
        world.scale.set(c.zoom);
        world.position.set(c.width / 2 - c.x * c.zoom, c.height / 2 - c.y * c.zoom);
        const halfW = c.width / 2 / c.zoom + 400;
        const halfH = c.height / 2 / c.zoom + 400;
        wv?.update({ x0: c.x - halfW, y0: c.y - halfH, x1: c.x + halfW, y1: c.y + halfH }, forced.pos, t.deltaMS);
        for (const s of systems) s.frame?.(t.deltaMS, ctx);
      });
      mount.dataset.ready = "1";
    })();
    return () => {
      disposed = true;
      for (const s of systems) s.dispose();
      wv?.destroy?.();
      try {
        app.destroy(true, { children: true });
      } catch {
        /* never initialised */
      }
    };
  }, [map, forced, clock, scene]);

  return (
    <div className="fixed inset-0 overflow-hidden bg-[#0b0f0a]" data-scene={scene}>
      <div ref={mountRef} className="absolute inset-0" data-bench-canvas />
      <Hud store={store} selfNickname="Bench" onLeave={() => {}} />
      <RaidWorldMap store={store} serverId="eu1" />
      <FirstCrossingPanel store={store} touch={touch} />
      {crossTo && <CrossingCard dest={`${crossTo.name} · ${tierName(crossTo.tier)}`} />}
    </div>
  );
}
