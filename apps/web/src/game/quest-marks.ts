/**
 * First-raid quest markers (rules: @extract/shared first-raid.ts; the server sends the step and its
 * marks in SelfState.quest, game-server sim/first-raid.ts). Every frame, from the local player's own
 * SelfState.quest:
 *   - screen layer, above the fog: a red diamond bobbing over each open mark in view, with a pulsing
 *     ring at the spot (on the marauder's sprite while the client draws it: QuestMark.id, so the marker
 *     never trails a moving target by the server's once-a-second refresh); a red arrow at the screen
 *     edge with "Marauder · 34 m" toward one off screen (party.ts edgeAnchor, keeping out of the
 *     minimap, the quest panel (hud-panels.ts) and, on touch, the HUD bars);
 *   - worldEventsView.quest for the minimap (a red pip, an edge pip outside its window) and the full
 *     map (a red target with its tag; searched marked crates dim with a check).
 * Positions are the server's (the marauder's is how a newcomer finds one through the fog: personal
 * by design) or the raider's own crates and extract. Nothing shows outside the first raid, in the death
 * replay, while spectating, or once the raider is dead or out.
 * Pure parts (questMarkLabel, questMarks) are tested in tutorial.test.ts.
 */

import { Container, Graphics, Text } from "pixi.js";
import { decodeQuest, type QuestState, type QuestStep } from "@extract/shared";
import { firstCrossingMarks } from "./first-crossing";
import { PX_PER_METER } from "./cinematics";
import { hudPanelRects, hudPanelsVersion } from "./hud-panels";
import { arrowInsets, arrowObstacles, edgeAnchor, type EdgeInsets, type ScreenRect } from "./party";
import { safeInsets, type SafeInsets } from "./safe-area";
import type { GameContext, GameSystem } from "./systems";
import { shouldUseTouch } from "./touch-mode";
import { QUEST_COLOR, worldEventsView, type QuestMarkView } from "./world-events-marks";

const FONT = "ui-rounded, 'Trebuchet MS', system-ui, sans-serif";
/** Edge arrows keep this far from the screen edges (as the party arrows; touch: below the top row). */
const INSETS: EdgeInsets = { left: 26, right: 26, top: 26, bottom: 30 };
const INSETS_TOUCH: EdgeInsets = { ...INSETS, top: 64 };
/** The arrow's label sits this far inward of its tip. */
const LABEL_PX = 30;
/** lastSeen(id).at this recent = the target's entity is drawn this frame (party.ts IN_VIEW_MS). */
const IN_VIEW_MS = 120;
/** worldEventsView.quest off the chain: one shared empty list. */
const NO_MARKS: QuestMarkView[] = [];

/** What a mark of `step` is called next to its arrow (and, upper-case, on the full map). */
export function questMarkLabel(step: QuestStep): string {
  switch (step) {
    case "crate":
      return "Your crate";
    case "marauder":
      return "Marauder";
    case "body":
      return "Body";
    case "crates":
      return "Marked crate";
    case "extract":
      return "Extract";
    default:
      return "";
  }
}

/** The full-map / minimap marks of a quest (worldEventsView.quest). */
export function questMarks(q: QuestState | null): QuestMarkView[] {
  if (!q || q.step === "done") return [];
  const label = questMarkLabel(q.step).toUpperCase();
  return q.marks.map((m) => ({ x: m.x, y: m.y, done: m.done, label }));
}

interface Mark {
  root: Container;
  pin: Graphics;
  ring: Graphics;
  arrow: Graphics;
  label: Text;
}

function makeMark(parent: Container): Mark {
  const root = new Container();
  root.eventMode = "none";
  // A diamond with a short stem pointing down at the spot.
  const pin = new Graphics()
    .poly([0, -26, 11, -15, 0, -4, -11, -15])
    .fill({ color: QUEST_COLOR })
    .stroke({ width: 2.5, color: 0x0b0b0b, alpha: 0.9 })
    .circle(0, -15, 3.5)
    .fill({ color: 0xffffff });
  const ring = new Graphics().circle(0, 0, 1).stroke({ width: 0.12, color: QUEST_COLOR, alpha: 0.9 });
  // Points along +x; rotated toward the mark.
  const arrow = new Graphics().poly([16, 0, -9, -11, -3, 0, -9, 11]).fill({ color: QUEST_COLOR }).stroke({ width: 2.5, color: 0x0b0b0b, alpha: 0.9 });
  const label = new Text({
    text: "",
    style: { fontFamily: FONT, fontSize: 13, fontWeight: "800", fill: 0xff9a8c, stroke: { color: 0x0b0b0b, width: 4 } },
    resolution: 2,
  });
  label.anchor.set(0.5, 1);
  root.addChild(ring, pin, arrow, label);
  parent.addChild(root);
  return { root, pin, ring, arrow, label };
}

