"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { lootPointsLabel, minRaidLabel } from "@extract/shared";
import { countdownParts } from "@/lib/season/format";
import type { BoardDto, SeasonPublicDto } from "@/lib/season/types";
import { panelHref } from "@/lib/lobby/panels";
import { usePageVisible } from "@/lib/lobby/use-world";
import { PreseasonNote } from "@/components/season/preseason-note";
import { GuildBoard } from "@/components/season/guild-board";
import { DailyStandings } from "@/components/season/daily-standings";

/**
 * Everything live on /season, the plain guild leaderboard (pivot 21.10: no prizes, no pool, no pass): the hero with
 * the season and its countdown (ticks every second; hidden without an end), refreshed from GET /api/season every 20 s
 * while the browser tab is visible (and at once when it turns visible again — phones: no poll in a background tab);
 * the guild board v1 (components/season/guild-board.tsx, GS §6.1: Season | This week | Last week, what counted and
 * what did not; its own poll of GET /api/season/board), how guilds score, the daily standings and the public journals
 * (server-rendered, `journals`). While the preseason runs (GS §1) the hero carries the preseason banner. Numbers of
 * the rules come from the rules book's builders (lootPointsLabel, minRaidLabel) or the season DTO, never typed here
 * (ui-numbers.test.ts). Look: the SPOILS toon language (black outlines, hard shadows, lime).
 */
export function SeasonLive({
  initial,
  board = null,
  journals,
  economy,
}: {
  initial: SeasonPublicDto;
  /** The season tab of the guild board, server-rendered. */
  board?: BoardDto | null;
  /** The server-rendered digests, rules changelog, open world and events per server (season-journals.tsx). */
  journals?: React.ReactNode;
  /** The server-rendered "Economy changes" block (HW §10.15). */
  economy?: React.ReactNode;
}) {
  const [data, setData] = useState(initial);
  const [offset, setOffset] = useState(0); // server time − client time
  const [now, setNow] = useState(initial.serverTime);
  const pageVisible = usePageVisible();

  useEffect(() => {
    setOffset(initial.serverTime - Date.now());
  }, [initial.serverTime]);
  useEffect(() => {
    if (!pageVisible) return;
    const load = async () => {
      try {
        const r = await fetch("/api/season", { credentials: "include", cache: "no-store" });
        if (!r.ok) return;
        const d = (await r.json()) as SeasonPublicDto;
        setData(d);
        setOffset(d.serverTime - Date.now());
      } catch {
        // The next refresh tries again.
      }
    };
    void load();
    const t = window.setInterval(() => void load(), 20_000);
    return () => window.clearInterval(t);
  }, [pageVisible]);
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now() + offset), 1_000);
    return () => window.clearInterval(t);
  }, [offset]);

  const s = data.season;
  const left = s.endsAt !== null ? s.endsAt - now : null;

  return (
    <main>
      <Hero name={s.name} endsAt={s.endsAt} left={left} preseason={s.preseason} days={data.rules.seasonDays} />
      <Board initial={board} signedIn={data.mine !== null} />
      <HowItWorks rules={data.rules} />
      <section aria-labelledby="journals" className="mx-auto w-full max-w-6xl px-4 py-20 md:px-8 md:py-28">
        <SectionTitle kicker="Transparency">
          <span id="journals">
            Everything is <span className="text-zooa-lime">public</span>
          </span>
        </SectionTitle>
        <div id="daily" className="scroll-mt-24">
          <DailyStandings />
        </div>
        {journals && <div className="mt-5">{journals}</div>}
        {economy && <div className="mt-5">{economy}</div>}
      </section>
    </main>
  );
}

/* ------------------------------------------------------------------ pieces */

