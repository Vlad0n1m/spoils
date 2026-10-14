import { armorMaxPoints, armorPct, armorPoints, itemDef, rvCents } from "@extract/shared";

/**
 * Reference value of a unique in US cents (loot v2: the rules book's RV × durability %, HW §10.2;
 * REF_VALUE_CENTS replaces the old scrap table). The yardstick of season points for found gear
 * (GUILD_SEASON_RULES P-3: uniques at RV × durability %, junk at its CR value) — never a sale price.
 */
export function itemRvValue(item: { def: string; rarity: number; dur: number }): number {
  if (!itemDef(item.def)) return 0;
  return (rvCents(item.def, item.rarity) * Math.max(0, Math.min(100, Number.isFinite(item.dur) ? item.dur : 0))) / 100;
}

/**
 * DB durability (0..100 %) → in-raid InvItem.dur. Armor counts absorb points in a raid
 * (critique "Durability semantics"); everything else stays a percentage.
 */
export function toRaidDur(def: string, pct: number): number {
  const d = itemDef(def);
  if (d?.cat === "armor") return armorPoints(armorMaxPoints(d), pct);
  return Math.max(0, Math.min(100, pct));
}

/** In-raid InvItem.dur → DB durability %. Inverse of toRaidDur, clamped to 0..100. */
export function fromRaidDur(def: string, dur: number): number {
  const d = itemDef(def);
  if (!Number.isFinite(dur)) return 0;
  if (d?.cat === "armor") return armorPct(armorMaxPoints(d), dur);
  return Math.max(0, Math.min(100, dur));
}
