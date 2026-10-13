"use client";

import { useEffect } from "react";
import type { VisitStep } from "@/lib/analytics/types";

/**
 * First-party visit beacon (POST /api/visit; Vlad 13.10: no third-party analytics). Sends the page's
 * step once per tab (`step`, or none: only the visitor's first touch is recorded) with the referrer
 * and the utm_* of the URL. `trackPlay`: a click on any link to /play also sends `play_click`. The
 * server sets the anonymous `sv` cookie; nothing here reads or stores an identifier.
 */
export function VisitBeacon({ step = null, trackPlay = false }: { step?: VisitStep | null; trackPlay?: boolean }) {
  useEffect(() => {
    const send = (s: VisitStep | null) => {
      const q = new URLSearchParams(location.search);
      const body = JSON.stringify({
        step: s,
        path: location.pathname,
        ref: document.referrer,
        utm_source: q.get("utm_source"),
        utm_medium: q.get("utm_medium"),
        utm_campaign: q.get("utm_campaign"),
      });
      void fetch("/api/visit", { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true, credentials: "same-origin" }).catch(() => {});
    };
    const key = `sv:${step ?? "visit"}:${location.pathname}`;
    let seen = false;
    try {
      seen = sessionStorage.getItem(key) === "1";
      sessionStorage.setItem(key, "1");
    } catch {
      // storage blocked: the server dedups steps anyway
    }
    if (!seen) send(step);
    if (!trackPlay) return;
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (a && new URL(a.href, location.href).pathname === "/play") send("play_click");
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [step, trackPlay]);
  return null;
}
