/**
 * Graphics quality (docs/perf/2026-10-21-lag.md «Слабые ПК»): Auto / High / Low, per device, next to Battery saver in
 * the settings popover. Low is for very weak machines and for browsers that draw WebGL without the graphics card
 * (Chrome falls back to SwiftShader — the CPU — when the GPU is blocklisted or acceleration is off):
 *
 *   - renderer resolution 1 instead of up to 1.5 (Retina) — 0.75 on a software renderer (SOFTWARE_RESOLUTION) — and no
 *     antialiasing (MSAA on a CPU renderer is very costly);
 *   - the fog-of-war RT at a third of the screen instead of a half (softer edges, the SAME visible area: the cone, the
 *     awareness disc and the shadow quads are unchanged, and entity alpha is CPU line of sight anyway);
 *   - no purely cosmetic particles: ambient motes / fireflies / leaves / butterflies and the birds; rain keeps falling
 *     with fewer streaks and splashes. Nothing that covers or reveals anything (weather fog banks, night, mist) changes:
 *     what a player can see is identical on High and Low.
 *
 * Antialiasing is fixed when the WebGL context is created, so it changes from the next raid; resolution and the fog RT
 * change at once (renderer.ts applyGfx).
 *
 * Auto starts High and steps down to Low — remembered on this device (`extract.gfx.auto.v1`) — when the raid's p95
 * frame time stays above FRAME_WATCH.LIMIT_MS for FRAME_WATCH.HOLD_MS (FrameWatch), with a one-line toast; and at once
 * when the WebGL renderer is a software one (isSoftwareRenderer, `extract.gfx.soft.v1`), which also shows a dismissible
 * notice on how to turn the graphics card on. A hardware renderer seen later clears the software flag (the player fixed
 * it), so Auto goes back to High unless the frame watch stepped down on its own.
 *
 * Kept free of Pixi so the React settings popover can import it. Every storage access is wrapped in try/catch.
 */
import { useCallback, useSyncExternalStore } from "react";

export type GfxPref = "auto" | "high" | "low";
export type GfxLevel = "high" | "low";

export const GFX_STORAGE_KEY = "extract.gfx.v1";
/** "low" once Auto stepped down on this device after slow frames. */
export const GFX_AUTO_KEY = "extract.gfx.auto.v1";
/** "1" while the last WebGL renderer seen on this device was a software one. */
export const GFX_SOFT_KEY = "extract.gfx.soft.v1";
/** "1" once the software-rendering notice was closed (cleared with the software flag). */
export const GFX_NOTICE_KEY = "extract.gfx.notice.v1";

export interface GfxParams {
  /** Upper bound of the renderer resolution (× devicePixelRatio, never above it). */
  readonly resolutionCap: number;
  readonly antialias: boolean;
  /** Fog-of-war RT size as a fraction of the screen (CSS px). */
  readonly fogRes: number;
  /** Purely cosmetic particle systems (ambient, wildlife). */
  readonly cosmetics: boolean;
  /** Share of the rain streak / splash pools that is created. */
  readonly rainShare: number;
}

export const GFX: Readonly<Record<GfxLevel, GfxParams>> = {
  high: { resolutionCap: 1.5, antialias: true, fogRes: 0.5, cosmetics: true, rainShare: 1 },
  low: { resolutionCap: 1, antialias: false, fogRes: 1 / 3, cosmetics: false, rainShare: 0.35 },
};

/**
 * Low on a software renderer draws at 3/4 of the CSS size (upscaled by the browser): SwiftShader is bound by pixels
 * filled on the CPU, not by the game's JS (bench: main thread ~3 % busy at 10-15 FPS), and 0.75² = 56 % of the pixels.
 */
export const SOFTWARE_RESOLUTION = 0.75;

/** Renderer resolution for a level (× devicePixelRatio, never above it). */
export function resolutionOf(level: GfxLevel, software: boolean, dpr: number): number {
  const d = dpr > 0 ? dpr : 1;
  if (level === "low" && software) return Math.min(SOFTWARE_RESOLUTION, d);
  return Math.min(GFX[level].resolutionCap, d);
}

/** GameSystem ids that only decorate (systems-registry.ts): not created on Low. */
export const COSMETIC_SYSTEMS: ReadonlySet<string> = new Set(["ambient", "wildlife"]);

