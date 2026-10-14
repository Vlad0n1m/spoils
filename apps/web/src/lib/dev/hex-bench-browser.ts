/**
 * WP-6 tile-generation bench in a browser (docs/HEX_BENCH.md §1): main thread vs a Worker, cold vs warm,
 * and how long the page cannot draw meanwhile (rAF gaps). Shared by scripts/bench/tile-gen-phone.html
 * (esbuild bundle, scripts/bench/build.mjs) and the dev page /dev/hex-bench; the Playwright runner
 * (scripts/bench/run-browser.mjs) reads `runTileGenBench`'s result.
 *
 * Order matters: the first tile of a fresh page is the cold path (JIT not warmed) — a phone pays it on
 * its first crossing — so runTileGenBench measures it before anything else.
 */
import {
  finishTile,
  genTile,
  layoutMapIds,
  roundSummary,
  summarize,
  tileCallsInThisRealm,
  timeTile,
  type GenValidate,
  type Summary,
  type TileGenSample,
  type WorkerGenReply,
  type WorkerGenRequest,
} from "./hex-bench";

export interface BrowserEnv {
  ua: string;
  cores: number | null;
  deviceMemoryGb: number | null;
  dpr: number;
  screen: string;
  inIframe: boolean;
  /**
   * `self.origin`: "null" in an opaque origin (an iframe with `sandbox` but no `allow-same-origin`). Not
   * `location.origin`, which always names the URL's origin. In the real iDos frame this answers whether
   * the frame has `allow-same-origin` (HEX_BENCH §5).
   */
  origin: string;
  /** localStorage readable and writable (an opaque origin throws SecurityError). */
  storage: boolean;
  crossOriginIsolated: boolean;
  /** UNMASKED_RENDERER_WEBGL (or RENDERER) of a throw-away WebGL context; null without WebGL. */
  webgl: string | null;
}

export function browserEnv(): BrowserEnv {
  let webgl: string | null = null;
  try {
    const c = document.createElement("canvas");
    const gl = (c.getContext("webgl2") ?? c.getContext("webgl")) as WebGLRenderingContext | null;
    if (gl) {
      const dbg = gl.getExtension("WEBGL_debug_renderer_info");
      webgl = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  } catch {
    webgl = null;
  }
  const nav = navigator as Navigator & { deviceMemory?: number };
  let inIframe = false;
  try {
    inIframe = window.self !== window.top;
  } catch {
    inIframe = true;
  }
  let storage = false;
  try {
    localStorage.setItem("hex-bench-probe", "1");
    localStorage.removeItem("hex-bench-probe");
    storage = true;
  } catch {
    storage = false;
  }
  return {
    ua: navigator.userAgent,
    cores: navigator.hardwareConcurrency ?? null,
    deviceMemoryGb: nav.deviceMemory ?? null,
    dpr: window.devicePixelRatio || 1,
    screen: `${window.screen.width}x${window.screen.height}`,
    inIframe,
    origin: String(self.origin),
    storage,
    crossOriginIsolated: Boolean(window.crossOriginIsolated),
    webgl,
  };
}

/** rAF loop that records the longest gap between frames while something else runs. */
export function watchFrames(): { stop(): { frames: number; maxGapMs: number; over50: number } } {
  let last = performance.now();
  let maxGap = 0;
  let frames = 0;
  let over50 = 0;
  let raf = 0;
  const loop = (t: number) => {
    const gap = t - last;
    last = t;
    frames++;
    if (gap > maxGap) maxGap = gap;
    if (gap > 50) over50++;
    raf = requestAnimationFrame(loop);
  };
  raf = requestAnimationFrame(loop);
  return {
    stop() {
      cancelAnimationFrame(raf);
      const gap = performance.now() - last;
      return { frames, maxGapMs: Math.round(Math.max(maxGap, gap) * 10) / 10, over50 };
    },
  };
}

/** One macrotask + a frame: lets rAF and the network run between samples. */
export function breathe(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve, 0));
  });
}

