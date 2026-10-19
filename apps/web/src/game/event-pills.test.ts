/**
 * The resource event pills of the raid HUD (WP-10; docs/HEX_WORLD.md §9.5–§9.8): the countdown, the kind's status, the
 * holder, the quota lines and the load — every text from the rules book; the store tells its readers only of a change.
 * Run: apps/game-server/node_modules/.bin/tsx --test src/game/event-pills.test.ts (from apps/web)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { KOTH_CTL, RES_EVENTS, WEV_STATE, encodeEventAux, type EventAux } from "@extract/shared";
import { eventPills, eventPillTexts, eventPillsOf, eventPillsView, type EventPillsView } from "./event-pills";

const OIL_VIEW: EventPillsView = { kind: "oil", state: WEV_STATE.ANNOUNCED, startsInMs: 130_000, ctl: KOTH_CTL.IDLE, prog: 0, minted: 0, cap: 300, holder: "", aux: "", load: 0, signal: -1 };
const texts = (v: Partial<EventPillsView>, aux?: EventAux) => eventPillTexts({ ...OIL_VIEW, ...v, ...(aux ? { aux: encodeEventAux(aux) } : {}) }).map((p) => `${p.tone}:${p.text}`);

test("announced: the countdown pill to the start", () => {
  assert.deepEqual(texts({}), ["event:OIL PUMP · 2:10"]);
});

test("the pump: running with the next barrel, the holder, the sides at quota, the load", () => {
  assert.deepEqual(texts({ state: WEV_STATE.ACTIVE, ctl: KOTH_CTL.RUNNING, prog: 128, minted: 42, holder: "ABC", load: 36 }, { q: ["XYZ"] }), [
    "event:Oil pump: running · next barrel 0:15",
    "held:Held by [ABC]",
    "warn:Pump quota reached for [XYZ]",
    "load:Load 36/60 · −18% speed",
  ]);
  assert.deepEqual(texts({ state: WEV_STATE.ACTIVE, ctl: KOTH_CTL.CONTESTED, holder: "ABC" }), ["warn:Contested — pump stopped"], "no holder line while contested");
  assert.equal(texts({ state: WEV_STATE.ACTIVE, ctl: KOTH_CTL.GUARDED })[0], "warn:Guarded — clear the guards");
});

test("the valves, the convoy and the object events print their own status", () => {
  assert.deepEqual(texts({ kind: "water", state: WEV_STATE.ACTIVE, holder: "ABC" }, { v: ["ABC", "", "ABC"] }), ["event:Valves 2/3 · [ABC]"]);
  assert.deepEqual(texts({ kind: "convoy", state: WEV_STATE.ACTIVE }, { t: 64 }), ["event:Convoy · truck 64%"]);
  assert.deepEqual(texts({ kind: "convoy", state: WEV_STATE.ACTIVE }, { t: 0, s: true }), ["event:Convoy stopped — search the crates"]);
  assert.deepEqual(texts({ kind: "scrap", state: WEV_STATE.ACTIVE, minted: 142 }), ["event:Scrap yard 142/300"]);
});

test("the vault prints the drill (progress, HP, openings) and the crash its scanner's Signal", () => {
  assert.deepEqual(texts({ kind: "vault", state: WEV_STATE.ACTIVE }, { o: [2] }), ["event:Vault 2/5 open · plant the drill"]);
  assert.deepEqual(texts({ kind: "vault", state: WEV_STATE.ACTIVE }, { o: [2, 15], d: 80, dp: 42 }), ["event:Drill 42% · HP 80% · 2/5 open"]);
  assert.deepEqual(texts({ kind: "vault", state: WEV_STATE.ACTIVE }, { o: [5] }), ["event:Vault open"]);
  assert.deepEqual(texts({ kind: "crash", state: WEV_STATE.ACTIVE, minted: 20, cap: 100, signal: 3 }), ["event:Satellite crash 20/100", "held:Signal 3/5"]);
  assert.deepEqual(texts({ kind: "crash", state: WEV_STATE.ACTIVE, minted: 20, cap: 100, signal: -1 }), ["event:Satellite crash 20/100"], "no pill out of range");
});

test("no event: only the load; nothing at all draws nothing", () => {
  assert.deepEqual(eventPillTexts(eventPillsOf(undefined, 0, 12)).map((p) => p.text), ["Load 12/60 · −6% speed"]);
  assert.deepEqual(eventPillTexts(eventPillsOf(undefined, 0, 0)), []);
  assert.equal(eventPillsView([], false), null);
  // A drop / hot zone (kind 1, 2) is not a resource event.
  assert.equal(eventPillsOf({ kind: 1, state: WEV_STATE.ACTIVE, at: 0, ctl: 0, prog: 0, minted: 0, cap: 0, holder: "", aux: "" }, 0, 0).kind, null);
});

test("eventPillsOf reads the room's WorldEvent: kind by its code, the countdown from the clock", () => {
  const v = eventPillsOf({ kind: RES_EVENTS.KINDS.oil.wevKind, state: WEV_STATE.ANNOUNCED, at: 190_000, ctl: 0, prog: 0, minted: 0, cap: 300, holder: "", aux: "" }, 60_000, 0);
  assert.equal(v.kind, "oil");
  assert.equal(v.startsInMs, 130_000);
  assert.equal(eventPillTexts(v)[0]!.text, "OIL PUMP · 2:10");
});

test("the store notifies only when a printed text changes", () => {
  let n = 0;
  const off = eventPills.subscribe(() => n++);
  eventPills.reset();
  const before = n;
  eventPills.set({ ...OIL_VIEW, startsInMs: 130_400 });
  eventPills.set({ ...OIL_VIEW, startsInMs: 130_200 });
  assert.equal(n, before + 1, "the same second prints the same pill");
  eventPills.set({ ...OIL_VIEW, startsInMs: 128_000 });
  assert.equal(n, before + 2);
  eventPills.reset();
  off();
});

test("the store: the same view again (every frame) keeps the stored view and formats nothing; a change back still notifies", () => {
  let n = 0;
  const off = eventPills.subscribe(() => n++);
  eventPills.reset();
  eventPills.set({ ...OIL_VIEW });
  const kept = eventPills.get();
  const before = n;
  for (let k = 0; k < 5; k++) eventPills.set({ ...OIL_VIEW });
  assert.equal(eventPills.get(), kept, "an equal view is not stored again");
  assert.equal(n, before);
  eventPills.set({ ...OIL_VIEW, state: WEV_STATE.ACTIVE, ctl: KOTH_CTL.CONTESTED });
  eventPills.set({ ...OIL_VIEW });
  assert.equal(n, before + 2, "away and back: two printed changes");
  eventPills.reset();
  off();
});
