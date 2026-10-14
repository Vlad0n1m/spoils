"use client";

import { createPortal } from "react-dom";
import { useEffect, useState } from "react";
import { useSession } from "@/lib/session-context";
import type { PayoutDest } from "./account-safety";

/**
 * Z-6 notice to the owner (GS §8.8, WP-13): a payout address set, changed or removed after the payout lock
 * (T−14) holds the payout for a manual check — and if someone else did it (a stolen session), the owner
 * has to hear of it. There is no channel to the old wallet itself (a message there is a paid transaction),
 * so the account tells its owner: on every device the change was not seen on yet, the lobby shows when it
 * happened and what to do. «Seen» is remembered per device — closing it on the device that made the change
 * does not hide it from the owner's other devices.
 */

const SEEN_KEY = "spoils_payout_change_seen";
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });

function seenAt(): string | null {
  try {
    return window.localStorage.getItem(SEEN_KEY);
  } catch {
    return null;
  }
}

export function PayoutChangeNotice({ hidden = false }: { hidden?: boolean }) {
  const { user, restricted } = useSession();
  const [dto, setDto] = useState<PayoutDest | null>(null);
  const [closed, setClosed] = useState(false);
  const userId = user && !user.isGuest ? user.id : null;

  useEffect(() => {
    setDto(null);
    setClosed(false);
    if (!userId) return;
    let off = false;
    void (async () => {
      try {
        const res = await fetch("/api/account/payout-dest", { credentials: "include", cache: "no-store" });
        if (!res.ok) return;
        const body = (await res.json().catch(() => null)) as PayoutDest | null;
        if (!off && body) setDto(body);
      } catch {
        /* the next lobby load tries again */
      }
    })();
    return () => {
      off = true;
    };
  }, [userId]);

  if (!userId || hidden || restricted || closed || !dto?.held || !dto.at || seenAt() === `${userId}:${dto.at}`) return null;
  const at = dto.at;
  const close = () => {
    try {
      window.localStorage.setItem(SEEN_KEY, `${userId}:${at}`);
    } catch {
      /* private mode: shown again next time */
    }
    setClosed(true);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[64] grid place-items-end p-3 pl-[max(0.75rem,var(--safe-l))] pr-[max(0.75rem,var(--safe-r))] pb-[max(0.75rem,var(--safe-b))] sm:place-items-center"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="payout-notice-title"
    >
      <div className="absolute inset-0 bg-black/70" aria-hidden />
      <div className="toon-panel relative max-h-[calc(100dvh-1.5rem)] w-full max-w-md overflow-y-auto bg-[#161b28] p-5 animate-sheet-up motion-reduce:animate-none">
        <h2 id="payout-notice-title" className="toon-text text-2xl tracking-wide text-amber-300">
          {dto.dest ? "Your payout address changed" : "Your payout address was removed"}
        </h2>
        <p className="font-body mt-2 text-sm text-white/80">
          {dto.dest ? "It was set" : "It was cleared"} on {day(at)}
          {dto.lockAt ? `, after the payout lock of ${day(dto.lockAt)}` : ""}. Your season payout waits for a manual check before it is sent.
        </p>
        <p className="font-body mt-2 text-sm text-white/65">
          If this wasn&rsquo;t you, open the menu, choose Account &amp; payouts and use Log out everywhere, then set the address again.
        </p>
        <button type="button" onClick={close} className="toon-btn mt-4 min-h-11 w-full px-5 text-base">
          <span className="optical-center">OK</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}
