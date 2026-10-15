import type { Metadata } from "next";
import { prizeSplitLabel, prizeTopLabel } from "@extract/shared";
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
import { SeasonResultsLink } from "@/components/season/results-link";
import { endedSeasons } from "@/lib/season/final";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const s = await seasonNow(db).catch(() => currentSeason());
  const title = `${s.name} — ${BRAND.name} guild season`;
  const description = `Guilds race ${s.name} in ${BRAND.name}. The ${prizeTopLabel("guilds").toLowerCase()} split a live SPOILS prize pool ${prizeSplitLabel()}, and every eligible verified member of those guilds gets a gold, silver or bronze Founders NFT.`;
  return {
    title,
    description,
    alternates: { canonical: "/season" },
    openGraph: { title, description, images: [{ url: "/season/medal-gold.jpg", width: 720, height: 720, alt: "Founders gold medal" }] },
    twitter: { card: "summary_large_image", title, description },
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
      data: { serverTime: now, season: seasonInfoDto(s, now), pool: { total: "0", usdPerSpoils: null, wallet: null }, leaderboard: [], mine: null, rules: seasonRulesDto(s) },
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

/** The latest ended season with published results (GS §7.5, WP-16: the link to /season/results); null — none yet. */
async function loadResults(now: number): Promise<{ id: string; name: string; state: "provisional" | "final" } | null> {
  try {
    const x = (await endedSeasons(db, now)).filter((e) => e.state !== "none").at(-1);
    return x ? { id: x.season.pointsId, name: x.season.name, state: x.state as "provisional" | "final" } : null;
  } catch (e) {
    console.error("[season] results link failed", e);
    return null;
  }
}

/**
 * Public season page /season (GS §6, docs/GUILDS.md «Сезон», docs/SPOILS_ECONOMY_V2.md «Призы сезона»): a full-bleed
 * hero over the gameplay loop with the countdown, the live prize pool (with its public wallet and the dev seed), the
 * What-if calculator, the podium with the Founders medals, how a season works, the guild board v1 (Season | This week
 * | Last week, the prize column, a tap opens what counted — GS §6.1), the daily standings (§6.6) and the public
 * journals: week digests, the rules changelog, the world's open level and the events per server, the economy steps
 * (HW §10.15). Server-rendered for sharing and search; season-live.tsx refreshes it. No <form>.
 */
export default async function SeasonPage() {
  const now = Date.now();
  const [{ data, season }, economy, results] = await Promise.all([load(now), loadEconomy(), loadResults(now)]);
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
      <SeasonResultsLink results={results} />
      <SeasonLive
        initial={data}
        board={board}
        journals={<SeasonJournals digests={digests} rules={rules} changelog={changelog} />}
        economy={<EconomyChanges data={economy} />}
      />
    </div>
  );
}
