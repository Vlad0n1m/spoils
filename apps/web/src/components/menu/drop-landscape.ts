import { isPortraitViewport, lockLandscape } from "@/game/orientation";

type FullscreenTarget = HTMLElement & { requestFullscreen?: (o?: FullscreenOptions) => Promise<void> | void };

/**
 * PLAY on a phone (FTUE 11.10, the iDos client first): fullscreen, then the landscape lock, from inside
 * the tap itself (browsers only grant fullscreen to a user gesture). The iDos client mounts no
 * LandscapeGuard, and idosgames.com's frame allows both, so this is where its phones get them; on
 * spoils.gg it re-enters fullscreen after the player left it. Installed apps (the Android TWA) are
 * fullscreen already. Every refusal is ignored: iPhone Safari has neither API, so the menu waits for
 * the player to turn the phone instead (needsTurn).
 */
export function requestGameFullscreen(): void {
  if (typeof document === "undefined" || document.fullscreenElement) return;
  if (window.matchMedia?.("(display-mode: fullscreen), (display-mode: standalone)").matches) return;
  const el = document.documentElement as FullscreenTarget;
  if (typeof el.requestFullscreen !== "function") return;
  try {
    const p = el.requestFullscreen({ navigationUI: "hide" });
    if (p && typeof p.then === "function") p.then(lockLandscape, () => {});
    else lockLandscape();
  } catch {
    /* not allowed here (a frame without allowfullscreen): play on as is */
  }
}

/** A touch device held upright right now: the drop waits for landscape (the raid is landscape only). */
export function needsTurn(touch: boolean): boolean {
  return touch && typeof window !== "undefined" && isPortraitViewport(window.innerWidth, window.innerHeight);
}
