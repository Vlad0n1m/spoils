/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/damage-edge.test.ts
 * Damage direction at the screen edge (damage-edge.ts): where the wedge sits, how it fades, which
 * hits make one.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Container } from "pixi.js";
import type { EventsMsg } from "@extract/shared";
import { DAMAGE_EDGE, DamageEdgeSystem, damageEdgeAlpha, damageEdgeAvoid, damageEdgePoint, damageEdgeRect, type EdgeRect } from "./damage-edge";
import { HUD_PANEL_MARGIN_PX, hudPanelRects, setHudPanel } from "./hud-panels";
import { arrowObstacles } from "./party";
import { hudReservedRects } from "./touch-controls";
import type { GameContext } from "./systems";

const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) < eps;
const RECT: EdgeRect = { x0: 20, y0: 20, x1: 980, y1: 480 };
const pt = (r: EdgeRect, sx: number, sy: number, a: number) => damageEdgePoint(r, sx, sy, a, { x: 0, y: 0 });

describe("damage edge: where the wedge sits", () => {
  it("on the edge the line from the player toward the source leaves through", () => {
    const right = pt(RECT, 500, 250, 0);
    assert.ok(near(right.x, 980) && near(right.y, 250), "a hit from the right: right edge, level with the player");
    const below = pt(RECT, 500, 250, Math.PI / 2);
    assert.ok(near(below.x, 500) && near(below.y, 480));
    const left = pt(RECT, 500, 250, Math.PI);
    assert.ok(near(left.x, 20) && near(left.y, 250));
    // 45° up-right on a wide screen: the top edge comes first, right of the player.
    const diag = pt(RECT, 500, 250, -Math.PI / 4);
    assert.ok(near(diag.y, 20) && near(diag.x, 730), `${diag.x},${diag.y}`);
  });

  it("from wherever the player is drawn, pulled into the rect first", () => {
    const p = pt(RECT, 200, 400, 0);
    assert.ok(near(p.x, 980) && near(p.y, 400), "an off-centre player keeps its height");
    const out = pt(RECT, -50, 900, -Math.PI / 2);
    assert.ok(near(out.x, 20) && near(out.y, 20), "a player off the rect is clamped onto it");
    const bad = pt(RECT, Number.NaN, Number.NaN, 0);
    assert.ok(near(bad.x, 980) && near(bad.y, 250), "no position: from the centre");
  });

  it("slides along its edge out of the minimap and the HUD panels (the quest panel)", () => {
    const inside = (p: { x: number; y: number }, r: { x0: number; y0: number; x1: number; y1: number }) => p.x > r.x0 && p.x < r.x1 && p.y > r.y0 && p.y < r.y1;
    for (const [w, h, touch] of [[1920, 1080, false], [844, 390, true]] as const) {
      const r = damageEdgeRect(w, h, touch);
      const mm = arrowObstacles(w, h, touch)[0]!;
      const avoid = damageEdgeAvoid(w, h, touch);
      for (let deg = -60; deg <= 0; deg += 2) {
        const a = (deg * Math.PI) / 180;
        const p = damageEdgePoint(r, w / 2, h / 2, a, { x: 0, y: 0 }, avoid);
        assert.ok(!inside(p, mm), `${w}x${h} at ${deg}°: ${p.x.toFixed(0)},${p.y.toFixed(0)} under the minimap`);
        assert.ok(near(p.x, r.x0) || near(p.x, r.x1) || near(p.y, r.y0) || near(p.y, r.y1), "still on the edge");
      }
      // Without the minimap some east-north-east hits sat under it.
      const hidden = Array.from({ length: 31 }, (_, i) => (-(i * 2) * Math.PI) / 180).some((a) => inside(damageEdgePoint(r, w / 2, h / 2, a, { x: 0, y: 0 }), mm));
      assert.ok(hidden, `${w}x${h}: the case the slide fixes`);
    }
    // A panel on the left edge (the quest panel): a hit from the west lands above or below it.
    const panel = { x0: 12, y0: 197, x1: 316, y1: 384 };
    const r = damageEdgeRect(1366, 657, false);
    const p = damageEdgePoint(r, 683, 326, Math.PI, { x: 0, y: 0 }, damageEdgeAvoid(1366, 657, false, undefined, [panel]));
    assert.ok(near(p.x, r.x0) && (p.y <= panel.y0 || p.y >= panel.y1), `${p.x},${p.y}`);
  });

  it("the rect: inset on desktop; on touch below the chips and above the bottom bar; inside the safe area", () => {
    const d = damageEdgeRect(1280, 720, false);
    const i = DAMAGE_EDGE.INSET_PX;
    assert.deepEqual(d, { x0: i, y0: i, x1: 1280 - i, y1: 720 - i });
    const t = damageEdgeRect(844, 390, true);
    const bar = hudReservedRects(844, 390).find((r) => r.id === "bar")!;
    assert.equal(t.y0, DAMAGE_EDGE.TOUCH_TOP_PX);
    assert.equal(t.y1, bar.y - i, "above the bar");
    const safe = damageEdgeRect(844, 390, true, { left: 44, right: 30, top: 0, bottom: 20 });
    assert.equal(safe.x0, 44 + i);
    assert.equal(safe.x1, 844 - 30 - i);
    assert.ok(safe.y1 <= 390 - 20 - i);
    const tiny = damageEdgeRect(60, 40, true);
    assert.ok(tiny.x1 > tiny.x0 && tiny.y1 > tiny.y0, "never inverted");
  });
});

