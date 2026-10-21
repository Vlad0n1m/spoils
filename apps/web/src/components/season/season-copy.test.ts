/**
 * Season copy on /season, the landing and the lobby (pivot 21.10, knowledge «Решения Влада»: game first, token later):
 * no prize pool, no season pass, no verified mark, no Founders NFT, no SPOILS promises around the guild season —
 * the season only ranks guilds. The season length and the raid minutes come from the rules (SEASON_RULES.LENGTH_DAYS,
 * XP.MIN_ONMAP_MS), not number literals (plan §0.4).
 * Static: reads the sources. Run (from apps/web):
 * ../game-server/node_modules/.bin/tsx --test src/components/season/season-copy.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const FILES = [
  "../../app/season/page.tsx",
  "../../app/season/season-live.tsx",
  "../../app/page.tsx",
  "../../app/g/[tag]/page.tsx",
  "./guild-board.tsx",
  "../menu/panels/season-tab.tsx",
  "../menu/panels/guild-contribution-tab.tsx",
  "../menu/panels/guild-panel.tsx",
  "../menu/quests-sheet.tsx",
  "../menu/main-menu.tsx",
  "../menu/menu-top-bar.tsx",
] as const;

const src = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");
/** The source without its comments (a doc comment may say what was removed). */
const code = (f: string) => src(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");

describe("season copy (pivot 21.10)", () => {
  test("no prize pool, pass, verified mark, NFT or SPOILS reward talk around the season", () => {
    for (const f of FILES) {
      const s = code(f);
      for (const re of [/prize pool/i, /season pass/i, /Get the pass/i, /VerifiedBadge/, /Founders NFT/i, /\bNFT\b/, /Earn SPOILS/i, /SPOILS rewards/i, /What-if/i, /Buy SPOILS/i]) {
        assert.doesNotMatch(s, re, `${f}: ${re}`);
      }
    }
  });

  test("no season-length or raid-minute literals", () => {
    for (const f of ["../../app/season/page.tsx", "../../app/season/season-live.tsx", "./guild-board.tsx", "../menu/panels/season-tab.tsx", "../menu/panels/guild-contribution-tab.tsx"]) {
      const s = src(f);
      // (`(?![-\w])`: not a Tailwind class such as `mt-6 min-h-12`.)
      assert.doesNotMatch(s, /\b\d+\s*days(?![-\w])/, f);
      assert.doesNotMatch(s, /\b\d+\+?\s*min(?![-\w])/, f);
    }
  });
});
