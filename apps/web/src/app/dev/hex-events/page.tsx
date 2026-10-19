"use client";

/**
 * /dev/hex-events — bench for the in-raid resource event UI (WP-10, dev builds only; docs/HEX_WORLD_PLAN.md: the raid
 * screens are verified by forcing the state, Vlad's rule). The real pieces on a real T3 / T4 tile map with a forced room
 * state instead of a server: the tile ground (WorldView), the world events system (game/world-events.ts — the yard set
 * and its art, the zone rings and the objects, the spotlight, the crash smoke, the toasts), real PlayerViews for raiders
 * and for the event objects (the convoy truck, the vault drill), the minimap with the event marks, and the DOM HUD with
 * the event pills (game/event-pills.ts). The camera uses the raid's own zoom (√(w·h / 1600·900)).
 * Scenes (`?scene=`): oil-soon, oil, oil-contested, water, convoy, scrap, crash, crash-far, vault, lab. Nothing here talks
 * to a game server.
 */

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Application, Container } from "pixi.js";
import {
  EVENT_OBJECT,
  KOTH_CTL,
  NPC_ROLE,
  OIL,
  RES_EVENTS,
  RES_WEV_KEY,
  SITE_KINDS,
  TILE,
  WEV_STATE,
  encodeEventAux,
  eventCapUnits,
  hexLayout,
  type DeepTier,
  type EventAux,
  type MapData,
  type ResEventKind,
} from "@extract/shared";
import { Hud } from "@/components/hud";
import { createHudStore } from "@/game/hud";
import { loadTextures } from "@/game/assets";
import { buildTileMap } from "@/game/map-build";
import { IconCache, PlayerView } from "@/game/entities";
import { Minimap } from "@/game/minimap";
import { WorldView } from "@/game/world";
import { createWorldEventsSystem } from "@/game/world-events";
import type { GameContext, GameLayers, GameSystem } from "@/game/systems";
import type { HudSelf, HudSnapshot } from "@/game/types";

export default function HexEventsDevPage() {
  if (process.env.NODE_ENV === "production") {
    return <main className="p-8 font-mono text-sm text-white/70">Not available in production builds.</main>;
  }
  return (
    <Suspense fallback={null}>
      <HexEventsBench />
    </Suspense>
  );
}

const SCENES = ["oil-soon", "oil", "oil-contested", "water", "convoy", "scrap", "crash", "crash-far", "vault", "lab"] as const;
type Scene = (typeof SCENES)[number];

interface SceneSpec {
  kind: ResEventKind;
  tier: DeepTier;
  state: number;
  ctl?: number;
  holder?: string;
  minted: number;
  aux?: EventAux;
  /** Seconds into the event (negative: before its start). */
  atS: number;
  /** The camera's offset from the event's centre (world px). */
  cam?: { dx: number; dy: number };
  /** Raiders around the centre: [tag, count]. */
  crews?: ReadonlyArray<readonly [string, number]>;
  spot?: boolean;
  load?: number;
  signal?: number;
}