export interface GfxKV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

function defaultStorage(): GfxKV | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function read(storage: GfxKV | null, k: string): string | null {
  try {
    return storage?.getItem(k) ?? null;
  } catch {
    return null;
  }
}

function write(storage: GfxKV | null, k: string, v: string | null): void {
  try {
    if (!storage) return;
    if (v === null) storage.removeItem(k);
    else storage.setItem(k, v);
  } catch {
    /* storage blocked: this page only */
  }
}

export function loadGfxPref(storage: GfxKV | null = defaultStorage()): GfxPref {
  const v = read(storage, GFX_STORAGE_KEY);
  return v === "high" || v === "low" ? v : "auto";
}

// ---------------------------------------------------------------- detection

/**
 * WebGL renderer strings of software rasterizers: Chrome's SwiftShader (blocklisted GPU or acceleration off, often
 * wrapped by ANGLE: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) …), SwiftShader driver)"), Windows'
 * "Microsoft Basic Render Driver" (no vendor driver installed), Mesa's llvmpipe / softpipe / lavapipe (Linux),
 * "Apple Software Renderer" and any other "Software …" adapter.
 */
const SOFTWARE_RE = /swiftshader|llvmpipe|softpipe|lavapipe|basic render driver|\bsoftware\b/i;

export function isSoftwareRenderer(renderer: string): boolean {
  return !!renderer && SOFTWARE_RE.test(renderer);
}

/** The level for this device: an explicit pref wins; Auto is Low after a step-down or on a software renderer. */
export function resolveGfx(pref: GfxPref, autoLow: boolean, software: boolean): GfxLevel {
  if (pref !== "auto") return pref;
  return autoLow || software ? "low" : "high";
}

// ---------------------------------------------------------------- frame watch

export const FRAME_WATCH = {
  /** p95 of the frame interval above this (ms) counts as a slow second. 60 Hz = 16.7 ms; 25 ms ≈ every 3rd vsync missed. */
  LIMIT_MS: 25,
  /** Slow seconds in a row before Auto steps down. */
  HOLD_MS: 10_000,
  /** Ignored at the start of a raid (texture uploads, the map bake, the intro). */
  WARMUP_MS: 5_000,
  BUCKET_MS: 1_000,
  /** A gap this long is a hidden tab or a stall, not a frame: the run starts over. */
  GAP_MS: 1_000,
} as const;

/** p-quantile of a small array (sorted in place). */
export function quantile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  xs.sort((a, b) => a - b);
  return xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;
}

/**
 * Watches the raid's frame intervals in one-second buckets: `push` returns true once, when HOLD_MS of buckets in a row
 * had a p95 above LIMIT_MS. Pure (time comes in), tested in gfx-quality.test.ts.
 */
export class FrameWatch {
  private startAt = Number.NaN;
  private bucketAt = Number.NaN;
  private readonly frames: number[] = [];
  private slowMs = 0;
  private fired = false;

  constructor(private readonly cfg: { LIMIT_MS: number; HOLD_MS: number; WARMUP_MS: number; BUCKET_MS: number; GAP_MS: number } = FRAME_WATCH) {}

  /** Slow time in a row so far (ms), for the ?perf=1 overlay and tests. */
  get slowRunMs(): number {
    return this.slowMs;
  }

  push(frameMs: number, now: number): boolean {
    if (this.fired) return false;
    if (Number.isNaN(this.startAt)) this.startAt = now;
    if (now - this.startAt < this.cfg.WARMUP_MS) return false;
    if (!(frameMs >= 0) || frameMs > this.cfg.GAP_MS) {
      this.reset(now);
      return false;
    }
    if (Number.isNaN(this.bucketAt)) this.bucketAt = now;
    this.frames.push(frameMs);
    const span = now - this.bucketAt;
    if (span < this.cfg.BUCKET_MS) return false;
    const p95 = quantile(this.frames, 0.95);
    this.frames.length = 0;
    this.bucketAt = now;
    if (p95 > this.cfg.LIMIT_MS) this.slowMs += span;
    else this.slowMs = 0;
    if (this.slowMs >= this.cfg.HOLD_MS) {
      this.fired = true;
      return true;
    }
    return false;
  }

  private reset(now: number): void {
    this.frames.length = 0;
    this.bucketAt = now;
    this.slowMs = 0;
  }
}

