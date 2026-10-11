"use client";

import { useEffect, useRef, type RefObject } from "react";
import { panelRectIn, setHudPanel } from "@/game/hud-panels";

/**
 * Reports the rect of `ref` to the canvas's edge markers (game/hud-panels.ts: party and quest arrows,
 * damage wedges) as panel `id` while `shown`, again on every resize or `layout` change, and withdraws
 * it once hidden or unmounted. The rect is in canvas px: measured from `frame()` (default: the
 * element's offsetParent), which must be the box the full-bleed canvas fills. `padX` widens it left and
 * right, for a panel along the top or bottom edge: an arrow sliding along that edge carries its label
 * centred on its tip, so the label would reach this far into the panel.
 */
export function useHudPanel(
  id: string,
  ref: RefObject<HTMLElement | null>,
  shown: boolean,
  layout: string,
  opts: { padX?: number; frame?: () => Element | null } = {},
): void {
  const { padX = 0 } = opts;
  // Latest `frame` without re-running the effect for a new closure on every render.
  const frameRef = useRef(opts.frame);
  frameRef.current = opts.frame;
  useEffect(() => {
    const el = ref.current;
    if (!shown || !el) return;
    const report = () => {
      const box = (frameRef.current?.() ?? el.offsetParent ?? document.documentElement).getBoundingClientRect();
      setHudPanel(id, panelRectIn(el.getBoundingClientRect(), box, padX));
    };
    report();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(report);
    ro?.observe(el);
    window.addEventListener("resize", report);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", report);
      setHudPanel(id, null);
    };
  }, [id, ref, shown, layout, padX]);
}
