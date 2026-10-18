"use client";

import { useEffect, useState } from "react";
import { bannerClock, maintenanceBannerText, type MaintenanceDto } from "@/lib/maintenance/window";

const POLL_MS = 60_000;
const TICK_MS = 15_000;

/**
 * Maintenance banner of a breaking release (HW §15; GET /api/maintenance, deploy/scripts/maintenance.sh):
 * a strip over the lobby from `bannerFrom` (24 h before), then "new drops are closed" from
 * `lobbyCloseAt`, until the window is cancelled. Mounted by app/play/page.tsx and the iDos shell
 * (deploy/idos-shell/src/app.tsx). Polls once a minute; the clock follows `serverTime`.
 */
export function MaintenanceBanner() {
  const [dto, setDto] = useState<MaintenanceDto | null>(null);
  const [skew, setSkew] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [hidden, setHidden] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () => {
      if (document.visibilityState === "hidden") return;
      fetch("/api/maintenance")
        .then((r) => (r.ok ? (r.json() as Promise<MaintenanceDto>) : null))
        .then((d) => {
          if (!alive || !d) return;
          setDto(d);
          setSkew(typeof d.serverTime === "number" ? d.serverTime - Date.now() : 0);
        })
        .catch(() => {});
    };
    load();
    const poll = setInterval(load, POLL_MS);
    const tick = setInterval(() => setNow(Date.now()), TICK_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      alive = false;
      clearInterval(poll);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);

  // Times in the viewer's zone, with the weekday when not on the viewer's today (the banner shows 24 h ahead).
  const text = maintenanceBannerText(dto, now + skew, (ms) => bannerClock(ms, now + skew));
  if (!text || hidden === text) return null;
  return (
    <div
      role="status"
      className="pointer-events-auto fixed left-1/2 top-0 z-[70] flex w-max max-w-[min(92vw,26rem)] -translate-x-1/2 items-start gap-2 rounded-b-lg bg-amber-500/95 px-3 pb-1.5 pt-[max(0.375rem,env(safe-area-inset-top))] text-center font-body text-xs font-semibold leading-4 text-black shadow-md sm:text-sm sm:leading-5"
    >
      {/* A pill at the top centre, not a full-width strip: the lobby's corners (sign-in strip, SIGN IN, menu) stay free. */}
      <span>{text}</span>
      <button
        type="button"
        aria-label="Hide the update notice"
        className="shrink-0 rounded px-2 leading-5 text-black/70 hover:bg-black/10 hover:text-black"
        onClick={() => setHidden(text)}
      >
        ×
      </button>
    </div>
  );
}
