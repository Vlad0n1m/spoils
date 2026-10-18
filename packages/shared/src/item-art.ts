/**
 * Item art of the hex world (ART-WIRE; art/hex/MANIFEST.md → apps/web/public/sprites/<icon>.png by
 * scripts/hex-art-wire.py): the icon each hex-world item def carries. The art is drawn ahead of some of
 * the defs — the resources `res_<key>` are WP-10's (item-defs.ts, `cat: resource`, weight w, no grade): their
 * def takes `icon: RESOURCE_ICON[key]`. item-art.test.ts holds every def that exists to this table, and
 * item-defs.test.ts checks that each icon has its file.
 */
import { RESOURCE_KEYS, resDefId, type ResourceKey } from "./resource-events.js";
import { EVAC_FLARE_DEF, TIER_KEYS, tierKeyDef } from "./item-defs.js";

/** The icon of resource `r`'s item (`res_oil` … — the def id, like most items). */
export const RESOURCE_ICON: Readonly<Record<ResourceKey, string>> = Object.fromEntries(RESOURCE_KEYS.map((r) => [r, resDefId(r)])) as Record<ResourceKey, string>;

/**
 * Item def id → icon for every hex-world item with drawn art: the resources (defs: WP-10), the evac flare
 * (WP-7) and the tile keys of T2–T4 (WP-5; the Steppe room keys of the same tier share the picture).
 */
export const HEX_ITEM_ICONS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(RESOURCE_KEYS.map((r) => [resDefId(r), RESOURCE_ICON[r]])),
  [EVAC_FLARE_DEF]: "evac_flare",
  ...Object.fromEntries(TIER_KEYS.map((k) => [tierKeyDef(k.tier), `key_t${k.tier}`])),
};