function byTier(samples: readonly TileGenSample[], pick: (s: TileGenSample) => number): Record<string, Summary> {
  const out: Record<string, Summary> = {};
  for (const t of [...new Set(samples.map((s) => s.tier))].sort((a, b) => a - b)) {
    out[`T${t}`] = roundSummary(summarize(samples.filter((s) => s.tier === t).map(pick)));
  }
  return out;
}

export interface MainRun {
  validate: GenValidate;
  total: Summary;
  gen: Summary;
  hash: Summary;
  finish: Summary;
  byTier: Record<string, Summary>;
  /** Longest frame gap: on the main thread it is the slowest tile — the page freezes meanwhile. */
  maxFrameGapMs: number;
  hashOk: boolean;
}

export async function runMainThread(opts: { mapIds: string[]; validate: GenValidate; rounds: number; onProgress?: (msg: string) => void }): Promise<MainRun> {
  const samples: TileGenSample[] = [];
  const w = watchFrames();
  for (let r = 0; r < opts.rounds; r++) {
    for (const mapId of opts.mapIds) {
      await breathe();
      samples.push(timeTile(mapId, opts.validate).sample);
      opts.onProgress?.(`main ${opts.validate} ${samples.length}`);
    }
  }
  const f = w.stop();
  return {
    validate: opts.validate,
    total: roundSummary(summarize(samples.map((s) => s.totalMs))),
    gen: roundSummary(summarize(samples.map((s) => s.genMs))),
    hash: roundSummary(summarize(samples.map((s) => s.hashMs))),
    finish: roundSummary(summarize(samples.map((s) => s.finishMs))),
    byTier: byTier(samples, (s) => s.totalMs),
    maxFrameGapMs: f.maxGapMs,
    hashOk: samples.every((s) => s.hashOk),
  };
}

/** A worker the bench can talk to (the phone page and the dev page build it differently). */
export type MakeWorker = () => Worker;

/**
 * The MapWorker order of HW §6.9 (HEX_BENCH §5) for the bench pages, so they also run in the iDos iframe:
 * the script URL first, else the same script from a Blob fetched at startup (the bench server sends it with
 * CORS). `ready` decides which one by a handshake: a worker counts once it answers a ping. A constructor
 * exception is not the only refusal: in an opaque-origin iframe (`sandbox` without `allow-same-origin`)
 * Chromium throws SecurityError from `new Worker(url)`, but WebKit constructs the worker and fires `error`
 * on it a millisecond later (HEX_BENCH §5.1) — a bench (or a MapWorker) that only catches the exception
 * waits for the map forever there. `kind()` says which one the pages used; they put it into their JSON.
 */
export function workerFactory(scriptUrl: string): { make: MakeWorker; kind(): "url" | "blob" | null; ready: Promise<void> } {
  let blobUrl: string | null = null;
  let kind: "url" | "blob" | null = null;
  const ready = (async () => {
    try {
      const text = await (await fetch(scriptUrl)).text();
      blobUrl = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
    } catch {
      /* no Blob copy: the URL worker or nothing */
    }
    const blob = blobUrl;
    if (await workerAnswers(() => new Worker(scriptUrl))) kind = "url";
    else if (blob && (await workerAnswers(() => new Worker(blob)))) kind = "blob";
  })();
  const make = () => {
    if (kind === "blob" && blobUrl) return new Worker(blobUrl);
    if (kind === "url") return new Worker(scriptUrl);
    // Before `ready` (or nothing answered): the URL, the Blob copy if the constructor refuses.
    try {
      return new Worker(scriptUrl);
    } catch (err) {
      if (!blobUrl) throw err;
      return new Worker(blobUrl);
    }
  };
  return { make, kind: () => kind, ready };
}

/**
 * Does a worker built by `make` run? It must answer a ping (WorkerGenRequest.ping) within `ms`; a throw, an
 * `error` event or silence is a no.
 */
