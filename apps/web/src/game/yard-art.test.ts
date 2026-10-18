import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GEN, SITE_KINDS, generateTile, hexLayout, tileDefOfMapId, type SiteKind } from "@extract/shared";
import { webpHasAlpha, webpSize } from "../lib/webp-size";
import { PUMPJACK, YARD_DECAL, YARD_DECAL_PX, YARD_FENCE_INSET_PX, YARD_GROUND, YARD_GROUND_PX, placeYardSprite, yardArt, yardDecals, type YardSprite } from "./yard-art";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "../../public");
const KINDS = SITE_KINDS.filter((k) => k !== "idle");
const T2 = hexLayout("s1a").tiles.find((t) => t.tier === 2)!;
const yardOf = (mapId: string) => generateTile(tileDefOfMapId(mapId)!, { validate: "none" }).map.site!;
const mid = (a: YardSprite) => ({ x: a.x + a.w / 2, y: a.y + a.h / 2 });

/** A PNG's size from its IHDR (no image library in the web tests). */
function pngSize(path: string): { w: number; h: number } {
  const b = readFileSync(path);
  return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
}

test("yard art: the files are there, at the sizes the code places them by", () => {
  for (const src of [...Object.values(YARD_GROUND), PUMPJACK.src, YARD_DECAL.CRASH_DEBRIS.src, YARD_DECAL.TIRE_TRACKS.src, YARD_DECAL.PUDDLE.src]) {
    assert.ok(existsSync(join(PUBLIC, src!)), src);
  }
  // Every kind but idle has a ground: a square decal YARD_GROUND_PX wide whose round soft edge is its alpha.
  assert.deepEqual(Object.keys(YARD_GROUND).sort(), [...KINDS].sort());
  for (const src of Object.values(YARD_GROUND)) {
    assert.deepEqual(webpSize(join(PUBLIC, src!)), { w: YARD_GROUND_PX, h: YARD_GROUND_PX }, src);
    assert.ok(webpHasAlpha(join(PUBLIC, src!)), `${src}: the decal's soft edge needs an alpha channel`);
  }
  // The pumpjack's and the debris' heights come from their ASPECT: a re-cut file with another aspect would squash them.
  const p = webpSize(join(PUBLIC, PUMPJACK.src));
  assert.ok(Math.abs(p.h / p.w - PUMPJACK.ASPECT) < 0.002, `${PUMPJACK.src}: ${p.w}×${p.h} vs ASPECT ${PUMPJACK.ASPECT}`);
  assert.ok(p.w >= PUMPJACK.W, `${PUMPJACK.src}: ${p.w} px for ${PUMPJACK.W} world px — at most 1 world px a texel`);
  const d = webpSize(join(PUBLIC, YARD_DECAL.CRASH_DEBRIS.src));
  assert.ok(Math.abs(d.h / d.w - YARD_DECAL.CRASH_DEBRIS.ASPECT) < 0.004, `${YARD_DECAL.CRASH_DEBRIS.src}: ${d.w}×${d.h} vs ASPECT`);
  assert.ok(webpHasAlpha(join(PUBLIC, YARD_DECAL.CRASH_DEBRIS.src)));
  // The tracks: W × H at 1 world px a texel, faded across their width (alpha).
  assert.deepEqual(webpSize(join(PUBLIC, YARD_DECAL.TIRE_TRACKS.src)), { w: YARD_DECAL.TIRE_TRACKS.W, h: YARD_DECAL.TIRE_TRACKS.H });
  assert.ok(webpHasAlpha(join(PUBLIC, YARD_DECAL.TIRE_TRACKS.src)));
  assert.equal(YARD_DECAL.TIRE_TRACKS.H, GEN.ROAD_ASPHALT_PX, "as wide as the asphalt");
  assert.deepEqual(pngSize(join(PUBLIC, YARD_DECAL.PUDDLE.src)), { w: YARD_DECAL.PUDDLE.PX, h: YARD_DECAL.PUDDLE.PX });
});

