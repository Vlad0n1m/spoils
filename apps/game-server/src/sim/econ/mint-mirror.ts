/**
 * In-process mirror of what the web does with a loot v2 room for the economy benches (WP-3; the
 * lost-pool mirror this file replaced is gone with the pool). The game server must not import the
 * web app (drizzle, DB), so the few pure pieces are mirrored here:
 * - toRaidDur / fromRaidDur: value.ts (DB % ↔ in-raid durability, armor counts absorb points);
 * - rvValue: the RV of an item at its durability (season points P-3 and the benches' "value taken");
 * - npcPriceMinor: the old NPC market reference (bench reports only);
 * - MdBook: the regulator's M/D (HW §10.15) over one or more rooms — M = RV of budget mints extracted
 *   into a stash, D = RV of TRADABLE item rows destroyed (lost on death, MIA, left in a body, expired,
 *   worn out, armor at 0). Finds never become rows until extracted, so a mint lost in the raid is in
 *   neither; Worn finds and bound gear are never in D. Same rule as apps/web lib/economy/regulator.ts.
 *
 * KEEP IN SYNC with apps/web/src/lib/economy/{value,daily}.ts (itemRvValue, mintMd) when those change.
 */

import { armorMaxPoints, armorPoints, itemDef, rvCents, type MatchEndReport, type PlayerExitReport, type SettledItem } from "@extract/shared";

/**
 * mint: a budget mint (container, carrier, airdrop, stash, boss bag); field: a Worn field find;
 * own: the extractor's own loadout; looted: another human's loadout (PvP, multi-human runs);
 * pool / carrier / boss / floor: legacy roster allocations (pre-v2 benches, always 0 now);
 * other: anything else.
 */
export type UniqueOrigin = "mint" | "field" | "pool" | "floor" | "boss" | "carrier" | "own" | "looted" | "other";

/** RV of an item in cents × its durability % (HW §10.2; GUILD_SEASON_RULES P-3). */
export function rvValue(item: { def: string; rarity: number; dur: number }): number {
  return (rvCents(item.def, item.rarity) * Math.max(0, Math.min(100, item.dur))) / 100;
}

/** The old NPC market reference price (minor units) at 100 % — bench reports only. */
export const NPC_PRICE_MINOR = {
  weapon: [300, 900, 2500, 6000],
  armor: [0, 400, 1100, 2800],
  backpack: [0, 300, 900, 2200],
} as const;

/** Market reference value in minor units: NPC price × (0.6 + 0.4 × dur%), no listing jitter. */
export function npcPriceMinor(item: { def: string; rarity: number; dur: number }): number {
  const d = itemDef(item.def);
  if (!d) return 0;
  const base =
    d.cat === "weapon"
      ? NPC_PRICE_MINOR.weapon[Math.max(0, Math.min(3, item.rarity))]!
      : d.cat === "armor"
        ? NPC_PRICE_MINOR.armor[d.armorLevel ?? 1]
        : d.cat === "backpack"
          ? NPC_PRICE_MINOR.backpack[d.bpLevel ?? 1]
          : 0;
  return Math.round(base * (0.6 + (0.4 * Math.max(0, Math.min(100, item.dur))) / 100));
}

/** value.ts toRaidDur: DB % → in-raid dur (armor counts absorb points). */
export function toRaidDur(def: string, pct: number): number {
  const d = itemDef(def);
  if (d?.cat === "armor") return armorPoints(armorMaxPoints(d), pct);
  return Math.max(0, Math.min(100, pct));
}

/** value.ts fromRaidDur: in-raid dur → DB %. */
export function fromRaidDur(def: string, dur: number): number {
  const d = itemDef(def);
  if (!Number.isFinite(dur)) return 0;
  if (d?.cat === "armor") {
    const max = armorMaxPoints(d);
    return max > 0 ? Math.max(0, Math.min(100, (dur / max) * 100)) : 0;
  }
  return Math.max(0, Math.min(100, dur));
}

/**
 * The regulator's M and D over the rooms a bench ran (see the module comment). `tradableRow(uid)`
 * says whether a uid is a tradable item row on the web (a bench loadout item that is not bound, or a
 * tradable find extracted earlier).
 */
export class MdBook {
  /** RV cents of budget mints extracted (M) and of tradable rows destroyed (D). */
  minted = 0;
  destroyed = 0;
  /** Counts: mints extracted (tradable / worn), field finds extracted, tradable rows destroyed. */
  readonly n = { tradable: 0, worn: 0, field: 0, destroyed: 0 };
  private readonly rows = new Set<string>();

  constructor(private readonly tradableRow: (uid: string) => boolean) {}

  /** An exit: finds extracted (M; tradable ones become rows), tradable rows lost or worn out (D). */
  onExit(r: PlayerExitReport): void {
    const byUid = new Map(r.extracted.map((s) => [s.uid, s] as const));
    for (const f of r.finds ?? []) {
      const s = byUid.get(f.uid);
      if (!s) continue;
      if (f.src === "field") {
        this.n.field++;
        continue;
      }
      this.minted += rvCents(s.def, s.rarity);
      if (f.cls === "tradable") {
        this.n.tradable++;
        this.rows.add(f.uid);
      } else this.n.worn++;
    }
    for (const s of [...r.lost, ...r.destroyed]) this.destroy(s);
  }

  /** The wipe: tradable rows left in bodies / on the ground and those that expired (D). */
  onEnd(r: MatchEndReport): void {
    for (const s of [...r.leftOnMap, ...(r.expired ?? [])]) this.destroy(s);
  }

  private destroy(s: SettledItem): void {
    if (!s.uid || !itemDef(s.def)?.unique) return;
    if (!this.rows.has(s.uid) && !this.tradableRow(s.uid)) return;
    this.rows.delete(s.uid);
    this.destroyed += rvCents(s.def, s.rarity);
    this.n.destroyed++;
  }

  /** M / D (null without destruction). */
  md(): number | null {
    return this.destroyed > 0 ? Math.round((this.minted / this.destroyed) * 1000) / 1000 : null;
  }
}
