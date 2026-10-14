/**
 * WP-6 hop prototype (docs/HEX_BENCH.md §3, HW §7.3 and §12.3): what a client does between the end of a
 * gate channel and the first frame drawn on the next tile, with the real map layers of the game
 * (WorldView chunk bake, fog of war, minimap, container layer) and a stand-in network.
 *
 * One hop:
 *   1. channel (on tile A, frames keep drawing): the worker generates tile B (prefetch, HW §6.9) —
 *      `channelGapMs` is the worst frame gap the player in A sees meanwhile;
 *   2. freeze → TRANSIT: A commits the hop at W and tells the client (`net.commitMs` + RTT / 2);
 *   3. local switch, by `mode`:
 *        switch       — GameRenderer.switchRoom: same Application, textures and WebGL context, the map
 *                       layers of A torn down and those of B built (HW §12.3), Pixi's BigPool cleared
 *                       (without it the first bake of B crashes; releasing every global pool —
 *                       GlobalResourceRegistry.release(), as renderer.destroy(true) does — crashes too);
 *        switch-nopool — no BigPool.clear(): the crash, kept as a regression probe (HEX_BENCH §3);
 *        restart      — dispose + start: textures and Application destroyed (Pixi's destroy calls
 *                       WEBGL_lose_context), a new Application, init and textures, then the layers;
 *        restart-leak — as restart but WITHOUT WEBGL_lose_context (the old context waits for GC): the
 *                       failure mode HW §12.3 warns about on iOS;
 *   4. join B (`order`: "seq" after the local switch as HW §7.3 step 7 reads, "par" started on TRANSIT,
 *      "par-yield" — started on TRANSIT and the build gives the event loop back between its parts, so the
 *      matchmake → WebSocket chain is not parked behind one long synchronous build):
 *      matchmake + onAuth/arrive (RTT + `net.arriveMs`), WebSocket over a new TLS connection (3 RTT),
 *      JOIN + full state (`net.stateBytes`);
 *   5. first frame of B: layers updated at the arrival point, rendered and read back (GPU done).
 * `hopMs` = freeze → first frame, the number HW §12.3 targets (≤ 1.5 s on Seeker).
 *
 * The network part runs against the stand-in of scripts/bench/run-browser.mjs (/mock/delay, /mock/ws):
 * real timers and sockets, delays chosen by the runner. Real phones and the real W are still owed.
 */
import { Application, BigPool, Container } from "pixi.js";
import type { MapData } from "@extract/shared";
import { COLORS, destroyTextures, loadTextures, type Textures } from "../../game/assets";
import { ContainerLayer } from "../../game/entities";
import { FogOfWar, fogLook, fogRange } from "../../game/fog";
import { Minimap } from "../../game/minimap";
import { WorldView } from "../../game/world";
import { finishTile, hopPath, roundSummary, summarize, type GenValidate, type Summary, type WorkerGenReply, type WorkerGenRequest } from "./hex-bench";
import { watchFrames } from "./hex-bench-browser";

export { hopPath };

export type HopMode = "switch" | "switch-nopool" | "restart" | "restart-leak";
export type HopOrder = "seq" | "par" | "par-yield";

export interface HopNet {
  /** Client ↔ server round trip. */
  rttMs: number;
  /** A → W hop/commit transaction (server side). */
  commitMs: number;
  /** B.onAuth → W hop/arrive (server side). */
  arriveMs: number;
  /** JOIN + full state of B (SCALING.md: handshake 2.2 KB + state 2.9 KB on the Steppe). */
  stateBytes: number;
}

