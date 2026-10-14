"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { S1, SEASON, cosmeticPlacesLabel, prizePlaceShareLabel, prizeSplitLabel, prizeTopLabel, seasonLengthLabel } from "@extract/shared";
import { countdownParts, poolSpendPct, spendShareWord, spoilsText } from "@/lib/season/format";
import type { SeasonPublicDto } from "@/lib/season/types";
import { SEASON_SEED, seedTxUrl } from "@/lib/season/seed";
import { PreseasonNote } from "./preseason-note";
import { SeasonWhatIf } from "./season-what-if";

/**
 * The guild season woven into the landing page (/): the live strip at the bottom of the hero and the
 * Season 1 teaser right under it, both linking to /season. They read the public GET /api/season (one
 * shared poll per page, every 30 s) and tick the countdown every second; until the first answer they
 * show the season without live numbers. The season's name is S1 (shared season.ts), its length, prize places and
 * split come from the rules book's builders (seasonLengthLabel, prizeTopLabel, prizeSplitLabel, cosmeticPlacesLabel;
 * plan §0.4: no number literals in UI strings); the teaser shows the GS §1 preseason note while the season DTO has it.
 */

let shared: { data: SeasonPublicDto | null; subs: Set<(d: SeasonPublicDto) => void>; timer: number | null } = { data: null, subs: new Set(), timer: null };

function useSeason(): { data: SeasonPublicDto | null; now: number } {
  const [data, setData] = useState<SeasonPublicDto | null>(shared.data);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const sub = (d: SeasonPublicDto) => setData(d);
    shared.subs.add(sub);
    const load = async () => {
      try {
        const r = await fetch("/api/season", { cache: "no-store" });
        if (!r.ok) return;
        shared.data = (await r.json()) as SeasonPublicDto;
        for (const s of shared.subs) s(shared.data);
      } catch {
        // Keep the last data; the next poll tries again.
      }
    };
    if (shared.timer === null) {
      void load();
      shared.timer = window.setInterval(() => void load(), 30_000);
    }
    const tick = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      shared.subs.delete(sub);
      window.clearInterval(tick);
      if (shared.subs.size === 0 && shared.timer !== null) {
        window.clearInterval(shared.timer);
        shared = { data: shared.data, subs: shared.subs, timer: null };
      }
    };
  }, []);
  return { data, now };
}

function poolOf(data: SeasonPublicDto | null) {
  const spoils = data ? Number(data.pool.total) || 0 : null;
  const usd = data && spoils !== null && data.pool.usdPerSpoils !== null ? spoils * data.pool.usdPerSpoils : null;
  return { spoils, usd };
}

const usdText = (v: number) => (v >= 1000 ? `$${Math.round(v).toLocaleString("en-US")}` : v >= 1 ? `$${v.toFixed(2)}` : `$${v.toFixed(4)}`);

/** 1,400,000 → "1.4M", 12,500 → "12.5K". */
function compact(v: number): string {
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1)}M`;
  if (v >= 10_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1)}K`;
  return spoilsText(v);
}

export function Medal({ kind, className }: { kind: "gold" | "silver" | "bronze"; className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- static art on a black ground, blended into the page
    <img src={`/season/medal-${kind}.jpg`} alt="" draggable={false} className={clsx("season-medal pointer-events-none select-none", className)} />
  );
}

/** Top badge of the hero: the season is live. */
export function SeasonBadge() {
  return (
    <Link
      href="/season"
      className="mb-4 inline-flex items-center gap-2 rounded-full border-[3px] border-black bg-zooa-lime px-4 py-1.5 text-sm font-bold tracking-wide text-black shadow-[0_3px_0_#000] transition-transform hover:-translate-y-0.5 short:mb-2 md:text-base"
    >
      <span className="season-live-dot h-2.5 w-2.5 rounded-full bg-rose-600" aria-hidden />
      {S1.NAME} · {S1.TITLE} is live <span aria-hidden>→</span>
    </Link>
  );
}