/** The quest markers (module comment). */
export function createQuestMarksSystem(): GameSystem {
  let root: Container | null = null;
  const marks: Mark[] = [];
  let disposed = false;
  const touch = shouldUseTouch();
  let raw = "";
  let quest: QuestState | null = null;
  let mapMarks: QuestMarkView[] = [];
  let avoidFor: { w: number; h: number; safe: SafeInsets | null; panels: number; rects: ScreenRect[]; ins: EdgeInsets } = {
    w: -1,
    h: -1,
    safe: null,
    panels: -1,
    rects: [],
    ins: INSETS,
  };

  const hideAll = () => {
    for (const mk of marks) mk.root.visible = false;
  };

  return {
    id: "quest-marks",
    init(ctx) {
      root = new Container();
      root.label = "quest-marks";
      root.eventMode = "none";
      root.interactiveChildren = false;
      ctx.layers.screen.addChild(root);
    },
    frame(_dt, ctx: GameContext) {
      if (!root || disposed) return;
      const self = ctx.self();
      const s = self?.quest ?? "";
      if (s !== raw) {
        raw = s;
        // The first raid's chain, else `First crossing` step 1's marked containers (HW §8.5, first-crossing.ts).
        quest = decodeQuest(s) ?? firstCrossingMarks(s);
        mapMarks = questMarks(quest);
      }
      const me = ctx.me();
      const live = (ctx.view?.() ?? "live") === "live" && !!me?.alive && (self?.extractedAt ?? 0) === 0;
      if (!quest || quest.step === "done" || !live) {
        // The minimap and the full map follow the same rule: no marks in the death replay, while
        // spectating, or once the raider is dead or out (the server never clears a dead raider's quest).
        worldEventsView.quest = NO_MARKS;
        hideAll();
        return;
      }
      worldEventsView.quest = mapMarks;
      const cam = ctx.camera();
      const w = cam.width;
      const h = cam.height;
      const safe = safeInsets();
      const panels = hudPanelsVersion();
      if (avoidFor.w !== w || avoidFor.h !== h || avoidFor.safe !== safe || avoidFor.panels !== panels) {
        const rects = [...arrowObstacles(w, h, touch, safe), ...hudPanelRects()];
        avoidFor = { w, h, safe, panels, rects, ins: arrowInsets(touch ? INSETS_TOUCH : INSETS, safe) };
      }
      const pos = ctx.selfPos();
      const now = performance.now();
      const pulse = 0.5 + 0.5 * Math.sin(now / 240);
      const name = questMarkLabel(quest.step);
      let used = 0;
      for (const m of quest.marks) {
        if (m.done) continue;
        const mk = marks[used] ?? (marks[used] = makeMark(root));
        used++;
        mk.root.visible = true;
        // The marauder drawn this frame: its sprite, not the server's once-a-second position.
        const seen = m.id ? ctx.lastSeen(m.id) : null;
        const inView = !!seen && now - seen.at <= IN_VIEW_MS;
        const wx = inView ? seen!.x : m.x;
        const wy = inView ? seen!.y : m.y;
        const p = ctx.toScreen(wx, wy);
        const a = edgeAnchor(w, h, p.x, p.y, avoidFor.ins, avoidFor.rects);
        if (a.onScreen) {
          mk.root.position.set(p.x, p.y);
          mk.pin.visible = mk.ring.visible = true;
          mk.arrow.visible = mk.label.visible = false;
          mk.pin.position.set(0, -(30 + 6 * pulse) * Math.max(0.6, cam.zoom));
          const r = (34 + 10 * pulse) * cam.zoom;
          mk.ring.scale.set(r);
          mk.ring.alpha = 0.35 + 0.4 * (1 - pulse);
        } else {
          mk.root.position.set(a.x, a.y);
          mk.pin.visible = mk.ring.visible = false;
          mk.arrow.visible = mk.label.visible = true;
          mk.arrow.rotation = a.angle;
          const text = `${name} · ${Math.max(1, Math.round(Math.hypot(wx - pos.x, wy - pos.y) / PX_PER_METER))} m`;
          if (mk.label.text !== text) mk.label.text = text;
          // Inward of the tip, nudged so the text never crosses the screen edge.
          const lx = -Math.cos(a.angle) * LABEL_PX;
          const ly = -Math.sin(a.angle) * LABEL_PX + 8;
          const half = mk.label.width / 2 + 4;
          const gx = Math.max(safe.left + half, Math.min(w - safe.right - half, a.x + lx)) - a.x;
          mk.label.position.set(gx, ly);
        }
      }
      for (let i = used; i < marks.length; i++) marks[i]!.root.visible = false;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      worldEventsView.quest = NO_MARKS;
      marks.length = 0;
      root?.destroy({ children: true });
      root = null;
    },
  };
}
