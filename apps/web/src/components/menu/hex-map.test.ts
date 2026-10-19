/**
 * The world map's memoised tile parts (hex-map.tsx, ART-finish): TileBack and TileFront skip a render when their
 * signature (backSig / frontSig) is the same, so a field a part draws from but its signature leaves out is a stale
 * map — a boss that died still red, a moved `You` pin, a tile opened still grey. Every field of a hex's view is
 * changed in turn, both parts rendered before and after (each layout: full map and card preview, selected or not):
 * when the markup changes, the signature must change too.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/components/menu/hex-map.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import type { HexTileView } from "@/lib/lobby/world-map";

// tsx compiles this package's JSX (tsconfig `jsx: preserve`) to React.createElement: the global React it reads.
(globalThis as { React?: typeof React }).React = React;
const { renderToStaticMarkup } = await import("react-dom/server");
const { TileBack, TileFront, backSig, frontSig } = await import("./hex-map");

const BASE: HexTileView = {
  key: "2,0",
  q: 2,
  r: 0,
  name: "Northgate Fields",
  tier: 2,
  tierLabel: "T2",
  color: "#f59e0b",
  points: "0,0 10,0 15,8 10,16 0,16 -5,8",
  centre: { x: 120, y: 80 },
  open: true,
  plate: null,
  wipeAt: 1_000_000,
  timer: "31:12",
  wipeSoon: false,
  hatched: false,
  entry: null,
  load: 2,
  loadWord: "busy",
  full: false,
  events: [{ kind: "oil", icon: "oil", state: "active", label: "Oil pump · live", timer: "", left: 3 }],
  boss: { name: "Warden", alive: true },
  evacLabel: null,
  you: false,
  party: ["K"],
  guild: 1,
};

/** One change of every field (and of the event chip's fields): each a view a poll can bring. */
const CHANGES: Array<[string, Partial<HexTileView>]> = [
  ["key", { key: "3,0" }],
  ["q / r", { q: 3, r: -1 }],
  ["name", { name: "Mill Creek" }],
  ["tier", { tier: 3 }],
  ["tierLabel", { tierLabel: "T3" }],
  ["color", { color: "#ef4444" }],
  ["points", { points: "1,1 11,1 16,9 11,17 1,17 -4,9" }],
  ["centre", { centre: { x: 160, y: 40 } }],
  ["open", { open: false }],
  ["plate", { plate: "Sealed" }],
  ["plate (closing)", { plate: "Closing" }],
  ["wipeAt", { wipeAt: 2_000_000 }],
  ["timer", { timer: "04:59" }],
  ["wipeSoon", { wipeSoon: true }],
  ["hatched", { hatched: true }],
  ["entry", { entry: "closed" as HexTileView["entry"] }],
  ["load", { load: 4 }],
  ["loadWord", { loadWord: "full" }],
  ["full", { full: true }],
  ["event state", { events: [{ ...BASE.events[0]!, state: "done", label: "Oil pump · done", left: null }] }],
  ["event left", { events: [{ ...BASE.events[0]!, left: 1 }] }],
  ["event icon", { events: [{ ...BASE.events[0]!, kind: "water", icon: "water" }] }],
  ["event other", { events: [{ ...BASE.events[0]!, kind: "meteor", icon: "other" }] }],
  ["event planned", { events: [{ ...BASE.events[0]!, state: "planned", timer: "3:20", label: "Oil pump · in 3:20", left: null }] }],
  ["event gone", { events: [] }],
  ["second event", { events: [{ ...BASE.events[0]!, state: "done", left: null }, { kind: "water", icon: "water", state: "active", label: "Water · live", timer: "", left: 5 }] }],
  ["boss dead", { boss: { name: "Warden", alive: false } }],
  ["boss gone", { boss: null }],
  ["evacLabel", { evacLabel: "Evac 2/4" }],
  ["you", { you: true }],
  ["party", { party: ["K", "O"] }],
  ["party regrouped", { party: ["KO"] }],
  ["guild", { guild: 3 }],
  ["guild none", { guild: 0 }],
];

const html = (part: React.ComponentType<never>, props: Record<string, unknown>) =>
  renderToStaticMarkup(React.createElement(part as React.ComponentType<Record<string, unknown>>, props));

test("hex map: a change TileBack or TileFront draws is a change of its signature (no stale memoised part)", () => {
  const stale: string[] = [];
  for (const [what, change] of CHANGES) {
    for (const base of [BASE, { ...BASE, plate: null, evacLabel: "Evac 1/4" }, { ...BASE, open: false, plate: "Sealed" }, { ...BASE, party: ["K", "O"] }]) {
      const next = { ...base, ...change } as HexTileView;
      for (const compact of [false, true]) {
        for (const k of [1, 1.3]) {
          for (const selected of [false, true]) {
            if (html(TileBack, { v: base, selected, compact, k }) !== html(TileBack, { v: next, selected, compact, k }) && backSig(base) === backSig(next)) {
              stale.push(`TileBack: ${what}${compact ? " (preview)" : ""}`);
            }
          }
          if (html(TileFront, { v: base, compact, k }) !== html(TileFront, { v: next, compact, k }) && frontSig(base) === frontSig(next)) {
            stale.push(`TileFront: ${what}${compact ? " (preview)" : ""}`);
          }
        }
      }
    }
  }
  assert.deepEqual([...new Set(stale)], [], "add the field to the part's signature (hex-map.tsx backSig / frontSig)");
});

test("hex map: the check sees a part's change — the fields each part draws change its markup", () => {
  // A probe that never sees a change would pass the test above for nothing.
  const back = (c: Partial<HexTileView>) => html(TileBack, { v: { ...BASE, ...c }, selected: false, compact: false, k: 1 });
  const front = (c: Partial<HexTileView>) => html(TileFront, { v: { ...BASE, ...c }, compact: false, k: 1 });
  for (const c of [{ name: "Mill Creek" }, { open: false }, { hatched: true }, { centre: { x: 1, y: 2 } }]) assert.notEqual(back(c), back({}), JSON.stringify(c));
  for (const c of [{ load: 4 }, { you: true }, { boss: { name: "Warden", alive: false } }, { party: ["K", "O"] }, { guild: 3 }]) {
    assert.notEqual(front(c), front({}), JSON.stringify(c));
  }
  // What the tile itself draws every second (the wipe timer, a planned event's countdown) is in neither part.
  assert.equal(back({ timer: "00:01" }), back({}));
  assert.equal(front({ timer: "00:01" }), front({}));
});
