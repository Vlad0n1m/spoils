"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import { deepEqual, type HudStore } from "@/game/hud";
import { STICK_RADIUS, stickRest } from "@/game/hud-layout";
import type { HudSnapshot } from "@/game/types";
import { questSlice, type QuestLine, type QuestView } from "@/game/tutorial";
import { playUi } from "@/game/audio/ui-sounds";
import { freshKillFeedCount, useHud } from "./hud";
import { useHudPanel } from "./use-hud-panel";

/** The quest's red (quest-marks.ts QUEST_COLOR). */
const QUEST_RED = "#ff4d4d";
/** Its id in game/hud-panels.ts (the canvas's edge arrows and damage wedges keep out of it). */
const PANEL_ID = "first-raid-quest";
/** Touch: the panel starts below this many kill feed lines (hud.tsx KillFeed: 3.25rem down, ≈ 2.35rem a line at 85 %). */
const TOUCH_FEED_CLEAR = 2;

const mapOpenSlice = (s: HudSnapshot) => s.mapOpen === true;

/**
 * First-raid quest line (alpha, Vlad 11.10; tutorial.ts, shared first-raid.ts). Shown whenever the
 * server runs the chain for this raider (SelfState.quest): loot the crate in front of you → take
 * down a marauder (then search the body) → open the marked crates → extract, with a check per done
 * step, the active step's hint and a direction + distance to its red mark. A step completes on the
 * server's own event (a search, a kill), never on a click. Hidden while a search panel or the full
 * map is open. A tap on the header hides it down to that one line (the count and the red direction +
 * distance; Vlad 13.10: the open panel covered the play field), another tap opens it. The panel is
 * see-through. Desktop: left,
 * under the kill feed; touch: smaller, left between the kill feed and the move stick, folded and moved
 * below the kill feed while that runs longer than TOUCH_FEED_CLEAR lines, and folded while the open
 * list would reach the move stick. The canvas's edge arrows and
 * damage wedges slide out of its rect (useHudPanel).
 */
export function TutorialOverlay({ store, touch }: { store: HudStore; touch: boolean }) {
  const view = useHud(store, (s: HudSnapshot) => questSlice(s, touch), deepEqual);
  // The full map draws the quest's marks itself. Touch: it fills a short screen (hud.tsx hides the bar
  // and the extract pill for it too); desktop: the panel would cover the lower half of its legend.
  const mapOpen = useHud(store, mapOpenSlice);
  const feed = useHud(store, freshKillFeedCount);
  const crowded = touch && feed > TOUCH_FEED_CLEAR;
  const [hidden, setHidden] = useState(false);
  // Touch: a step with a long hint pushed the open list down over the move stick (an 412 px tall
  // phone, the marauder step): then only the current step shows, measured anew for every step.
  const [cramped, setCramped] = useState(false);
  const fold = crowded || cramped;
  const [flash, setFlash] = useState(false);
  const stepRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const shown = !!view && !mapOpen;
  useHudPanel(PANEL_ID, rootRef, shown, `${hidden}:${fold}:${crowded ? feed : 0}:${view?.step ?? ""}:${view?.lines.length ?? 0}`);

  const fitKey = `${view?.step ?? ""}:${view?.hint ?? ""}:${view?.healTip ?? ""}`;
  useLayoutEffect(() => setCramped(false), [fitKey]);
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!touch || !el || hidden || crowded || cramped) return;
    const box = (el.offsetParent ?? document.documentElement).getBoundingClientRect();
    const stickTop = stickRest("left", box.width, box.height).y - STICK_RADIUS;
    if (el.getBoundingClientRect().bottom - box.top > stickTop - 4) setCramped(true);
  });

  // A step done: a short green flash and a click.
  useEffect(() => {
    const step = view?.step ?? null;
    const prev = stepRef.current;
    stepRef.current = step ?? prev;
    if (!step || !prev || step === prev) return;
    setFlash(true);
    playUi("click");
    const t = window.setTimeout(() => setFlash(false), 900);
    return () => window.clearTimeout(t);
  }, [view?.step]);

  if (!view || !shown) return null;
  const done = view.lines.filter((l) => l.state === "done").length;
  return (
    <div
      ref={rootRef}
      className={clsx(
        "pointer-events-none absolute z-20",
        // Touch: the left side, under the kill feed and above the move stick (every button sits on the right).
        touch ? "left-[calc(var(--safe-l)+0.5rem)] top-[7.25rem]" : "left-[calc(var(--safe-l)+0.75rem)] top-[30%]",
        // Hidden: a pill as wide as its one line.
        hidden ? "w-max" : touch ? "w-[min(14rem,calc(50%-7rem))]" : "w-[19rem]",
      )}
      // A longer kill feed: start below its last line.
      style={crowded ? { top: `calc(3.25rem + ${feed} * 2.35rem)` } : undefined}
      role="status"
      aria-live="polite"
      data-testid="first-raid-quest"
    >
      <div
        className={clsx(
          "rounded-2xl border-2 border-black/60 bg-[#121826]/55 transition-colors [text-shadow:0_1px_2px_#000]",
          touch ? "px-2.5 py-1.5" : "px-3.5 py-2.5",
          flash && "bg-[#173326]/80",
        )}
      >
        <button
          type="button"
          onClick={() => {
            playUi("click");
            setHidden((h) => !h);
          }}
          aria-expanded={!hidden}
          className="font-body pointer-events-auto -mx-1 flex min-h-8 w-[calc(100%+0.5rem)] items-center justify-between gap-2 rounded-lg px-1 text-left focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70"
        >
          <span className={clsx("font-bold uppercase tracking-[0.14em] text-zooa-lime", touch ? "text-[0.6875rem]" : "text-xs")}>
            First raid · {done}/{view.lines.length}
          </span>
          <span className={clsx("flex shrink-0 items-center gap-1", touch ? "text-xs" : "text-sm")}>
            {hidden && view.to && <ToMark view={view} touch={touch} />}
            <svg viewBox="0 0 24 24" className={clsx("h-4 w-4 shrink-0 text-white/70 transition-transform", hidden && "-rotate-90")} aria-hidden>
              <path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <span className="sr-only">{hidden ? "Show the quest" : "Hide the quest"}</span>
        </button>
        {!hidden && (
          <ol className={clsx("flex flex-col", touch ? "mt-0.5 gap-0.5" : "mt-1 gap-1")}>
            {view.lines.map((l) => (fold && l.state !== "active" ? null : <QuestRow key={l.id} line={l} view={view} touch={touch} />))}
          </ol>
        )}
        {!hidden && view.healTip && (
          <p className={clsx("font-body mt-1 font-semibold leading-snug text-amber-300", touch ? "text-[0.6875rem]" : "text-[0.8125rem]")}>{view.healTip}</p>
        )}
      </div>
    </div>
  );
}

