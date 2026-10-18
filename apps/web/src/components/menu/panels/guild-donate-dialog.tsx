"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { donateRulesLabel, type ResourceKey } from "@extract/shared";
import { resourceIcon } from "@/lib/hex-art";
import type { DonateStateDto } from "@/lib/guild/donate";
import type { ActResult } from "../party-context";

/**
 * Guild · Base · Donate (WP-10; docs/GUILD_SEASON_RULES.md §4.3 B-2, P-4, P-5): the button and its window. The window
 * lists the resources of the caller's stash (GET /api/guild/base/donate: units, BP and how many of them count for
 * points now — `Counts for points` — or only build the base — `Base only`, GS P-4 p. 1–6), the line
 * `Pending: N pts · donate by …`, and donates a resource: POST /api/guild/base/donate {requestId, resource, units}.
 * It reads its own state (on mount, on opening, after a donation and every STATE_REFRESH_MS while the page shows), so
 * the Base tab (WP-12) only mounts it with one line. One requestId per opening of the window: a double click donates
 * once. The base gets the BP at once (the tab reloads); the points come with the event's DONE (≤ 30 min, the
 * resource-score job). Every text with a rule number comes from the server or the rules book; no <form> (the iDos frame).
 */

type Run = (action: string, body?: Record<string, unknown>) => Promise<ActResult>;

/** The stash's resources change by the caller's own extracts and donations: a slow refresh is enough. */
const STATE_REFRESH_MS = 60_000;

const BTN =
  "font-body inline-flex min-h-11 shrink-0 items-center justify-center rounded-xl border-[3px] border-black px-3 text-sm font-bold shadow-[0_3px_0_#000] transition-[transform,box-shadow] active:translate-y-[2px] active:shadow-[0_1px_0_#000] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70 disabled:cursor-not-allowed disabled:opacity-60";
const NOTE = "font-body text-xs text-white/70 lg:text-[0.8125rem]";

function newRequestId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  }
}

/** The page is shown (document.visibilityState): the slow refresh pauses in a background tab. */
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden");
  useEffect(() => {
    const on = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return visible;
}

/** The caller's Donate window state (null until the first read lands, or when the caller is in no guild). */
function useDonateState(): { state: DonateStateDto | null; refresh: () => Promise<void> } {
  const visible = usePageVisible();
  const [state, setState] = useState<DonateStateDto | null>(null);
  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/guild/base/donate", { credentials: "include", cache: "no-store" });
      const body = (await res.json().catch(() => null)) as DonateStateDto | null;
      if (res.ok && body && Array.isArray(body.rows)) setState(body);
      else if (res.status === 403) setState(null);
    } catch {
      // A failed read keeps the last state; the next refresh tries again.
    }
  }, []);
  useEffect(() => {
    if (!visible) return;
    void refresh();
    const t = setInterval(() => void refresh(), STATE_REFRESH_MS);
    return () => clearInterval(t);
  }, [visible, refresh]);
  return { state, refresh };
}

/** The Donate button of the Base tab and its window (guild-base-tab.tsx mounts it with one line). */
export function GuildDonate({ run, reload, say }: { run: Run; reload: () => Promise<void>; say?: (r: ActResult) => void }) {
  const [open, setOpen] = useState(false);
  const { state, refresh } = useDonateState();
  const rows = state?.rows ?? [];
  const units = rows.reduce((s, r) => s + r.units, 0);
  const show = () => {
    void refresh();
    setOpen(true);
  };
  const after = async () => {
    await Promise.all([reload(), refresh()]);
  };
  return (
    <>
      {state?.pending && <p className="font-body text-sm font-bold text-amber-200">{state.pending}</p>}
      <button type="button" disabled={units === 0} onClick={show} className={clsx(BTN, "bg-zooa-lime text-black")}>
        Donate resources
      </button>
      {units === 0 && <p className={NOTE}>Carry resources out of an event to donate them.</p>}
      {open && <DonateWindow rows={rows} pending={state?.pending ?? null} run={run} say={say} onClose={() => setOpen(false)} reload={after} />}
    </>
  );
}

