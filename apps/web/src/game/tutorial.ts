/**
 * First-raid quest line on the client (alpha, Vlad 11.10; rules and copy: @extract/shared
 * first-raid.ts, the chain itself runs on the game server: sim/first-raid.ts). The server sends the
 * step and its marks in SelfState.quest (owner-only); this turns them into what the HUD shows:
 *   - hudQuest: the snapshot part (hud.ts buildHud): the step and each mark relative to the raider;
 *   - questView: the panel (tutorial-overlay.tsx): four lines with checks — loot the crate, take down a
 *     marauder (then "Search the body" on the same line), open the marked crates (n/2), extract —
 *     the active line's hint, and its mark as a direction + distance, quantized so React only
 *     re-renders when something visible changes.
 * The markers on the screen edge, the world, the minimap and the full map are quest-marks.ts.
 * Pure: hud.ts and the panel feed it snapshots, tests feed fakes. The "Finish the tutorial" pass task
 * is still settled by the web from the exit report (extract + a container + a kill): the chain walks
 * the raider through exactly that.
 */

import { QUEST_TITLES, decodeQuest, questHint, questPassed, type QuestStep } from "@extract/shared";
import type { HudSnapshot } from "./types";

/** HUD distance convention (hud.ts PX_PER_METER). */
const PX_PER_METER = 40;
/** Below this share of max HP (with a bandage or medkit carried) the panel adds a heal tip. */
export const QUEST_HEAL_TIP_HP = 0.5;

/** One quest mark relative to the raider (world px). */
export interface HudQuestMark {
  x: number;
  y: number;
  dx: number;
  dy: number;
  dist: number;
  done: boolean;
}

/** HudSnapshot.quest: the first-raid chain of this raid (null = not a first raid). */
export interface HudQuest {
  step: QuestStep;
  marks: HudQuestMark[];
}

/** SelfState.quest + the raider's position → HudSnapshot.quest (null for "" or a malformed value). */
export function hudQuest(raw: string | undefined, self: { x: number; y: number } | null): HudQuest | null {
  const q = decodeQuest(raw ?? "");
  if (!q) return null;
  return {
    step: q.step,
    marks: q.marks.map((p) => {
      const dx = self ? p.x - self.x : 0;
      const dy = self ? p.y - self.y : 0;
      return { x: p.x, y: p.y, dx, dy, dist: Math.hypot(dx, dy), done: p.done };
    }),
  };
}

/** The mark the raider should head for now: the nearest one not done yet, or null. */
export function activeMark(q: Pick<HudQuest, "marks">): HudQuestMark | null {
  let best: HudQuestMark | null = null;
  for (const m of q.marks) if (!m.done && (!best || m.dist < best.dist)) best = m;
  return best;
}

export type QuestLineId = "crate" | "marauder" | "crates" | "extract";

export interface QuestLine {
  id: QuestLineId;
  text: string;
  state: "done" | "active" | "todo";
  /** The marked crates line: "1/2". */
  count?: string;
}

/** What the quest panel shows (all of it visible: equal views = no re-render). */
export interface QuestView {
  step: QuestStep;
  lines: QuestLine[];
  /** One line under the active step (desktop or touch wording). */
  hint: string;
  /** The active mark: arrow angle (whole degrees, screen space) and metres; null without one. */
  to: { deg: number; meters: number } | null;
  /** Hurt with meds in the bag: the heal key / button. */
  healTip: string | null;
}

const LINES: readonly QuestLineId[] = ["crate", "marauder", "crates", "extract"];

/**
 * The quest panel's slice of a HUD snapshot: null when there is no quest, the raider is dead or out,
 * or a search panel is open (the loot window has the screen).
 */
export function questSlice(s: Pick<HudSnapshot, "quest" | "self">, touch: boolean): QuestView | null {
  const q = s.quest;
  const me = s.self;
  if (!q || !me || !me.alive || me.extractedAt > 0 || me.search) return null;
  return questView(q, touch, { hp: me.hp, maxHp: me.maxHp, meds: me.bandages + me.medkits });
}

/** The panel of `q` (`touch`: touch wording). `hp` / `meds`: the heal tip (null = no tip). */
export function questView(q: HudQuest, touch: boolean, hurt: { hp: number; maxHp: number; meds: number } | null = null): QuestView {
  const step = q.step;
  const lines = LINES.map((id): QuestLine => {
    // "Search the body" takes the marauder line once the kill is made.
    const own: QuestStep = id === "marauder" && step === "body" ? "body" : id;
    const passed = id === "marauder" ? questPassed(step, "body") : questPassed(step, id);
    const state = passed ? "done" : own === step ? "active" : "todo";
    let text = QUEST_TITLES[own];
    let count: string | undefined;
    if (id === "crates" && state === "active" && q.marks.length > 0) {
      if (q.marks.length === 1) text = "Open the marked crate";
      count = `${q.marks.filter((m) => m.done).length}/${q.marks.length}`;
    }
    return count ? { id, text, state, count } : { id, text, state };
  });
  const mark = activeMark(q);
  const healTip =
    hurt && hurt.meds > 0 && hurt.hp > 0 && hurt.hp < hurt.maxHp * QUEST_HEAL_TIP_HP
      ? touch ? "Hurt? Tap + to bandage up." : "Hurt? Press 3 to bandage up."
      : null;
  return {
    step,
    lines,
    hint: questHint(step, touch),
    to: mark ? { deg: Math.round((Math.atan2(mark.dy, mark.dx) * 180) / Math.PI), meters: Math.max(0, Math.round(mark.dist / PX_PER_METER)) } : null,
    healTip,
  };
}
