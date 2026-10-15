/**
 * Season copy on /season and the home page teaser (WP-1 review): the Founders NFT goes to every
 * *eligible* verified member of a top-3 guild (GS §7.1, Vlad 14.10: tenure, activity, no sanctions,
 * one prize per person), never to «every verified member»; the season length and the raid minutes
 * come from the rules (SEASON_RULES.LENGTH_DAYS, XP.MIN_ONMAP_MS), not number literals (plan §0.4).
 * Static: reads the sources. Run (from apps/web):
 * ../game-server/node_modules/.bin/tsx --test src/components/season/season-copy.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const FILES = [
  "../../app/season/page.tsx",
  "../../app/season/season-live.tsx",
  "../../app/season/rules/page.tsx",
  "./season-landing.tsx",
  "./guild-board.tsx",
  "../menu/panels/season-tab.tsx",
  "../menu/panels/guild-contribution-tab.tsx",
  "../menu/season-pass-dialog.tsx",
] as const;

const src = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");

describe("season copy", () => {
  test("the NFT promise names eligible verified members only", () => {
    for (const f of FILES) {
      const s = src(f);
      assert.doesNotMatch(s, /every verified member/i, f);
      for (const m of s.matchAll(/[^.\n]*\bNFT\b[^.\n]*/g)) {
        if (/verified member/i.test(m[0])) assert.match(m[0], /eligible verified member/i, `${f}: ${m[0].trim()}`);
      }
    }
  });

  test("no season-length or raid-minute literals", () => {
    for (const f of FILES) {
      const s = src(f);
      // (`(?![-\w])`: not a Tailwind class such as `mt-6 min-h-12`.)
      assert.doesNotMatch(s, /\b\d+\s*days(?![-\w])/, f);
      assert.doesNotMatch(s, /\b\d+\+?\s*min(?![-\w])/, f);
    }
  });
});