export function workerAnswers(make: () => Worker, ms = 5000): Promise<boolean> {
  return new Promise((ok) => {
    let w: Worker;
    try {
      w = make();
    } catch {
      return ok(false);
    }
    const end = (v: boolean) => {
      clearTimeout(timer);
      w.terminate();
      ok(v);
    };
    const timer = setTimeout(() => end(false), ms);
    w.onerror = () => end(false);
    w.onmessage = () => end(true);
    const ping: WorkerGenRequest = { id: 0, mapId: "", validate: "none", ping: true };
    w.postMessage(ping);
  });
}

class GenWorker {
  private next = 1;
  private readonly waiting = new Map<number, (r: WorkerGenReply) => void>();
  constructor(readonly worker: Worker) {
    worker.onmessage = (e: MessageEvent<WorkerGenReply>) => {
      const cb = this.waiting.get(e.data.id);
      this.waiting.delete(e.data.id);
      cb?.(e.data);
    };
    // A worker that fails to start (WebKit: a URL worker in an opaque-origin frame) fires `error`: fail every
    // pending request instead of waiting for replies that never come.
    worker.onerror = (e: ErrorEvent) => {
      e.preventDefault();
      for (const [id, cb] of this.waiting) cb({ id, error: `worker error event${e.message ? `: ${e.message}` : ""}` });
      this.waiting.clear();
    };
  }
  gen(mapId: string, validate: GenValidate): Promise<WorkerGenReply> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, (r) => (r.error ? reject(new Error(r.error)) : resolve(r)));
      const msg: WorkerGenRequest = { id, mapId, validate };
      this.worker.postMessage(msg);
    });
  }
  close() {
    this.worker.terminate();
  }
}

export interface WorkerRun {
  validate: GenValidate;
  /** Post → MapData usable on the main thread (reply + finishTile there). */
  roundTrip: Summary;
  /** generateTile + mapHash inside the worker. */
  workerGen: Summary;
  /** Round trip minus the worker's own time: messaging, structured clone (serialize + deserialize). */
  clone: Summary;
  /** finishTile on the main thread after the clone (collision + bush index). */
  mainFinish: Summary;
  byTier: Record<string, Summary>;
  /** Longest frame gap while the worker generated: what the player in tile A sees during prefetch. */
  maxFrameGapMs: number;
  framesOver50: number;
  hashOk: boolean;
}

export async function runWorker(opts: { makeWorker: MakeWorker; mapIds: string[]; validate: GenValidate; rounds: number; onProgress?: (msg: string) => void }): Promise<WorkerRun> {
  const gw = new GenWorker(opts.makeWorker());
  try {
    await gw.gen(opts.mapIds[0]!, opts.validate); // warm-up (the cold worker is measured separately)
    const rows: Array<{ s: TileGenSample; rt: number; clone: number; fin: number }> = [];
    const w = watchFrames();
    for (let r = 0; r < opts.rounds; r++) {
      for (const mapId of opts.mapIds) {
        await breathe();
        const t0 = performance.now();
        const rep = await gw.gen(mapId, opts.validate);
        const t1 = performance.now();
        const fin = finishTile(rep.map!);
        const t2 = performance.now();
        const s = rep.sample!;
        rows.push({ s, rt: t2 - t0, clone: Math.max(0, t1 - t0 - s.totalMs), fin: t2 - t1 });
        opts.onProgress?.(`worker ${opts.validate} ${rows.length}`);
      }
    }
    const f = w.stop();
    return {
      validate: opts.validate,
      roundTrip: roundSummary(summarize(rows.map((r) => r.rt))),
      workerGen: roundSummary(summarize(rows.map((r) => r.s.totalMs))),
      clone: roundSummary(summarize(rows.map((r) => r.clone))),
      mainFinish: roundSummary(summarize(rows.map((r) => r.fin))),
      byTier: byTier(rows.map((r) => ({ ...r.s, totalMs: r.rt })), (s) => s.totalMs),
      maxFrameGapMs: f.maxGapMs,
      framesOver50: f.over50,
      hashOk: rows.every((r) => r.s.hashOk),
    };
  } finally {
    gw.close();
  }
}

