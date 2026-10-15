"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { lootPointsLabel, prizePoolLabel, seasonScoreColumnLabel, weekCountedLabel } from "@extract/shared";
import { api } from "@/components/lobby/use-lobby";
import type { BoardMeDto, SeasonPublicDto } from "@/lib/season/types";
import { Paged } from "@/components/paged";
import { VerifiedBadge } from "../verified-badge";
import { timeLeftText } from "@/lib/season/format";
import { PreseasonNote } from "@/components/season/preseason-note";
import { trendLabel } from "@/components/season/board-text";
import { SeasonPassDialog } from "../season-pass-dialog";
import { useVisiblePoll } from "@/components/season/use-visible-poll";

/**
 * Guild · Season (lib/season, GS §6.1–§6.3; WP-15 on the v1 board): the season (name, time left, the live prize
 * pool and its split), the season pass (verified: eligible for the season prizes; Get the pass opens the pass window,
 * season-pass-dialog.tsx, which always says that the prize share counts points from the day of the pass — Z-1) and
 * the caller's guild on the v1 board (GET /api/season/board/me: the unique place, the season score of the best weeks,
 * this week's counted and raw points with the knee, the prize place and the share if the season ended now). The
 * points journal, the checklist and every member's contribution are Guild · Contribution. While the preseason runs
 * (GS §1) its plate sits on top and in the pass window. Reads once when shown (a hidden webview too), then every 30 s
 * while the browser tab is visible (useVisiblePoll). No <form>.
 */

const BTN =
  "font-body inline-flex min-h-11 shrink-0 items-center justify-center rounded-xl border-[3px] border-black px-3 text-sm font-bold shadow-[0_3px_0_#000] transition-[transform,box-shadow] active:translate-y-[2px] active:shadow-[0_1px_0_#000] disabled:cursor-not-allowed disabled:opacity-60";

/**
 * Bullet lists: globals.css trims every text box to cap height and baseline (text-box-trim), so a wrapped
 * bullet's box ends at its last baseline — items need about a line's leading between them, or the next
 * bullet runs into the descenders of the last one (seen at 844×390, WP-1 visual check).
 */
const BULLETS = "font-body list-disc space-y-2.5 pl-5 text-sm text-white/80";

