/**
 * `First crossing` on the client (docs/HEX_WORLD.md §8.5): the quest right after the first extraction —
 * cross a gate to a T2 tile with 20+ min left (gates lit), open 2 marked containers, come back to a T1
 * tile and extract; the reward is one bound Evac flare. WP-8 defines and runs it (shared quests.ts, the
 * game server); WP-9 only draws it. Texts are the rules book's firstCrossingSteps().
 *
 * Wire format (proposal to WP-8, kept apart from the first-raid chain's numeric prefix in the same
 * SelfState.quest field): `fc|<step 0..3>|<containers opened>[|<marks>]` — step 3 = done; `<marks>` = the
 * marked containers of step 1 as the first-raid chain writes its marks (`x,y,done;x,y,done`, integer world
 * px, encodeQuest's syntax). Anything else → null. The marks are drawn by quest-marks.ts (diamonds, edge
 * arrows, minimap and full-map pins) like the first raid's marked crates; the gates of steps 0 and 2 are lit
 * by gates-system.ts (firstCrossingLit).
 */
import { NEWBIE, QUEST_MAX_MARKS, firstCrossingSteps, type QuestMark, type QuestState } from "@extract/shared";

export interface FirstCrossingLine {
  text: string;
  state: "done" | "active" | "todo";
  /** The containers line: "1/2". */
  count?: string;
}

export interface FirstCrossingView {
  step: 0 | 1 | 2 | 3;
  lines: FirstCrossingLine[];
}

/** SelfState.quest → the First crossing state, null for anything else (the first raid, "", garbage). */
export function decodeFirstCrossing(raw: string | undefined): { step: 0 | 1 | 2 | 3; opened: number; marks: QuestMark[] } | null {
  const m = /^fc\|([0-3])\|(\d{1,2})(?:\|(.*))?$/.exec(raw ?? "");
  if (!m) return null;
  const marks: QuestMark[] = [];
  for (const part of (m[3] ?? "").split(";").slice(0, QUEST_MAX_MARKS)) {
    const p = /^(-?\d{1,6}),(-?\d{1,6}),([01])$/.exec(part);
    if (p) marks.push({ x: Number(p[1]), y: Number(p[2]), done: p[3] === "1" });
  }
  return { step: Number(m[1]) as 0 | 1 | 2 | 3, opened: Number(m[2]), marks };
}

/**
 * The marked containers of step 1 as a quest-marks state (step "crates": `Marked crate` pins, a searched
 * one dims with a check); null on any other step or without marks.
 */
export function firstCrossingMarks(raw: string | undefined): QuestState | null {
  const q = decodeFirstCrossing(raw);
  if (!q || q.step !== 1 || q.marks.length === 0) return null;
  return { step: "crates", marks: q.marks };
}

/** The panel lines: done / active / todo per step, the containers count on step 2. */
export function firstCrossingView(raw: string | undefined): FirstCrossingView | null {
  const q = decodeFirstCrossing(raw);
  if (!q) return null;
  const need = NEWBIE.FIRST_CROSSING_CONTAINERS;
  const opened = Math.max(0, Math.min(need, q.opened));
  const lines = firstCrossingSteps().map((text, i): FirstCrossingLine => {
    const state = i < q.step ? "done" : i === q.step ? "active" : "todo";
    return i === 1 ? { text, state, count: `${state === "done" ? need : opened}/${need}` } : { text, state };
  });
  return { step: q.step, lines };
}
