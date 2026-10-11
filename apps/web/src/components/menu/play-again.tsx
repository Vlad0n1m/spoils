"use client";

import { useEffect, useRef } from "react";
import { useLobby, useNow, usePlay } from "@/lib/lobby/lobby-context";
import { playAgainStep } from "@/lib/raid-screen";

/**
 * "Play again" from the result screen (match-outcome-overlay.tsx), run in the menu: the battle closes,
 * the menu comes back and reloads its data, and this presses the lobby's PLAY for the player — the
 * very gate of the big button (play-controller press()), so a closed entry arms for the next map, a
 * join error shows on PLAY, and so on. `request` changes per press (null = none yet). Renders nothing.
 */
export function PlayAgain({ request }: { request: number | null }) {
  const { state, press } = usePlay();
  const { me, reloadMe, stash } = useLobby();
  const now = useNow();
  const pending = useRef<{ seq: number; me: unknown; at: number; reloadAt: number } | null>(null);
  const seen = useRef<number | null>(null);

  useEffect(() => {
    if (request === null || request === seen.current) return;
    seen.current = request;
    pending.current = { seq: request, me, at: Date.now(), reloadAt: -Infinity };
    // Only a new request starts a run; `me` is its baseline (an answer after it is "fresh").
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request]);

  useEffect(() => {
    const p = pending.current;
    if (!p) return;
    const t = Date.now();
    const step = playAgainStep(state, me !== p.me, t - p.at, t - p.reloadAt);
    if (step === "wait") return;
    if (step === "reload") {
      p.reloadAt = t;
      void reloadMe();
      void stash.reload();
      return;
    }
    pending.current = null;
    if (step === "press") press();
  }, [request, state, me, now, press, reloadMe, stash]);

  return null;
}
