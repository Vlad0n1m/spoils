"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { DailyStandingsDto } from "@/lib/season/types";
import { GuildTag } from "@/components/menu/guild-look";

/**
 * «Daily standings» of /season (GS §6.6; WP-15): the board as it stood on each day (season_board_daily, written just
 * after midnight UTC by cron season-week-close — its time lives in deploy/cron/schedule.json, so the page names no
 * clock time) — the season place and score, the week's counted points and the place on that
 * week's board; the tag in the guild's colour and frame (GuildTag, B-7). A day is picked from the list the API returns (GET /api/season/board/daily?day=YYYY-MM-DD; the latest
 * by default). No <form>: the picker is a plain select.
 */
const n = (v: number) => Math.round(v).toLocaleString("en-US");

export function DailyStandings() {
  const [day, setDay] = useState<string | null>(null);
  const [data, setData] = useState<DailyStandingsDto | null>(null);
  const [error, setError] = useState(false);
  const seq = useRef(0);

  // Only the latest pick lands: a slow answer for a day picked before never overwrites the day picked after it.
  const load = useCallback(async (d: string | null) => {
    const my = ++seq.current;
    try {
      const res = await fetch(`/api/season/board/daily${d ? `?day=${encodeURIComponent(d)}` : ""}`, { credentials: "omit" });
      const body = (await res.json().catch(() => null)) as DailyStandingsDto | null;
      if (my !== seq.current) return;
      if (!res.ok || !body || !Array.isArray(body.rows)) throw new Error("bad");
      setData(body);
      setError(false);
    } catch {
      if (my === seq.current) setError(true);
    }
  }, []);
  useEffect(() => void load(day), [load, day]);

  return (
    <div className="toon-panel bg-[#141a24] p-5 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-display text-2xl text-white md:text-3xl">Daily standings</h3>
        {data && data.days.length > 0 && (
          <label className="font-body flex items-center gap-2 text-sm text-white/75">
            Day
            <select
              value={data.day ?? ""}
              onChange={(e) => setDay(e.target.value || null)}
              className="min-h-10 rounded-xl border-[3px] border-black bg-[#1d2333] px-2 text-white"
            >
              {data.days.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      {error && !data ? (
        <p className="font-body mt-3 text-sm text-white/70">Couldn&apos;t load the snapshots.</p>
      ) : !data ? (
        <p className="font-body mt-3 text-sm text-white/60">Loading…</p>
      ) : data.rows.length === 0 ? (
        <p className="font-body mt-3 text-sm text-white/65">A snapshot of the board is taken just after midnight UTC every day — the first one when the season's first day is over.</p>
      ) : (
        <ol className="font-body mt-3 flex flex-col gap-1 text-sm">
          <li className="grid grid-cols-[2.5rem_1fr_auto_auto] gap-3 px-2 text-xs font-bold uppercase tracking-wider text-white/55">
            <span>#</span>
            <span>Guild</span>
            <span className="text-right">Season</span>
            <span className="text-right">Week</span>
          </li>
          {data.rows.map((r) => (
            <li key={r.guildId} className="grid grid-cols-[2.5rem_1fr_auto_auto] items-center gap-3 rounded-lg bg-black/25 px-2 py-1">
              <span className="tabular-nums text-white/70">{r.pos}</span>
              <span className="flex min-w-0 items-center gap-1.5">
                {r.tag && (
                  <Link href={`/g/${r.tag}`} className="shrink-0 rounded-lg focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70">
                    <GuildTag tag={r.tag} look={r.look} className="text-xs" />
                  </Link>
                )}
                <span className="truncate text-white">{r.name}</span>
              </span>
              <span className="text-right tabular-nums text-white">{n(r.score)}</span>
              <span className="text-right tabular-nums text-white/70">
                {n(r.weekCounted)}
                {r.weekPos !== null && <span className="ml-1 text-xs text-white/45">#{r.weekPos}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
