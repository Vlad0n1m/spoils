"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { SPOILS_TRADE_URL } from "@/lib/edition";

/**
 * SPOILS for daily tasks (live 10.10, lib/idos/spoils-grants): 100 / 200 / 500 SPOILS for the 1st / 2nd /
 * 3rd task of the UTC day, paid through the iDos reward pool to accounts linked to iDos Games.
 * Trading happens on the token's iDos Games page (Buy / Sell widget).
 */
export const SPOILS_SOON_TITLE = "Earn $SPOILS for daily tasks";
export const SPOILS_SOON_TEXT = "Daily tasks pay 100, 200 and 500 SPOILS (1st, 2nd and 3rd task of the day) to accounts linked to iDos Games.";

/** "Sell / trade SPOILS" → the SPOILS page on iDos Games, new tab. */
export function TradeSpoilsLink({ className, label = "Sell / trade SPOILS" }: { className?: string; label?: string }) {
  return (
    <a href={SPOILS_TRADE_URL} target="_blank" rel="noopener noreferrer" className={className}>
      {label} ↗
    </a>
  );
}

/** Small "SPOILS rewards" tag (quests panel). */
export function SpoilsSoonTag({ className }: { className?: string }) {
  return (
    <span
      className={clsx(
        "font-body inline-flex items-center gap-1 rounded-full border-2 border-black bg-[#ffd447] px-2 py-0.5 text-[11px] font-extrabold uppercase tracking-wider text-black",
        className,
      )}
      title={SPOILS_SOON_TEXT}
    >
      SPOILS rewards
    </span>
  );
}

const DISMISS_KEY = "spoils.rewardsLive.dismissed";

/**
 * Lobby card above PLAY: one compact line (FTUE 11.10: the full card with its trade link pushed PLAY off
 * short screens), the payout in the sub-line and the full rule on hover. Pressing it opens the daily
 * tasks (`onOpen`); dismissible (remembered on this device).
 */
export function SpoilsRewardsBanner({ className, onOpen }: { className?: string; onOpen?: () => void }) {
  const [show, setShow] = useState(false);
  useEffect(() => {
    try {
      setShow(localStorage.getItem(DISMISS_KEY) !== "1");
    } catch {
      setShow(true);
    }
  }, []);
  if (!show) return null;
  const dismiss = () => {
    setShow(false);
    try {
      localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* private mode: hidden for this page only */
    }
  };
  const body = (
    <>
      <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full border-2 border-black bg-[#ffd447] text-base text-black" aria-hidden>
        $
      </span>
      <span className="min-w-0">
        <span className="block truncate text-sm leading-tight tracking-wide text-[#ffd447]">{SPOILS_SOON_TITLE}</span>
        <span className="font-body block truncate text-xs leading-snug text-white/80">100 · 200 · 500 SPOILS a day</span>
      </span>
    </>
  );
  return (
    <section
      className={clsx("toon-panel relative flex items-center bg-[linear-gradient(135deg,#2a2410,#161b28_70%)] pr-10", className)}
      aria-label="SPOILS rewards"
      title={SPOILS_SOON_TEXT}
    >
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          className="flex min-h-12 min-w-0 flex-1 items-center gap-2.5 rounded-xl py-1.5 pl-3 text-left hover:brightness-110 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zooa-lime"
        >
          {body}
        </button>
      ) : (
        <div className="flex min-h-12 min-w-0 flex-1 items-center gap-2.5 py-1.5 pl-3">{body}</div>
      )}
      <button
        type="button"
        onClick={dismiss}
        aria-label="Hide the SPOILS rewards note"
        className="absolute right-1 top-1/2 grid h-9 w-9 -translate-y-1/2 place-items-center rounded-lg text-lg text-white/60 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zooa-lime"
      >
        ×
      </button>
    </section>
  );
}
