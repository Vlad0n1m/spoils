/**
 * Battery saver (docs/perf/2026-10-21-lag.md): on a 120 Hz phone screen the raid draws at half the panel rate (60 FPS)
 * instead of 120. Every frame costs the same CPU and GPU work, so this halves the load that heats a phone up over a
 * long session ("laggy after a while" — a hot phone throttles its clocks). The picture is the same; only the frame
 * rate changes. Panels at 90 Hz or less are never capped (half of 90 would be 45).
 *
 * The setting is per device, localStorage `extract.power.v1`: "on", "off" or nothing = auto. Auto means on for
 * Android (the Seeker, the dApp Store app, the TWA, Chrome on Android) and off elsewhere. Every storage access is
 * wrapped in try/catch, as in audio/settings.ts. `?fps=max` in the address forces it off for a bench.
 *
 * Kept free of Pixi so the React settings popover can import it; the renderer applies it with attachFrameCap.
 */
import { useCallback, useSyncExternalStore } from "react";

export type PowerSaverPref = "auto" | "on" | "off";

export const POWER_STORAGE_KEY = "extract.power.v1";

export interface PowerKV {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

function defaultStorage(): PowerKV | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadPowerPref(storage: PowerKV | null = defaultStorage()): PowerSaverPref {
  try {
    const v = storage?.getItem(POWER_STORAGE_KEY);
    return v === "on" || v === "off" ? v : "auto";
  } catch {
    return "auto";
  }
}

export function savePowerPref(p: PowerSaverPref, storage: PowerKV | null = defaultStorage()): boolean {
  try {
    if (!storage) return false;
    storage.setItem(POWER_STORAGE_KEY, p);
    return true;
  } catch {
    return false;
  }
}

/** Android browsers and WebViews (the Seeker app, the TWA): the auto default turns the saver on there. */
export function isAndroidUa(ua: string): boolean {
  return /\bAndroid\b/i.test(ua);
}

/** The pref resolved for this device. */
export function powerSaverOn(pref: PowerSaverPref, ua: string, search = ""): boolean {
  if (/(?:^|[?&])fps=max(?:&|$)/.test(search)) return false;
  if (pref === "on") return true;
  if (pref === "off") return false;
  return isAndroidUa(ua);
}

/**
 * Panels at 100 Hz and faster are drawn at half rate: every other vsync. Pixi's own maxFPS drifts on 120 Hz (its
 * remainder carry draws ~3-4 % of frames one vsync early or late — visible judder), so the cap drives the ticker
 * itself: a frame is drawn once 1.5 panel frames have passed since the last drawn one.
 */
export function halvesRate(frameMs: number): boolean {
  return frameMs > 0 && frameMs < 10;
}

/** Draw this vsync? (`frameMs` = the panel's frame time; strict alternation with jitter tolerance.) */
export function shouldDraw(t: number, lastDrawn: number, frameMs: number): boolean {
  return t - lastDrawn >= frameMs * 1.5;
}

/** Median of a few rAF deltas, robust to the odd long frame while the page settles. */
export function medianMs(deltas: readonly number[]): number {
  if (deltas.length === 0) return 0;
  const s = [...deltas].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

// ---------------------------------------------------------------- store

let pref: PowerSaverPref | null = null;
const listeners = new Set<() => void>();

export function getPowerPref(): PowerSaverPref {
  if (pref === null) pref = loadPowerPref();
  return pref;
}

export function setPowerPref(p: PowerSaverPref): void {
  pref = p;
  savePowerPref(p);
  for (const l of listeners) l();
}

export function subscribePower(l: () => void): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/** The saver for this page (pref, user agent, address). */
export function powerSaverActive(): boolean {
  if (typeof window === "undefined") return false;
  return powerSaverOn(getPowerPref(), navigator.userAgent ?? "", window.location.search);
}

/** The part of a Pixi Ticker the cap drives. */
export interface CapTicker {
  readonly started: boolean;
  start(): void;
  stop(): void;
  update(t?: number): void;
}

/**
 * Applies the saver to a Pixi ticker: measures the panel's frame time over the first ~40 frames; on a fast panel with
 * the saver on it stops the ticker's own loop and updates it on every other vsync (again whenever the setting
 * changes). The disposer hands the ticker back to its own loop (a hex hop keeps the Application).
 */
export function attachFrameCap(ticker: CapTicker): () => void {
  if (typeof window === "undefined" || typeof requestAnimationFrame !== "function") return () => {};
  const deltas: number[] = [];
  let frameMs = 0;
  let last = 0;
  let lastDrawn = -Infinity;
  let raf = 0;
  let capping = false;
  let disposed = false;
  const loop = (t: number) => {
    raf = 0;
    if (disposed) return;
    if (frameMs === 0) {
      if (last) deltas.push(t - last);
      last = t;
      if (deltas.length >= 40) {
        frameMs = medianMs(deltas);
        apply();
        if (!capping) return;
      }
    } else if (capping && shouldDraw(t, lastDrawn, frameMs)) {
      lastDrawn = t;
      ticker.update(t);
    }
    raf = requestAnimationFrame(loop);
  };
  const apply = () => {
    if (disposed || frameMs === 0) return;
    const want = powerSaverActive() && halvesRate(frameMs);
    if (want === capping) return;
    capping = want;
    if (want) {
      ticker.stop();
      if (!raf) raf = requestAnimationFrame(loop);
    } else if (!ticker.started) ticker.start();
  };
  raf = requestAnimationFrame(loop);
  const off = subscribePower(apply);
  return () => {
    disposed = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    off();
    if (capping && !ticker.started) ticker.start();
  };
}

// ---------------------------------------------------------------- React

const serverFalse = () => false;

/** `[on, set]` for the settings popover: on = the saver applies on this device now. */
export function usePowerSaver(): [boolean, (on: boolean) => void] {
  const on = useSyncExternalStore(subscribePower, powerSaverActive, serverFalse);
  const set = useCallback((v: boolean) => setPowerPref(v ? "on" : "off"), []);
  return [on, set];
}
