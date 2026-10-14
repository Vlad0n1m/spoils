/**
 * Data of /season/rules (GS §0 p. 3, §6.6, §7.6; WP-15): the rules book's season part as the code runs it — its version
 * (SEASON_RULES_V), the sha256 of its canonical JSON (the same function as scripts/rules-digest.mjs: views.ts
 * codeRulesSha256) and that JSON itself — the season row's frozen version and hash with the public changelog
 * (views.ts rulesView), and the Official Season Rules (official-rules.ts). A failed database read leaves the season
 * part empty; the book and its hash are always there. donationUnitPoints — the P-4 table of points a donated unit
 * brings (GS §2.5), from the resources' weights.
 */
import { LOAD, RESOURCE_KEYS, RESOURCE_NAME, SEASON_RULES, SEASON_RULES_V, resourceW, rulesCanonicalJson, unitsForLoad } from "@extract/shared";
import type { Db } from "../inventory/db";
import { officialRulesView } from "./official-rules";
import type { RulesDto } from "./types";
import { codeRulesSha256, rulesView } from "./views";

export interface RulesPageData {
  /** The season row, its frozen hash and the changelog; null when the database could not be read. */
  view: RulesDto | null;
  /** The running code's season rules: version and sha256 of the canonical JSON (= `rules-digest` «season»). */
  version: string;
  sha256: string;
  /** The canonical JSON the hash is of. */
  canonical: string;
  official: ReturnType<typeof officialRulesView>;
}

export async function rulesPageData(db: Db, now: number): Promise<RulesPageData> {
  let view: RulesDto | null = null;
  try {
    view = await rulesView(db, now);
  } catch (e) {
    console.error("[season/rules] season read failed", e);
  }
  return { view, version: SEASON_RULES_V, sha256: codeRulesSha256(), canonical: rulesCanonicalJson("season"), official: officialRulesView() };
}

/** One line of the P-4 table (GS §2.5): the resources of one weight w and what a unit of them brings. */
export interface DonationUnitLine {
  /** UI names of the resources of this weight, in the catalogue order ("Oil", "Water"). */
  resources: string[];
  /** w — the BP a unit is worth on every tier (no grades; HW §9.1, Vlad 14.10). */
  w: number;
  /** Points a unit brings before the contest multiplier: w × DONATE_PTS_PER_BP. */
  points: number;
  /** Points of a full load (LOAD.MAX) of this resource: the units that fit × the points of one. */
  fullLoad: number;
}

/**
 * GS §2.5 (P-4): the points a donated unit brings per resource — `points = w × DONATE_PTS_PER_BP` before the contest
 * multiplier, the same on every tier — one line per weight, the lightest first, and what a full load of it is worth.
 * Read from the rules book (resourceW, LOAD, unitsForLoad), so the page never retypes a weight.
 */
export function donationUnitPoints(): DonationUnitLine[] {
  const by = new Map<number, DonationUnitLine>();
  for (const r of RESOURCE_KEYS) {
    const w = resourceW(r);
    const points = w * SEASON_RULES.DONATE_PTS_PER_BP;
    const line = by.get(w) ?? { resources: [], w, points, fullLoad: unitsForLoad(w, LOAD.MAX) * points };
    line.resources.push(RESOURCE_NAME[r]);
    by.set(w, line);
  }
  return [...by.values()].sort((a, b) => a.w - b.w);
}
