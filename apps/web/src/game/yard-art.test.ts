import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SITE_KINDS, generateTile, hexLayout, tileDefOfMapId } from "@extract/shared";
import { webpSize } from "../lib/webp-size";
import { PUMPJACK, YARD_FENCE_INSET_PX, YARD_GRAIN, YARD_GROUND, YARD_GROUND_PX, yardArt } from "./yard-art";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "../../public");

test("yard art: the files are there, at the sizes the code places them by", () => {
  for (const src of [...Object.values(YARD_GROUND), PUMPJACK.src]) assert.ok(existsSync(join(PUBLIC, src!)), src);
  // The ground is square (stretched over the square yard inside the fence) and YARD_GROUND_PX wide.
  for (const src of Object.values(YARD_GROUND)) assert.deepEqual(webpSize(join(PUBLIC, src!)), { w: YARD_GROUND_PX, h: YARD_GROUND_PX }, src);
  // The pumpjack's height comes from PUMPJACK.ASPECT: a re-cut file with another aspect would squash it.
  const p = webpSize(join(PUBLIC, PUMPJACK.src));
  assert.ok(Math.abs(p.h / p.w - PUMPJACK.ASPECT) < 0.002, `${PUMPJACK.src}: ${p.w}×${p.h} vs ASPECT ${PUMPJACK.ASPECT}`);
  assert.ok(p.w >= PUMPJACK.W, `${PUMPJACK.src}: ${p.w} px for ${PUMPJACK.W} world px — at most 1 world px a texel`);
});

test("yard art: the oil yard on a generated T2 tile — ground inside the fence, the pumpjack on its silo", () => {
  const t2 = hexLayout("s1a").tiles.find((t) => t.tier === 2)!;
  const { map } = generateTile(tileDefOfMapId(t2.mapId)!, { validate: "none" });
  const site = map.site!;
  assert.ok(site, "a T2 tile has a yard");
  const art = yardArt(site, "oilfield");
  assert.equal(art.length, 3);
  const [ground, grain, prop] = art as [(typeof art)[number], (typeof art)[number], (typeof art)[number]];
  assert.equal(ground.layer, "ground");
  // WP-10 (p. 706): the grit over the stretched ground — the same rect, one terrain tile a YARD_GRAIN.tilePx world px.
  assert.equal(grain.layer, "grain");
  assert.deepEqual([grain.x, grain.y, grain.w, grain.h], [ground.x, ground.y, ground.w, ground.h]);
  assert.equal(grain.tilePx, YARD_GRAIN.oilfield!.tilePx);
  assert.ok(grain.alpha! > 0 && grain.alpha! < 1);
  assert.ok(existsSync(join(PUBLIC, grain.src)), grain.src);
  assert.deepEqual(
    [ground.x, ground.y, ground.w, ground.h],
    [site.rect.x + YARD_FENCE_INSET_PX, site.rect.y + YARD_FENCE_INSET_PX, site.rect.w - 2 * YARD_FENCE_INSET_PX, site.rect.h - 2 * YARD_FENCE_INSET_PX],
  );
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

test("yard art: the oil ground's texel density on every generated T2-T4 yard (the WP-10 risk, plan ART-WIRE)", () => {
  // Today's yard is 4096 world px a side, so the 1024 px ground is drawn ~3.9 world px a texel — softer than the
  // raid's 1 : 1 sprites. Pinned here so a bigger yard (even softer) or a sharper file shows up as a change.
  for (const t of hexLayout("s1a").tiles.filter((x) => x.tier >= 2)) {
    const { map } = generateTile(tileDefOfMapId(t.mapId)!, { validate: "none" });
    const g = yardArt(map.site, "oilfield")[0];
    assert.ok(g, t.key);
    const perTexel = g.w / YARD_GROUND_PX;
    assert.ok(perTexel <= 4, `${t.key}: ${g.w} world px over ${YARD_GROUND_PX} px = ${perTexel.toFixed(2)} a texel`);
  }
});
