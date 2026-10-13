/**
 * Draws the in-raid pings, emote bubbles and the ping / emote wheel (comms.ts holds the data and
 * the rules): screen layer, above the fog, under the full map.
 * - Ping on screen: a pin in the pinger's colour (own = HUD lime, mates = their marker colour) with
 *   the kind's glyph and "Enemy · Rook"; a ripple when it lands; fades out over its last second.
 * - Ping off screen: an arrow at the screen edge with "Enemy · 34 m" (party.ts edgeAnchor, kept
 *   off the minimap and, on phones, off the top stack and the bottom bar).
 * - Emote: a small white bubble above the player's name tag for COMMS.EMOTE_TTL_MS.
 * - Wheel: a ring of sectors at the cursor (desktop) or mid-screen (phones, so the thumb never
 *   covers it), the picked one in lime.
 */

import { Container, Graphics, Text } from "pixi.js";
import { COMMS, EMOTE_LABELS, PING_LABELS, PLAYER, type PingKind } from "@extract/shared";
import { playUi } from "./audio/ui-sounds";
import { PX_PER_METER } from "./cinematics";
import { OWN_PING_COLOR, pingColor, pingEdgeLabel, sectorAngle, wheelLabel, wheelOptions } from "./comms";
import { uiFonts } from "./ui-fonts";
import { ARROW_INSETS, ARROW_INSETS_TOUCH, arrowInsets, arrowObstacles, edgeAnchor, type EdgeInsets, type ScreenRect } from "./party";
import { safeInsets, type SafeInsets } from "./safe-area";
import type { GameContext, GameSystem } from "./systems";
import { shouldUseTouch } from "./touch-mode";

/** Wheel label colours per ping kind. */
const KIND_COLOR: Readonly<Record<PingKind, number>> = {
  enemy: 0xff4d4d,
  loot: 0xffd23f,
  go: 0xffffff,
  help: 0xff8fd8,
  extract: 0x6bff8a,
};

const POP_MS = 220;
const FADE_MS = 900;
const LABEL_PX = 18;
/** lastSeen(id).at this recent = the player's entity is drawn this frame. */
const IN_VIEW_MS = 120;
const WHEEL_R = 118;
const WHEEL_R_TOUCH = 112;
const WHEEL_HOLE = 34;

/** The kind's glyph inside the pin (dark line icons on the pinger's colour; enemy in red). */
function drawGlyph(g: Graphics, k: PingKind): void {
  const c = k === "enemy" ? 0xd61f1f : 0x111111;
  const s = { width: 2.6, color: c, cap: "round" as const, join: "round" as const };
  switch (k) {
    case "enemy":
      g.circle(0, 0, 5.5).stroke(s).moveTo(0, -9).lineTo(0, -4).moveTo(0, 4).lineTo(0, 9).moveTo(-9, 0).lineTo(-4, 0).moveTo(4, 0).lineTo(9, 0).stroke(s);
      break;
    case "loot":
      g.poly([0, -7, 7, 0, 0, 7, -7, 0]).fill({ color: c });
      break;
    case "go":
      g.moveTo(-6, -3).lineTo(0, 4).lineTo(6, -3).stroke(s).moveTo(0, -8).lineTo(0, 3).stroke(s);
      break;
    case "help":
      g.moveTo(0, -7).lineTo(0, 7).moveTo(-7, 0).lineTo(7, 0).stroke({ ...s, width: 3.4 });
      break;
    case "extract":
      g.moveTo(-6, 2).lineTo(0, -5).lineTo(6, 2).stroke(s).moveTo(0, -5).lineTo(0, 8).stroke(s);
      break;
  }
}

interface PingMark {
  root: Container;
  pin: Graphics;
  glyph: Graphics;
  ring: Graphics;
  arrow: Graphics;
  label: Text;
  key: string;
}

