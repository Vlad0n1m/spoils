/**
 * DOM panels over the canvas that the canvas's edge markers keep out of: the off-screen arrows of party
 * mates (party.ts) and of the first-raid quest (quest-marks.ts), and the damage wedges (damage-edge.ts).
 * Today that is the first-raid quest panel (components/tutorial-overlay.tsx) on the left edge and, on
 * desktop, the bottom bar (components/hud.tsx); the minimap and the touch HUD bars are drawn by known
 * rules (party.ts arrowObstacles) and need no report. Panels report through components/use-hud-panel.ts.
 *
 * A panel reports its rect (screen px of the canvas, margin included) while it is shown and null once
 * it is hidden; the systems re-read the list when `hudPanelsVersion()` changes, so a frame costs one
 * number compare.
 */

import type { ScreenRect } from "./party";

/** Room around a reported panel (px): an arrow's label sits up to ~20 px from its tip. */
export const HUD_PANEL_MARGIN_PX = 16;

const panels = new Map<string, ScreenRect>();
let list: ScreenRect[] = [];
let version = 0;

/** Where a DOM element's client rect `r` sits in the canvas (`frame`: the client rect of the box the canvas fills), widened by `padX` left and right. */
export function panelRectIn(
  r: { left: number; top: number; right: number; bottom: number },
  frame: { left: number; top: number },
  padX = 0,
): ScreenRect {
  return { x0: r.left - frame.left - padX, y0: r.top - frame.top, x1: r.right - frame.left + padX, y1: r.bottom - frame.top };
}

/** Report panel `id`'s rect (canvas px, without the margin), or null when it is not on screen. */
export function setHudPanel(id: string, r: ScreenRect | null): void {
  const m = HUD_PANEL_MARGIN_PX;
  const next = r && r.x1 > r.x0 && r.y1 > r.y0 ? { x0: r.x0 - m, y0: r.y0 - m, x1: r.x1 + m, y1: r.y1 + m } : null;
  const prev = panels.get(id);
  if (!next && !prev) return;
  if (next && prev && next.x0 === prev.x0 && next.y0 === prev.y0 && next.x1 === prev.x1 && next.y1 === prev.y1) return;
  if (next) panels.set(id, next);
  else panels.delete(id);
  list = [...panels.values()];
  version++;
}

/** The reported panels (with their margin); the array is replaced, never mutated. */
export function hudPanelRects(): readonly ScreenRect[] {
  return list;
}

/** Panel `id`'s rect as reported (without the margin), or null when it is not on screen. */
export function hudPanel(id: string): ScreenRect | null {
  const r = panels.get(id);
  const m = HUD_PANEL_MARGIN_PX;
  return r ? { x0: r.x0 + m, y0: r.y0 + m, x1: r.x1 - m, y1: r.y1 - m } : null;
}

/** Bumped on every change of hudPanelRects(). */
export function hudPanelsVersion(): number {
  return version;
}

/** A room switch (raid-reset.ts): forget every report; the panels still shown report again when they re-show. */
export function clearHudPanels(): void {
  if (panels.size === 0) return;
  panels.clear();
  list = [];
  version++;
}
