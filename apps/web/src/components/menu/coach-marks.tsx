"use client";

import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { playUi } from "@/game/audio/ui-sounds";
import { coachStageDue } from "@/lib/lobby/newcomer";

/** "play" = the PLAY tip was seen; "1" = every tip (also what the old three-tip tour wrote). */
const DONE_KEY = "spoils.coachDone";

interface CoachStep {
  /** data-coach value of the target (the first visible one wins: tile grid or phone dock). */
  id: "play" | "inventory" | "shop";
  title: string;
  text: string;
}

/** First visit: only PLAY (FTUE 11.10). The first raid itself walks the player through loot, fight, extract. */
export const PLAY_STEPS: readonly CoachStep[] = [
  {
    id: "play",
    title: "Drop in",
    text: "PLAY drops you onto the live map. Your first raid shows you what to do: loot, fight, then reach the extract.",
  },
];

/**
 * After an account's first raid: Gear and Shop (a guest never gets them: Gear is a sign-in wall for
 * guests, and a newcomer has nothing to equip or sell yet).
 */
export const GEAR_STEPS: readonly CoachStep[] = [
  { id: "inventory", title: "Your gear", text: "Pick what you take into the raid here. Anything you bring in can be lost if you die." },
  {
    id: "shop",
    title: "Shop",
    text: "Traders sell ammo and meds for CR, and the market is where raiders trade the gear they extract.",
  },
];

const NO_STEPS: readonly CoachStep[] = [];

/** The tips still due on this device (lib/lobby/newcomer.ts coachStageDue). */
function stepsDue(done: string | null | undefined, veteran: boolean): readonly CoachStep[] {
  if (done === undefined) return NO_STEPS;
  const stage = coachStageDue(done, veteran);
  return stage === "play" ? PLAY_STEPS : stage === "gear" ? GEAR_STEPS : NO_STEPS;
}

function readDone(): string | null {
  try {
    return window.localStorage.getItem(DONE_KEY);
  } catch {
    return null;
  }
}

function targetOf(id: string): HTMLElement | null {
  for (const el of document.querySelectorAll<HTMLElement>(`[data-coach="${id}"]`)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return el;
  }
  return null;
}

type Box = { x: number; y: number; w: number; h: number };

/**
 * Coach marks of the main menu (alpha, GAME_DESIGN §18f; FTUE 11.10): a lit ring around the real
 * control and a short bubble next to it. A first visit gets the PLAY tip alone; Gear and Shop come
 * once an account has a raid behind it (`veteran`), never for a guest. "Next" walks on, the last "Got
 * it" ends that stage and "Skip tips" ends every tip, for good on this device (localStorage). Paused
 * while a panel, sheet or modal is open (`paused`). Clicks go through to the menu: nothing is blocked.
 */
export function CoachMarks({ paused, veteran }: { paused: boolean; veteran: boolean }) {
  /** DONE_KEY as read after mount (undefined before: nothing shows on the server render). */
  const [done, setDone] = useState<string | null | undefined>(undefined);
  const [step, setStep] = useState(0);
  const [box, setBox] = useState<Box | null>(null);
  const [vw, setVw] = useState(0);
  const [vh, setVh] = useState(0);

  useEffect(() => setDone(readDone()), []);
  const steps = stepsDue(done, veteran);
  // A new stage (the first raid made this player a veteran) starts at its first tip.
  useEffect(() => setStep(0), [steps]);
  const current = steps[step] ?? null;

  const measure = useCallback(() => {
    if (!current) return;
    const el = targetOf(current.id);
    setVw(window.innerWidth);
    setVh(window.innerHeight);
    if (!el) {
      setBox(null);
      return;
    }
    const r = el.getBoundingClientRect();
    setBox({ x: r.left, y: r.top, w: r.width, h: r.height });
  }, [current]);

  useLayoutEffect(() => {
    measure();
    if (!current) return;
    // The menu settles (fonts, art, the world card) in the first second: re-measure a few times.
    const ts = [150, 600, 1500].map((ms) => window.setTimeout(measure, ms));
    window.addEventListener("resize", measure);
    return () => {
      ts.forEach((t) => window.clearTimeout(t));
      window.removeEventListener("resize", measure);
    };
  }, [measure, current, paused]);

  /** "play" after the PLAY stage, "1" after Gear and Shop or a skip. */
  const finish = useCallback((value: "play" | "1") => {
    try {
      window.localStorage.setItem(DONE_KEY, value);
    } catch {
      /* private mode: tips come back next visit */
    }
    setDone(value);
  }, []);

  if (!current || paused || !box) return null;
  const s = current;
  const last = step === steps.length - 1;
  const stageDone = steps === PLAY_STEPS ? "play" : "1";
  const pad = 6;
  const ring = { left: box.x - pad, top: box.y - pad, width: box.w + 2 * pad, height: box.h + 2 * pad };

  // Bubble: beside the target on the side with more room, clamped to the screen.
  const bw = Math.min(288, vw - 24);
  const right = box.x + box.w / 2 < vw / 2;
  let left = right ? ring.left + ring.width + 12 : ring.left - bw - 12;
  let top = ring.top;
  if (left < 12 || left + bw > vw - 12) {
    // No room beside it (portrait phones): above or below instead.
    left = Math.max(12, Math.min(vw - bw - 12, box.x + box.w / 2 - bw / 2));
    top = box.y > vh / 2 ? ring.top - 160 : ring.top + ring.height + 12;
  }
  top = Math.max(12, Math.min(vh - 172, top));

  return (
    <div className="pointer-events-none fixed inset-0 z-40" aria-live="polite">
      <div
        className="absolute rounded-2xl border-[3px] border-zooa-lime shadow-[0_0_0_9999px_rgba(4,6,10,0.55),0_0_24px_rgba(204,255,0,0.6)]"
        style={ring}
        aria-hidden
      />
      <div
        role="dialog"
        aria-label={steps.length > 1 ? `Tip ${step + 1} of ${steps.length}: ${s.title}` : `Tip: ${s.title}`}
        className="toon-panel pointer-events-auto absolute bg-[#121826] p-3 animate-pop-in motion-reduce:animate-none"
        style={{ left, top, width: bw }}
      >
        <p className="font-body text-xs font-bold uppercase tracking-[0.14em] text-zooa-lime">
          {steps.length > 1 ? `Tip ${step + 1}/${steps.length}` : "Tip"}
        </p>
        <p className="toon-text-thin mt-0.5 text-xl tracking-wide text-white">{s.title}</p>
        <p className="font-body mt-1 text-sm leading-snug text-white/90">{s.text}</p>
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              playUi("click");
              finish("1");
            }}
            className="font-body min-h-11 rounded-lg px-2 -mx-2 text-sm font-semibold text-white/80 underline decoration-white/40 underline-offset-2 hover:text-white focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70"
          >
            Skip tips
          </button>
          <button
            type="button"
            autoFocus
            onClick={() => {
              playUi("click");
              if (last) finish(stageDone);
              else setStep(step + 1);
            }}
            className="toon-btn min-h-11 px-5 text-base"
          >
            <span className="optical-center">{last ? "Got it" : "Next"}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
