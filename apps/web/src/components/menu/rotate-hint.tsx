"use client";

import { useEffect, useRef } from "react";
import { useTurnHint } from "@/components/rotate-overlay";

/**
 * "Turn your phone sideways" before the drop (FTUE 11.10): PLAY pressed on a phone held upright (iPhone
 * has no landscape lock; the iDos client's lobby works in portrait) waits here instead of landing the
 * raider on the map under the raid's rotate cover. The menu drops in by itself once the screen is
 * landscape; Cancel (or Escape) keeps the player in the lobby. With the orientation locked nothing
 * turns, so the same "Screen won't turn?" line as the raid's cover says how to unlock it.
 */
export function RotateHint({ onCancel }: { onCancel: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const turnHint = useTurnHint();
  useEffect(() => {
    cancel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div
      className="fixed inset-0 z-[95] grid place-items-center bg-black/75 p-4 pl-[max(1rem,var(--safe-l))] pr-[max(1rem,var(--safe-r))]"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="rotate-hint-title"
    >
      <div className="toon-panel w-full max-w-xs bg-[#161b28] p-5 text-center animate-pop-in motion-reduce:animate-none">
        <style>{`@keyframes spoils-turn{0%,25%{transform:rotate(0)}65%,100%{transform:rotate(-90deg)}}.spoils-turn{animation:spoils-turn 2.2s ease-in-out infinite}@media (prefers-reduced-motion:reduce){.spoils-turn{animation:none;transform:rotate(-90deg)}}`}</style>
        <svg viewBox="0 0 64 64" className="spoils-turn mx-auto h-16 w-16" aria-hidden>
          <rect x="20" y="8" width="24" height="44" rx="5" fill="none" stroke="#000" strokeWidth="7" />
          <rect x="20" y="8" width="24" height="44" rx="5" fill="none" stroke="#fff" strokeWidth="3.5" />
          <path d="M28 46h8" stroke="#ccff00" strokeWidth="3.5" strokeLinecap="round" />
        </svg>
        <p id="rotate-hint-title" className="toon-text mt-3 text-2xl tracking-wide text-zooa-lime">
          Turn your phone sideways
        </p>
        <p className="font-body mt-2 text-sm text-white/80">The raid plays in landscape. You&apos;ll drop in as soon as you turn it.</p>
        <p className="font-body mt-2 text-xs text-white/60">{turnHint}</p>
        <button
          ref={cancel}
          type="button"
          onClick={onCancel}
          className="font-body mt-4 min-h-11 w-full rounded-xl text-sm font-semibold text-white/75 underline-offset-4 hover:text-white hover:underline focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