function DonateWindow({
  rows,
  pending,
  run,
  say,
  onClose,
  reload,
}: {
  rows: DonateStateDto["rows"];
  pending: string | null;
  run: Run;
  say?: (r: ActResult) => void;
  onClose: () => void;
  reload: () => Promise<void>;
}) {
  const titleId = useId();
  const requestId = useMemo(newRequestId, []);
  const [pick, setPick] = useState<ResourceKey | null>(rows[0]?.resource ?? null);
  const [qty, setQty] = useState<number>(rows[0]?.units ?? 0);
  const [busy, setBusy] = useState(false);
  const row = rows.find((r) => r.resource === pick) ?? null;
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    box.current?.focus();
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
  const choose = (r: ResourceKey) => {
    setPick(r);
    setQty(rows.find((x) => x.resource === r)?.units ?? 0);
  };
  const donate = async () => {
    if (!row || !(qty >= 1)) return;
    setBusy(true);
    const r = await run("base/donate", { requestId, resource: row.resource, units: Math.min(qty, row.units) });
    setBusy(false);
    say?.(r);
    await reload();
    if (r.ok) onClose();
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="presentation" onClick={onClose}>
      <div
        ref={box}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex max-h-[90dvh] w-full max-w-md flex-col overflow-hidden rounded-2xl border-[3px] border-black bg-[#1d2333] text-white shadow-[0_6px_0_#000] outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* The body scrolls on a short phone screen; the buttons below it stay in reach. */}
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 pb-3">
          <h3 id={titleId} className="text-lg tracking-wide">
            Donate to the base
          </h3>
          <p className={NOTE}>{donateRulesLabel()}</p>
          {pending && <p className="font-body text-sm font-bold text-amber-200">{pending}</p>}
          <ul role="radiogroup" aria-label="Resource" className="flex flex-col gap-1.5">
            {rows.map((r) => (
              <li key={r.resource}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={pick === r.resource}
                  onClick={() => choose(r.resource)}
                  className={clsx(
                    "font-body flex w-full items-center gap-2 rounded-xl border-2 border-black px-2 py-1.5 text-left text-sm",
                    pick === r.resource ? "bg-zooa-lime/20 ring-2 ring-zooa-lime" : "bg-black/30",
                  )}
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={resourceIcon(r.resource)} alt="" width={32} height={32} className="h-8 w-8 shrink-0 object-contain" draggable={false} />
                  <span className="min-w-0 flex-1">
                    <span className="font-body block font-bold leading-tight">
                      {r.name} · {r.bpLabel}
                    </span>
                    <span className="font-body block text-xs leading-tight text-white/70">{r.splitLabel}</span>
                  </span>
                  <span className="tabular-nums">{r.units}</span>
                </button>
              </li>
            ))}
          </ul>
          {row && (
            <label className="font-body flex items-center gap-2 text-sm">
              <span className="shrink-0">Units</span>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={row.units}
                value={qty}
                onChange={(e) => setQty(Math.max(1, Math.min(row.units, Math.floor(Number(e.target.value) || 1))))}
                className="w-24 rounded-lg border-2 border-black bg-white px-2 py-1 text-black"
              />
              <button type="button" onClick={() => setQty(row.units)} className={clsx(BTN, "min-h-9 bg-white text-black")}>
                All
              </button>
            </label>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t-2 border-black/40 px-4 py-3">
          <button type="button" onClick={onClose} className={clsx(BTN, "bg-white text-black")}>
            Cancel
          </button>
          <button type="button" disabled={!row || busy || !(qty >= 1)} onClick={() => void donate()} className={clsx(BTN, "bg-zooa-lime text-black")}>
            {busy ? "Donating…" : "Donate"}
          </button>
        </div>
      </div>
    </div>
  );
}
