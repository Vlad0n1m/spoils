/**
 * Screen geometry shared by the canvas HUD (minimap.ts, world-events.ts), the React HUD
 * (components/hud.tsx, tutorial-overlay.tsx) and the touch button layout (touch-controls.ts). Pure:
 * no Pixi, so the React HUD can place the extract pill next to the minimap and keep the quest panel
 * off the move stick without pulling the renderer in.
 */

/** Minimap is drawn at this size and scaled to the layout size. */
export const MINIMAP_BASE = 200;
/** Gap between the minimap and the top-right corner (px). */
export const MINIMAP_MARGIN = 16;

/**
 * Laid-out minimap side (px) for a screen; it sits MINIMAP_MARGIN from the top-right corner. Short
 * screens (landscape phones, < 480 px tall) go down to 100 px so more of the world stays visible.
 */
export function minimapSize(screenW: number, screenH: number): number {
  return Math.max(screenH < 480 ? 100 : 120, Math.min(MINIMAP_BASE, Math.min(screenW, screenH) * 0.24));
}

/** HUD v3 extract pill (top edge, left of the minimap): widest it gets on touch / desktop (px). */
export const EXTRACT_PILL_MAX_W = 228;
export const EXTRACT_PILL_MAX_W_DESKTOP = 300;
/** …and the bottom of it on touch (top 12 px + 32 px tall). */
export const EXTRACT_PILL_BOTTOM_TOUCH = 44;

/**
 * Desktop bottom bar as a HUD panel (hud-panels.ts): widened by this much each side (+ the panel
 * margin), since an edge arrow sliding along the bottom edge carries its label centred near its tip:
 * up to ≈ 70 px half-width ("Marked crate · 120 m") and up to 30 px further toward the screen centre
 * (quest-marks.ts LABEL_PX), i.e. toward the bar.
 */
export const BAR_ARROW_PAD_PX = 84;

/** Touch stick travel in CSS px for full deflection (touch-controls.ts). */
export const STICK_RADIUS = 48;

/**
 * Where the left thumb lands to start the floating move stick: the bottom-left corner. No button
 * may sit there, or a thumb that goes down to move taps a medkit instead.
 */
export function thumbZone(w: number, h: number): { w: number; h: number } {
  return { w: Math.round(Math.max(136, Math.min(200, 0.19 * w))), h: Math.round(Math.max(140, Math.min(210, 0.4 * h))) };
}

/** The aim stick rests deeper in its corner than the move stick, so the action cluster fits around it. */
const AIM_CORNER = 0.8;

/**
 * Rest mark of each stick (mount px): the middle of its thumb corner, at least one stick radius plus
 * a margin from the screen edges. A stick sits here, faint and labelled, while no finger holds it.
 */
export function stickRest(side: "left" | "right", w: number, h: number): { x: number; y: number } {
  const tz = thumbZone(w, h);
  const m = STICK_RADIUS + 14;
  const x = Math.max(m, (side === "left" ? tz.w : AIM_CORNER * tz.w) / 2);
  const y = Math.min(h - m, h - (side === "left" ? tz.h : AIM_CORNER * tz.h) / 2);
  return { x: side === "left" ? x : w - x, y };
}
