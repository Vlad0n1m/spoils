"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { keepLandscape, landscapeRequired, lockLandscape, releaseLandscape } from "@/game/orientation";
import { reloadOnChunkError } from "@/lib/chunk-reload";
import { RotateOverlay, usePortrait } from "./rotate-overlay";
import { useTouchMode } from "./use-touch-mode";

/**
 * Landscape on phones in the game only (/play: lobby, menus and raid alike; landscapeRequired): there
 * it asks for the landscape lock, and on the first tap of a browser tab (not the installed app) goes
 * fullscreen, where Android Chrome honours the lock; a phone held upright anyway gets the "rotate your
 * phone" cover over everything. Every other page reads in portrait (Vlad 11.10), and leaving the game
 * drops the lock. App-wide, it also reloads once when a lazy chunk from a previous deploy is gone.
 */
export function LandscapeGuard() {
  const touch = useTouchMode();
  const portrait = usePortrait();
  const game = landscapeRequired(usePathname());

  useEffect(() => {
    const onRejection = (e: PromiseRejectionEvent) => {
      if (reloadOnChunkError(e.reason)) e.preventDefault();
    };
    const onError = (e: ErrorEvent) => {
      reloadOnChunkError(e.error ?? e.message);
    };
    window.addEventListener("unhandledrejection", onRejection);
    window.addEventListener("error", onError);
    return () => {
      window.removeEventListener("unhandledrejection", onRejection);
      window.removeEventListener("error", onError);
    };
  }, []);

  useEffect(() => {
    if (!touch || !game) return;
    const stopLock = keepLandscape();
    const stop = () => {
      stopLock();
      releaseLandscape();
    };
    const standalone = window.matchMedia?.("(display-mode: fullscreen), (display-mode: standalone)").matches ?? false;
    if (standalone) return stop;
    const goFullscreen = () => {
      const el = document.documentElement as HTMLElement & { requestFullscreen?: (o?: FullscreenOptions) => Promise<void> };
      if (document.fullscreenElement || typeof el.requestFullscreen !== "function") return;
      el.requestFullscreen({ navigationUI: "hide" }).then(lockLandscape).catch(() => {});
    };
    window.addEventListener("pointerup", goFullscreen, { once: true });
    return () => {
      stop();
      window.removeEventListener("pointerup", goFullscreen);
    };
  }, [touch, game]);

  return touch && game && portrait ? <RotateOverlay fixed /> : null;
}
