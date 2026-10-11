/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/tutorial.test.ts
 * First-raid quest line on the client (tutorial.ts): SelfState.quest → the HUD's quest, the panel's
 * four lines with checks, the active mark's direction and distance, the heal tip; the map marks
 * (quest-marks.ts questMarks, questMarkLabel).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeQuest, type QuestState } from "@extract/shared";
import { questMarkLabel, questMarks } from "./quest-marks";
import { activeMark, hudQuest, questSlice, questView, type HudQuest } from "./tutorial";
import type { HudSelf } from "./types";

const ME = { x: 1000, y: 1000 };

function hq(q: QuestState, me = ME): HudQuest {
  const h = hudQuest(encodeQuest(q), me);
  assert.ok(h);
  return h;
}

describe("first-raid quest (client)", () => {
  it("decodes SelfState.quest relative to the raider; no quest for '' or junk", () => {
    assert.equal(hudQuest("", ME), null);
    assert.equal(hudQuest(undefined, ME), null);
    assert.equal(hudQuest("nope", ME), null);
    const h = hq({ step: "crate", marks: [{ x: 1170, y: 1000, done: false }] });
    assert.deepEqual(h.marks[0], { x: 1170, y: 1000, dx: 170, dy: 0, dist: 170, done: false });
  });

  it("four lines with checks; 'Search the body' takes the marauder line after the kill", () => {
    const states = (q: QuestState) => questView(hq(q), false).lines.map((l) => `${l.id}:${l.state}`);
    assert.deepEqual(states({ step: "crate", marks: [] }), ["crate:active", "marauder:todo", "crates:todo", "extract:todo"]);
    assert.deepEqual(states({ step: "marauder", marks: [] }), ["crate:done", "marauder:active", "crates:todo", "extract:todo"]);
    const body = questView(hq({ step: "body", marks: [] }), false);
    assert.deepEqual(body.lines.map((l) => l.state), ["done", "active", "todo", "todo"]);
    assert.equal(body.lines[1]!.text, "Search the body");
    assert.equal(questView(hq({ step: "marauder", marks: [] }), false).lines[1]!.text, "Take down a marauder");
    assert.deepEqual(states({ step: "extract", marks: [] }), ["crate:done", "marauder:done", "crates:done", "extract:active"]);
    assert.ok(questView(hq({ step: "done", marks: [] }), false).lines.every((l) => l.state === "done"));
  });

  it("marked crates: a check each, n/2 on the line, the arrow to the nearest one left", () => {
    const q = hq({ step: "crates", marks: [{ x: 1000, y: 400, done: true }, { x: 1000, y: 1800, done: false }] });
    const v = questView(q, false);
    assert.equal(v.lines[2]!.text, "Open the 2 marked crates");
    assert.equal(v.lines[2]!.count, "1/2");
    assert.deepEqual(v.to, { deg: 90, meters: 20 }, "straight down (screen y), 800 px = 20 m");
    assert.equal(activeMark(q)!.y, 1800);
    const one = questView(hq({ step: "crates", marks: [{ x: 1400, y: 1000, done: false }] }), false);
    assert.equal(one.lines[2]!.text, "Open the marked crate");
    assert.equal(one.lines[2]!.count, "0/1");
  });

  it("the active hint has desktop and touch wording; no arrow without a mark", () => {
    const q = hq({ step: "crate", marks: [] });
    assert.match(questView(q, false).hint, /press F/);
    assert.match(questView(q, true).hint, /tap USE/);
    assert.equal(questView(q, false).to, null);
    assert.match(questView(hq({ step: "marauder", marks: [{ x: 0, y: 1000, done: false }] }), false).hint, /click to shoot/);
  });

  it("heal tip only when hurt below half with meds", () => {
    const q = hq({ step: "marauder", marks: [] });
    assert.equal(questView(q, false, { hp: 40, maxHp: 100, meds: 0 }).healTip, null);
    assert.equal(questView(q, false, { hp: 60, maxHp: 100, meds: 2 }).healTip, null);
    assert.match(questView(q, false, { hp: 40, maxHp: 100, meds: 1 })!.healTip!, /Press 3/);
    assert.match(questView(q, true, { hp: 40, maxHp: 100, meds: 1 })!.healTip!, /Tap \+/);
  });

  it("map marks: every mark of the step with its tag (searched crates included, drawn dim); none once done", () => {
    assert.deepEqual(questMarks(null), []);
    assert.deepEqual(questMarks({ step: "done", marks: [{ x: 1, y: 2, done: false }] }), []);
    assert.deepEqual(questMarks({ step: "crates", marks: [{ x: 1, y: 2, done: true }, { x: 3, y: 4, done: false }] }), [
      { x: 1, y: 2, done: true, label: "MARKED CRATE" },
      { x: 3, y: 4, done: false, label: "MARKED CRATE" },
    ]);
    assert.deepEqual(
      (["crate", "marauder", "body", "crates", "extract"] as const).map(questMarkLabel),
      ["Your crate", "Marauder", "Body", "Marked crate", "Extract"],
    );
  });

  it("the panel slice: none without a quest, when dead or out, or while a search panel is open", () => {
    const self = { alive: true, extractedAt: 0, search: null, hp: 100, maxHp: 100, bandages: 1, medkits: 0 } as unknown as HudSelf;
    const quest = hq({ step: "crate", marks: [{ x: 1100, y: 1000, done: false }] });
    assert.ok(questSlice({ quest, self }, false));
    assert.equal(questSlice({ quest: null, self }, false), null);
    assert.equal(questSlice({ quest, self: null }, false), null);
    assert.equal(questSlice({ quest, self: { ...self, alive: false } }, false), null);
    assert.equal(questSlice({ quest, self: { ...self, extractedAt: 5 } }, false), null);
    assert.equal(questSlice({ quest, self: { ...self, search: { key: "kfr1.0", title: "", startMs: 0, readyAtMs: 1 } } }, false), null);
  });
});
