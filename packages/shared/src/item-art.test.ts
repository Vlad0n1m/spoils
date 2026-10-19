import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HEX_ITEM_ICONS, RESOURCE_ICON } from "./item-art.js";
import { EVAC_FLARE_DEF, itemDef, tierKeyDef } from "./item-defs.js";
import { RESOURCE_KEYS, resDefId } from "./resource-events.js";

const SPRITES = join(dirname(fileURLToPath(import.meta.url)), "../../../apps/web/public/sprites");

test("hex item art: every resource has its icon, named as its def id, and the file is there", () => {
  assert.equal(Object.keys(RESOURCE_ICON).length, RESOURCE_KEYS.length);
  for (const r of RESOURCE_KEYS) {
    assert.equal(RESOURCE_ICON[r], resDefId(r), r);
    assert.equal(HEX_ITEM_ICONS[resDefId(r)], RESOURCE_ICON[r], r);
  }
  for (const icon of Object.values(HEX_ITEM_ICONS)) {
    assert.match(icon, /^[a-z0-9_]+$/, icon);
    assert.ok(existsSync(join(SPRITES, `${icon}.png`)), `missing apps/web/public/sprites/${icon}.png`);
  }
});

test("hex item art: every def with drawn art exists and carries its icon", () => {
  // The resources (WP-10), the flare (WP-7) and the tile keys (WP-5).
  for (const id of [...RESOURCE_KEYS.map(resDefId), EVAC_FLARE_DEF, tierKeyDef(2), tierKeyDef(3), tierKeyDef(4)]) assert.ok(itemDef(id), id);
  for (const [id, icon] of Object.entries(HEX_ITEM_ICONS)) {
    const d = itemDef(id);
    assert.ok(d, `${id} has art but no def`);
    assert.equal(d.icon, icon, `${id} draws ${d.icon}, the art is ${icon}`);
  }
});
