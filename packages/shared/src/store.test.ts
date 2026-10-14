import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cosmeticDef } from "./economy.js";
import { itemDef } from "./item-defs.js";
import { WEAPONS, weaponRarityAllowed, type WeaponId } from "./items.js";
import { STORE, STORE_PRODUCTS, STORE_PRODUCT_ID_RE, storeProduct } from "./store.js";

const SPRITES = join(dirname(fileURLToPath(import.meta.url)), "../../../apps/web/public/sprites");

test("store: ids are unique and payment-ref safe", () => {
  const ids = STORE_PRODUCTS.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, STORE_PRODUCT_ID_RE);
  assert.equal(storeProduct("constructor"), null);
  assert.equal(storeProduct("smg")?.usdCents, 150);
});

test("store: gear is T3 at most, real defs, allowed rarities, not bound by design", () => {
  for (const p of STORE_PRODUCTS.filter((x) => x.section !== "cosmetic")) {
    assert.ok(p.items && p.items.length > 0, p.id);
    assert.ok((p.tier ?? 0) >= 1 && (p.tier ?? 9) <= STORE.MAX_TIER, p.id);
    for (const it of p.items!) {
      const d = itemDef(it.def);
      assert.ok(d?.unique, `${p.id}: ${it.def}`);
      assert.ok(it.rarity <= STORE.MAX_TIER - 1, `${p.id}: rarity ${it.rarity} above T3`);
      if (d!.armorLevel) assert.ok(d!.armorLevel <= STORE.MAX_TIER);
      if (d!.bpLevel) assert.ok(d!.bpLevel <= STORE.MAX_TIER);
      if (d!.weapon) assert.ok(weaponRarityAllowed(d!.weapon, it.rarity), `${p.id}: ${it.def} at ${it.rarity}`);
    }
    for (const s of p.stacks ?? []) assert.ok(itemDef(s.def) && !itemDef(s.def)!.unique, s.def);
    assert.ok(existsSync(join(SPRITES, `${p.icon}.png`)), `${p.id}: missing sprite ${p.icon}.png`);
  }
  // Every gun of the game is on sale.
  for (const w of Object.keys(WEAPONS) as WeaponId[]) assert.ok(STORE_PRODUCTS.some((p) => p.cat === "weapon" && p.items![0]!.def === w), w);
});

test("store: Vlad's price table (13.10)", () => {
  const c = (id: string) => storeProduct(id)!.usdCents;
  assert.deepEqual([c("pistol"), c("smg"), c("shotgun"), c("rifle"), c("sniper"), c("lmg")], [50, 150, 150, 250, 400, 400]);
  assert.deepEqual([c("armor_1"), c("armor_2"), c("armor_3")], [75, 200, 400]);
  assert.deepEqual([c("backpack_1"), c("backpack_2"), c("backpack_3")], [50, 150, 300]);
  const kit = storeProduct("raider_kit")!;
  assert.equal(kit.usdCents, 400);
  assert.deepEqual(kit.items!.map((i) => `${i.def}:${i.rarity}`), ["smg:1", "armor_2:1", "backpack_2:1"]);
  assert.equal(kit.stacks![0]!.def, "ammo_light");
  assert.equal(kit.bound, true, "loot v2: the Raider kit's gear is bound (HW §10.14)");
  assert.ok(STORE_PRODUCTS.filter((x) => x.id !== "raider_kit").every((x) => x.bound === undefined), "everything else sells tradable");
  for (const p of STORE_PRODUCTS.filter((x) => x.cat === "color")) assert.equal(p.usdCents, 100);
});

test("store: cosmetics on sale point at store-granted cosmetics; placeholders never sell", () => {
  for (const p of STORE_PRODUCTS.filter((x) => x.section === "cosmetic")) {
    if (!p.onSale) {
      assert.equal(p.cosmetic, undefined);
      continue;
    }
    assert.equal(cosmeticDef(p.cosmetic)?.grant, "store", p.id);
  }
  // The exclusive skins stay out of the store.
  assert.ok(!STORE_PRODUCTS.some((p) => p.cosmetic === "s-seeker" || p.cosmetic === "s-alpha-veteran"));
});