function QuestRow({ line, view, touch }: { line: QuestLine; view: QuestView; touch: boolean }) {
  const active = line.state === "active";
  return (
    <li className="flex flex-col">
      <span className={clsx("flex items-start gap-1.5", touch ? "text-xs leading-tight" : "text-sm leading-snug")}>
        <Check state={line.state} touch={touch} />
        <span
          className={clsx(
            "font-body min-w-0 flex-1",
            line.state === "done" && "text-white/50",
            active && "font-bold text-white",
            line.state === "todo" && "text-white/45",
          )}
        >
          {line.text}
          {line.count && <span className="ml-1 tabular-nums text-white/70">({line.count})</span>}
        </span>
        {active && view.to && <ToMark view={view} touch={touch} />}
      </span>
      {active && (
        <span className={clsx("font-body pl-5 leading-snug text-white/80", touch ? "text-[0.6875rem]" : "text-[0.8125rem]")}>{view.hint}</span>
      )}
    </li>
  );
}

/** The red direction arrow and distance to the active step's mark. */
function ToMark({ view, touch }: { view: QuestView; touch: boolean }) {
  if (!view.to) return null;
  return (
    <span className="ml-1 flex shrink-0 items-center gap-0.5 font-body font-bold tabular-nums" style={{ color: QUEST_RED }}>
      <svg viewBox="0 0 24 24" className={touch ? "h-3.5 w-3.5" : "h-4 w-4"} style={{ transform: `rotate(${view.to.deg}deg)` }} aria-label="Direction">
        <path d="M3 12h13M12 6l7 6-7 6" fill="none" stroke="#000" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M3 12h13M12 6l7 6-7 6" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {view.to.meters} m
    </span>
  );
}

function Check({ state, touch }: { state: QuestLine["state"]; touch: boolean }) {
  const size = touch ? "mt-px h-3.5 w-3.5" : "mt-0.5 h-4 w-4";
  if (state === "done") {
    return (
      <svg viewBox="0 0 24 24" className={clsx(size, "shrink-0 text-zooa-lime")} aria-label="Done">
        <path d="M4 12.5l5 5L20 6.5" fill="none" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <span
      className={clsx(size, "shrink-0 rounded-full border-2", state === "active" ? "border-[#ff4d4d] bg-[#ff4d4d]/30" : "border-white/35")}
      aria-hidden
    />
  );
}
