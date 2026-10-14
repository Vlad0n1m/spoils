/**
 * Data of /season/rules (GS §0 p. 3, §6.6, §7.6; WP-15): the rules book's season part as the code runs it — its version
 * (SEASON_RULES_V), the sha256 of its canonical JSON (the same function as scripts/rules-digest.mjs: views.ts
 * codeRulesSha256) and that JSON itself — the season row's frozen version and hash with the public changelog
 * (views.ts rulesView), and the Official Season Rules (official-rules.ts). A failed database read leaves the season
 * part empty; the book and its hash are always there.
 */
import { SEASON_RULES_V, rulesCanonicalJson } from "@extract/shared";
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