export interface ColdRun {
  /**
   * First tile of the page on the main thread (cold JIT), generate + hash + finish — cold only when
   * `mainWarmCalls` is 0. On the dev page a second "Tiles" press, or hops / crowd frames first (they run
   * finishTile here), warm it: then it is not a cold number.
   */
  mainFirstMs: number;
  /** genTile + finishTile calls this page's main thread made before the cold sample (0 = really cold). */
  mainWarmCalls: number;
  mainFirstMapId: string;
  /** new Worker → first MapData usable on the main thread: script load + parse + cold JIT + clone. */
  workerFirstMs: number;
  workerFirstGenMs: number;
  workerFirstMapId: string;
}

export async function coldRun(makeWorker: MakeWorker, mainMapId: string, workerMapId: string, validate: GenValidate): Promise<ColdRun> {
  const mainWarmCalls = tileCallsInThisRealm();
  const t0 = performance.now();
  timeTile(mainMapId, validate);
  const mainFirstMs = performance.now() - t0;
  await breathe();
  const w0 = performance.now();
  const gw = new GenWorker(makeWorker());
  try {
    const rep = await gw.gen(workerMapId, validate);
    finishTile(rep.map!);
    return {
      mainFirstMs: Math.round(mainFirstMs * 10) / 10,
      mainWarmCalls,
      mainFirstMapId: mainMapId,
      workerFirstMs: Math.round((performance.now() - w0) * 10) / 10,
      workerFirstGenMs: Math.round(rep.sample!.totalMs * 10) / 10,
      workerFirstMapId: workerMapId,
    };
  } finally {
    gw.close();
  }
}

export interface TileGenBenchOpts {
  makeWorker: MakeWorker;
  rounds?: number;
  /** Validate modes of the warm runs (default basic — today's generateMap — and none). */
  modes?: GenValidate[];
  /** Fewer tiles for a quick look (default: all 27 of s1a). */
  tiles?: number;
  onProgress?: (msg: string) => void;
}

export interface TileGenBenchResult {
  env: BrowserEnv;
  /** Which worker the page could start (workerFactory): the script URL or its Blob copy. */
  workerKind?: "url" | "blob" | null;
  at: string;
  tiles: number;
  rounds: number;
  cold: ColdRun;
  main: MainRun[];
  worker: WorkerRun[];
}

/** The whole tile bench of one page load (cold first, then warm main thread and worker runs). */
export async function runTileGenBench(opts: TileGenBenchOpts): Promise<TileGenBenchResult> {
  const all = layoutMapIds();
  const ids = all.slice(0, Math.max(1, Math.min(all.length, opts.tiles ?? all.length)));
  const rounds = opts.rounds ?? 1;
  const modes = opts.modes ?? ["basic", "none"];
  // Cold: a T2 tile on the main thread, a T1 tile in the worker (both among the heavier tiers).
  const cold = await coldRun(opts.makeWorker, all.find((m) => m.endsWith("/2/0")) ?? all[0]!, all[0]!, "basic");
  opts.onProgress?.("cold done");
  const main: MainRun[] = [];
  const worker: WorkerRun[] = [];
  for (const v of modes) main.push(await runMainThread({ mapIds: ids, validate: v, rounds, onProgress: opts.onProgress }));
  for (const v of modes) worker.push(await runWorker({ makeWorker: opts.makeWorker, mapIds: ids, validate: v, rounds, onProgress: opts.onProgress }));
  return { env: browserEnv(), at: new Date().toISOString(), tiles: ids.length, rounds, cold, main, worker };
}

export interface WorkerProbe {
  origin: string;
  inIframe: boolean;
  storage: boolean;
  /** new Worker(script URL) → one tile back: "ok <ms>" or the error. */
  url: string;
  /** The same script through fetch → Blob → object URL (works where the URL worker does not, e.g. an opaque origin). */
  blob: string;
  webgl: string | null;
  /** A game sprite into WebGL (texImage2D): loaded as the game loads it today, and with CORS. */
  sprites: SpriteUploadProbe;
}

export interface SpriteUploadProbe {
  /** `new Image()` without crossOrigin (apps/web/src/game/sprite-cache.ts, entities.ts IconCache): "ok" or the error. */
  plain: string;
  /** `crossOrigin = "anonymous"` (the sprite host must answer with Access-Control-Allow-Origin): "ok" or the error. */
  cors: string;
}