const SPECS: Record<Scene, SceneSpec> = {
  // ANNOUNCED: `Oil pump in 0:47` and the zone on the ground; the pumpjack on its pad.
  "oil-soon": { kind: "oil", tier: 3, state: WEV_STATE.ANNOUNCED, minted: 0, atS: -47, cam: { dx: 0, dy: 260 } },
  // RUNNING for [IW]: `Held by [IW]`, the round's progress, the carried load.
  oil: { kind: "oil", tier: 3, state: WEV_STATE.ACTIVE, ctl: KOTH_CTL.RUNNING, holder: "IW", minted: 46, atS: 200, crews: [["IW", 4]], load: 24, cam: { dx: 0, dy: 300 } },
  // CONTESTED: red ring, the spotlight's holders through the fog, [DUST]'s quota reached.
  "oil-contested": { kind: "oil", tier: 3, state: WEV_STATE.ACTIVE, ctl: KOTH_CTL.CONTESTED, holder: "IW", minted: 162, aux: { q: ["DUST"] }, atS: 420, crews: [["IW", 3], ["DUST", 3]], spot: true, load: 30, cam: { dx: -500, dy: 650 } },
  water: { kind: "water", tier: 3, state: WEV_STATE.ACTIVE, ctl: KOTH_CTL.RUNNING, holder: "IW", minted: 31, aux: { v: ["IW", "IW", ""], vc: [0, 0, 40] }, atS: 160, crews: [["IW", 3]] },
  // The truck on its path with its escort: drawn as the truck seen from above, turned to its heading.
  convoy: { kind: "convoy", tier: 2, state: WEV_STATE.ACTIVE, minted: 0, aux: { t: 64 }, atS: 90, crews: [["DUST", 2]] },
  scrap: { kind: "scrap", tier: 3, state: WEV_STATE.ACTIVE, minted: 48, aux: { o: [24, 0, 24, -1, 24, 24, -1, -1, -1, -1, -1, 36] }, atS: 300, crews: [["IW", 2]] },
  // The crash's smoke over its crater, the scanner's Signal pill.
  crash: { kind: "crash", tier: 3, state: WEV_STATE.ACTIVE, minted: 60, aux: { o: [60, 0, 60, 60, 60] }, atS: 240, signal: 3, crews: [["IW", 2]] },
  // Far from the crash: the column stands at the screen edge toward it.
  "crash-far": { kind: "crash", tier: 3, state: WEV_STATE.ACTIVE, minted: 60, aux: { o: [60, 0, 60, 60, 60] }, atS: 240, cam: { dx: 5_200, dy: 3_400 }, signal: 0 },
  // The drill at the vault door, drilling (an event object, its HP bar).
  vault: { kind: "vault", tier: 4, state: WEV_STATE.ACTIVE, minted: 80, aux: { d: 65, dp: 42 }, atS: 400, crews: [["IW", 3]] },
  lab: { kind: "lab", tier: 4, state: WEV_STATE.ACTIVE, minted: 0, atS: 60, crews: [["IW", 3], ["DUST", 2]] },
};

function hudSelf(): HudSelf {
  return {
    alive: true, hp: 84, maxHp: 100, armor: 1, armorDur: 22, armorMax: 40,
    slots: [
      { weapon: "rifle", rarity: 1, mag: 22, magSize: 30, free: false, broken: false },
      { weapon: "pistol", rarity: 0, mag: 9, magSize: 12, free: false, broken: false },
    ],
    active: 0, ammo: { light: 48, shell: 12, heavy: 90, bolt: 0 }, bandages: 2, medkits: 1, grenades: 1,
    reloading: null, healing: null, extracting: null, kills: 1, diedAt: 0, extractedAt: 0,
    roll: { readyAtMs: 0, cdStartMs: 0, rolling: false }, walking: false, search: null,
    bpLevel: 2, storageUsed: 9, storageCap: 18, creditsEstimate: 320, extractMask: 0xff, raidXp: 140,
  };
}

/** The event's centre on a tile's yard, as the host picks it (sim/resource-events.ts anchor). */
function centreOf(map: MapData, kind: ResEventKind): { x: number; y: number } {
  const site = map.site!;
  const set = site.sets.find((s) => s.kind === RES_EVENTS.KINDS[kind].site);
  const k = kind === "oil" ? "pump" : kind === "water" ? "valve" : kind === "convoy" ? "start" : kind === "scrap" ? "wreck" : kind === "crash" ? "crash" : kind === "vault" ? "vault" : "boss";
  const a = (set?.anchors ?? []).filter((p) => p.k === k);
  if (a.length === 0) return { x: site.rect.x + site.rect.w / 2, y: site.rect.y + site.rect.h / 2 };
  if (k === "valve" || k === "wreck") return { x: a.reduce((s, p) => s + p.x, 0) / a.length, y: a.reduce((s, p) => s + p.y, 0) / a.length };
  return a[0]!;
}