export interface HopSample {
  i: number;
  from: string;
  to: string;
  mode: HopMode;
  order: HopOrder;
  /** Worst frame gap on tile A while the worker prefetched tile B. */
  channelGapMs: number;
  /** Worker post → MapData of B usable on the main thread. */
  prefetchMs: number;
  /** Freeze → TRANSIT. */
  transitMs: number;
  teardownMs: number;
  /** restart: new Application + init + textures (0 for switch). */
  appInitMs: number;
  /** WorldView + chunk warmup + fog + minimap + containers of B. */
  buildMs: number;
  buildParts: { world: number; warmup: number; fog: number; minimap: number; containers: number };
  /** TRANSIT → full state of B in hand. */
  joinMs: number;
  /** Time the client waited for the join after its local work was done. */
  joinWaitMs: number;
  /** Render + 1 px readback (GPU finished the first frame). */
  firstFrameMs: number;
  /** Freeze → first frame of B: the HW §12.3 number. */
  hopMs: number;
  /** webglcontextlost on the canvas in use (a real failure). */
  contextLost: number;
  /** webglcontextlost on retired canvases: Pixi's destroy (expected) or the browser evicting a leaked context. */
  retiredLost: number;
  heapMb: number | null;
}

interface Scene {
  map: MapData;
  world: WorldView;
  fog: FogOfWar | null;
  minimap: Minimap | null;
  containers: ContainerLayer;
  at: { x: number; y: number };
}

const VIEW_W = 1600;
const VIEW_H = 900;

function arrivalOf(map: MapData, k: number): { x: number; y: number } {
  const gates = map.gates ?? [];
  const g = gates[k % Math.max(1, gates.length)];
  const a = g?.arrivals[0];
  return a ? { x: a.x, y: a.y } : { x: map.width / 2, y: map.height / 2 };
}

