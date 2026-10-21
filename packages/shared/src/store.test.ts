import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { cosmeticDef } from "./economy.js";
import { itemDef } from "./item-defs.js";
import { WEAPONS, weaponRarityAllowed, type WeaponId } from "./items.js";
import { STORE, STORE_PRODUCTS, STORE_PRODUCT_ID_RE, kitPartsUsdCents, storeProduct } from "./store.js";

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
  assert.ok(STORE_PRODUCTS.every((x) => x.bound === undefined), "21.10: everything sells trade-locked, nothing bound");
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

test("store: three starter packs (21.10) — a gun each, T1/T2/T3, cheaper than the parts, ammo for the gun", () => {
  const kits = STORE_PRODUCTS.filter((x) => x.section === "kit");
  assert.deepEqual(kits.map((k) => [k.id, k.tier, k.usdCents, kitPartsUsdCents(k)]), [
    ["scout_kit", 1, 125, 175],
    ["raider_kit", 2, 400, 500],
    ["veteran_kit", 3, 750, 950],
  ]);
  assert.deepEqual(kits.map((k) => k.items!.map((i) => `${i.def}:${i.rarity}`)), [
    ["pistol:0", "armor_1:0", "backpack_1:0"],
    ["smg:1", "armor_2:1", "backpack_2:1"],
    ["rifle:2", "armor_3:2", "backpack_3:2"],
  ]);
  for (const k of kits) {
    assert.ok(k.usdCents < kitPartsUsdCents(k)!, `${k.id} below its parts`);
    assert.equal(k.onSale, true);
    const gun = k.items!.map((i) => itemDef(i.def)!).find((d) => d.weapon)!;
    assert.ok(gun, `${k.id}: a gun`);
    assert.equal(k.stacks![0]!.def, `ammo_${WEAPONS[gun.weapon!].ammo}`, `${k.id}: ammo for the gun`);
    // The gun's tier is the kit's tier (weapons: rarity + 1).
    assert.equal(k.items!.find((i) => itemDef(i.def)!.weapon)!.rarity + 1, k.tier);
  }
  assert.equal(kitPartsUsdCents(storeProduct("pistol")!), null);
});