/** The live strip along the bottom of the hero. */
export function SeasonHeroBar() {
  const { data, now } = useSeason();
  const { spoils, usd } = poolOf(data);
  const endsAt = data?.season.endsAt ?? null;
  const cd = endsAt !== null && endsAt > now ? countdownParts(endsAt - now) : null;
  return (
    <Link href="/season" className="group relative z-10 block border-t-[3px] border-black bg-black/55 backdrop-blur-sm transition-colors hover:bg-black/70">
      <div className="mx-auto flex w-full max-w-6xl items-center gap-4 overflow-x-auto px-4 py-3 md:gap-8 md:px-8">
        <span className="flex shrink-0 items-center gap-2">
          <Medal kind="gold" className="season-float-a h-11 w-11" />
          <span className="font-display text-lg leading-none text-zooa-lime md:text-xl">
            {S1.NAME}
            <span className="block font-body text-[11px] font-extrabold uppercase tracking-wider text-white/70">Founders · live</span>
          </span>
        </span>
        <Stat label="Prize pool" value={spoils !== null ? `${compact(spoils)} SPOILS` : "—"} sub={usd !== null ? `≈ ${usdText(usd)}` : undefined} lime />
        <Stat
          label="Ends in"
          value={cd ? `${cd.d}d ${String(cd.h).padStart(2, "0")}h ${String(cd.m).padStart(2, "0")}m` : seasonLengthLabel()}
          sub={cd ? `${String(cd.s).padStart(2, "0")}s` : undefined}
        />
        <Stat label={prizeTopLabel("guilds")} value={prizeSplitLabel()} sub="+ Founders NFT" className="hidden sm:block" />
        <span className="toon-btn ml-auto hidden min-h-10 shrink-0 px-4 font-display text-base md:inline-flex">
          <span className="optical-center">See the season →</span>
        </span>
        <span className="ml-auto shrink-0 font-display text-2xl text-zooa-lime md:hidden" aria-hidden>
          →
        </span>
      </div>
    </Link>
  );
}

function Stat({ label, value, sub, lime, className }: { label: string; value: string; sub?: string; lime?: boolean; className?: string }) {
  return (
    <span className={clsx("shrink-0 text-left", className)}>
      <span className="mb-1 block font-body text-[11px] font-extrabold uppercase leading-none tracking-wider text-white/70">{label}</span>
      <span className={clsx("block font-display text-lg leading-none tabular-nums md:text-xl", lime ? "text-zooa-lime" : "text-white")}>
        {value}
        {sub && <span className="ml-1.5 font-body text-xs text-white/60">{sub}</span>}
      </span>
    </span>
  );
}