function heapMb(forceGc: boolean): number | null {
  const g = globalThis as unknown as { gc?: () => void };
  if (forceGc) g.gc?.();
  const mem = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
  return mem ? Math.round((mem.usedJSHeapSize / 1048576) * 10) / 10 : null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** The stand-in network of run-browser.mjs; without a base (the dev page) every step is instant. */
class MockNet {
  constructor(readonly base: string | null, readonly net: HopNet) {}

  delay(ms: number): Promise<void> {
    if (this.base === null) return Promise.resolve();
    return fetch(`${this.base}/mock/delay?ms=${Math.round(ms)}&r=${Math.random()}`, { cache: "no-store" }).then(() => undefined);
  }

  /** TRANSIT: A's commit at W, then the message travels to the client. */
  transit(): Promise<void> {
    return this.delay(this.net.commitMs + this.net.rttMs / 2);
  }

  /** joinById on B: matchmake (onAuth → arrive), a new TLS WebSocket, JOIN + state. */
  async join(): Promise<number> {
    if (this.base === null) return 0;
    await this.delay(this.net.rttMs + this.net.arriveMs);
    const ws = new WebSocket(`${this.base.replace(/^http/, "ws")}/mock/ws?delay=${Math.round(3 * this.net.rttMs)}&bytes=${this.net.stateBytes}`);
    const bytes = await new Promise<number>((resolve, reject) => {
      ws.onmessage = (e) => {
        const s = String(e.data);
        JSON.parse(s);
        resolve(s.length);
      };
      ws.onerror = () => reject(new Error("mock ws failed"));
    });
    ws.close();
    return bytes;
  }
}

export interface HopProtoOpts {
  mount: HTMLElement;
  makeWorker: () => Worker;
  /** Origin of the stand-in network (run-browser.mjs); null: no network, the client's own work only. */
  base: string | null;
  net: HopNet;
  validate?: GenValidate;
  /** Full GC before each heap reading (needs --js-flags=--expose-gc; default true). False lets leaked contexts pile up as on a phone. */
  forceGc?: boolean;
}

/** One Pixi app on the page, hopping between tiles. */
export class HopProto {
  private app: Application | null = null;
  private tex: Textures | null = null;
  private scene: Scene | null = null;
  private worker: Worker;
  private nextId = 1;
  contextLost = 0;
  retiredLost = 0;
  private readonly world = new Container();
  private readonly netw: MockNet;

  constructor(readonly opts: HopProtoOpts) {
    this.worker = opts.makeWorker();
    this.netw = new MockNet(opts.base, opts.net);
  }

  private async startApp(): Promise<void> {
    const app = new Application();
    await app.init({
      background: COLORS.background,
      resizeTo: this.opts.mount,
      antialias: true,
      autoDensity: true,
      resolution: Math.min(1.5, window.devicePixelRatio || 1),
      powerPreference: "high-performance",
      preference: "webgl",
    });
    app.canvas.addEventListener("webglcontextlost", () => {
      if (this.app === app) this.contextLost++;
      else this.retiredLost++;
    });
    this.opts.mount.appendChild(app.canvas);
    this.app = app;
    this.tex = await loadTextures();
    app.stage.addChild(this.world);
    app.renderer.render(app.stage);
  }

  private destroyApp(leak: boolean): void {
    const app = this.app;
    if (!app) return;
    if (this.tex) destroyTextures(this.tex);
    this.tex = null;
    this.world.removeFromParent();
    this.app = null; // retired from here on: its context-lost event is counted as retiredLost
    if (leak) {
      // The failure mode: no WEBGL_lose_context, the context lives until the canvas is collected.
      const ctx = (app.renderer as unknown as { context?: { extensions?: { loseContext?: unknown } } }).context;
      if (ctx?.extensions) ctx.extensions.loseContext = undefined;
    }
    app.destroy(true, { children: false });
  }

  private gen(mapId: string): Promise<MapData> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onMsg = (e: MessageEvent<WorkerGenReply>) => {
        if (e.data.id !== id) return;
        this.worker.removeEventListener("message", onMsg);
        if (e.data.error || !e.data.map) reject(new Error(e.data.error ?? "no map"));
        else resolve(e.data.map);
      };
      this.worker.addEventListener("message", onMsg);
      const msg: WorkerGenRequest = { id, mapId, validate: this.opts.validate ?? "basic" };
      this.worker.postMessage(msg);
    });
  }

  /** Build the layers of `map`; `pause` (if any) runs between the parts and is not counted in the parts. */
  private async buildScene(map: MapData, at: { x: number; y: number }, pause?: () => Promise<void>): Promise<{ scene: Scene; parts: HopSample["buildParts"] }> {
    const app = this.app!;
    const tex = this.tex!;
    const part = async <T>(f: () => T): Promise<[T, number]> => {
      const t0 = performance.now();
      const v = f();
      const ms = performance.now() - t0;
      if (pause) await pause();
      return [v, ms];
    };
    const [world, msWorld] = await part(() => new WorldView(map, tex, app.renderer));
    const [, msWarmup] = await part(() => world.warmup(at.x, at.y));
    const [fog, msFog] = await part(() => {
      try {
        return new FogOfWar(app.renderer, map, app.screen.width, app.screen.height);
      } catch {
        return null;
      }
    });
    const [minimap, msMinimap] = await part(() => {
      try {
        return new Minimap(map);
      } catch {
        return null;
      }
    });
    const [containers, msContainers] = await part(() => new ContainerLayer(map.containers, tex, map.width));
    this.world.addChild(world.ground, containers.root, world.canopy);
    if (fog) app.stage.addChild(fog.sprite);
    if (minimap) {
      minimap.layout(app.screen.width, app.screen.height);
      app.stage.addChild(minimap.root);
    }
    return {
      scene: { map, world, fog, minimap, containers, at },
      parts: { world: msWorld, warmup: msWarmup, fog: msFog, minimap: msMinimap, containers: msContainers },
    };
  }

  private teardownScene(): void {
    const s = this.scene;
    if (!s) return;
    this.scene = null;
    s.world.ground.removeFromParent();
    s.world.canopy.removeFromParent();
    s.containers.root.removeFromParent();
    s.world.destroy();
    s.containers.destroy();
    s.fog?.destroy();
    s.minimap?.destroy();
  }

  /** Lay the scene out for the current screen at its point and draw it once (called every frame by the ticker too). */
  private place(now: number): void {
    const app = this.app;
    const s = this.scene;
    if (!app || !s) return;
    const w = app.screen.width;
    const h = app.screen.height;
    const zoom = Math.sqrt((w * h) / (VIEW_W * VIEW_H)) || 1;
    this.world.scale.set(zoom);
    this.world.position.set(w / 2 - s.at.x * zoom, h / 2 - s.at.y * zoom);
    const hw = w / zoom / 2 + 128;
    const hh = h / zoom / 2 + 128;
    const view = { x0: s.at.x - hw, y0: s.at.y - hh, x1: s.at.x + hw, y1: s.at.y + hh };
    s.world.update(view, s.at, 16.7);
    s.containers.update(view.x0, view.y0, view.x1, view.y1, [], now);
    s.fog?.update({ eye: { x: s.at.x, y: s.at.y, aim: 0, range: fogRange(null) }, camX: s.at.x, camY: s.at.y, zoom, screenW: w, screenH: h, look: fogLook(null) });
    s.minimap?.update([], { x: s.at.x, y: s.at.y, aim: 0 }, now);
  }

  private readonly onTick = () => this.place(performance.now());

  /** Draw the current scene now and wait for the GPU (1 px readback). */
  private firstFrame(): void {
    const app = this.app!;
    this.place(performance.now());
    app.renderer.render(app.stage);
    const gl = (app.renderer as unknown as { gl?: WebGLRenderingContext }).gl;
    if (gl) gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
  }

  /** Enter the first tile (a normal raid start). */
  async enter(mapId: string): Promise<void> {
    await this.startApp();
    const map = await this.gen(mapId);
    finishTile(map);
    this.scene = (await this.buildScene(map, arrivalOf(map, 0))).scene;
    this.app!.ticker.add(this.onTick);
    this.firstFrame();
  }

  /** One hop to `toId`. `channelMs`: how long the channel on A lasts here (the prefetch runs in it). */
  async hop(i: number, toId: string, mode: HopMode, order: HopOrder, channelMs: number): Promise<HopSample> {
    const from = this.scene?.map.id ?? "";
    // 1. Channel on A: the worker builds B; A keeps drawing.
    const fw = watchFrames();
    const c0 = performance.now();
    const mapB = await this.gen(toId);
    finishTile(mapB);
    const prefetchMs = performance.now() - c0;
    const rest = channelMs - (performance.now() - c0);
    if (rest > 0) await sleep(rest);
    const channelGapMs = fw.stop().maxGapMs;

    // 2. Freeze → TRANSIT.
    const t0 = performance.now();
    await this.netw.transit();
    const tTransit = performance.now();
    let joinDone = 0;
    const startJoin = () => this.netw.join().then(() => (joinDone = performance.now()));
    const joinP = order === "seq" ? null : startJoin();

    // 3. Local switch.
    const l0 = performance.now();
    this.app?.ticker.remove(this.onTick);
    this.teardownScene();
    // Pixi's BigPool (module-global) keeps the alpha-mask filters of the last bakes; their bind groups
    // still point at the old map's mask textures and die with them (BindGroup.onResourceChange), so the
    // next bake crashes. renderer.destroy(true) releases every global pool; a switch keeps the renderer
    // and must clear BigPool itself (GlobalResourceRegistry.release() on a live renderer crashes too).
    if (mode === "switch") BigPool.clear();
    let appInitMs = 0;
    const l1 = performance.now();
    if (mode === "restart" || mode === "restart-leak") {
      this.destroyApp(mode === "restart-leak");
      const a0 = performance.now();
      await this.startApp();
      appInitMs = performance.now() - a0;
    }
    const built = await this.buildScene(mapB, arrivalOf(mapB, i), order === "par-yield" ? () => sleep(0) : undefined);
    const p = built.parts;
    const buildMs = p.world + p.warmup + p.fog + p.minimap + p.containers;
    this.scene = built.scene;
    const localDone = performance.now();

    // 4. Join.
    await (joinP ?? startJoin());
    const joinWaitMs = Math.max(0, performance.now() - localDone);

    // 5. First frame of B.
    const f0 = performance.now();
    this.firstFrame();
    const t1 = performance.now();
    this.app!.ticker.add(this.onTick);
    const r = (v: number) => Math.round(v * 10) / 10;
    return {
      i,
      from,
      to: toId,
      mode,
      order,
      channelGapMs,
      prefetchMs: r(prefetchMs),
      transitMs: r(tTransit - t0),
      teardownMs: r(l1 - l0),
      appInitMs: r(appInitMs),
      buildMs: r(buildMs),
      buildParts: {
        world: r(built.parts.world),
        warmup: r(built.parts.warmup),
        fog: r(built.parts.fog),
        minimap: r(built.parts.minimap),
        containers: r(built.parts.containers),
      },
      joinMs: r(joinDone - (order === "seq" ? localDone : tTransit)),
      joinWaitMs: r(joinWaitMs),
      firstFrameMs: r(t1 - f0),
      hopMs: r(t1 - t0),
      contextLost: this.contextLost,
      retiredLost: this.retiredLost,
      heapMb: heapMb(this.opts.forceGc ?? true),
    };
  }

  dispose(): void {
    this.app?.ticker.remove(this.onTick);
    this.teardownScene();
    this.destroyApp(false);
    this.worker.terminate();
  }
}

