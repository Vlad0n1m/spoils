"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { SPOILS_TRADE_URL } from "@/lib/edition";

/**
 * "$SPOILS rewards are coming" (knowledge plan phase 3): SPOILS token rewards for quests and raids are
 * announced, not live. No amounts, no dates, no promises of value; nothing is credited in our DB.
 * Trading happens on the token's iDos Games page (Buy / Sell widget).
 */
export const SPOILS_SOON_TITLE = "$SPOILS rewards are coming";
export const SPOILS_SOON_TEXT = "Soon you'll earn SPOILS tokens for quests and raids. Gear up now: loot, build your kit, level up.";

/** "Sell / trade SPOILS" → the SPOILS page on iDos Games, new tab. */
export function TradeSpoilsLink({ className, label = "Sell / trade SPOILS" }: { className?: string; label?: string }) {
  return (
    <a href={SPOILS_TRADE_URL} target="_blank" rel="noopener noreferrer" className={className}>
      {label} ↗
    </a>
  );
}

/** Small "SPOILS rewards — soon" tag (quests panel). */
export function SpoilsSoonTag({ className }: { className?: string }) {
  return (
    <span
      className={clsx(
        "font-body inline-flex items-center gap-1 rounded-full border-2 border-black bg-[#ffd447] px-2 py-0.5 text-[11px] font-extrabold uppercase tracking-wider text-black",
        className,
      )}
      title={SPOILS_SOON_TEXT}
    >
      SPOILS rewards · soon
    </span>
  );
}

const DISMISS_KEY = "spoils.rewardsSoon.dismissed";

/** Lobby card: the announcement with a trade link; dismissible (remembered on this device). */
export function SpoilsRewardsBanner({ className }: { className?: string }) {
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
  return (
    <section className={clsx("toon-panel relative bg-[linear-gradient(135deg,#2a2410,#161b28_70%)] px-4 py-3 pr-10", className)} aria-label="SPOILS rewards">
      <p className="text-base leading-tight tracking-wide text-[#ffd447]">{SPOILS_SOON_TITLE}</p>
      <p className="font-body mt-1 text-xs leading-snug text-white/80">{SPOILS_SOON_TEXT}</p>
      <TradeSpoilsLink className="font-body mt-2 inline-flex min-h-9 items-center text-xs font-bold text-zooa-lime underline-offset-4 hover:underline" />
      <button
        type="button"
        onClick={dismiss}
        aria-label="Hide the SPOILS rewards note"
        className="absolute right-1 top-1 grid h-9 w-9 place-items-center rounded-lg text-lg text-white/60 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zooa-lime"
      >
        ×
      </button>
    </section>
  );
}