/** The Season 1 section right under the hero. */
export function SeasonTeaser() {
  const { data } = useSeason();
  const { spoils, usd } = poolOf(data);
  // The prize places (SEASON_RULES.PRIZE.POOL_BPS) on a podium: second, first, third.
  const podium = [
    { kind: "silver" as const, place: 2, h: "h-28 md:h-36", color: "text-zinc-200" },
    { kind: "gold" as const, place: 1, h: "h-40 md:h-52", color: "text-amber-300" },
    { kind: "bronze" as const, place: 3, h: "h-20 md:h-28", color: "text-orange-300" },
  ];
  return (
    <section className="relative overflow-hidden border-y-[3px] border-black bg-[#0e1418] py-16 md:py-24">
      <div className="pointer-events-none absolute -left-32 top-10 h-96 w-96 rounded-full bg-zooa-lime/10 blur-3xl" aria-hidden />
      <div className="relative mx-auto grid w-full max-w-6xl items-center gap-12 px-4 md:grid-cols-2 md:px-8">
        <div>
          <p className="font-body text-xs font-extrabold uppercase tracking-wider text-white/70 md:text-[13px]">
            <span className="season-live-dot mr-2 inline-block h-2 w-2 rounded-full bg-rose-500 align-middle" />
            Guild season · {seasonLengthLabel()}
          </p>
          <h2 className="mt-4 font-display leading-[0.9] tracking-wide">
            <span className="toon-text block text-5xl text-white md:text-7xl">{S1.NAME}</span>
            <span className="toon-text season-tilt mt-2 block text-6xl text-zooa-lime md:text-8xl">{S1.TITLE}</span>
          </h2>
          <p className="font-body mt-6 max-w-md text-lg leading-relaxed text-white/80">
            {`Squad up in a guild, raid together and climb the board. After ${seasonLengthLabel()} the ${prizeTopLabel("guilds").toLowerCase()} split the prize pool — and every eligible verified member of those guilds gets a Founders NFT that is never minted again.`}
          </p>
          {data?.season.preseason && <PreseasonNote className="mt-5 max-w-md" />}
          <div className="mt-6 flex flex-wrap items-end gap-6">
            <div>
              <p className="font-body text-xs font-extrabold uppercase tracking-wider text-white/70 md:text-[13px]">Prize pool · live</p>
              <p className="toon-text mt-1 font-display text-5xl tabular-nums text-zooa-lime">{spoils !== null ? spoilsText(spoils) : "—"}</p>
              <p className="font-body text-sm text-white/60">SPOILS{usd !== null ? ` ≈ ${usdText(usd)}` : ""} · {spendShareWord(data?.rules.poolSpendPct ?? poolSpendPct()).toLowerCase()} of every SPOILS spend</p>
              <a href={seedTxUrl()} target="_blank" rel="noreferrer" className="mt-3 inline-flex items-center gap-2 rounded-full border-[3px] border-black bg-zooa-lime px-3 py-1 font-display text-sm text-black shadow-[0_3px_0_#000] md:text-base">
                <span aria-hidden>🚀</span> The dev seeded the first {SEASON_SEED.spoils.toLocaleString("en-US")} SPOILS <span className="font-body text-xs font-bold text-black/60">tx ↗</span>
              </a>
            </div>
          </div>
          <div className="mt-8 flex flex-wrap gap-3">
            <Link href="/season" className="toon-btn min-h-14 font-display text-xl">
              <span className="optical-center">See {S1.NAME}</span>
            </Link>
            <Link href="/play?panel=guild&tab=guild" className="toon-btn-ghost min-h-14 font-display text-xl">
              <span className="optical-center">Find a guild</span>
            </Link>
          </div>
        </div>

        <Link href="/season" className="group block" aria-label={`${S1.NAME} prizes`}>
          <div className="flex items-end justify-center gap-3 md:gap-5">
            {podium.map((p) => (
              <div key={p.place} className="flex w-1/3 max-w-[11rem] flex-col items-center">
                <Medal kind={p.kind} className={clsx("w-full transition-transform duration-300 group-hover:-translate-y-2", p.place === 1 ? "season-float-a" : p.place === 2 ? "season-float-b" : "season-float-c")} />
                <div className={clsx("toon-panel flex w-full flex-col items-center justify-start bg-[#141a24] pt-3", p.h)}>
                  <span className={clsx("toon-text font-display text-3xl leading-none md:text-5xl", p.color)}>{prizePlaceShareLabel(p.place)}</span>
                  <span className="mt-1 font-display text-sm text-white/70 md:text-base">#{p.place}</span>
                </div>
              </div>
            ))}
          </div>
          <p className="font-body mt-4 text-center text-sm text-white/60">
            {`Gold · silver · bronze NFT for every eligible verified member of the ${prizeTopLabel().toLowerCase()} · ${cosmeticPlacesLabel().toLowerCase()} get cosmetics`}
          </p>
        </Link>
      </div>
      <div className="relative mx-auto mt-12 w-full max-w-6xl px-4 md:px-8">
        <SeasonWhatIf
          passUsd={(data?.rules.passUsdCents ?? SEASON.PASS_USD_CENTS) / 100}
          poolUsd={usd}
          poolPct={data?.rules.poolSpendPct ?? poolSpendPct()}
          prizeTop={prizeTopLabel("guilds").toLowerCase()}
          compact
        />
      </div>
    </section>
  );
}
