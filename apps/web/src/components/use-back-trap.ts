"use client";

import { useEffect, useRef } from "react";

/** history.state key of the raid screen's own entry. */
const TRAP_KEY = "spoilsRaidBack";
/** The deferred removal of a cleanup, cancelled when the effect runs again (StrictMode). */
let removal: number | undefined;

function trapOnTop(): boolean {
  const s: unknown = window.history.state;
  return !!s && typeof s === "object" && (s as Record<string, unknown>)[TRAP_KEY] === true;
}

function pushTrap() {
  // Same URL; Next (and the iDos shell's nav shim) keep their own fields next to ours.
  window.history.pushState({ [TRAP_KEY]: true }, "", window.location.href);
}

/**
 * Browser Back (and the Android back gesture) during a raid. The raid lives inside /play, so a Back
 * used to leave the page and the raider with it, without a word (FTUE G4.2). While mounted, the raid
 * screen keeps one history entry of its own on top (same URL): Back pops it, `onBack` decides what
 * happens (raid-screen.ts backPressAction), and the entry goes back on for the next press. On
 * unmount it is taken off again when it is still on top, so the lobby's own Back keeps working.
 */
export function useBackTrap(onBack: () => void): void {
  const cb = useRef(onBack);
  useEffect(() => {
    cb.current = onBack;
  });
  useEffect(() => {
    // StrictMode runs cleanup + effect back to back: the second run cancels the first one's removal
    // and finds the entry still on top.
    window.clearTimeout(removal);
    if (!trapOnTop()) pushTrap();
    const onPop = () => {
      // Forward onto our own entry again: nothing was left.
      if (trapOnTop()) return;
      pushTrap();
      cb.current();
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      removal = window.setTimeout(() => {
        removal = undefined;
        if (trapOnTop()) window.history.back();
      }, 0);
    };
  }, []);
}
