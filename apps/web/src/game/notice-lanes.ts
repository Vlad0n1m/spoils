/**
 * Screen notices on a short landscape phone (Vlad 13.10: the drop-in card, the zone, event and
 * objective toasts covered the raider and the bottom bar). Below COMPACT_H the canvas notices shrink
 * and keep to two lanes clear of the raider at the centre: the zone toast above (fullmap.ts
 * zoneToastY), and the drop-in card (intro.ts), the event toasts (world-events.ts) and the objective
 * toasts (objectives.ts) in the bottom lane, just over the touch bottom bar. The bottom lane shows
 * one thing at a time: the drop-in card holds it, event toasts queue behind it.
 */

import { hudPanel } from "./hud-panels";

/** Shorter screens get the compact notices (the touch HUD's own threshold). */
export const COMPACT_H = 480;
/** The compact notices' scale. */
export const COMPACT_SCALE = 0.6;
/** Touch: the bottom bar (hud.tsx, scaled to 78 %) and a gap: the bottom lane ends this far up. */
export const BOTTOM_LANE_GAP = 74;
/** Desktop: the gap over the reported bottom bar (hud-panels.ts "hud-bottom-bar"). */
const BAR_GAP = 8;

export function compactScreen(h: number): boolean {
  return h < COMPACT_H;
}

/** Screen y of the bottom lane's lower edge: over the desktop bar while it reports, else over the touch bar. */
export function bottomLaneBottom(h: number): number {
  const bar = hudPanel("hud-bottom-bar");
  return bar ? Math.min(h - BOTTOM_LANE_GAP, bar.y0 - BAR_GAP) : h - BOTTOM_LANE_GAP;
}

let busyUntil = 0;

/** The drop-in card holds the bottom lane until `untilMs` (performance.now clock). */
export function holdBottomLane(untilMs: number): void {
  busyUntil = untilMs;
}

export function bottomLaneBusy(nowMs: number): boolean {
  return nowMs < busyUntil;
}
