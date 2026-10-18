import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SITE_KINDS, generateTile, hexLayout, tileDefOfMapId } from "@extract/shared";
import { PUMPJACK, YARD_FENCE_INSET_PX, YARD_GROUND, yardArt } from "./yard-art";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "../../public");

test("yard art: the files are there", () => {
  for (const src of [...Object.values(YARD_GROUND), PUMPJACK.src]) assert.ok(existsSync(join(PUBLIC, src!)), src);
});

test("yard art: the oil yard on a generated T2 tile — ground inside the fence, the pumpjack on its silo", () => {
  const t2 = hexLayout("s1a").tiles.find((t) => t.tier === 2)!;
  const { map } = generateTile(tileDefOfMapId(t2.mapId)!, { validate: "none" });
  const site = map.site!;
  assert.ok(site, "a T2 tile has a yard");
  const art = yardArt(site, "oilfield");
  assert.equal(art.length, 2);
  const [ground, prop] = art as [(typeof art)[number], (typeof art)[number]];
  assert.equal(ground.layer, "ground");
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
