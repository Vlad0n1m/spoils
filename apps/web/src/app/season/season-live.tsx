"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { countdownParts, spoilsText } from "@/lib/season/format";
import type { SeasonGuildRowDto, SeasonPublicDto } from "@/lib/season/types";
import { panelHref } from "@/lib/lobby/panels";
import { SEASON_SEED, seedTxUrl } from "@/lib/season/seed";
import { SeasonWhatIf } from "@/components/season/season-what-if";
import { PreseasonNote } from "@/components/season/preseason-note";
import { SEASON_TIE_LABEL } from "@extract/shared";

/**
 * Everything live on /season: the hero countdown (ticks every second; hidden without an end), the
 * prize pool in SPOILS and dollars, the podium shares and the guild leaderboard, refreshed from
 * GET /api/season every 20 s (that call also brings the signed-in player's guild row). While the
 * preseason runs (GS §1) the hero says so and carries the preseason banner; tied guilds on the board
 * show the step that placed them (GS P-15).
 * Look: the SPOILS toon language (black outlines, hard shadows, lime), staged big.
 */
export function SeasonLive({ initial, economy }: { initial: SeasonPublicDto; /** The server-rendered "Economy changes" block (HW §10.15). */ economy?: React.ReactNode }) {
  const [data, setData] = useState(initial);
  const [offset, setOffset] = useState(0); // server time − client time
  const [now, setNow] = useState(initial.serverTime);

  useEffect(() => {
    setOffset(initial.serverTime - Date.now());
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
  }, [initial.serverTime]);
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now() + offset), 1_000);
    return () => window.clearInterval(t);
  }, [offset]);

  const s = data.season;
  const left = s.endsAt !== null ? s.endsAt - now : null;
  const poolSpoils = Number(data.pool.total) || 0;
  const usd = data.pool.usdPerSpoils !== null ? poolSpoils * data.pool.usdPerSpoils : null;
  const passUsd = data.rules.passUsdCents / 100;

  return (
    <main>
      <Hero name={s.name} endsAt={s.endsAt} left={left} poolSpoils={poolSpoils} usd={usd} preseason={s.preseason} days={data.rules.seasonDays} />
      <Ticker days={data.rules.seasonDays} />
      <PoolBlock poolSpoils={poolSpoils} usd={usd} wallet={data.pool.wallet} />
      <section className="mx-auto w-full max-w-6xl px-4 pb-20 md:px-8 md:pb-28">
        <SeasonWhatIf passUsd={passUsd} poolUsd={usd} />
      </section>
      <Podium usd={usd} poolSpoils={poolSpoils} />
      <HowItWorks passUsd={passUsd} rules={data.rules} />
      <Board data={data} />
      {economy && <div className="mx-auto w-full max-w-6xl px-4 pb-20 md:px-8 md:pb-28">{economy}</div>}
      <FinalCta passUsd={passUsd} />
    </main>
  );
}

/* ------------------------------------------------------------------ pieces */

const fmtUsd = (v: number) =>
  v >= 1000 ? `$${Math.round(v).toLocaleString("en-US")}` : v >= 1 ? `$${v.toFixed(2)}` : v > 0 ? `$${v.toFixed(4)}` : "$0";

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

function Medal({ kind, className }: { kind: "gold" | "silver" | "bronze"; className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- static art on a black ground, blended into the page
    <img
      src={`/season/medal-${kind}.jpg`}
      alt={`${kind} Founders medal`}
      draggable={false}
      className={clsx("season-medal pointer-events-none select-none", className)}
    />
  );
}