function HexEventsBench() {
  const sp = useSearchParams();
  const scene = (SCENES as readonly string[]).includes(sp?.get("scene") ?? "") ? (sp!.get("scene") as Scene) : "oil";
  // `?z=0.25`: a zoom factor over the raid's own (to see a whole yard); `?dx=&dy=`: the camera's offset instead of the scene's.
  const zMul = Math.max(0.05, Math.min(4, Number(sp?.get("z") ?? 1) || 1));
  const camOverride = sp?.get("dx") !== null && sp?.get("dx") !== undefined ? { dx: Number(sp.get("dx")) || 0, dy: Number(sp.get("dy")) || 0 } : null;
  const spec = SPECS[scene];
  const layout = hexLayout("s1a");
  const tile = layout.tiles.find((t) => t.tier === spec.tier)!;
  const map = useMemo<MapData>(() => buildTileMap(tile.mapId), [tile.mapId]);
  const d = RES_EVENTS.KINDS[spec.kind];
  const startMs = d.startMs;
  const clock = startMs + spec.atS * 1000;
  const mountRef = useRef<HTMLDivElement>(null);

  const forced = useMemo(() => {
    const c = centreOf(map, spec.kind);
    const site = map.site!;
    const set = site.sets.find((s) => s.kind === d.site)!;
    // The convoy's truck: a third of the way along its path.
    const path: Array<{ x: number; y: number }> = [];
    const flat = site.convoyPath ?? [];
    for (let i = 0; i + 1 < flat.length; i += 2) path.push({ x: flat[i]!, y: flat[i + 1]! });
    const leg = Math.max(1, Math.floor(path.length / 3));
    const truck = spec.kind === "convoy" && path.length > 1 ? { x: path[leg]!.x, y: path[leg]!.y, aim: Math.atan2(path[leg]!.y - path[leg - 1]!.y, path[leg]!.x - path[leg - 1]!.x) } : null;
    const door = spec.kind === "vault" ? (set.anchors.find((a) => a.k === "drill") ?? null) : null;
    const centre = truck ?? c;
    const off = camOverride ?? spec.cam ?? { dx: 0, dy: 0 };
    const cam = { x: centre.x + off.dx, y: centre.y + off.dy };
    const ev = {
      kind: d.wevKind,
      state: spec.state,
      x: truck?.x ?? c.x,
      y: truck?.y ?? c.y,
      r: spec.kind === "oil" ? OIL.ZONE_R : 0,
      at: startMs,
      until: d.endMs,
      zoneId: "",
      zone: "",
      ctl: spec.ctl ?? KOTH_CTL.IDLE,
      prog: 150,
      minted: spec.minted,
      cap: eventCapUnits(spec.kind, spec.tier),
      holder: spec.holder ?? "",
      aux: encodeEventAux(spec.aux ?? {}),
    };
    const state = { tile: tile.key, gates: "", siteKind: SITE_KINDS.indexOf(d.site), evacLeft: -1, mapId: tile.mapId, heat: "", wev: new Map([[RES_WEV_KEY, ev]]), extracts: new Map() };
    const self = { load: spec.load ?? 0, gateFlags: 0, quest: "", extractMask: 0xff, slots: new Map() };
    // Raiders on a ring around the centre (the pump zone), a crew per side.
    const raiders: Array<{ tag: string; x: number; y: number; aim: number }> = [];
    let n = 0;
    for (const [tag, count] of spec.crews ?? []) {
      for (let i = 0; i < count; i++) {
        const a = (n++ / 7) * Math.PI * 2 + (tag === "DUST" ? 0.4 : 0);
        const r = tag === "DUST" ? 520 : 300;
        raiders.push({ tag, x: c.x + Math.cos(a) * r, y: c.y + Math.sin(a) * r, aim: a + Math.PI });
      }
    }
    return { cam, state, self, raiders, truck, door, centre: c };
  }, [map, spec, d, startMs, tile.key, tile.mapId, camOverride?.dx, camOverride?.dy]);

  const [store] = useState(() => createHudStore({ phase: "open", clockMs: 0, durationMs: TILE.CYCLE_MS, extractOpenAtMs: 0, wipeWarn: 0, boss: null, enteredAtMs: 0, self: null, aliveCount: 0, totalPlayers: 0, nearestExtract: null, extracts: [], interactHint: null, killFeed: [], pingMs: null }));

  useEffect(() => {
    const snap: HudSnapshot = {
      phase: "open",
      clockMs: clock,
      durationMs: TILE.CYCLE_MS,
      extractOpenAtMs: 0,
      wipeWarn: 0,
      hexTile: tile.key,
      noExtract: tile.tier > 2,
      boss: null,
      enteredAtMs: clock - 9 * 60_000,
      self: hudSelf(),
      aliveCount: 11,
      totalPlayers: 17,
      nearestExtract: null,
      extracts: [],
      interactHint: null,
      killFeed: [],
      pingMs: 41,
      pose: { x: forced.cam.x, y: forced.cam.y, aim: 0 },
    } as HudSnapshot;
    store.push(snap);
  }, [store, clock, forced, tile.key, tile.tier]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
    let disposed = false;
    const app = new Application();
    const systems: GameSystem[] = [createWorldEventsSystem()];
    const icons = new IconCache();
    let wv: WorldView | null = null;
    let mini: Minimap | null = null;
    void (async () => {
      await app.init({ resizeTo: mount, background: 0x0b0f0a, antialias: true, autoDensity: true, resolution: Math.min(2, window.devicePixelRatio || 1) });
      if (disposed) return app.destroy(true);
      mount.appendChild(app.canvas);
      const tex = await loadTextures();
      if (disposed) return;
      const world = new Container();
      const groundSlot = new Container();
      const people = new Container();
      const layers: GameLayers = { ground: new Container(), worldFx: new Container(), worldTop: new Container(), screen: new Container() };
      wv = new WorldView(map, tex, app.renderer);
      groundSlot.addChild(wv.ground);
      world.addChild(groundSlot, layers.ground, people, layers.worldFx, wv.canopy, layers.worldTop);
      mini = new Minimap(map);
      app.stage.addChild(world, layers.screen, mini.root);
      // The raid's camera scale (renderer.ts: VIEW_W × VIEW_H = 1600 × 900 world px on screen).
      const zoomOf = () => Math.sqrt((app.screen.width * app.screen.height) / (1600 * 900)) * zMul;
      const camera = () => ({ x: forced.cam.x, y: forced.cam.y, zoom: zoomOf(), width: app.screen.width, height: app.screen.height });
      const toScreen = (x: number, y: number) => {
        const c = camera();
        return { x: c.width / 2 + (x - c.x) * c.zoom, y: c.height / 2 + (y - c.y) * c.zoom };
      };
      // The views: the local player at the camera, the crews, the event objects.
      const views: Array<{ v: PlayerView; x: number; y: number; aim: number; role: number; nick: string }> = [];
      const add = (id: string, nick: string, x: number, y: number, aim: number, o: { role?: number; tag?: string; hp?: number; maxHp?: number; weapon?: string; self?: boolean } = {}) => {
        const v = new PlayerView(tex, icons, id, !!o.self, nick);
        v.setRole(o.role ?? 0, nick, map.bosses, x, y);
        v.setColor(views.length + 1);
        v.setNickname(nick);
        v.setGuild(o.tag ?? "", false);
        v.setWeapon(o.weapon ?? "rifle");
        v.setBackpack(2);
        v.setBars(o.hp ?? 100, 0, 0, 0, o.maxHp ?? 100, 0);
        v.updateBarsAlpha(0, true);
        v.alpha = 1;
        v.root.alpha = 1;
        people.addChild(v.root);
        views.push({ v, x, y, aim, role: o.role ?? 0, nick });
      };
      add("me", "Bench", forced.cam.x, forced.cam.y, -0.6, { self: true, tag: "IW" });
      forced.raiders.forEach((r, i) => add(`r${i}`, `${r.tag === "IW" ? "Iron" : "Dust"}${i + 1}`, r.x, r.y, r.aim, { tag: r.tag }));
      if (forced.truck) add("truck", EVENT_OBJECT.truck.nick, forced.truck.x, forced.truck.y, forced.truck.aim, { role: NPC_ROLE.MARAUDER, hp: 1_380, maxHp: 2_000, weapon: "" });
      if (forced.door) add("drill", EVENT_OBJECT.drill.nick, forced.door.x, forced.door.y, -Math.PI / 2, { role: NPC_ROLE.MARAUDER, hp: 260, maxHp: 400, weapon: "" });
      const spot = spec.spot ? forced.raiders.filter((r) => r.tag === "IW").flatMap((r) => [Math.round(r.x), Math.round(r.y)]) : null;
      let lastSpot = 0;
      const ctx = {
        app,
        room: { send: () => {}, sessionId: "bench" },
        layers,
        map: () => map,
        state: () => forced.state,
        selfKey: () => "p0",
        self: () => forced.self,
        me: () => ({ alive: true, hp: 84, act: 0 }),
        selfPos: () => forced.cam,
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
      // The crash scanner's personal Signal (EventsMsg.res `res_sig`), as the host sends it once a second.
      if (spec.signal !== undefined) for (const s of systems) s.onEvents?.({ res: [{ t: "res_sig", s: spec.signal }] } as never, ctx);
      app.ticker.add((t) => {
        const c = camera();
        world.scale.set(c.zoom);
        world.position.set(c.width / 2 - c.x * c.zoom, c.height / 2 - c.y * c.zoom);
        const halfW = c.width / 2 / c.zoom + 400;
        const halfH = c.height / 2 / c.zoom + 400;
        wv?.update({ x0: c.x - halfW, y0: c.y - halfH, x1: c.x + halfW, y1: c.y + halfH }, forced.cam, t.deltaMS);
        const now = performance.now();
        for (const p of views) {
          // As the renderer does every frame: an NPC's look retries until its sprite loaded (the truck, the drill).
          if (p.role) p.v.setRole(p.role, p.nick, map.bosses, p.x, p.y);
          p.v.place(p.x, p.y, p.aim, now);
          p.v.updateBarsAlpha(now, true);
        }
        // OIL.SPOTLIGHT: the server sends its set every SPOTLIGHT.EVERY_MS and a mark lives MARK_MS; the bench repeats it
        // within MARK_MS so the marks stay up for the screenshot.
        if (spot && now - lastSpot > Math.min(OIL.SPOTLIGHT.EVERY_MS, OIL.SPOTLIGHT.MARK_MS - 500)) {
          lastSpot = now;
          for (const s of systems) s.onEvents?.({ spot } as never, ctx);
        }
        for (const s of systems) s.frame?.(t.deltaMS, ctx);
        if (mini) {
          mini.layout(c.width, c.height);
          mini.update([], { x: forced.cam.x, y: forced.cam.y, aim: -0.6 }, now);
        }
      });
      mount.dataset.ready = "1";
    })();
    return () => {
      disposed = true;
      for (const s of systems) s.dispose();
      wv?.destroy?.();
      icons.destroy();
      try {
        app.destroy(true, { children: true });
      } catch {
        /* never initialised */
      }
    };
  }, [map, forced, clock, scene, spec, zMul]);

  return (
    <div className="fixed inset-0 overflow-hidden bg-[#0b0f0a]" data-scene={scene}>
      <div ref={mountRef} className="absolute inset-0" data-bench-canvas />
      <Hud store={store} selfNickname="Bench" onLeave={() => {}} />
    </div>
  );
}