const n = (v: number) => v.toLocaleString("en-US");
const REFRESH_MS = 30_000;
const usd = (cents: number) => `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;

export function SeasonTab({ inGuild, onGuild, onContribution }: { inGuild: boolean; onGuild: () => void; onContribution?: () => void }) {
  const [me, setMe] = useState<BoardMeDto | null>(null);
  const [pub, setPub] = useState<SeasonPublicDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [passOpen, setPassOpen] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, p] = await Promise.all([api<BoardMeDto>("/api/season/board/me?journal=0"), api<SeasonPublicDto>("/api/season")]);
      setMe(m);
      setPub(p);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the season.");
    }
    // A guild joined or left reads the tab again at once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inGuild]);
  useVisiblePoll(load, REFRESH_MS);

  if (!me || !pub) {
    return <p className="font-body text-sm text-white/70">{error ?? "Loading the season…"}</p>;
  }
  const s = pub.season;
  const g = me.guild;
  const row = g?.row ?? null;
  const trend = trendLabel(row?.trend);

  return (
    <>
      <Paged gap={8} minCol={340} maxCols={2} label="Season pages">
        <section aria-labelledby="s-head" className="flex flex-col gap-2 rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-3">
          <h3 id="s-head" className="text-xl tracking-wide text-zooa-lime">
            {s.name}
          </h3>
          <p className="font-body text-sm text-white/80">
            Prize pool <b className="tabular-nums text-amber-300">{n(Number(pub.pool.total))} SPOILS</b>
            {s.endsAt !== null && <> · {s.open ? timeLeftText(s.endsAt - pub.serverTime) : "season ended"}</>}
          </p>
          <p className="font-body text-xs text-white/65">{prizePoolLabel()} · gold, silver and bronze NFT for every eligible verified member of the winning guilds.</p>
          {s.preseason && <PreseasonNote />}
          {/* In the lobby (and the iDos frame) the season pages open beside the game, never over it. */}
          <Link href="/season" target="_blank" rel="noreferrer" className="font-body text-sm text-sky-300 underline">
            Season page and leaderboard ↗
          </Link>
          {/* WP-16: an ended season's published results (GS §7.5); the page shows the latest one with results out. */}
          {s.endsAt !== null && pub.serverTime >= s.endsAt && !s.preseason && (
            <Link href="/season/results" target="_blank" rel="noreferrer" className="font-body text-sm text-sky-300 underline">
              Season results ↗
            </Link>
          )}
        </section>

        <section aria-labelledby="s-pass" className="flex flex-col gap-2 rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-3">
          <h3 id="s-pass" className="flex items-center gap-2 text-lg tracking-wide text-white">
            Season pass {me.pass.has && <VerifiedBadge />}
          </h3>
          {me.pass.has ? (
            <p className="font-body text-sm text-zooa-lime">You are verified for this season: eligible for season prizes with your guild.</p>
          ) : (
            <>
              <p className="font-body text-sm text-white/80">Every eligible verified member of a winning guild gets the season prizes: the NFT of the place and a share of the prize.</p>
              <p className="font-body text-xs text-white/60">Everyone can play and earn points for a guild; only verified members can receive prizes.</p>
              {s.open ? (
                <button type="button" onClick={() => setPassOpen(true)} className={clsx(BTN, "self-start bg-zooa-lime text-black")}>
                  Get the pass · {usd(me.pass.usdCents)} in SPOILS
                </button>
              ) : (
                <p className="font-body text-sm text-white/70">The season is over.</p>
              )}
            </>
          )}
          {note && <p className={clsx("font-body text-sm", note.ok ? "text-zooa-lime" : "text-rose-300")}>{note.text}</p>}
        </section>

        {g ? (
          <section aria-labelledby="s-guild" className="flex flex-col gap-2 rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-3">
            <h3 id="s-guild" className="text-lg tracking-wide text-white">
              [{g.tag}] on the board
            </h3>
            {row ? (
              <>
                <p className="font-body text-sm text-white/80">
                  Place <b className="tabular-nums text-zooa-lime">#{row.pos}</b>
                  {trend && <span className={clsx("ml-1 text-xs font-bold", (row.trend ?? 0) > 0 ? "text-zooa-lime" : "text-rose-300")}>{trend}</span>}
                  {row.prizeStatus && <> · {row.prizeStatus}</>}
                </p>
                <p className="font-body text-sm text-white/80">
                  {seasonScoreColumnLabel()}: <b className="tabular-nums text-white">{n(row.counted)}</b>
                </p>
                {row.s > 0 && <p className="font-body text-xs text-white/70">This week: {weekCountedLabel(row.w, row.s)}</p>}
                {row.tieLabel && <p className="font-body text-xs text-white/60">{row.tieLabel}</p>}
              </>
            ) : (
              <p className="font-body text-sm text-white/75">No counted points yet: the first extract puts your guild on the board.</p>
            )}
            {!s.preseason && <p className="font-body text-sm font-bold text-amber-300">{g.shareLabel}</p>}
            {onContribution && (
              <button type="button" onClick={onContribution} className={clsx(BTN, "self-start bg-[#1d2333] text-white")}>
                Your contribution and prize checklist
              </button>
            )}
          </section>
        ) : (
          <section className="flex flex-col gap-2 rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-3">
            <p className="font-body text-sm text-white/80">Season points are earned for a guild. Join or found one to take part.</p>
            <button type="button" onClick={onGuild} className={clsx(BTN, "self-start bg-zooa-lime text-black")}>
              Find a guild
            </button>
          </section>
        )}

        <section aria-labelledby="s-how" className="flex flex-col gap-2 rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-3">
          <h3 id="s-how" className="text-lg tracking-wide text-white">
            How guilds score
          </h3>
          <ul className={BULLETS}>
            <li>
              Extract ({pub.rules.raidMinMinutes}+ min on the map): {pub.rules.extract} and more for depth. {lootPointsLabel()}. Gear brought in — yours or a guildmate&apos;s — adds nothing.
            </li>
            <li>Boss kill: {pub.rules.boss}, if you extract.</li>
            <li>
              Killing a raider of another guild: {pub.rules.pvp}, if you extract (their guild {pub.rules.pvpGuildMinHours} h+ old; each raider counts once a day; up to{" "}
              {pub.rules.pvpKillerDaily} kills a day).
            </li>
            <li>
              Each verified member who plays a raid of {pub.rules.raidMinMinutes}+ min that day: +{pub.rules.verifiedDaily} (pass held at the raid&apos;s start,{" "}
              {pub.rules.verifiedTenureHours} h in the guild).
            </li>
            <li>Points go to the guild you were in when the raid started; join or leave mid-raid and that raid scores for nobody.</li>
            <li>
              A guild&apos;s first {n(pub.rules.weekKnee)} points of a week count in full, the rest at {pub.rules.weekKneePct}%. The season score is the guild&apos;s best weeks.
            </li>
          </ul>
          <Link href="/season/rules" target="_blank" rel="noreferrer" className="font-body text-sm text-sky-300 underline">
            All the rules ↗
          </Link>
        </section>
      </Paged>
      {passOpen && (
        <SeasonPassDialog
          rules={pub.rules}
          usdCents={me.pass.usdCents}
          preseason={s.preseason}
          seasonName={s.name}
          onClose={() => setPassOpen(false)}
          onBought={() => {
            setPassOpen(false);
            setNote({ ok: true, text: "Season pass bought — you are verified!" });
            void load();
          }}
        />
      )}
    </>
  );
}
