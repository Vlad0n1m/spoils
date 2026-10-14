"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { maintenanceLabel } from "@extract/shared";
import { fetchMaintenance } from "@/lib/lobby/hex-api";
import { maintenanceRaidTarget, type MaintenanceDto } from "@/lib/lobby/hex-dto";

/** GET /api/maintenance in the raid (public, CDN s-maxage 15): once a minute is plenty for a 55-minute window. */
export const MAINTENANCE_POLL_MS = 60_000;

/**
 * The in-raid maintenance line (HW §15 step 2, plan §5 p. 208): from the window's `closing` phase on, every
 * raider reads `Maintenance in 45:00 — leave through T1` (maintenanceLabel), counted on the server clock to
 * the window's `at`. Source: WP-17's GET /api/maintenance through the world adapter (a build without the
 * route reads as no window). Nothing shows outside a window.
 */
export function MaintenancePill({ touch }: { touch: boolean }) {
  const [dto, setDto] = useState<MaintenanceDto | null>(null);
  const [skew, setSkew] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const d = await fetchMaintenance(Date.now());
      if (!alive) return;
      setDto(d);
      setSkew(d.serverTime - Date.now());
    };
    void load();
    const id = window.setInterval(() => void load(), MAINTENANCE_POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
  }, []);
  const at = maintenanceRaidTarget(dto);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [at]);
  if (at === null) return null;
  const left = at - (now + skew);
  if (!(left > 0)) return null;
  return (
    <div
      role="status"
      className={clsx(
        "toon-chip whitespace-nowrap bg-amber-300/95 font-body font-extrabold tabular-nums tracking-wide text-black",
        touch ? "px-3 py-1 text-xs" : "px-4 py-1.5 text-sm",
      )}
    >
      {maintenanceLabel(left)}
    </div>
  );
}
