"use client";

import clsx from "clsx";
import { deepEqual, type HudStore } from "@/game/hud";
import type { HudSnapshot } from "@/game/types";
import { firstCrossingView } from "@/game/first-crossing";
import { useHud } from "./hud";

const slice = (s: HudSnapshot) => (s.mapOpen ? null : (s.firstCrossing ?? null));

/**
 * `First crossing` (HW §8.5) under the kill feed: the three steps with checks, the containers count; gone
 * once done. Drawn from SelfState.quest (game/first-crossing.ts); the chain itself is WP-8's.
 */
export function FirstCrossingPanel({ store, touch }: { store: HudStore; touch: boolean }) {
  const view = useHud(store, slice, deepEqual);
  if (!view || view.step >= 3) return null;
  return (
    <div
      className={clsx(
        "pointer-events-none absolute left-[calc(0.75rem+var(--safe-l,0px))] max-w-[22rem] rounded-2xl border-[3px] border-black bg-[#101520]/85 font-body text-white",
        touch ? "top-24 origin-top-left scale-[0.85] px-3 py-2" : "top-36 px-4 py-3",
      )}
      role="status"
      aria-label="First crossing"
    >
      <p className="toon-text-thin text-base tracking-wide text-zooa-lime">First crossing</p>
      <ul className="mt-1 flex flex-col gap-1 text-sm font-bold">
        {view.lines.map((l, i) => (
          <li key={i} className={clsx("flex items-start gap-2", l.state === "todo" && "text-white/45", l.state === "done" && "text-white/60 line-through")}>
            <span className={clsx("mt-1 h-3 w-3 shrink-0 rounded-full border-2 border-black", l.state === "done" ? "bg-zooa-lime" : l.state === "active" ? "bg-amber-300" : "bg-white/20")} aria-hidden />
            <span className="min-w-0 flex-1">{l.text}</span>
            {l.count && <span className="shrink-0 tabular-nums">{l.count}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Pure re-export for tests and the HUD builder. */
export { firstCrossingView };
