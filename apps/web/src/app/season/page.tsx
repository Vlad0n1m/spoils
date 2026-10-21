import type { Metadata } from "next";
import { TopBar } from "@/components/top-bar";
import { db } from "@/db/client";
import { BRAND } from "@/lib/brand";
import { currentSeason, seasonNow, type SeasonInfo } from "@/lib/season/config";
import { seasonInfoDto, seasonPublic, seasonRulesDto } from "@/lib/season/season";
import type { BoardDto, DigestDto, RulesDto, SeasonPublicDto } from "@/lib/season/types";
import { digestsView, publicBoard, rulesView } from "@/lib/season/views";
import { seasonChangelog, type SeasonChangelogDto } from "@/lib/season/public-log";
import { SeasonLive } from "./season-live";
import { EconomyChanges } from "@/components/season/economy-changes";
import { SeasonJournals } from "@/components/season/season-journals";
import { economyChanges, emptyEconomyChanges, type EconomyChangesDto } from "@/lib/economy/changes";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const s = await seasonNow(db).catch(() => currentSeason());
  const title = `Guild leaderboard — ${BRAND.name}`;
  const description = `Which guild leads ${s.name} of ${BRAND.name}: guilds score points for extracts, boss kills, raids on rival guilds and resource events. Found a guild, raid together and climb the board.`;
  return {
    title,
    description,
    alternates: { canonical: "/season" },
    openGraph: { title, description },
    twitter: { card: "summary", title, description },
  };
}

async function load(now: number): Promise<{ data: SeasonPublicDto; season: SeasonInfo | null }> {
  try {
    const season = await seasonNow(db, now);
    return { data: await seasonPublic(db, null, now, season, { memo: true }), season };
  } catch (e) {
    console.error("[season] page failed", e);
    const s = await seasonNow(db, now).catch(() => currentSeason());
    return {
      data: { serverTime: now, season: seasonInfoDto(s, now), leaderboard: [], mine: null, rules: seasonRulesDto(s) },
      season: null,
    };
  }
}

/** A block that fails reads as empty: the page never breaks over one journal. */
async function soft<T>(what: string, f: () => Promise<T>): Promise<T | null> {
  try {
    return await f();
  } catch (e) {
    console.error(`[season] ${what} failed`, e);
    return null;
  }
}

async function loadEconomy(): Promise<EconomyChangesDto> {
  try {
    return await economyChanges(db);
  } catch (e) {
    console.error("[season] economy changes failed", e);
    return emptyEconomyChanges();
  }
}

/**
 * Public guild leaderboard /season (GS §6, docs/GUILDS.md «Сезон»). Pivot 21.10 (knowledge «Решения Влада»): a plain
 * leaderboard — no prize pool, no pass, no NFTs, no token talk. The hero names the season and its countdown, then the
 * guild board v1 (Season | This week | Last week, a tap opens what counted — GS §6.1), how guilds score, the daily
 * standings (§6.6) and the public journals: week digests, the rules changelog, the world's open level and the events
 * per server, the economy steps (HW §10.15). Server-rendered for sharing and search; season-live.tsx refreshes it.
 * The old /season/rules and /season/results redirect here (next.config.mjs). No <form>.
 */
export default async function SeasonPage() {
  const now = Date.now();
  const [{ data, season }, economy] = await Promise.all([load(now), loadEconomy()]);
  const [board, digests, rules, changelog] = season
    ? await Promise.all([
        soft<BoardDto>("board", () => publicBoard(db, { scope: "season", week: "current", now, season })),
        soft<DigestDto>("digests", () => digestsView(db, now, season)),
        soft<RulesDto>("rules", () => rulesView(db, now, season)),
        soft<SeasonChangelogDto>("changelog", () => seasonChangelog(db, season, now)),
      ])
    : [null, null, null, null];
  return (
    <div className="min-h-[100dvh] overflow-x-clip bg-[#0b0f14] text-white">
      <TopBar />
      <SeasonLive
        initial={data}
        board={board}
        journals={<SeasonJournals digests={digests} rules={rules} changelog={changelog} />}
        economy={<EconomyChanges data={economy} />}
      />
    </div>
  );
}
