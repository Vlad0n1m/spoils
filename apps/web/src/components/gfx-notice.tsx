"use client";

/**
 * Weak-PC notices (game/gfx-quality.ts, docs/perf/2026-10-21-lag.md «Слабые ПК»), in the raid (battle-screen.tsx) and
 * the lobby (main-menu.tsx):
 *
 *   - the browser draws WebGL without the graphics card (SwiftShader & co.): a small card that says so and how to turn
 *     acceleration on; closed with "Got it", remembered on this device until a hardware renderer is seen again;
 *   - Auto stepped down to Low after slow frames: a one-line toast for a few seconds (the menu toast's look).
 */
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { clearGfxToast, closeSoftwareNotice, useGfxToast, useSoftwareNotice } from "../game/gfx-quality";

const TOAST_MS = 5000;

export const SOFTWARE_NOTICE = {
  title: "Your browser is drawing the game without the graphics card",
  body: "That makes it slow, so graphics are set to Low.",
  steps: [
    "Chrome or Edge: Settings → System → turn on “Use graphics acceleration when available”, then restart the browser.",
    "Update your graphics drivers from the PC or graphics card maker.",
  ],
} as const;

export function GfxNotices({ hidden = false }: { hidden?: boolean }) {
  const soft = useSoftwareNotice();
  const toast = useGfxToast();

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(clearGfxToast, Math.max(0, TOAST_MS - (Date.now() - toast.at)));
    return () => window.clearTimeout(t);
  }, [toast]);

  if (hidden || typeof document === "undefined" || (!soft && !toast)) return null;

  // A portal: the lobby's bars and panels make stacking contexts a fixed overlay inside them cannot rise above.
  return createPortal(
    <div className="pointer-events-none fixed inset-x-0 top-[calc(max(0.75rem,var(--safe-t,0px))+3.5rem)] z-[66] flex flex-col items-center gap-2 pl-[max(0.75rem,var(--safe-l,0px))] pr-[max(0.75rem,var(--safe-r,0px))]">
      {soft && (
        <div
          className="toon-panel pointer-events-auto w-full max-w-md bg-[#161b28]/95 p-4 text-white animate-pop-in motion-reduce:animate-none"
          role="status"
          aria-live="polite"
        >
          <p className="toon-text-thin text-base tracking-wide text-amber-300">{SOFTWARE_NOTICE.title}</p>
          <p className="font-body mt-1 text-sm text-white/80">{SOFTWARE_NOTICE.body}</p>
          <ul className="font-body mt-2 flex list-disc flex-col gap-1 pl-5 text-sm text-white/80">
            {SOFTWARE_NOTICE.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
          <button type="button" onClick={closeSoftwareNotice} className="toon-btn mt-3 min-h-10 w-full text-base tracking-wide">
            Got it
          </button>
        </div>
      )}
      {toast && (
        <p
          key={toast.at}
          className="font-body rounded-2xl border-[3px] border-black bg-white px-4 py-2.5 text-sm font-bold text-black shadow-[0_4px_0_#000] animate-pop-in motion-reduce:animate-none"
          role="status"
          aria-live="polite"
        >
          {toast.text}
        </p>
      )}
    </div>,
    document.body,
  );
}

export default GfxNotices;
