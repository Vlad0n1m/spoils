import type { Metadata } from "next";
import Link from "next/link";
import { TopBar } from "@/components/top-bar";
import { db } from "@/db/client";
import { BRAND } from "@/lib/brand";
import { currentSeason } from "@/lib/season/config";
import { seasonInfoDto, seasonPublic, SEASON_RULES } from "@/lib/season/season";
import type { SeasonPublicDto } from "@/lib/season/types";
import { panelHref } from "@/lib/lobby/panels";
import { SeasonLive } from "./season-live";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const s = currentSeason();
  const title = `${s.name} — ${BRAND.name} guild season`;
  const description = `Guilds race for the top of ${s.name} in ${BRAND.name}. Champion NFTs and SPOILS from a live prize pool for verified members.`;
  return { title, description, alternates: { canonical: "/season" }, openGraph: { title, description }, twitter: { card: "summary", title, description } };
}

async function load(): Promise<SeasonPublicDto> {
  const now = Date.now();
  try {
    return await seasonPublic(db, null, now);
  } catch (e) {
    console.error("[season] page failed", e);
    return { serverTime: now, season: seasonInfoDto(currentSeason(), now), pool: { total: "0" }, leaderboard: [], mine: null, rules: SEASON_RULES };
  }
}

/**
 * Public season page /season (docs/GUILDS.md «Сезон»): the season name, the countdown to
 * SPOILS_SEASON_END (hidden when unset), the live prize pool (GET /api/spoils/pool, through
 * GET /api/season), the guild leaderboard (top 100 + the signed-in player's guild) and the rules.
 * Server-rendered for sharing and search; season-live.tsx refreshes it in the browser. No <form>.
 */
export default async function SeasonPage() {
  const data = await load();
  return (
    <div className="min-h-[100dvh] bg-[#0b0f14] text-white">
      <TopBar />
      <main className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-8 md:py-12">
        <SeasonLive initial={data} />

        <section aria-labelledby="rules" className="toon-panel bg-[#161b28]/95 p-5 md:p-6">
          <h2 id="rules" className="toon-text-thin text-2xl tracking-wide text-zooa-lime">
            Rules
          </h2>
          <ul className="font-body mt-3 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-white/85 md:text-base">
            <li>Only guilds compete. Every member&apos;s raids earn points for their guild.</li>
            <li>
              Points: an extract after 8+ minutes on the map ({data.rules.extract} + 1 per {data.rules.lootCrPerPoint.toLocaleString("en-US")} CR of loot, up to{" "}
              {data.rules.lootMax}), a boss kill ({data.rules.boss}), a raider of another guild ({data.rules.pvp}, with the PvP anti-farm rules), and +
              {data.rules.verifiedDaily} a day for every verified member who plays a raid.
            </li>
            <li>Raid points are capped at {data.rules.weeklyCap.toLocaleString("en-US")} per guild per week (resets Monday 00:00 UTC), so the race stays open all season.</li>
            <li>
              Prizes go only to <b>verified</b> members — players with the season pass. Anyone can play and score for a guild; the pass is what makes you
              eligible.
            </li>
            <li>Inside a guild the prize is split by each member&apos;s personal contribution. Points you earned stay yours if you leave.</li>
            <li>Prizes: season NFTs and SPOILS from the prize pool. Half of every SPOILS spend in the game feeds the pool.</li>
            <li>The top is checked by hand before the payout (raids and replays). Farming or exploiting voids a guild&apos;s points.</li>
          </ul>
          <div className="mt-5 flex flex-wrap gap-3">
            <Link href={panelHref({ panel: "guild", tab: "season" })} className="toon-btn inline-flex min-h-12 px-6 text-lg">
              <span className="optical-center">Get the season pass</span>
            </Link>
            <Link href={panelHref({ panel: "guild", tab: "guild" })} className="toon-btn inline-flex min-h-12 px-6 text-lg">
              <span className="optical-center">Find a guild</span>
            </Link>
          </div>
        </section>
      </main>
    </div>
  );
}