function Hero({
  name,
  endsAt,
  left,
  poolSpoils,
  usd,
  preseason,
  days,
}: {
  name: string;
  endsAt: number | null;
  left: number | null;
  poolSpoils: number;
  usd: number | null;
  preseason: boolean;
  /** Season length in days (rules.seasonDays). */
  days: number;
}) {
  const [first, ...rest] = name.split("—").map((x) => x.trim());
  const title2 = rest.join(" — ") || "Founders";
  const cd = left !== null ? countdownParts(left) : null;
  return (
    <section className="relative isolate flex min-h-[calc(100dvh-64px)] flex-col overflow-hidden border-b-[3px] border-black">
      <video className="absolute inset-0 -z-20 h-full w-full scale-110 object-cover blur-[6px] motion-reduce:hidden" autoPlay muted loop playsInline poster="/landing/hero-poster.jpg" aria-hidden>
        <source src="/landing/hero-loop.webm" type="video/webm" />
        <source src="/landing/hero-loop.mp4" type="video/mp4" />
      </video>
      <div className="absolute inset-0 -z-20 hidden bg-cover bg-center motion-reduce:block" style={{ backgroundImage: "url(/landing/hero-poster.jpg)" }} aria-hidden />
      <div className="absolute inset-0 -z-10 bg-[radial-gradient(ellipse_60%_55%_at_72%_45%,rgba(204,255,0,0.16)_0%,transparent_60%),linear-gradient(180deg,rgba(11,15,20,0.55)_0%,rgba(11,15,20,0.82)_60%,#0b0f14_100%)]" aria-hidden />
      <div className="season-grain absolute inset-0 -z-10 opacity-[0.07]" aria-hidden />

      <div className="mx-auto flex w-full max-w-6xl items-center justify-between px-4 pt-6 md:px-8">
        <Kicker>{`Guild season · ${days} days`}</Kicker>
        <Kicker className="text-right">{endsAt ? `Ends ${new Date(endsAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}` : "Live now"}</Kicker>
      </div>

      <div className="mx-auto grid w-full max-w-6xl flex-1 items-center gap-6 px-4 py-10 md:grid-cols-[1.15fr_0.85fr] md:px-8">
        <div className="relative z-10">
          <p className="toon-chip inline-flex items-center gap-2 px-3 py-1 font-body text-xs font-extrabold uppercase tracking-wider text-zooa-lime">
            <span className="season-live-dot h-2 w-2 rounded-full bg-zooa-lime" /> {preseason ? "Preseason is live" : "Season is live"}
          </p>
          <h1 className="mt-5 font-display leading-[0.9] tracking-wide">
            <span className="toon-text block text-[clamp(3.2rem,9vw,7.5rem)] text-white">{first}</span>
            <span className="toon-text season-tilt mt-2 block text-[clamp(4rem,13vw,11rem)] text-zooa-lime drop-shadow-[0_8px_0_#000] md:mt-4">{title2}</span>
          </h1>
          <p className="font-body mt-6 max-w-md text-base leading-relaxed text-white/80 md:text-lg">
            {days} days. Guilds only. The top 3 split a prize pool that grows with every SPOILS spent in the game — and every eligible verified member of those guilds walks away with a Founders NFT.
          </p>
          {preseason && <PreseasonNote size="lg" className="mt-5 max-w-md" />}
        </div>
        <div className="relative mx-auto aspect-square w-[min(78vw,460px)]">
          <div className="absolute inset-[12%] rounded-full bg-zooa-lime/25 blur-3xl" aria-hidden />
          <Medal kind="silver" className="season-float-b absolute left-0 top-[46%] w-[40%] opacity-90" />
          <Medal kind="bronze" className="season-float-c absolute right-[6%] top-[56%] w-[32%] opacity-90" />
          <Medal kind="gold" className="season-float-a absolute left-[14%] top-[2%] w-[72%]" />
        </div>
      </div>

      <div className="border-t-[3px] border-black bg-black/45 backdrop-blur-sm">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-4 md:flex-row md:items-center md:justify-between md:px-8">
          <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
            {cd && left! > 0 ? (
              <div aria-live="off">
                <Kicker>Ends in</Kicker>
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
            <div>
              <Kicker>Prize pool</Kicker>
              <p className="mt-1 font-display text-3xl tabular-nums text-zooa-lime">
                {spoilsText(poolSpoils)} <span className="text-base text-white/70">SPOILS</span>
                {usd !== null && <span className="ml-2 font-body text-base text-white/60">≈ {fmtUsd(usd)}</span>}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link href={panelHref({ panel: "guild", tab: "season" })} className="toon-btn min-h-12 font-display text-lg">
              <span className="optical-center">Get the pass</span>
            </Link>
            <Link href={panelHref({ panel: "guild", tab: "guild" })} className="toon-btn-ghost min-h-12 font-display text-lg">
              <span className="optical-center">Find a guild</span>
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

function Ticker({ days }: { days: number }) {
  const items = ["Season 1 — Founders", "Prize pool is live", "Top 3 guilds split the pool", "50 / 30 / 20", "Gold · Silver · Bronze NFT", "Guilds only", `${days} days`];
  const row = items.map((t, i) => (
    <span key={i} className="mx-6 inline-flex items-center gap-6">
      {t}
      <span className="text-black/50">✦</span>
    </span>
  ));
  return (
    <div className="season-ticker-wrap -rotate-1 border-y-[3px] border-black bg-zooa-lime py-3 font-display text-xl uppercase tracking-wide text-black md:text-2xl" aria-hidden>
      <div className="season-ticker flex w-max whitespace-nowrap">
        <div>{row}</div>
        <div>{row}</div>
      </div>
    </div>
  );
}

function PoolBlock({ poolSpoils, usd, wallet }: { poolSpoils: number; usd: number | null; wallet: string | null }) {
  return (
    <section className="mx-auto w-full max-w-6xl px-4 py-20 md:px-8 md:py-28">
      <div className="toon-panel relative overflow-hidden bg-[#141a24] p-6 md:p-12">
        <div className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-zooa-lime/15 blur-3xl" aria-hidden />
        <Kicker>
          <span className="season-live-dot mr-2 inline-block h-2 w-2 rounded-full bg-red-500 align-middle" />
          Prize pool · live
        </Kicker>
        <p className="toon-text mt-4 break-all font-display text-[clamp(3rem,11vw,8rem)] leading-none tabular-nums text-zooa-lime">{spoilsText(poolSpoils)}</p>
        <p className="mt-2 font-display text-2xl text-white md:text-3xl">
          SPOILS {usd !== null && <span className="text-white/60">≈ {fmtUsd(usd)}</span>}
        </p>
        <SeedNote />
        <div className="mt-8 grid gap-4 md:grid-cols-3">
          {[
            ["Half of every spend", "Guilds, season passes, the store, market fees: 50% of every SPOILS spent in the game lands here."],
            ["Grows all season", "The more the server plays and spends, the bigger the pool the top 3 split on the last day."],
            ["On chain, in the open", "The pool is a public Solana wallet. Check it any time — nobody has to trust a number on a page."],
          ].map(([h, t]) => (
            <div key={h} className="rounded-2xl border-[3px] border-black bg-black/30 p-4">
              <p className="font-display text-xl text-white">{h}</p>
              <p className="font-body mt-1 text-sm leading-relaxed text-white/70">{t}</p>
            </div>
          ))}
        </div>
        {wallet && (
          <a
            href={`https://solscan.io/account/${wallet}`}
            target="_blank"
            rel="noreferrer"
            className="toon-chip mt-6 inline-flex max-w-full items-center gap-2 px-4 py-2 font-body text-sm font-bold text-white/85 hover:text-zooa-lime"
          >
            <span className="truncate">Pool wallet {wallet.slice(0, 6)}…{wallet.slice(-4)}</span> <span aria-hidden>↗</span>
          </a>
        )}
      </div>
    </section>
  );
}

/** "The dev seeded the first 1,000,000 SPOILS", linking to the transaction. */
export function SeedNote({ className }: { className?: string }) {
  return (
    <a
      href={seedTxUrl()}
      target="_blank"
      rel="noreferrer"
      className={clsx("mt-4 inline-flex max-w-full items-center gap-2 rounded-full border-[3px] border-black bg-zooa-lime px-4 py-1.5 font-display text-base text-black shadow-[0_3px_0_#000] transition-transform hover:-translate-y-0.5 md:text-lg", className)}
    >
      <span aria-hidden>🚀</span>
      <span className="truncate">The dev seeded the first {SEASON_SEED.spoils.toLocaleString("en-US")} SPOILS</span>
      <span className="shrink-0 font-body text-xs font-bold text-black/60">tx ↗</span>
    </a>
  );
}

function Podium({ usd, poolSpoils }: { usd: number | null; poolSpoils: number }) {
  const places = [
    { place: 2, kind: "silver" as const, pct: 30, label: "Silver", lift: "md:mt-16", color: "text-zinc-200" },
    { place: 1, kind: "gold" as const, pct: 50, label: "Gold", lift: "", color: "text-amber-300" },
    { place: 3, kind: "bronze" as const, pct: 20, label: "Bronze", lift: "md:mt-24", color: "text-orange-300" },
  ];
  return (
    <section className="relative mx-auto w-full max-w-6xl px-4 pb-20 md:px-8 md:pb-28">
      <SectionTitle kicker="Prizes">
        Top 3 take <span className="text-zooa-lime">everything</span>
      </SectionTitle>
      <div className="grid gap-5 md:grid-cols-3 md:items-start">
        {places.map((p) => (
          <div key={p.place} className={clsx("toon-panel group relative bg-[#141a24] p-5 text-center transition-transform duration-200 hover:-translate-y-1", p.lift, p.place === 1 && "order-first md:order-none ring-4 ring-zooa-lime/40")}>
            <span className="toon-chip absolute left-4 top-4 px-3 py-1 font-display text-lg">#{p.place}</span>
            <Medal kind={p.kind} className="mx-auto w-[70%] transition-transform duration-300 group-hover:-rotate-6 group-hover:scale-105" />
            <p className={clsx("toon-text font-display text-7xl leading-none", p.color)}>{p.pct}%</p>
            <p className="font-body mt-1 text-sm text-white/70">
              of the pool{usd !== null && poolSpoils > 0 ? ` · ≈ ${fmtUsd((usd * p.pct) / 100)} now` : ""}
            </p>
            <p className="font-display mt-4 text-xl">{p.label} Founders NFT</p>
            <p className="font-body text-sm text-white/70">for every eligible verified member</p>
          </div>
        ))}
      </div>
      <div className="toon-panel mt-5 flex flex-col items-center justify-between gap-2 bg-[#141a24] px-6 py-4 text-center md:flex-row md:text-left">
        <p className="font-display text-2xl">
          Places <span className="text-zooa-lime">4 – 10</span>
        </p>
        <p className="font-body text-white/75">Season cosmetics for the whole guild. Finish in the top 10 and it shows forever.</p>
      </div>
    </section>
  );
}

function HowItWorks({ passUsd, rules }: { passUsd: number; rules: SeasonPublicDto["rules"] }) {
  const steps = [
    { n: "01", h: "Join or found a guild", t: "Only guilds compete. Found one for $10 in SPOILS or join a crew that is already climbing." },
    { n: "02", h: "Get the season pass", t: `$${passUsd} in SPOILS makes you verified ✓ — eligible for the pool and the NFT. Guildmasters see who is verified when they recruit.` },
    { n: "03", h: "Raid and score", t: "Every raid of every member feeds the guild. Extract, kill bosses, hunt rival guilds." },
    { n: "04", h: "Take the pool", t: `After ${rules.seasonDays} days the top 3 split the pool 50/30/20. Inside a guild it goes by personal contribution.` },
  ];
  const points = [
    [`${rules.extract}–${rules.extract + rules.lootMax}`, `Extract (${rules.raidMinMinutes}+ min)`, `+1 per ${rules.lootCrPerPoint} CR of loot found in that raid`],
    [String(rules.boss), "Boss kill", "counts when you extract"],
    [
      String(rules.pvp),
      "Raider of another guild",
      `counts when you extract · PvP anti-farm rules apply · their guild ${rules.pvpGuildMinHours} h+ old · each raider once a day · up to ${rules.pvpKillerDaily} a day`,
    ],
    [`+${rules.verifiedDaily}`, "Per verified member", `who plays a raid of ${rules.raidMinMinutes}+ min that day`],
  ];
  return (
    <section className="border-y-[3px] border-black bg-[#10151d] py-20 md:py-28">
      <div className="mx-auto w-full max-w-6xl px-4 md:px-8">
        <SectionTitle kicker="How it works">
          Four steps to the <span className="text-zooa-lime">pool</span>
        </SectionTitle>
        <ol className="grid gap-5 md:grid-cols-4">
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
          <div className="mt-4 grid gap-3 sm:grid-cols-2 md:grid-cols-4">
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
            nobody runs away in two days, no guild is stuck at a cap, and the race stays open all {rules.seasonDays} days.
          </p>
        </div>
      </div>
    </section>
  );
}

function Board({ data }: { data: SeasonPublicDto }) {
  const mineInTop = data.mine !== null && data.leaderboard.some((r) => r.tag === data.mine!.tag);
  return (
    <section aria-labelledby="board" className="mx-auto w-full max-w-6xl px-4 py-20 md:px-8 md:py-28">
      <SectionTitle kicker="Leaderboard · updates live">
        <span id="board">
          Who&apos;s <span className="text-zooa-lime">winning</span>
        </span>
      </SectionTitle>
      <div className="toon-panel overflow-hidden bg-[#141a24]">
        <div className="font-body grid grid-cols-[3rem_1fr_auto] gap-3 border-b-[3px] border-black bg-black/40 px-4 py-3 text-xs font-extrabold uppercase tracking-wider text-white/65 sm:grid-cols-[3.5rem_1fr_8rem_7rem]">
          <span>#</span>
          <span>Guild</span>
          <span className="hidden sm:block">Members · ✓</span>
          <span className="text-right">Points</span>
        </div>
        {data.leaderboard.length === 0 ? (
          <div className="px-6 py-14 text-center">
            <p className="font-display text-3xl">The board is empty.</p>
            <p className="font-body mt-2 text-white/70">The first extract of a guild puts it on top. That could be yours.</p>
            <Link href={panelHref({ panel: "guild", tab: "guild" })} className="toon-btn mt-6 min-h-12 font-display text-lg">
              <span className="optical-center">Start a guild</span>
            </Link>
          </div>
        ) : (
          <ol>
            {data.leaderboard.map((r) => (
              <BoardRow key={r.tag} r={r} mine={data.mine?.tag === r.tag} />
            ))}
          </ol>
        )}
        {data.mine && !mineInTop && (
          <div className="border-t-[3px] border-black">
            <BoardRow r={data.mine} mine />
          </div>
        )}
      </div>
      <p className="font-body mt-3 text-xs text-white/55">✓ = verified members (season pass holders): only they receive prizes.</p>
    </section>
  );
}

function BoardRow({ r, mine }: { r: SeasonGuildRowDto; mine: boolean }) {
  const medal = r.rank === 1 ? "gold" : r.rank === 2 ? "silver" : r.rank === 3 ? "bronze" : null;
  return (
    <li
      className={clsx(
        "grid grid-cols-[3rem_1fr_auto] items-center gap-3 border-b-2 border-black/60 px-4 py-3 last:border-b-0 sm:grid-cols-[3.5rem_1fr_8rem_7rem]",
        medal && "bg-white/[0.03]",
        mine && "bg-zooa-lime/10 outline outline-2 -outline-offset-2 outline-zooa-lime/60",
      )}
    >
      <span className="flex items-center">
        {medal ? <Medal kind={medal} className="h-10 w-10" /> : <span className="font-display text-2xl tabular-nums text-white/60">{r.rank ?? "—"}</span>}
      </span>
      <span className="flex min-w-0 items-center gap-3">
        <Link href={`/g/${r.tag}`} className="shrink-0 rounded-lg border-2 border-black bg-zooa-lime px-2 py-0.5 font-display text-base tracking-wider text-black shadow-[0_2px_0_#000]">
          {r.tag}
        </Link>
        <span className="flex min-w-0 flex-col">
          <span className="truncate font-display text-xl">{r.name}</span>
          {/* Wraps instead of truncating: at phone width the step that broke the tie is the part that matters. */}
          {r.tie && <span className="font-body text-[11px] leading-tight text-white/55">{SEASON_TIE_LABEL[r.tie]}</span>}
        </span>
        {mine && <span className="toon-chip shrink-0 px-2 py-0.5 font-body text-[11px] font-extrabold text-zooa-lime">YOU</span>}
      </span>
      <span className="font-body hidden text-sm text-white/65 sm:block">
        {r.members} · <span className="text-zooa-lime">✓ {r.verified}</span>
      </span>
      <span className={clsx("text-right font-display text-2xl tabular-nums", medal ? "text-zooa-lime" : "text-white")}>{r.points.toLocaleString("en-US")}</span>
    </li>
  );
}

function FinalCta({ passUsd }: { passUsd: number }) {
  return (
    <section className="relative overflow-hidden border-t-[3px] border-black bg-zooa-lime py-20 text-black md:py-28">
      <div className="season-float-a pointer-events-none absolute -right-10 top-8 hidden h-72 w-72 items-center justify-center rounded-full border-[4px] border-black bg-[#0b0f14] shadow-[0_8px_0_#000] md:right-16 md:flex lg:h-80 lg:w-80" aria-hidden>
        <Medal kind="gold" className="w-[88%]" />
      </div>
      <div className="relative mx-auto w-full max-w-6xl px-4 md:px-8">
        <p className="font-body text-xs font-extrabold uppercase tracking-wider text-black/65 md:text-sm">Founders are made once</p>
        <h2 className="mt-4 max-w-3xl font-display text-5xl leading-[0.95] md:text-7xl">
          Season 1 NFTs are never minted again.
        </h2>
        <p className="font-body mt-5 max-w-xl text-lg text-black/75">Grab the ${passUsd} pass, get your guild in the top 3, and own the proof forever.</p>
        <div className="mt-8 flex flex-wrap gap-3">
          <Link href={panelHref({ panel: "guild", tab: "season" })} className="toon-btn-ghost min-h-14 font-display text-xl">
            <span className="optical-center">Get the season pass</span>
          </Link>
          <Link href="/play" className="inline-flex min-h-14 items-center justify-center rounded-2xl border-[3px] border-black bg-[#141a24] px-6 font-display text-xl text-white shadow-[0_5px_0_#000] transition-transform active:translate-y-[3px] active:shadow-[0_2px_0_#000]">
            <span className="optical-center">Play now</span>
          </Link>
        </div>
        <p className="font-body mt-10 max-w-3xl text-xs leading-relaxed text-black/60">
          Prizes go only to verified members of the winning guilds who pass the prize check (time in the guild, activity in the season, no sanctions, one prize per person); a guild&apos;s share is split by each member&apos;s personal contribution, and points you earned stay yours if you leave. The top is checked by hand before the payout (raids and replays) — farming or exploits void a guild&apos;s points. Pass and pool are in SPOILS on Solana.
        </p>
      </div>
    </section>
  );
}