function makePingMark(parent: Container): PingMark {
  const root = new Container();
  root.eventMode = "none";
  const ring = new Graphics().circle(0, 0, 22).stroke({ width: 3, color: 0xffffff });
  // Pin: a disc with a point at the bottom (tip at 0, 0), drawn white and tinted per pinger.
  const pin = new Graphics()
    .circle(0, -24, 13)
    .poly([-8, -16, 8, -16, 0, 0])
    .fill({ color: 0xffffff })
    .stroke({ width: 2.5, color: 0x0b0b0b, alpha: 0.9 });
  const glyph = new Graphics();
  glyph.position.set(0, -24);
  const arrow = new Graphics().poly([14, 0, -8, -10, -3, 0, -8, 10]).fill({ color: 0xffffff }).stroke({ width: 2.5, color: 0x0b0b0b, alpha: 0.9 });
  const label = new Text({
    text: "",
    style: { fontFamily: uiFonts().body, fontSize: 13, fontWeight: "800", fill: 0xffffff, stroke: { color: 0x0b0b0b, width: 4 } },
    resolution: 2,
  });
  label.anchor.set(0.5, 1);
  root.addChild(ring, pin, glyph, arrow, label);
  parent.addChild(root);
  return { root, pin, glyph, ring, arrow, label, key: "" };
}

interface Bubble {
  root: Container;
  bg: Graphics;
  text: Text;
  key: string;
}

function makeBubble(parent: Container): Bubble {
  const root = new Container();
  root.eventMode = "none";
  const bg = new Graphics();
  const text = new Text({
    text: "",
    style: { fontFamily: uiFonts().body, fontSize: 14, fontWeight: "900", fill: 0x111111 },
    resolution: 2,
  });
  text.anchor.set(0.5, 0.5);
  root.addChild(bg, text);
  parent.addChild(root);
  return { root, bg, text, key: "" };
}

interface WheelGfx {
  root: Container;
  disc: Graphics;
  labels: Text[];
  key: string;
}

/**
 * Pings, emote bubbles and the wheel (screen layer, above the fog, under the full map). Reads
 * ctx.comms() (renderer: CommsStore), ctx.commsWheel(), ctx.partyMates() (mate colours and
 * positions), ctx.lastSeen(), ctx.toScreen(), ctx.selfPos().
 */