export interface HopRunOpts extends HopProtoOpts {
  /** Tiles to walk through (the hop goes to the next one each time). */
  path: string[];
  hops: number;
  mode: HopMode;
  order: HopOrder;
  channelMs: number;
  onProgress?: (msg: string) => void;
  /** Awaited after each hop (debugging: heap snapshots at fixed points of a live run). */
  afterHop?: (i: number) => Promise<void>;
}

export interface HopRunResult {
  mode: HopMode;
  order: HopOrder;
  net: HopNet;
  hops: number;
  hop: Summary;
  local: Summary;
  build: Summary;
  appInit: Summary;
  firstFrame: Summary;
  joinWait: Summary;
  prefetch: Summary;
  channelGap: Summary;
  contextLost: number;
  retiredLost: number;
  heapFirstMb: number | null;
  heapLastMb: number | null;
  /** First error of the run (the hop number and message); the run stops there. */
  error: string | null;
  samples: HopSample[];
}

/** Enter path[0], then `hops` hops along the path (wrapping), one mode and order. */
export async function runHops(o: HopRunOpts): Promise<HopRunResult> {
  const p = new HopProto(o);
  const samples: HopSample[] = [];
  let error: string | null = null;
  try {
    await p.enter(o.path[0]!);
    await sleep(300);
    for (let i = 1; i <= o.hops; i++) {
      try {
        samples.push(await p.hop(i, o.path[i % o.path.length]!, o.mode, o.order, o.channelMs));
      } catch (err) {
        error = `hop ${i}: ${err instanceof Error ? err.message : String(err)}`;
        break;
      }
      o.onProgress?.(`${o.mode}/${o.order} hop ${i}/${o.hops}`);
      await o.afterHop?.(i);
      await sleep(150);
    }
  } finally {
    try {
      p.dispose();
    } catch (err) {
      error ??= `dispose: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  const s = (f: (x: HopSample) => number) => roundSummary(summarize(samples.map(f)));
  return {
    mode: o.mode,
    order: o.order,
    net: o.net,
    hops: samples.length,
    hop: s((x) => x.hopMs),
    local: s((x) => x.teardownMs + x.appInitMs + x.buildMs),
    build: s((x) => x.buildMs),
    appInit: s((x) => x.appInitMs),
    firstFrame: s((x) => x.firstFrameMs),
    joinWait: s((x) => x.joinWaitMs),
    prefetch: s((x) => x.prefetchMs),
    channelGap: s((x) => x.channelGapMs),
    contextLost: p.contextLost,
    retiredLost: p.retiredLost,
    heapFirstMb: samples[0]?.heapMb ?? null,
    heapLastMb: samples[samples.length - 1]?.heapMb ?? null,
    error,
    samples,
  };
}