// ---------------------------------------------------------------- store

export const STEP_DOWN_TOAST = "Graphics set to Low for smoother play · change it under the speaker button";

interface GfxState {
  pref: GfxPref;
  autoLow: boolean;
  software: boolean;
  noticeClosed: boolean;
  /** One-line toast after Auto stepped down mid-raid (null = none). */
  toast: { text: string; at: number } | null;
}

let st: GfxState | null = null;
let storageOverride: GfxKV | null | undefined;
const listeners = new Set<() => void>();

function storage(): GfxKV | null {
  return storageOverride !== undefined ? storageOverride : defaultStorage();
}

function state(): GfxState {
  if (st) return st;
  const s = storage();
  st = {
    pref: loadGfxPref(s),
    autoLow: read(s, GFX_AUTO_KEY) === "low",
    software: read(s, GFX_SOFT_KEY) === "1",
    noticeClosed: read(s, GFX_NOTICE_KEY) === "1",
    toast: null,
  };
  return st;
}

function emit(next: Partial<GfxState>): void {
  st = { ...state(), ...next };
  for (const l of listeners) l();
}

/** Tests: a fresh store over `kv` (undefined = back to localStorage). */
export function resetGfxStore(kv?: GfxKV | null): void {
  st = null;
  storageOverride = kv;
}

export function subscribeGfx(l: () => void): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function getGfxPref(): GfxPref {
  return state().pref;
}

export function setGfxPref(p: GfxPref): void {
  write(storage(), GFX_STORAGE_KEY, p === "auto" ? null : p);
  emit({ pref: p });
}

/** The level for this page now. */
export function gfxLevel(): GfxLevel {
  const s = state();
  return resolveGfx(s.pref, s.autoLow, s.software);
}

export function gfxParams(): GfxParams {
  return GFX[gfxLevel()];
}

export function softwareRendering(): boolean {
  return state().software;
}

/**
 * renderer.ts, after the WebGL context is up: the renderer string of the game's own context. Returns true when it is
 * a software one. A hardware renderer clears the flag (and the closed notice, so a relapse shows it again).
 */
export function noteRenderer(renderer: string): boolean {
  if (!renderer) return false;
  const soft = isSoftwareRenderer(renderer);
  const s = state();
  if (soft === s.software) return soft;
  write(storage(), GFX_SOFT_KEY, soft ? "1" : null);
  if (!soft) write(storage(), GFX_NOTICE_KEY, null);
  emit(soft ? { software: true } : { software: false, noticeClosed: false });
  return soft;
}

/** Should the frame watch run? Only while Auto is still High. */
export function frameWatchWanted(): boolean {
  const s = state();
  return s.pref === "auto" && gfxLevel() === "high";
}

/** The frame watch fired: Auto steps down for good on this device and says so in one line. */
export function noteSlowFrames(now = Date.now()): void {
  const s = state();
  if (s.pref !== "auto" || s.autoLow) return;
  write(storage(), GFX_AUTO_KEY, "low");
  emit({ autoLow: true, toast: { text: STEP_DOWN_TOAST, at: now } });
}

export function closeSoftwareNotice(): void {
  write(storage(), GFX_NOTICE_KEY, "1");
  emit({ noticeClosed: true });
}

export function clearGfxToast(): void {
  if (state().toast) emit({ toast: null });
}

// ---------------------------------------------------------------- React

const serverAuto = (): GfxPref => "auto";
const serverHigh = (): GfxLevel => "high";
const serverFalse = () => false;
const serverNull = () => null;

/** `[pref, level, set]` for the settings popover. */
export function useGfxQuality(): [GfxPref, GfxLevel, (p: GfxPref) => void] {
  const pref = useSyncExternalStore(subscribeGfx, getGfxPref, serverAuto);
  const level = useSyncExternalStore(subscribeGfx, gfxLevel, serverHigh);
  const set = useCallback((p: GfxPref) => setGfxPref(p), []);
  return [pref, level, set];
}

/** The software-rendering notice is due (software renderer seen, not closed). */
export function useSoftwareNotice(): boolean {
  return useSyncExternalStore(subscribeGfx, () => state().software && !state().noticeClosed, serverFalse);
}

export function useGfxToast(): { text: string; at: number } | null {
  return useSyncExternalStore(subscribeGfx, () => state().toast, serverNull);
}
