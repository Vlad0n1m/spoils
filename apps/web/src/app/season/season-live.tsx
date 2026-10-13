"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { countdownParts, spoilsText } from "@/lib/season/format";
import type { SeasonGuildRowDto, SeasonPublicDto } from "@/lib/season/types";

/**
 * The live part of /season: header with the countdown (ticks every second; hidden without an end),
 * the prize pool and the guild leaderboard, refreshed from GET /api/season every 20 s (that call also
 * brings the signed-in player's guild row).
 */
export function SeasonLive({ initial }: { initial: SeasonPublicDto }) {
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
  const cd = left !== null ? countdownParts(left) : null;
  const mineInTop = data.mine !== null && data.leaderboard.some((r) => r.tag === data.mine!.tag);

  return (
    <>
      <section className="toon-panel bg-[#161b28]/95 p-6 md:p-8">
        <p className="text-xs uppercase tracking-[0.25em] text-white/60">Guild season</p>
        <h1 className="toon-text mt-2 text-3xl tracking-wide text-zooa-lime md:text-5xl">{s.name}</h1>
        <div className="mt-5 grid gap-3 sm:grid-cols-2">
          <div className="rounded-xl bg-white/[0.05] p-4">
            <p className="font-body text-xs uppercase tracking-wider text-white/60">Prize pool (live)</p>
            <p className="mt-1 text-3xl font-bold tabular-nums text-amber-300 md:text-4xl">{spoilsText(data.pool.total)}</p>
            <p className="font-body text-xs text-white/60">SPOILS · grows with every SPOILS spend in the game</p>
          </div>
          {cd && (
            <div className="rounded-xl bg-white/[0.05] p-4" aria-live="off">
              <p className="font-body text-xs uppercase tracking-wider text-white/60">{left! > 0 ? "Season ends in" : "Season"}</p>
              {left! > 0 ? (
                <p className="mt-1 text-3xl font-bold tabular-nums md:text-4xl">
                  {cd.d}
                  <span className="text-base text-white/60">d</span> {String(cd.h).padStart(2, "0")}
                  <span className="text-base text-white/60">h</span> {String(cd.m).padStart(2, "0")}
                  <span className="text-base text-white/60">m</span> {String(cd.s).padStart(2, "0")}
                  <span className="text-base text-white/60">s</span>
                </p>
              ) : (
                <p className="mt-1 text-3xl font-bold">Ended</p>
              )}
              <p className="font-body text-xs text-white/60">{new Date(s.endsAt!).toUTCString().replace(" GMT", " UTC")}</p>
            </div>
          )}
        </div>
      </section>

      <section aria-labelledby="board" className="toon-panel bg-[#161b28]/95 p-5 md:p-6">
        <h2 id="board" className="toon-text-thin text-2xl tracking-wide text-zooa-lime">
          Guild leaderboard
        </h2>
        {data.leaderboard.length === 0 ? (
          <p className="font-body mt-3 text-white/75">No guild has scored yet. The first extract puts yours on the board.</p>
        ) : (
          <ol className="mt-3 flex flex-col gap-1">
            {data.leaderboard.map((r) => (
              <BoardRow key={r.tag} r={r} mine={data.mine?.tag === r.tag} />
            ))}
          </ol>
        )}
        {data.mine && !mineInTop && (
          <>
            <p className="font-body mt-3 text-xs uppercase tracking-wider text-white/60">Your guild</p>
            <ol className="mt-1">
              <BoardRow r={data.mine} mine />
            </ol>
          </>
        )}
        <p className="font-body mt-3 text-xs text-white/60">
          ✓ = verified members (season pass holders): only they can receive prizes.{" "}
          <Link href="/play?panel=guild&tab=season" className="text-sky-300 underline">
            Your season in the game
          </Link>
        </p>
      </section>
    </>
  );
}

function BoardRow({ r, mine }: { r: SeasonGuildRowDto; mine: boolean }) {
  return (
    <li className={clsx("font-body flex items-center gap-2 rounded-lg px-2 py-2 text-sm sm:gap-3 sm:px-3 md:text-base", mine ? "bg-zooa-lime/15 ring-2 ring-zooa-lime/60" : "bg-white/[0.04]")}>
      <span className="w-6 shrink-0 text-right tabular-nums text-white/70 sm:w-8">{r.rank ?? "—"}</span>
      <Link href={`/g/${r.tag}`} className="shrink-0 rounded-lg border-2 border-black bg-zooa-lime px-1.5 text-sm font-black tracking-wider text-black">
        [{r.tag}]
      </Link>
      <span className="min-w-0 flex-1 truncate">{r.name}</span>
      <span className="hidden shrink-0 text-xs text-white/60 sm:inline">
        {r.members} · ✓ {r.verified}
      </span>
      <span className="w-14 shrink-0 text-right font-bold tabular-nums text-zooa-lime sm:w-20">{r.points.toLocaleString("en-US")}</span>
    </li>
  );
}
