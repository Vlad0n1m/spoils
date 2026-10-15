/**
 * The gate's ground decal and the Gate watch dots on the client (WP-8; docs/HEX_WORLD.md §7.1): the decal turned onto
 * every gate's inward normal with its flat side on the hex edge, scaled so its inner half-circle is GATE.R on the
 * ground (checked against the shipped PNG's pixels), and the Gate watch marks of EventsMsg.gw on the minimap (window
 * projection, the edge pip outside it, the fade).
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/game/gates-client.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GATE } from "@extract/shared";
import { DECAL_FLAT_Y, DECAL_INNER_HALF_W, DECAL_INNER_RISE, GATE_DECAL_URL, decalRotation, decalTransform, gateWatchMarks } from "./gates-system";
import { GATE_WATCH_MARK_MS, gateWatchDots, resetWorldEventsView, worldEventsView } from "./world-events-marks";

/** RGBA pixels of an 8-bit RGBA, non-interlaced PNG (the decal), decoded with zlib only. */
function readPng(path: string): { w: number; h: number; px: Uint8Array } {
  const buf = readFileSync(path);
  let off = 8;
  let w = 0;
  let h = 0;
  const idat: Buffer[] = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      assert.equal(data[8], 8, "8-bit");
      assert.equal(data[9], 6, "RGBA");
      assert.equal(data[12], 0, "not interlaced");
    } else if (type === "IDAT") idat.push(data);
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const px = new Uint8Array(w * h * 4);
  const stride = w * 4;
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x]!;
      const a = x >= 4 ? px[y * stride + x - 4]! : 0;
      const b = y > 0 ? px[(y - 1) * stride + x]! : 0;
      const c = x >= 4 && y > 0 ? px[(y - 1) * stride + x - 4]! : 0;
      let out = v;
      if (f === 1) out = v + a;
      else if (f === 2) out = v + b;
      else if (f === 3) out = v + ((a + b) >> 1);
      else if (f === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        out = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      px[y * stride + x] = out & 0xff;
    }
  }
  return { w, h, px };
}

/** The decal's lime field (the inner arch, the GATE.R zone): green well above red, blue low, opaque. */
const lime = (px: Uint8Array, i: number) => px[i + 3]! > 200 && px[i + 1]! > 150 && px[i + 1]! > px[i]! + 25 && px[i + 2]! < 110;

describe("the gate decal (public/sprites/gate_decal.png)", () => {
  it("turns the texture's up onto every gate's inward normal (the flat side lies on the hex edge)", () => {
    for (let k = 0; k < 6; k++) {
      const a = (k * Math.PI) / 3 + Math.PI / 6;
      const nx = Math.cos(a);
      const ny = Math.sin(a);
      const r = decalRotation(nx, ny);
      // Pixi turns (x, y) by r clockwise on screen (y down): (0, −1) → (sin r, −cos r).
      assert.ok(Math.abs(Math.sin(r) - nx) < 1e-9 && Math.abs(-Math.cos(r) - ny) < 1e-9, `edge ${k}`);
    }
    const t = decalTransform({ x: 1000, y: 64, nx: 0, ny: 1, r: GATE.R }, 384, 226);
    assert.deepEqual({ x: t.x, y: t.y }, { x: 1000, y: 64 }, "the anchor (the flat line) at the gate's centre on the edge");
    assert.ok(Math.abs(t.rotation - Math.PI) < 1e-9, "a gate on the top edge: the dome points down, into the tile");
  });

  it("the art's inner lime field measures DECAL_INNER_HALF_W wide and DECAL_INNER_RISE high over DECAL_FLAT_Y: scaled, it lies on GATE.R", () => {
    const { w, h, px } = readPng(join(dirname(fileURLToPath(import.meta.url)), "../../public", GATE_DECAL_URL));
    const flat = Math.round(DECAL_FLAT_Y * h);
    let left = w;
    let right = -1;
    let top = h;
    let bottom = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!lime(px, (y * w + x) * 4)) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    assert.ok(right > left && bottom > top, "a lime field");
    const halfW = (right - left + 1) / 2 / w;
    const rise = (flat - top) / h;
    assert.ok(Math.abs(halfW - DECAL_INNER_HALF_W) < 0.015, `half-width ${halfW.toFixed(3)} of the width`);
    assert.ok(Math.abs(rise - DECAL_INNER_RISE) < 0.015, `rise ${rise.toFixed(3)} of the height`);
    assert.ok(bottom <= flat && flat - bottom <= Math.round(0.03 * h), "the field rests on the flat edge line");
    assert.ok(Math.abs((left + right) / 2 - w / 2) <= 0.02 * w, "centred on the anchor");
    // The transform: the field's half-width and its rise are both GATE.R on the ground (the server's half-disc).
    const t = decalTransform({ x: 0, y: 0, nx: 0, ny: -1, r: GATE.R }, w, h);
    assert.ok(Math.abs(t.scaleX * halfW * w - GATE.R) / GATE.R < 0.05, "half-width ≈ GATE.R");
    assert.ok(Math.abs(t.scaleY * rise * h - GATE.R) / GATE.R < 0.05, "rise ≈ GATE.R");
  });
});

describe("Gate watch on the minimap (HW §7.1, EventsMsg.gw)", () => {
  it("reads the [x, y] pairs (bad values dropped, at most 16), projects them into the window, pins the outside ones to the edge, fades", () => {
    resetWorldEventsView();
    assert.equal(gateWatchMarks(undefined, 1), null, "no gw field: the marks stay");
    const now = 10_000;
    const marks = gateWatchMarks([1100, 1200, "x", 5, Number.NaN, 3, 9000, 9000, 1150], now + GATE_WATCH_MARK_MS)!;
    assert.deepEqual(marks, [{ x: 1100, y: 1200, until: now + GATE_WATCH_MARK_MS }, { x: 9000, y: 9000, until: now + GATE_WATCH_MARK_MS }]);
    assert.equal(gateWatchMarks(Array.from({ length: 64 }, (_, i) => i), 1)!.length, 16);
    worldEventsView.gateWatch = marks;
    // A 2000 px window from (1000, 1000) on a 200 px minimap: 0.1 px a world px.
    const win = { x: 1000, y: 1000, w: 2000, h: 2000 };
    const dots = gateWatchDots(win, 200, now);
    assert.deepEqual(dots[0], { x: 10, y: 20, edge: false });
    assert.deepEqual(dots[1], { x: 194, y: 194, edge: true }, "outside: an edge pip");
    // Past their `until` (the server stopped repeating them: the shield ended) they are gone, from the view too.
    assert.deepEqual(gateWatchDots(win, 200, now + GATE_WATCH_MARK_MS + 1), []);
    assert.deepEqual(worldEventsView.gateWatch, []);
  });
});
