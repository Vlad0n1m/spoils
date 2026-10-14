import type { Metadata } from "next";
import { TopBar } from "@/components/top-bar";
import { db } from "@/db/client";
import { BRAND } from "@/lib/brand";
import { currentSeason, seasonNow } from "@/lib/season/config";
import { seasonInfoDto, seasonPublic, seasonRulesDto } from "@/lib/season/season";
import type { SeasonPublicDto } from "@/lib/season/types";
import { SeasonLive } from "./season-live";
import { EconomyChanges } from "@/components/season/economy-changes";
import { economyChanges, emptyEconomyChanges, type EconomyChangesDto } from "@/lib/economy/changes";
import { SeasonResultsLink } from "@/components/season/results-link";
import { endedSeasons } from "@/lib/season/final";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const s = await seasonNow(db).catch(() => currentSeason());
  const title = `${s.name} — ${BRAND.name} guild season`;
  const description = `Guilds race ${s.name} in ${BRAND.name}. The top 3 guilds split a live SPOILS prize pool 50/30/20, and every eligible verified member of those guilds gets a gold, silver or bronze Founders NFT.`;
  return {
    title,
    description,
    alternates: { canonical: "/season" },
    openGraph: { title, description, images: [{ url: "/season/medal-gold.jpg", width: 720, height: 720, alt: "Founders gold medal" }] },
    twitter: { card: "summary_large_image", title, description },
  };
}

async function load(): Promise<SeasonPublicDto> {
  const now = Date.now();
  try {
    return await seasonPublic(db, null, now, undefined, { memo: true });
  } catch (e) {
    console.error("[season] page failed", e);
    const s = await seasonNow(db, now).catch(() => currentSeason());
    return { serverTime: now, season: seasonInfoDto(s, now), pool: { total: "0", usdPerSpoils: null, wallet: null }, leaderboard: [], mine: null, rules: seasonRulesDto(s) };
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
async function loadResults(): Promise<{ id: string; name: string; state: "provisional" | "final" } | null> {
  try {
    const x = (await endedSeasons(db, Date.now())).filter((e) => e.state !== "none").at(-1);
    return x ? { id: x.season.pointsId, name: x.season.name, state: x.state as "provisional" | "final" } : null;
  } catch (e) {
    console.error("[season] results link failed", e);
    return null;
  }
}

/**
 * Public season page /season (docs/GUILDS.md «Сезон», docs/SPOILS_ECONOMY_V2.md «Призы сезона»): a
 * full-bleed hero over the gameplay loop with the countdown, the live prize pool (with its public
 * wallet), the 50/30/20 podium with the Founders medals, how a season works, the guild leaderboard,
 * the public "Economy changes" journal (HW §10.15) and the fine print. Server-rendered for sharing and search; season-live.tsx refreshes it. No <form>.
 */
export default async function SeasonPage() {
  const [data, economy, results] = await Promise.all([load(), loadEconomy(), loadResults()]);
  return (
    <div className="min-h-[100dvh] overflow-x-clip bg-[#0b0f14] text-white">
      <TopBar />
      <SeasonResultsLink results={results} />
      <SeasonLive initial={data} economy={<EconomyChanges data={economy} />} />
    </div>
  );
}