export function createCommsSystem(): GameSystem {
  let root: Container | null = null;
  let pingLayer: Container | null = null;
  let bubbleLayer: Container | null = null;
  let wheel: WheelGfx | null = null;
  const marks = new Map<number, PingMark>();
  const bubbles = new Map<string, Bubble>();
  const live = new Set<number>();
  const liveB = new Set<string>();
  let disposed = false;
  const touch = shouldUseTouch();
  let avoidFor: { w: number; h: number; safe: SafeInsets | null; rects: ScreenRect[]; ins: EdgeInsets } = { w: -1, h: -1, safe: null, rects: [], ins: ARROW_INSETS };

  const colorOf = (by: string, ctx: GameContext): number => pingColor(by, ctx.selfKey(), ctx.partyMates?.() ?? []);

  function drawPings(ctx: GameContext, now: number) {
    const store = ctx.comms?.();
    const pings = store && ctx.view?.() !== "replay" ? store.pings(now) : [];
    live.clear();
    if (!pingLayer) return;
    const cam = ctx.camera();
    const w = cam.width;
    const h = cam.height;
    const me = ctx.selfPos();
    const safe = safeInsets();
    if (avoidFor.w !== w || avoidFor.h !== h || avoidFor.safe !== safe) {
      avoidFor = { w, h, safe, rects: arrowObstacles(w, h, touch, safe), ins: arrowInsets(touch ? ARROW_INSETS_TOUCH : ARROW_INSETS, safe) };
    }
    for (const p of pings) {
      live.add(p.seq);
      let mk = marks.get(p.seq);
      if (!mk) {
        mk = makePingMark(pingLayer);
        marks.set(p.seq, mk);
        drawGlyph(mk.glyph, p.k);
        const c = colorOf(p.by, ctx);
        mk.pin.tint = mk.arrow.tint = mk.ring.tint = c;
        mk.label.style.fill = c;
      }
      const age = now - p.at;
      const left = COMMS.PING_TTL_MS - age;
      const s = ctx.toScreen(p.x, p.y);
      const a = edgeAnchor(w, h, s.x, s.y, avoidFor.ins, avoidFor.rects);
      const own = p.by === ctx.selfKey();
      if (a.onScreen) {
        mk.pin.visible = mk.glyph.visible = true;
        mk.arrow.visible = false;
        mk.root.position.set(s.x, s.y);
        const pop = Math.min(1, age / POP_MS);
        const sc = 0.6 + 0.4 * (1 - (1 - pop) * (1 - pop));
        mk.pin.scale.set(sc);
        mk.glyph.scale.set(sc);
        mk.glyph.position.set(0, -24 * sc);
        // A ring that ripples out from the spot for the first second.
        const r = Math.min(1, age / 1000);
        mk.ring.visible = r < 1;
        mk.ring.scale.set(0.4 + 1.4 * r);
        mk.ring.alpha = 1 - r;
        const text = own ? PING_LABELS[p.k] : `${PING_LABELS[p.k]} · ${p.name}`;
        if (mk.label.text !== text) mk.label.text = text;
        mk.label.position.set(0, -42 * sc);
      } else {
        mk.pin.visible = mk.glyph.visible = mk.ring.visible = false;
        mk.arrow.visible = true;
        mk.root.position.set(a.x, a.y);
        mk.arrow.rotation = a.angle;
        const text = pingEdgeLabel(p.k, Math.hypot(p.x - me.x, p.y - me.y) / PX_PER_METER);
        if (mk.label.text !== text) mk.label.text = text;
        // Inward of the tip and clear of the arrow: a side-edge label sits beside it, a top / bottom
        // one below / above it.
        const half = mk.label.width / 2 + 4;
        const c = Math.cos(a.angle);
        const sn = Math.sin(a.angle);
        const lx = -c * (LABEL_PX + half * Math.abs(c));
        const ly = -sn * (LABEL_PX + 10 * Math.abs(sn)) + 8;
        const gx = Math.max(safe.left + half, Math.min(w - safe.right - half, a.x + lx)) - a.x;
        mk.label.position.set(gx, ly);
      }
      mk.root.alpha = left < FADE_MS ? Math.max(0, left / FADE_MS) : 1;
    }
    for (const [seq, mk] of marks) {
      if (live.has(seq)) continue;
      mk.root.destroy({ children: true });
      marks.delete(seq);
    }
  }

  function drawBubbles(ctx: GameContext, now: number) {
    const store = ctx.comms?.();
    const list = store && ctx.view?.() !== "replay" ? store.emotes(now) : [];
    liveB.clear();
    if (!bubbleLayer) return;
    const cam = ctx.camera();
    const selfId = ctx.room.sessionId || null;
    for (const e of list) {
      // Where the player is drawn: ourselves, an entity in view, else a party mate's marker.
      let at: { x: number; y: number } | null = null;
      if (selfId && e.id === selfId && ctx.view?.() !== "spectate") at = ctx.selfPos();
      else {
        const seen = ctx.lastSeen(e.id);
        if (seen && now - seen.at <= IN_VIEW_MS) at = seen;
        else for (const m of ctx.partyMates?.() ?? []) if (m.id === e.id && m.alive) at = m;
      }
      if (!at) continue;
      liveB.add(e.id);
      let b = bubbles.get(e.id);
      if (!b) {
        b = makeBubble(bubbleLayer);
        bubbles.set(e.id, b);
      }
      const text = EMOTE_LABELS[e.e];
      if (b.key !== text) {
        b.key = text;
        b.text.text = text;
        const bw = Math.ceil(b.text.width) + 18;
        const bh = 26;
        b.bg.clear();
        b.bg
          .roundRect(-bw / 2, -bh / 2, bw, bh, 12)
          .poly([-6, bh / 2 - 1, 6, bh / 2 - 1, 0, bh / 2 + 7])
          .fill({ color: 0xffffff, alpha: 0.95 })
          .stroke({ width: 2, color: 0x0b0b0b, alpha: 0.85 });
      }
      const s = ctx.toScreen(at.x, at.y);
      const age = now - e.at;
      const left = COMMS.EMOTE_TTL_MS - age;
      const pop = Math.min(1, age / 160);
      b.root.scale.set(0.7 + 0.3 * pop);
      // Above the name tag (entities.ts draws it ~PLAYER.RADIUS + 30 px over the centre).
      b.root.position.set(s.x, s.y - (PLAYER.RADIUS + 46) * cam.zoom - 14);
      b.root.alpha = left < 400 ? Math.max(0, left / 400) : 1;
    }
    for (const [id, b] of bubbles) {
      if (liveB.has(id)) continue;
      b.root.destroy({ children: true });
      bubbles.delete(id);
    }
  }

  function drawWheel(ctx: GameContext) {
    const v = ctx.commsWheel?.() ?? null;
    if (!root) return;
    if (!v) {
      if (wheel) wheel.root.visible = false;
      return;
    }
    if (!wheel) {
      const r = new Container();
      r.eventMode = "none";
      const disc = new Graphics();
      r.addChild(disc);
      root.addChild(r);
      wheel = { root: r, disc, labels: [], key: "" };
    }
    const opts = wheelOptions(v.mode);
    const n = opts.length;
    const R = touch ? WHEEL_R_TOUCH : WHEEL_R;
    const cam = ctx.camera();
    // Kept whole on screen.
    const cx = Math.max(R + 6, Math.min(cam.width - R - 6, v.x));
    const cy = Math.max(R + 6, Math.min(cam.height - R - 6, v.y));
    wheel.root.visible = true;
    wheel.root.position.set(cx, cy);
    const key = `${v.mode}|${v.pick}`;
    if (wheel.key === key) return;
    wheel.key = key;
    const g = wheel.disc;
    g.clear();
    g.circle(0, 0, R).fill({ color: 0x0b0d14, alpha: 0.62 }).stroke({ width: 2, color: 0xffffff, alpha: 0.35 });
    const step = (Math.PI * 2) / n;
    if (v.pick >= 0) {
      const a0 = sectorAngle(v.pick, n) - step / 2;
      g.moveTo(Math.cos(a0) * WHEEL_HOLE, Math.sin(a0) * WHEEL_HOLE)
        .arc(0, 0, R, a0, a0 + step)
        .arc(0, 0, WHEEL_HOLE, a0 + step, a0, true)
        .closePath()
        .fill({ color: OWN_PING_COLOR, alpha: 0.85 });
    }
    for (let i = 0; i < n; i++) {
      const a = sectorAngle(i, n) - step / 2;
      g.moveTo(Math.cos(a) * WHEEL_HOLE, Math.sin(a) * WHEEL_HOLE).lineTo(Math.cos(a) * R, Math.sin(a) * R);
    }
    g.stroke({ width: 1.5, color: 0xffffff, alpha: 0.25 });
    g.circle(0, 0, WHEEL_HOLE).fill({ color: 0x0b0d14, alpha: 0.75 }).stroke({ width: 1.5, color: 0xffffff, alpha: 0.4 });
    while (wheel.labels.length < n) {
      const t = new Text({ text: "", style: { fontFamily: uiFonts().body, fontSize: 13, fontWeight: "900", fill: 0xffffff, align: "center", wordWrap: true, wordWrapWidth: 70 }, resolution: 2 });
      t.anchor.set(0.5, 0.5);
      wheel.root.addChild(t);
      wheel.labels.push(t);
    }
    const lr = (R + WHEEL_HOLE) / 2 + 4;
    wheel.labels.forEach((t, i) => {
      t.visible = i < n;
      if (i >= n) return;
      const o = opts[i]!;
      const text = wheelLabel(o);
      if (t.text !== text) t.text = text;
      const a = sectorAngle(i, n);
      t.position.set(Math.cos(a) * lr, Math.sin(a) * lr);
      const picked = i === v.pick;
      t.style.fill = picked ? 0x111111 : o.t === "ping" ? KIND_COLOR[o.k] : 0xe8f0ff;
      t.style.fontSize = n > 6 ? 11 : 13;
    });
  }

  return {
    id: "comms",
    init(ctx) {
      root = new Container();
      root.label = "comms";
      root.eventMode = "none";
      root.interactiveChildren = false;
      pingLayer = new Container();
      bubbleLayer = new Container();
      root.addChild(bubbleLayer, pingLayer);
      ctx.layers.screen.addChild(root);
    },
    onEvents(ev) {
      // The renderer already fed the store; a short UI tick says a ping came in.
      if (Array.isArray(ev.pings) && ev.pings.length > 0) playUi("equip");
    },
    frame(_dt, ctx) {
      if (!root || disposed) return;
      const now = performance.now();
      drawBubbles(ctx, now);
      drawPings(ctx, now);
      drawWheel(ctx);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      marks.clear();
      bubbles.clear();
      wheel = null;
      root?.destroy({ children: true });
      root = null;
    },
  };
}