test("yard art: the oil yard on a generated T2 tile — the ground decal on the pump inside the fence, the pumpjack on its silo", () => {
  const site = yardOf(T2.mapId);
  const art = yardArt(site, "oilfield");
  assert.equal(art.length, 2);
  const [ground, prop] = art as [YardSprite, YardSprite];
  assert.equal(ground.layer, "ground");
  assert.deepEqual([ground.w, ground.h], [YARD_DECAL_PX, YARD_DECAL_PX]);
  // Inside the fence line, so the generator's fence and its passes stay uncovered.
  const r = site.rect;
  const i = YARD_FENCE_INSET_PX;
  assert.ok(ground.x >= r.x + i && ground.y >= r.y + i && ground.x + ground.w <= r.x + r.w - i && ground.y + ground.h <= r.y + r.h - i);
  // Centred on the pump's silo: the pad in the picture's middle carries the pumpjack.
  assert.equal(ground.x + ground.w / 2, prop.x + prop.w / 2);
  assert.equal(ground.y + ground.h / 2, prop.y + prop.h / 2);
  assert.equal(prop.layer, "prop");
  const set = site.sets.find((s) => s.kind === "oilfield")!;
  const pump = set.anchors.find((a) => a.k === "pump")!;
  const { x: cx, y: cy } = mid(prop);
  const silo = set.circles.find((c) => c.k === "silo" && c.x === cx && c.y === cy);
  assert.ok(silo, "centred on a silo of the set");
  assert.ok(Math.hypot(silo!.x - pump.x, silo!.y - pump.y) <= 200, "the silo next to the pump anchor");
  assert.equal(prop.w, PUMPJACK.W);
  assert.ok(prop.x >= ground.x && prop.y >= ground.y && prop.x + prop.w <= ground.x + ground.w && prop.y + prop.h <= ground.y + ground.h);
  // Oil has no decals beyond its ground (the sand is the ground).
  assert.deepEqual(yardDecals(site, "oilfield"), []);
});

test("yard art: idle and tiles without a yard draw nothing", () => {
  assert.deepEqual(yardArt(undefined, "oilfield"), []);
  assert.deepEqual(yardDecals(undefined, "convoy"), []);
  const site = yardOf(T2.mapId);
  assert.deepEqual(yardArt(site, "idle"), []);
  assert.deepEqual(yardDecals(site, "idle"), []);
});

test("yard art: every kind's ground on every generated T2-T4 yard — inside the fence, 2 world px a texel, on its point (plan §5 п. 706)", () => {
  // Looked at on /dev/yard-art at the raid's zoom (ART-finish): stretched over the whole 4032 px yard the 1024 px
  // picture was ~3.9 world px a texel and visibly soft next to the 1 : 1 ground; as a decal it is 2. A bigger decal
  // (softer) or a sharper file shows up here as a change.
  const ANCHOR: Partial<Record<SiteKind, string>> = { crash: "crash", vault: "vault", lab: "boss" };
  for (const t of hexLayout("s1a").tiles.filter((x) => x.tier >= 2)) {
    const site = yardOf(t.mapId);
    const r = site.rect;
    const i = YARD_FENCE_INSET_PX;
    for (const kind of KINDS) {
      const g = yardArt(site, kind)[0];
      assert.ok(g && g.layer === "ground" && g.src === YARD_GROUND[kind], `${t.key} ${kind}`);
      assert.ok(g.w / YARD_GROUND_PX <= 2, `${t.key} ${kind}: ${g.w} world px over ${YARD_GROUND_PX} px`);
      assert.ok(g.x >= r.x + i && g.y >= r.y + i && g.x + g.w <= r.x + r.w - i && g.y + g.h <= r.y + r.h - i, `${t.key} ${kind}: inside the fence`);
      // The kind's point sits in the picture's middle third (where its art draws it: the pad, the crater, the vault).
      const set = site.sets.find((s) => s.kind === kind)!;
      const a = ANCHOR[kind] ? set.anchors.find((x) => x.k === ANCHOR[kind]) : undefined;
      const want = kind === "oilfield" ? mid(yardArt(site, kind)[1]!) : (a ?? { x: r.x + r.w / 2, y: r.y + r.h / 2 });
      const m = mid(g);
      assert.ok(Math.abs(want.x - m.x) <= g.w / 6 && Math.abs(want.y - m.y) <= g.h / 6, `${t.key} ${kind}: its point on the picture's middle`);
    }
  }
});

