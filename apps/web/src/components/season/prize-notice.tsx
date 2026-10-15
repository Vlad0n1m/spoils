"use client";

import { createPortal } from "react-dom";
import { useEffect, useState } from "react";
import { useSession } from "@/lib/session-context";
import { AccountSafetyDialog } from "@/components/account/account-safety";
import type { MyPrizeDto } from "@/lib/season/my-prizes";
import { PrizeCard, loadPrizes } from "./my-prizes";

/**
 * The lobby notice of a season prize that waits for the player (GS §7.5, WP-16; components/season/my-prizes.tsx): an
 * NFT without a linked wallet, a share without a valid payout address — what to do and by when (then it goes back to
 * the prize pool), with a button to Account & payouts. «Later» hides it on this device for a few days; it comes back
 * until the prize is claimed or returned. Registered accounts only. No <form>.
 */

const SEEN_KEY = "spoils_prize_notice_seen";
/** «Later» hides the notice on this device for this long; it comes back while the prize still waits. */
const REPEAT_MS = 3 * 86_400_000;
const keyOf = (p: MyPrizeDto) => `${p.seasonId}:${p.kind}:${p.action ?? ""}`;

function seenAt(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(SEEN_KEY);
    const v = raw ? (JSON.parse(raw) as unknown) : {};
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function markSeen(keys: readonly string[]): void {
  try {
    const all = seenAt();
    const now = Date.now();
    for (const k of keys) all[k] = now;
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-50))));
  } catch {
    /* private mode: shown again next time */
  }
}

/** The lobby notice while a season prize waits for the player (registered accounts only). */
export function PrizeNotice({ hidden = false }: { hidden?: boolean }) {
  const { user } = useSession();
  const [list, setList] = useState<MyPrizeDto[] | null>(null);
  const [closed, setClosed] = useState(false);
  const [dialog, setDialog] = useState(false);
  const userId = user && !user.isGuest ? user.id : null;

  useEffect(() => {
    setList(null);
    setClosed(false);
    if (!userId) return;
    let off = false;
    void loadPrizes().then((l) => {
      if (!off && l) setList(l.filter((p) => p.state === "waiting_you"));
    });
    return () => {
      off = true;
    };
  }, [userId]);

  if (dialog) return <AccountSafetyDialog onClose={() => setDialog(false)} />;
  if (!userId || !list || hidden || closed) return null;
  const seen = seenAt();
  const show = list.filter((p) => Date.now() - (seen[keyOf(p)] ?? 0) > REPEAT_MS);
  if (show.length === 0) return null;
  const later = () => {
    markSeen(show.map(keyOf));
    setClosed(true);
  };

  // A portal: the lobby's bars and panels make stacking contexts a fixed overlay inside them cannot rise above.
  return createPortal(
    <div
      className="fixed inset-0 z-[64] grid place-items-end p-3 pl-[max(0.75rem,var(--safe-l))] pr-[max(0.75rem,var(--safe-r))] pb-[max(0.75rem,var(--safe-b))] sm:place-items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="prize-notice-title"
    >
      <div className="absolute inset-0 bg-black/65" onClick={later} aria-hidden />
      <div className="toon-panel relative max-h-[calc(100dvh-1.5rem)] w-full max-w-md overflow-y-auto bg-[#161b28] p-5 animate-sheet-up motion-reduce:animate-none">
        <h2 id="prize-notice-title" className="toon-text text-2xl tracking-wide text-zooa-lime">
          Your season prize is waiting
        </h2>
        <p className="font-body mt-1 text-sm text-white/75">Your guild placed in the season&apos;s top. One step is left on your side.</p>
        <div className="mt-4 flex flex-col gap-2">
          {show.map((p, k) => (
            <PrizeCard key={`${keyOf(p)}:${k}`} p={p} where="notice" />
          ))}
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => {
              markSeen(show.map(keyOf));
              setDialog(true);
            }}
            className="toon-btn min-h-11 flex-1 px-5 text-base"
          >
            <span className="optical-center">Account &amp; payouts</span>
          </button>
          <button type="button" onClick={later} className="toon-btn-ghost min-h-11 px-5 text-sm">
            <span className="optical-center">Later</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