function Kicker({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={clsx("font-body text-xs font-extrabold uppercase leading-relaxed tracking-wider text-white/70 md:text-[13px]", className)}>{children}</p>;
}

function SectionTitle({ kicker, children }: { kicker: string; children: React.ReactNode }) {
  return (
    <div className="mb-8 md:mb-12">
      <Kicker>{kicker}</Kicker>
      <h2 className="toon-text mt-3 font-display text-4xl leading-[0.95] tracking-wide md:text-6xl">{children}</h2>
    </div>
  );
}

function Hero({ name, endsAt, left, preseason, days }: { name: string; endsAt: number | null; left: number | null; preseason: boolean; days: number }) {
  const cd = left !== null ? countdownParts(left) : null;
  return (
    <section className="relative isolate flex flex-col overflow-hidden border-b-[3px] border-black">
      <video className="absolute inset-0 -z-20 h-full w-full scale-110 object-cover blur-[6px] motion-reduce:hidden" autoPlay muted loop playsInline poster="/landing/hero-poster.jpg" aria-hidden>
        <source src="/landing/hero-loop.webm" type="video/webm" />
        <source src="/landing/hero-loop.mp4" type="video/mp4" />
      </video>
      <div className="absolute inset-0 -z-20 hidden bg-cover bg-center motion-reduce:block" style={{ backgroundImage: "url(/landing/hero-poster.jpg)" }} aria-hidden />
      <div className="absolute inset-0 -z-10 bg-[linear-gradient(180deg,rgba(11,15,20,0.6)_0%,rgba(11,15,20,0.85)_60%,#0b0f14_100%)]" aria-hidden />

      <div className="mx-auto flex w-full max-w-6xl items-center justify-between px-4 pt-6 md:px-8">
        <Kicker>{`${name} · ${days} days`}</Kicker>
        <Kicker className="text-right">{endsAt ? `Ends ${new Date(endsAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}` : "Live now"}</Kicker>
      </div>

      <div className="mx-auto w-full max-w-6xl px-4 py-12 md:px-8 md:py-16">
        <h1 className="font-display leading-[0.9] tracking-wide">
          <span className="toon-text block text-[clamp(3rem,9vw,7rem)] text-white">Guild</span>
          <span className="toon-text mt-2 block text-[clamp(3.4rem,11vw,8.5rem)] text-zooa-lime drop-shadow-[0_8px_0_#000]">leaderboard</span>
        </h1>
        <p className="font-body mt-6 max-w-xl text-base leading-relaxed text-white/80 md:text-lg">
          Every raid of every member feeds the guild: extracts, boss kills, raids on rival guilds and resource events for the guild base. The board shows who
          runs the world this season.
        </p>
        {preseason && <PreseasonNote size="lg" className="mt-5 max-w-xl" />}
        <div className="mt-8 flex flex-wrap items-center gap-x-8 gap-y-4">
          {cd && left! > 0 ? (
            <div aria-live="off">
              <Kicker>Season ends in</Kicker>
              <div className="mt-1 flex gap-1.5">
                {[
                  [cd.d, "d"],
                  [cd.h, "h"],
                  [cd.m, "m"],
                  [cd.s, "s"],
                ].map(([v, u]) => (
                  <span key={u as string} className="toon-chip flex min-w-[3.2rem] items-baseline justify-center gap-0.5 px-2 py-1 font-display text-2xl tabular-nums">
                    {String(v).padStart(2, "0")}
                    <span className="text-xs text-white/50">{u}</span>
                  </span>
                ))}
              </div>
            </div>
          ) : cd ? (
            <p className="font-display text-2xl">Season ended</p>
          ) : null}
          <div className="flex flex-wrap gap-3">
            <Link href={panelHref({ panel: "guild", tab: "guild" })} className="toon-btn min-h-12 font-display text-lg">
              <span className="optical-center">Find a guild</span>
            </Link>
            <Link href="/play" className="toon-btn-ghost min-h-12 font-display text-lg">
              <span className="optical-center">Play now</span>
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

function Board({ initial, signedIn }: { initial: BoardDto | null; signedIn: boolean }) {
  return (
    <section aria-labelledby="board" className="mx-auto w-full max-w-6xl px-4 py-16 md:px-8 md:py-24">
      <SectionTitle kicker="Leaderboard · updates live">
        <span id="board">
          Who&apos;s on <span className="text-zooa-lime">top</span>
        </span>
      </SectionTitle>
      <GuildBoard variant="page" initial={initial} signedIn={signedIn} />
      <p className="font-body mt-3 text-xs text-white/55">Tap a guild to see what counted and what did not.</p>
    </section>
  );
}

function HowItWorks({ rules }: { rules: SeasonPublicDto["rules"] }) {
  const cr = `${rules.guildCr.toLocaleString("en-US")} CR`;
  const steps = [
    { n: "01", h: "Join or found a guild", t: `Only guilds are ranked. Found one for ${cr} in game credits or join a crew that is already climbing.` },
    { n: "02", h: "Raid and score", t: "Every raid of every member feeds the guild. Extract, kill bosses, hunt rival guilds, haul resources to the base." },
    { n: "03", h: "Climb the board", t: `The season runs ${rules.seasonDays} days. The guild's best weeks make its season score.` },
  ];
  const points = [
    [`${rules.extract}–${rules.extractMax}`, `Extract (${minRaidLabel()})`, `${lootPointsLabel()}, more for depth`],
    [String(rules.boss), "Boss kill", "counts when you extract"],
    [
      String(rules.pvp),
      "Raider of another guild",
      `counts when you extract · PvP anti-farm rules apply · their guild ${rules.pvpGuildMinHours} h+ old · each raider once a day · up to ${rules.pvpKillerDaily} a day`,
    ],
  ];
  return (
    <section id="how" className="scroll-mt-24 border-y-[3px] border-black bg-[#10151d] py-20 md:py-28">
      <div className="mx-auto w-full max-w-6xl px-4 md:px-8">
        <SectionTitle kicker="How it works">
          How guilds <span className="text-zooa-lime">score</span>
        </SectionTitle>
        <ol className="grid gap-5 md:grid-cols-3">
          {steps.map((s) => (
            <li key={s.n} className="toon-panel relative bg-[#141a24] p-5">
              <p className="toon-text font-display text-6xl leading-none text-zooa-lime">{s.n}</p>
              <p className="mt-4 font-display text-2xl leading-tight">{s.h}</p>
              <p className="font-body mt-2 text-sm leading-relaxed text-white/70">{s.t}</p>
            </li>
          ))}
        </ol>
        <div className="mt-12">
          <Kicker>Season points</Kicker>
          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            {points.map(([v, h, t]) => (
              <div key={h} className="rounded-2xl border-[3px] border-black bg-black/30 p-4">
                <p className="font-display text-4xl tabular-nums text-zooa-lime">{v}</p>
                <p className="font-display mt-1 text-lg">{h}</p>
                <p className="font-body text-xs text-white/60">{t}</p>
              </div>
            ))}
          </div>
          <p className="font-body mt-4 text-sm text-white/60">
            A guild&apos;s first {rules.weekKnee.toLocaleString("en-US")} points of a week count in full, the rest at {rules.weekKneePct}% (the week resets Monday, midnight UTC) —
            nobody runs away in two days, no guild is stuck at a cap, and the race stays open all {rules.seasonDays} days. Farming or exploits void a guild&apos;s points.
          </p>
        </div>
      </div>
    </section>
  );
}
