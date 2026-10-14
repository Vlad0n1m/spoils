"use client";

import { createPortal } from "react-dom";
import { useEffect, useState } from "react";
import { useSession } from "@/lib/session-context";
import { playPageUrl } from "@/lib/play-url";
import { SanctionCard, type Sanction } from "./account-safety";

/**
 * The sanction notice of GS §8.4 (WP-13): a registered player with a sanction in force sees it once in
 * the lobby — what, why, until when — with the Appeal button (one appeal per sanction, within
 * SEASON_RULES.APPEAL_MS). A seen notice is remembered on this device. A ban (`restricted` from /api/me)
 * is shown on every visit and cannot be closed: every action of a banned account is refused anyway, so
 * the notice, the appeal and Sign out are all that is left.
 */

const SEEN_KEY = "spoils_sanctions_seen";

function seen(): Set<number> {
  try {
    const raw = window.localStorage.getItem(SEEN_KEY);
    const ids = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(ids) ? ids.filter((x): x is number => Number.isSafeInteger(x)) : []);
  } catch {
    return new Set();
  }
}

function markSeen(ids: readonly number[]): void {
  try {
    const all = [...new Set([...seen(), ...ids])].slice(-100);
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(all));
  } catch {
    /* private mode: shown again next time */
  }
}

export function SanctionNotice({ hidden = false }: { hidden?: boolean }) {
  const { user, restricted } = useSession();
  const [list, setList] = useState<Sanction[] | null>(null);
  const [closed, setClosed] = useState(false);
  const userId = user && !user.isGuest ? user.id : null;

  useEffect(() => {
    setList(null);
    setClosed(false);
    if (!userId) return;
    let off = false;
    void (async () => {
      try {
        const res = await fetch("/api/account/sanctions", { credentials: "include", cache: "no-store" });
        if (!res.ok) return;
        const body = (await res.json().catch(() => null)) as { sanctions?: Sanction[] } | null;
        if (!off) setList((body?.sanctions ?? []).filter((s) => s.live));
      } catch {
        /* the next lobby load tries again */
      }
    })();
    return () => {
      off = true;
    };
  }, [userId]);

  if (!userId || !list || hidden) return null;
  const ban = list.find((s) => s.kind === "ban");
  const known = seen();
  const show = restricted || ban ? list : list.filter((s) => !known.has(s.id));
  if (show.length === 0 || (closed && !(restricted || ban))) return null;

  const close = () => {
    markSeen(show.map((s) => s.id));
    setClosed(true);
  };
  const signOut = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
    } finally {
      window.location.assign(playPageUrl());
    }
  };

  // A portal: the lobby's bars and panels make stacking contexts a fixed overlay inside them cannot rise above.
  return createPortal(
    <div
      className="fixed inset-0 z-[65] grid place-items-end p-3 pl-[max(0.75rem,var(--safe-l))] pr-[max(0.75rem,var(--safe-r))] pb-[max(0.75rem,var(--safe-b))] sm:place-items-center"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="sanction-notice-title"
    >
      <div className="absolute inset-0 bg-black/70" aria-hidden />
      <div className="toon-panel relative max-h-[calc(100dvh-1.5rem)] w-full max-w-md overflow-y-auto bg-[#161b28] p-5 animate-sheet-up motion-reduce:animate-none">
        <h2 id="sanction-notice-title" className="toon-text text-2xl tracking-wide text-rose-300">
          {ban || restricted ? "Your account is banned" : "A restriction was placed on your account"}
        </h2>
        <p className="font-body mt-1 text-sm text-white/75">
          {ban || restricted
            ? "You can't play or trade while it lasts. If you think it's a mistake, appeal: an admin reviews every appeal."
            : "Here is what changed and why. If you think it's a mistake, you can appeal once."}
        </p>
        <div className="mt-4 flex flex-col gap-2">
          {show.map((s) => (
            <SanctionCard key={s.id} s={s} onAppealed={(x) => setList((l) => l?.map((y) => (y.id === x.id ? x : y)) ?? null)} />
          ))}
        </div>
        {ban || restricted ? (
          <button type="button" onClick={() => void signOut()} className="toon-btn-ghost mt-4 min-h-11 w-full px-5 text-sm">
            <span className="optical-center">Sign out</span>
          </button>
        ) : (
          <button type="button" onClick={close} className="toon-btn mt-4 min-h-11 w-full px-5 text-base">
            <span className="optical-center">OK</span>
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}
