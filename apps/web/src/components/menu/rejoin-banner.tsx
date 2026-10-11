"use client";

import clsx from "clsx";
import { useLobby, useNow, usePlay } from "@/lib/lobby/lobby-context";
import { fmtClockS } from "@/lib/lobby/world-clock";

/**
 * "You're still in a raid" over the hero while PLAY says REJOIN: the raider was left on the map (the
 * HUD's Leave to lobby, a browser Back, a closed tab) and stays there, killable, until the wipe. The
 * REJOIN on PLAY alone read like an option; this says what is at stake and rejoins with the same press.
 */
export function RejoinBanner({ className }: { className?: string }) {
  const { state, press } = usePlay();
  const { me } = useLobby();
  const now = useNow();
  const base = state.kind === "error" ? state.base : state;
  if (base.kind !== "rejoin") return null;
  const wipeAt = me?.activeEntry?.wipeAt ?? 0;
  const left = wipeAt > now ? (wipeAt - now) / 1000 : 0;
  return (
    <div
      role="status"
      className={clsx(
        "toon-panel flex w-[min(30rem,100%)] items-center gap-3 bg-[#2a1d0c]/95 px-4 py-2.5 animate-pop-in motion-reduce:animate-none short:py-1.5",
        className,
      )}
    >
      <div className="min-w-0 flex-1">
        <p className="toon-text-thin text-lg leading-tight tracking-wide text-amber-300 short:text-base">You&apos;re still in a raid</p>
        <p className="font-body mt-0.5 text-xs font-semibold leading-snug text-white/75">
          Your raider is on the map and can be killed
          {left > 0 && (
            <>
              {" "}· wipe in <span className="tabular-nums">{fmtClockS(left)}</span>
            </>
          )}
          . Get back in and extract.
        </p>
      </div>
      <button type="button" onClick={press} className="toon-btn min-h-11 shrink-0 px-4 text-lg tracking-wide">
        <span className="optical-center">Rejoin</span>
      </button>
    </div>
  );
}
