"use client";

import { useEffect, useState } from "react";
import { maintenanceBannerText, type MaintenanceDto } from "@/lib/maintenance/window";

const POLL_MS = 60_000;
const TICK_MS = 15_000;

const fmtTime = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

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

  const text = maintenanceBannerText(dto, now + skew, fmtTime);
  if (!text || hidden === text) return null;
  return (
    <div
      role="status"
      className="pointer-events-auto fixed inset-x-0 top-0 z-[70] flex items-start justify-center gap-3 bg-amber-500/95 px-4 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))] text-center font-body text-sm font-semibold text-black shadow-md"
    >
      <span className="max-w-3xl">{text}</span>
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
