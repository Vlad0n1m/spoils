"use client";

import { useEffect } from "react";

/**
 * The device part of the session marks (GS §8.2, lib/integrity/signals.ts): once a UTC day, a little
 * after the lobby opened, a registered client posts its screen, time zone, language, hardware and an
 * install id it keeps in local storage. The server stores only an HMAC of it (with the user agent).
 *
 * No GPU renderer: reading it needs a WebGL context of its own, and a second WebGL context is a known
 * crash risk in the iOS iframe (HEX_WORLD_PLAN §4) — hardware concurrency, memory and touch points stand
 * in for it. Nothing here runs in a raid; every failure is silent.
 */

const INSTALL_KEY = "spoils_install";
const DAY_KEY = "spoils_dev_day";
const DELAY_MS = 8_000;

function store(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function installId(s: Storage): string {
  let id = s.getItem(INSTALL_KEY);
  if (!id || !/^[0-9a-f-]{16,64}$/i.test(id)) {
    id = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2)}`;
    s.setItem(INSTALL_KEY, id);
  }
  return id;
}

export function deviceHint(s: Storage): { gpu: string; screen: string; tz: string; lang: string; install: string } {
  const nav = navigator as Navigator & { deviceMemory?: number };
  const scr = typeof screen !== "undefined" ? `${screen.width}x${screen.height}@${Math.round((window.devicePixelRatio || 1) * 100) / 100}` : "";
  let tz = "";
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    tz = "";
  }
  return {
    gpu: `hc${nav.hardwareConcurrency ?? 0}/m${nav.deviceMemory ?? 0}/t${nav.maxTouchPoints ?? 0}`,
    screen: scr,
    tz,
    lang: nav.language ?? "",
    install: installId(s),
  };
}

/** Posts the device hint once a UTC day for a registered account (LobbyProvider). */
export function useDeviceMark(registered: boolean): void {
  useEffect(() => {
    if (!registered) return;
    const s = store();
    if (!s) return;
    const day = new Date().toISOString().slice(0, 10);
    if (s.getItem(DAY_KEY) === day) return;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await fetch("/api/integrity/device", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(deviceHint(s)),
          });
          if (res.ok) s.setItem(DAY_KEY, day);
        } catch {
          // Offline or blocked: try again next lobby load.
        }
      })();
    }, DELAY_MS);
    return () => clearTimeout(timer);
  }, [registered]);
}
