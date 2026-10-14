"use client";

import { useEffect } from "react";
import { rememberedGpu } from "./gpu-hint";

/**
 * The device part of the session marks (GS §8.2, lib/integrity/signals.ts): once a UTC day, a little
 * after the lobby opened, a registered client posts its screen, time zone, language, hardware and an
 * install id it keeps in local storage. The server stores only an HMAC of it (with the user agent).
 *
 * The GPU renderer comes from the game's own WebGL context (gpu-hint.ts, remembered at the first raid of
 * this browser) — never from a context of its own: a second WebGL context is a known crash risk in the iOS
 * iframe (HEX_WORLD_PLAN §4). Hardware concurrency, memory and touch points go with it. Nothing here runs
 * in a raid; every failure is silent.
 */

const INSTALL_KEY = "spoils_install";
/** Per account: a second account signed in on this browser the same day posts its own mark (§8.9). */
const DAY_KEY = "spoils_dev_day";
const DELAY_MS = 8_000;

/** The day's mark of `userId` is still to be posted on this browser. */
export function markDue(s: Pick<Storage, "getItem">, userId: string, day: string): boolean {
  return s.getItem(`${DAY_KEY}:${userId.toLowerCase()}`) !== day;
}

/** Remembers that `userId` posted its mark of `day` (the older per-browser key goes). */
export function markDone(s: Pick<Storage, "setItem" | "removeItem">, userId: string, day: string): void {
  s.setItem(`${DAY_KEY}:${userId.toLowerCase()}`, day);
  s.removeItem(DAY_KEY);
}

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
  const gpu = rememberedGpu(s);
  return {
    gpu: `${gpu ? `${gpu}|` : ""}hc${nav.hardwareConcurrency ?? 0}/m${nav.deviceMemory ?? 0}/t${nav.maxTouchPoints ?? 0}`,
    screen: scr,
    tz,
    lang: nav.language ?? "",
    install: installId(s),
  };
}

/** Posts the device hint once a UTC day for each registered account signed in here (LobbyProvider). */
export function useDeviceMark(userId: string | null): void {
  useEffect(() => {
    if (!userId) return;
    const s = store();
    if (!s) return;
    const day = new Date().toISOString().slice(0, 10);
    if (!markDue(s, userId, day)) return;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await fetch("/api/integrity/device", {
            method: "POST",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(deviceHint(s)),
          });
          if (res.ok) markDone(s, userId, day);
        } catch {
          // Offline or blocked: try again next lobby load.
        }
      })();
    }, DELAY_MS);
    return () => clearTimeout(timer);
  }, [userId]);
}