test("yard decals: puddles at the valves, the crash trail and terminals, the tire tracks along the whole convoy road", () => {
  for (const t of hexLayout("s1a").tiles.filter((x) => x.tier >= 2)) {
    const site = yardOf(t.mapId);
    const r = site.rect;
    const inYard = (p: { x: number; y: number }) => p.x >= r.x && p.y >= r.y && p.x <= r.x + r.w && p.y <= r.y + r.h;
    // Water: 3–6 puddles, each within 300 px of a valve, flat (not turned), the map's own puddle.
    const water = site.sets.find((s) => s.kind === "waterworks")!;
    const valves = water.anchors.filter((a) => a.k === "valve");
    const puddles = yardDecals(site, "waterworks");
    assert.ok(puddles.length >= valves.length && puddles.length <= 2 * valves.length, `${t.key}: ${puddles.length} puddles`);
    for (const p of puddles) {
      assert.equal(p.src, YARD_DECAL.PUDDLE.src);
      assert.equal(p.rot, undefined);
      const m = mid(p);
      assert.ok(valves.some((v) => Math.hypot(v.x - m.x, v.y - m.y) <= 300), `${t.key}: a puddle by a valve`);
    }
    // Crash: the trail's pieces point at the crater and lie in the yard; one piece at each terminal.
    const crash = site.sets.find((s) => s.kind === "crash")!;
    const k = crash.anchors.find((a) => a.k === "crash")!;
    const terms = crash.anchors.filter((a) => a.k === "terminal");
    const debris = yardDecals(site, "crash");
    const trail = debris.filter((d) => d.w === YARD_DECAL.CRASH_DEBRIS.W);
    assert.ok(trail.length >= 1, `${t.key}: a crash trail`);
    for (const d of trail) {
      const m = mid(d);
      assert.ok(inYard(m), `${t.key}: the trail in the yard`);
      const toward = Math.atan2(k.y - m.y, k.x - m.x);
      assert.ok(Math.abs(Math.cos(toward - (d.rot ?? 0)) - 1) < 1e-6, `${t.key}: the piece points at the crater`);
    }
    assert.equal(debris.length - trail.length, terms.length, `${t.key}: one piece a terminal`);
    for (const tm of terms) assert.ok(debris.some((d) => Math.hypot(mid(d).x - tm.x, mid(d).y - tm.y) < 1), `${t.key}: debris at ${tm.x},${tm.y}`);
    // Convoy: the pieces cover every leg end to end, centred on the road, turned along it, 1 world px a texel ±25 %.
    const p = site.convoyPath;
    const tracks = yardDecals(site, "convoy");
    let len = 0;
    for (let j = 0; j + 3 < p.length; j += 2) len += Math.hypot(p[j + 2]! - p[j]!, p[j + 3]! - p[j + 1]!);
    const covered = tracks.reduce((a, d) => a + d.w - 4, 0);
    assert.ok(Math.abs(covered - len) < 1, `${t.key}: tracks ${covered.toFixed(0)} px for a ${len.toFixed(0)} px road`);
    for (const d of tracks) {
      assert.equal(d.src, YARD_DECAL.TIRE_TRACKS.src);
      assert.equal(d.h, YARD_DECAL.TIRE_TRACKS.H);
      assert.ok(d.w - 4 >= YARD_DECAL.TIRE_TRACKS.W * 0.66 || tracks.length === 1, `${t.key}: a piece of ${d.w} px`);
      assert.ok(d.w - 4 <= YARD_DECAL.TIRE_TRACKS.W * 1.5, `${t.key}: a piece of ${d.w} px`);
    }
    // Each piece's centre on a leg of the road, its rotation that leg's.
    for (const d of tracks) {
      const m = mid(d);
      let on = false;
      for (let j = 0; j + 3 < p.length && !on; j += 2) {
        const ax = p[j]!;
        const ay = p[j + 1]!;
        const dx = p[j + 2]! - ax;
        const dy = p[j + 3]! - ay;
        const L2 = dx * dx + dy * dy;
        if (L2 === 0) continue;
        const u = ((m.x - ax) * dx + (m.y - ay) * dy) / L2;
        const ex = ax + u * dx - m.x;
        const ey = ay + u * dy - m.y;
        on = u >= 0 && u <= 1 && ex * ex + ey * ey < 1 && Math.abs((d.rot ?? 0) - Math.atan2(dy, dx)) < 1e-9;
      }
      assert.ok(on, `${t.key}: a track piece off the road`);
    }
    for (const kind of ["scrapyard", "vault", "lab"] as const) assert.deepEqual(yardDecals(site, kind), [], kind);
  }
});

test("yard art: placeYardSprite anchors at the centre — an unturned sprite lands where its box says", () => {
  const calls: Record<string, number[]> = {};
  const target = {
    anchor: { set: (x: number, y?: number) => void (calls.anchor = [x, y ?? x]) },
    position: { set: (x: number, y?: number) => void (calls.position = [x, y ?? x]) },
    rotation: 0,
    width: 0,
    height: 0,
  };
  placeYardSprite(target, { src: "x", x: 100, y: 200, w: 40, h: 20, layer: "ground" });
  assert.deepEqual(calls.anchor, [0.5, 0.5]);
  assert.deepEqual(calls.position, [120, 210]);
  assert.deepEqual([target.rotation, target.width, target.height], [0, 40, 20]);
  placeYardSprite(target, { src: "x", x: 0, y: 0, w: 512, h: 256, rot: Math.PI / 3, layer: "ground" });
  assert.deepEqual(calls.position, [256, 128]);
  assert.equal(target.rotation, Math.PI / 3);
});
