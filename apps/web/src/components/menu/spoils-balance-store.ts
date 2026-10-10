"use client";

import { useEffect, useSyncExternalStore } from "react";
import { idosClientSession, idosTicket } from "@/lib/idos/client-session";

/**
 * The signed-in player's SPOILS game balance, one module store shared by the lobby top-bar pill and
 * Shop · SPOILS, so the two never poll twice.
 *
 * - Inside the iDos client (a session ticket exists): live, POST /api/idos/balance with the ticket.
 *   The server stores every live read on the account (lib/idos/spoils-balance.ts).
 * - Anywhere else (spoils.gg, the APK), or when the live read fails: the last stored read,
 *   GET /api/idos/balance → { spoils, at, live: false }.
 * - 403 / 404 (no iDos identity on the account, or the edition API is off) → `hidden`.
 *
 * While at least one component uses it, it refreshes on mount, on window focus and every 60 s (only
 * while the page is visible); a shop purchase or a SPOILS grant sync calls refreshSpoilsBalance().
 */
export interface SpoilsBalanceState {
  userId: string | null;
  status: "idle" | "loading" | "ready" | "hidden" | "error";
  /** null while loading, or never read for this account. */
  spoils: number | null;
  /** ms epoch of the read; for a live read the time it arrived. */
  at: number | null;
  /** Read live from iDos just now (false = the stored last read). */
  live: boolean;
}

export const SPOILS_BALANCE_REFRESH_MS = 60_000;
/** Focus / mount refreshes closer than this to the last one are skipped. */
const MIN_GAP_MS = 5_000;

const INITIAL: SpoilsBalanceState = { userId: null, status: "idle", spoils: null, at: null, live: false };

let state: SpoilsBalanceState = INITIAL;
const listeners = new Set<() => void>();

function set(patch: Partial<SpoilsBalanceState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

let inflight: Promise<void> | null = null;
let lastAt = 0;

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

async function load(userId: string): Promise<void> {
  const ticket = idosClientSession() ? idosTicket() : null;
  if (ticket) {
    try {
      const res = await fetch("/api/idos/balance", {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket }),
        cache: "no-store",
      });
      if (state.userId !== userId) return;
      if (res.status === 403 || res.status === 404) return set({ status: "hidden", spoils: null, at: null, live: false });
      const body = res.ok ? await readJson(res) : null;
      const spoils = num(body?.spoils);
      if (spoils !== null) return set({ status: "ready", spoils, at: Date.now(), live: true });
    } catch {
      if (state.userId !== userId) return;
    }
    // The live read failed (expired ticket, iDos down): fall back to the last stored read.
  }
  try {
    const res = await fetch("/api/idos/balance", { credentials: "include", cache: "no-store" });
    if (state.userId !== userId) return;
    if (res.status === 401 || res.status === 403 || res.status === 404) return set({ status: "hidden", spoils: null, at: null, live: false });
    if (!res.ok) return set({ status: state.status === "ready" ? "ready" : "error" });
    const body = await readJson(res);
    set({ status: "ready", spoils: num(body?.spoils), at: num(body?.at), live: false });
  } catch {
    if (state.userId === userId) set({ status: state.status === "ready" ? "ready" : "error" });
  }
}

/**
 * Re-reads the balance now; concurrent calls share one request. `after` (a purchase or a grant sync
 * just changed the balance): a read already running started too early, so one more follows it.
 */
export function refreshSpoilsBalance(opts: { after?: boolean } = {}): Promise<void> {
  const userId = state.userId;
  if (!userId) return Promise.resolve();
  if (inflight) return opts.after ? inflight.then(() => refreshSpoilsBalance()) : inflight;
  lastAt = Date.now();
  if (state.status === "idle" || state.status === "error") set({ status: "loading" });
  const p = load(userId).finally(() => {
    if (inflight === p) inflight = null;
  });
  inflight = p;
  return p;
}

function refreshIfStale(): void {
  if (Date.now() - lastAt >= MIN_GAP_MS) void refreshSpoilsBalance();
}

// ---- the shared schedule: runs while at least one component uses the store.
let users = 0;
let timer: number | null = null;

function onFocus(): void {
  refreshIfStale();
}
function onVisibility(): void {
  if (document.visibilityState === "visible") refreshIfStale();
}

function startSchedule(): void {
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisibility);
  timer = window.setInterval(() => {
    if (document.visibilityState !== "hidden") void refreshSpoilsBalance();
  }, SPOILS_BALANCE_REFRESH_MS);
}

function stopSchedule(): void {
  window.removeEventListener("focus", onFocus);
  document.removeEventListener("visibilitychange", onVisibility);
  if (timer !== null) window.clearInterval(timer);
  timer = null;
}

/** The balance of `userId` (null = no signed-in account: the store resets and stays idle). */
export function useSpoilsBalance(userId: string | null): SpoilsBalanceState {
  useEffect(() => {
    if (!userId) return;
    if (state.userId !== userId) {
      inflight = null;
      lastAt = 0;
      set({ ...INITIAL, userId });
    }
    refreshIfStale();
    if (users++ === 0) startSchedule();
    return () => {
      if (--users === 0) stopSchedule();
    };
  }, [userId]);
  const s = useSyncExternalStore(subscribe, () => state, () => INITIAL);
  return userId && s.userId === userId ? s : INITIAL;
}
