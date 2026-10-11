/**
 * Landscape only on phones in the game (the raid's HUD, sticks and camera, and the lobby's menu, are
 * laid out for it): the web manifest and the TWA ask for landscape, lockLandscape() asks the browser
 * again when a raid starts or the page goes fullscreen, and a "rotate your phone" cover sits over the
 * game while a touch device is held upright anyway (the lock is refused outside fullscreen / installed
 * apps, and iOS has no lock at all). Every other page (landing, news, auth, alpha, economy…) reads
 * in portrait too (Vlad 11.10): landscapeRequired() names the game's paths.
 */

/** A viewport this shape gets the rotate overlay on a touch device. */
export function isPortraitViewport(w: number, h: number): boolean {
  return w > 0 && h > 0 && h > w;
}

/** The pages that need a phone held sideways: the game at /play (lobby and raid). */
export function landscapeRequired(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return pathname === "/play" || pathname.startsWith("/play/");
}

type LockableOrientation = ScreenOrientation & { lock?: (o: string) => Promise<void>; unlock?: () => void };

/** Ask for landscape; every refusal (no API, not fullscreen, not allowed) is silently ignored. */
export function lockLandscape(): void {
  if (typeof screen === "undefined") return;
  const o = screen.orientation as LockableOrientation | undefined;
  if (!o || typeof o.lock !== "function") return;
  try {
    o.lock("landscape").catch(() => {});
  } catch {
    /* older engines throw synchronously */
  }
}

/** Drop the landscape lock (leaving the game for a page that reads in portrait); never throws. */
export function releaseLandscape(): void {
  if (typeof screen === "undefined") return;
  const o = screen.orientation as LockableOrientation | undefined;
  if (!o || typeof o.unlock !== "function") return;
  try {
    o.unlock();
  } catch {
    /* not locked, or no lock in this engine */
  }
}

/** lockLandscape now and each time the page enters fullscreen; returns the cleanup. */
export function keepLandscape(): () => void {
  if (typeof document === "undefined") return () => {};
  lockLandscape();
  const onFs = () => {
    if (document.fullscreenElement) lockLandscape();
  };
  document.addEventListener("fullscreenchange", onFs);
  return () => document.removeEventListener("fullscreenchange", onFs);
}

/** iPhone / iPad (iPadOS reports a Mac with touch): no orientation lock API, only Control Center's. */
export function isAppleTouchDevice(ua: string, maxTouchPoints: number): boolean {
  return /iPhone|iPad|iPod/i.test(ua) || (/Macintosh/i.test(ua) && maxTouchPoints > 1);
}
