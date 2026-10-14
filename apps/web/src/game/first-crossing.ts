/**
 * `First crossing` on the client (docs/HEX_WORLD.md §8.5): the quest right after the first extraction —
 * cross a gate to a T2 tile with 20+ min left (gates lit), open 2 marked containers, come back to a T1
 * tile and extract; the reward is one bound Evac flare. WP-8 defines and runs it (shared quests.ts, the
 * game server); WP-9 only draws it. Texts are the rules book's firstCrossingSteps().
 *
 * Wire format (proposal to WP-8, kept apart from the first-raid chain's numeric prefix in the same
 * SelfState.quest field): `fc|<step 0..3>|<containers opened>` — step 3 = done. Anything else → null.
 */
import { NEWBIE, firstCrossingSteps } from "@extract/shared";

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
export function decodeFirstCrossing(raw: string | undefined): { step: 0 | 1 | 2 | 3; opened: number } | null {
  const m = /^fc\|([0-3])\|(\d{1,2})$/.exec(raw ?? "");
  if (!m) return null;
  return { step: Number(m[1]) as 0 | 1 | 2 | 3, opened: Number(m[2]) };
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
