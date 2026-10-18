import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SITE_KINDS, generateTile, hexLayout, tileDefOfMapId } from "@extract/shared";
import { webpHasAlpha, webpSize } from "../lib/webp-size";
import { PUMPJACK, YARD_DECAL_PX, YARD_FENCE_INSET_PX, YARD_GROUND, YARD_GROUND_PX, yardArt } from "./yard-art";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "../../public");

test("yard art: the files are there, at the sizes the code places them by", () => {
  for (const src of [...Object.values(YARD_GROUND), PUMPJACK.src]) assert.ok(existsSync(join(PUBLIC, src!)), src);
  // The ground is a square decal YARD_GROUND_PX wide whose round soft edge is its alpha (drawn over the generator's yard).
  for (const src of Object.values(YARD_GROUND)) {
    assert.deepEqual(webpSize(join(PUBLIC, src!)), { w: YARD_GROUND_PX, h: YARD_GROUND_PX }, src);
    assert.ok(webpHasAlpha(join(PUBLIC, src!)), `${src}: the decal's soft edge needs an alpha channel`);
  }
  // The pumpjack's height comes from PUMPJACK.ASPECT: a re-cut file with another aspect would squash it.
  const p = webpSize(join(PUBLIC, PUMPJACK.src));
  assert.ok(Math.abs(p.h / p.w - PUMPJACK.ASPECT) < 0.002, `${PUMPJACK.src}: ${p.w}×${p.h} vs ASPECT ${PUMPJACK.ASPECT}`);
  assert.ok(p.w >= PUMPJACK.W, `${PUMPJACK.src}: ${p.w} px for ${PUMPJACK.W} world px — at most 1 world px a texel`);
});

test("yard art: the oil yard on a generated T2 tile — the ground decal on the pump inside the fence, the pumpjack on its silo", () => {
  const t2 = hexLayout("s1a").tiles.find((t) => t.tier === 2)!;
  const { map } = generateTile(tileDefOfMapId(t2.mapId)!, { validate: "none" });
  const site = map.site!;
  assert.ok(site, "a T2 tile has a yard");
  const art = yardArt(site, "oilfield");
  assert.equal(art.length, 2);
  const [ground, prop] = art as [(typeof art)[number], (typeof art)[number]];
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
  const cx = prop.x + prop.w / 2;
  const cy = prop.y + prop.h / 2;
  const silo = set.circles.find((c) => c.k === "silo" && c.x === cx && c.y === cy);
  assert.ok(silo, "centred on a silo of the set");
  assert.ok(Math.hypot(silo!.x - pump.x, silo!.y - pump.y) <= 200, "the silo next to the pump anchor");
  assert.equal(prop.w, PUMPJACK.W);
  // Inside the yard's fence.
  assert.ok(prop.x >= ground.x && prop.y >= ground.y && prop.x + prop.w <= ground.x + ground.w && prop.y + prop.h <= ground.y + ground.h);
});

test("yard art: kinds without art and tiles without a yard draw nothing", () => {
  assert.deepEqual(yardArt(undefined, "oilfield"), []);
  const t2 = hexLayout("s1a").tiles.find((t) => t.tier === 2)!;
  const { map } = generateTile(tileDefOfMapId(t2.mapId)!, { validate: "none" });
  for (const k of SITE_KINDS) if (k !== "oilfield") assert.deepEqual(yardArt(map.site, k), [], k);
});

test("yard art: the oil ground's texel density and place on every generated T2-T4 yard (plan §5 п. 706)", () => {
  // Looked at on /dev/yard-art at the raid's zoom (ART-finish): stretched over the whole 4032 px yard the 1024 px
  // picture was ~3.9 world px a texel and visibly soft next to the 1 : 1 ground; as a decal it is 2. A bigger decal
  // (softer) or a sharper file shows up here as a change.
  for (const t of hexLayout("s1a").tiles.filter((x) => x.tier >= 2)) {
    const { map } = generateTile(tileDefOfMapId(t.mapId)!, { validate: "none" });
    const [g, p] = yardArt(map.site, "oilfield");
    assert.ok(g && p, t.key);
    const perTexel = g.w / YARD_GROUND_PX;
    assert.ok(perTexel <= 2, `${t.key}: ${g.w} world px over ${YARD_GROUND_PX} px = ${perTexel.toFixed(2)} a texel`);
    const r = map.site!.rect;
    const i = YARD_FENCE_INSET_PX;
    assert.ok(g.x >= r.x + i && g.y >= r.y + i && g.x + g.w <= r.x + r.w - i && g.y + g.h <= r.y + r.h - i, `${t.key}: inside the fence`);
    // The pumpjack stands on the decal's pad (its middle third).
    const cx = p.x + p.w / 2;
    const cy = p.y + p.h / 2;
    assert.ok(Math.abs(cx - (g.x + g.w / 2)) <= g.w / 6 && Math.abs(cy - (g.y + g.h / 2)) <= g.h / 6, `${t.key}: the pump on the pad`);
  }
});