function loadImage(src: string, crossOrigin: string | null): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (crossOrigin !== null) img.crossOrigin = crossOrigin;
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`image did not load (${crossOrigin === null ? "no CORS" : "CORS"})`));
    img.src = src;
  });
}

/**
 * Can this document put a game sprite into WebGL? In an opaque origin every image is cross-origin, the
 * same host included, so texImage2D of an image loaded without CORS throws SecurityError: the game's
 * sprites then cannot be drawn at all, whatever happens to the worker (HEX_BENCH §5).
 */
export async function probeSpriteUpload(spriteUrl: string): Promise<SpriteUploadProbe> {
  const one = async (crossOrigin: string | null): Promise<string> => {
    try {
      const img = await loadImage(`${spriteUrl}${spriteUrl.includes("?") ? "&" : "?"}probe=${crossOrigin ?? "plain"}`, crossOrigin);
      const c = document.createElement("canvas");
      const gl = (c.getContext("webgl2") ?? c.getContext("webgl")) as WebGLRenderingContext | null;
      if (!gl) return "error: no WebGL";
      try {
        const tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        const err = gl.getError();
        return err === gl.NO_ERROR ? "ok" : `error: GL ${err}`;
      } finally {
        gl.getExtension("WEBGL_lose_context")?.loseContext();
      }
    } catch (err) {
      return `error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`.slice(0, 200);
    }
  };
  return { plain: await one(null), cors: await one("anonymous") };
}

/**
 * Bench pages only: from now on every `new Image()` of the page asks for CORS (`crossOrigin =
 * "anonymous"`, set before `src`). It stands in for the fix WP-9 needs if the client must run in an opaque
 * origin (HEX_BENCH §5): the game's loaders (sprite-cache.ts, entities.ts IconCache) set no crossOrigin,
 * and WebGL refuses such images there. The sprite host must answer with Access-Control-Allow-Origin (the
 * bench server does). The game code is not touched.
 */
export function corsImages(): void {
  const Native = window.Image;
  const CorsImage = function (width?: number, height?: number): HTMLImageElement {
    const img = new Native(width, height);
    img.crossOrigin = "anonymous";
    return img;
  } as unknown as typeof Image;
  CorsImage.prototype = Native.prototype;
  window.Image = CorsImage;
}

async function probeOne(make: () => Worker, mapId: string): Promise<string> {
  const t0 = performance.now();
  let gw: GenWorker | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    gw = new GenWorker(make());
    // Cleared below: a timeout left running rejected 20 s later with nobody listening (an unhandled
    // rejection in the page's error log, which the runners record).
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), 20_000);
    });
    await Promise.race([gw.gen(mapId, "none"), timeout]);
    return `ok ${Math.round(performance.now() - t0)}`;
  } catch (err) {
    return `error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`.slice(0, 200);
  } finally {
    clearTimeout(timer);
    gw?.close();
  }
}

/**
 * Can this document run the map worker (HW §6.9: "if the iframe gives no worker — generate on the main
 * thread under the transition screen")? Tries the script URL, then a Blob copy of it.
 */
export async function probeWorkers(scriptUrl: string, spriteUrl: string, mapId = layoutMapIds()[0]!): Promise<WorkerProbe> {
  const url = await probeOne(() => new Worker(scriptUrl), mapId);
  let blobUrl: string | null = null;
  let blob: string;
  try {
    const text = await (await fetch(scriptUrl)).text();
    blobUrl = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
    const u = blobUrl;
    blob = await probeOne(() => new Worker(u), mapId);
  } catch (err) {
    blob = `error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`.slice(0, 200);
  } finally {
    if (blobUrl) URL.revokeObjectURL(blobUrl);
  }
  const env = browserEnv();
  return { origin: env.origin, inIframe: env.inIframe, storage: env.storage, url, blob, webgl: env.webgl, sprites: await probeSpriteUpload(spriteUrl) };
}

/** genTile re-exported for pages that only want one tile. */
export { genTile };