describe("damage edge: fade", () => {
  it("full at first, fades out over about a second; heavier hits are stronger", () => {
    assert.equal(damageEdgeAlpha(-1, 10), 0);
    assert.equal(damageEdgeAlpha(DAMAGE_EDGE.LIFE_MS, 10), 0);
    assert.ok(DAMAGE_EDGE.LIFE_MS >= 800 && DAMAGE_EDGE.LIFE_MS <= 1300);
    assert.equal(damageEdgeAlpha(0, 10), damageEdgeAlpha(DAMAGE_EDGE.LIFE_MS * DAMAGE_EDGE.FADE_FROM, 10), "flat while fresh");
    assert.ok(damageEdgeAlpha(DAMAGE_EDGE.LIFE_MS * 0.8, 10) < damageEdgeAlpha(100, 10));
    assert.ok(damageEdgeAlpha(100, 30) > damageEdgeAlpha(100, 3));
    assert.ok(damageEdgeAlpha(0, 1000) <= 1);
    assert.ok(damageEdgeAlpha(0, 0) > 0.5, "an armor-only hit still shows");
  });
});

describe("damage edge system", () => {
  function fakeCtx(o: { view?: "live" | "replay" | "spectate"; seen?: Record<string, { x: number; y: number; at: number }> } = {}) {
    const screen = new Container();
    const ctx = {
      room: { sessionId: "me" },
      layers: { ground: new Container(), worldFx: new Container(), worldTop: new Container(), screen },
      selfPos: () => ({ x: 1000, y: 1000 }),
      lastSeen: (id: string) => o.seen?.[id] ?? null,
      toScreen: () => ({ x: 640, y: 360 }),
      camera: () => ({ x: 1000, y: 1000, zoom: 1, width: 1280, height: 720 }),
      view: () => o.view ?? "live",
    } as unknown as GameContext;
    return { ctx, screen };
  }
  const ev = (hits: NonNullable<EventsMsg["hits"]>): EventsMsg => ({ hits });
  const shown = (root: Container) => root.children.filter((c) => c.visible);

  it("a wedge for every hit on the local player that carries a direction, armor-only hits included", () => {
    const sys = new DamageEdgeSystem();
    const { ctx, screen } = fakeCtx();
    sys.init(ctx);
    const root = screen.children[0] as Container;
    sys.onEvents(ev([{ t: "other", s: "me", x: 0, y: 0, d: 10, ar: false, fa: 1 }]), ctx);
    sys.onEvents(ev([{ t: "me", s: "", x: 0, y: 0, d: 10, ar: false }]), ctx);
    sys.onEvents(ev([{ t: "me", s: "", x: 0, y: 0, d: 0, ar: false, fa: 1 }]), ctx);
    assert.equal(sys.count, 0, "others' hits, no direction, nothing lost: no wedge");
    sys.onEvents(ev([{ t: "me", s: "", x: 0, y: 0, d: 0, ar: true, fa: Math.PI / 2 }]), ctx);
    assert.equal(sys.count, 1, "armor ate it all: still a wedge");
    sys.frame(16, ctx);
    const w = shown(root);
    assert.equal(w.length, 1);
    assert.equal(w[0]!.rotation, Math.PI / 2);
    assert.ok(near(w[0]!.position.x, 640) && near(w[0]!.position.y, 720 - DAMAGE_EDGE.INSET_PX), "bottom edge under the player");
    sys.dispose();
    sys.dispose();
  });

  it("hits from about the same direction share one wedge; different directions get their own, up to MAX", () => {
    const sys = new DamageEdgeSystem();
    const { ctx } = fakeCtx();
    sys.init(ctx);
    for (let i = 0; i < 12; i++) sys.onEvents(ev([{ t: "me", s: "", x: 0, y: 0, d: 5, ar: false, fa: 0.01 * i }]), ctx);
    assert.equal(sys.count, 1, "an SMG burst is one wedge");
    sys.onEvents(ev([{ t: "me", s: "", x: 0, y: 0, d: 5, ar: false, fa: Math.PI }]), ctx);
    assert.equal(sys.count, 2);
    for (let i = 0; i < 20; i++) sys.add(-Math.PI + (i * 2 * Math.PI) / 20, 5, "", performance.now());
    assert.ok(sys.count <= DAMAGE_EDGE.MAX);
    sys.dispose();
  });

  it("follows a shooter the client draws; a hidden one keeps the server's angle", () => {
    const now = performance.now();
    const seen = { npc: { x: 1000, y: 1400, at: now + 10_000 } };
    const sys = new DamageEdgeSystem();
    const { ctx, screen } = fakeCtx({ seen });
    sys.init(ctx);
    const root = screen.children[0] as Container;
    // The server's coarse angle says "right", the drawn shooter stands straight below.
    sys.onEvents(ev([{ t: "me", s: "npc", x: 0, y: 0, d: 12, ar: false, fa: 0 }]), ctx);
    sys.frame(16, ctx);
    assert.ok(near(shown(root)[0]!.rotation, Math.PI / 2), "toward the drawn shooter");
    seen.npc = { x: 1400, y: 1000, at: performance.now() + 10_000 };
    sys.frame(16, ctx);
    assert.ok(near(shown(root)[0]!.rotation, 0), "and keeps following it");
    sys.dispose();
    const hidden = new DamageEdgeSystem();
    const h = fakeCtx();
    hidden.init(h.ctx);
    hidden.onEvents(ev([{ t: "me", s: "", x: 0, y: 0, d: 12, ar: false, fa: -Math.PI / 2 }]), h.ctx);
    hidden.frame(16, h.ctx);
    assert.ok(near(shown(h.screen.children[0] as Container)[0]!.rotation, -Math.PI / 2));
    hidden.dispose();
  });

  it("fades out and frees its wedges; nothing in the death replay or while watching a mate", () => {
    const sys = new DamageEdgeSystem();
    const { ctx, screen } = fakeCtx();
    sys.init(ctx);
    sys.add(0, 20, "", performance.now() - DAMAGE_EDGE.LIFE_MS - 1);
    sys.frame(16, ctx);
    assert.equal(sys.count, 0, "past its life");
    const r = fakeCtx({ view: "replay" });
    const rs = new DamageEdgeSystem();
    rs.init(r.ctx);
    rs.onEvents(ev([{ t: "me", s: "", x: 0, y: 0, d: 12, ar: false, fa: 0 }]), r.ctx);
    rs.frame(16, r.ctx);
    assert.equal((r.screen.children[0] as Container).visible, false);
    sys.dispose();
    rs.dispose();
    assert.equal(screen.children.length, 0);
  });

  it("keeps out of a reported HUD panel (hud-panels.ts) and follows it when it goes away", () => {
    const sys = new DamageEdgeSystem();
    const { ctx, screen } = fakeCtx();
    sys.init(ctx);
    const root = screen.children[0] as Container;
    setHudPanel("quest", { x0: 12, y0: 200, x1: 316, y1: 520 });
    sys.onEvents(ev([{ t: "me", s: "", x: 0, y: 0, d: 10, ar: false, fa: Math.PI }]), ctx);
    sys.frame(16, ctx);
    const w = shown(root)[0]!;
    assert.ok(near(w.position.x, DAMAGE_EDGE.INSET_PX), "left edge");
    assert.ok(w.position.y <= 200 - HUD_PANEL_MARGIN_PX || w.position.y >= 520 + HUD_PANEL_MARGIN_PX, `${w.position.y}: clear of the panel`);
    setHudPanel("quest", null);
    assert.equal(hudPanelRects().length, 0);
    sys.frame(16, ctx);
    assert.ok(near(w.position.y, 360), "level with the player again");
    sys.dispose();
  });
});
