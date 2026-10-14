"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { api } from "@/components/lobby/use-lobby";
import { PayBox } from "@/components/spoils-pay/pay-box";
import { useLobby } from "@/lib/lobby/lobby-context";
import type { SeasonMeDto, SeasonPassBuyDto, SeasonPublicDto } from "@/lib/season/types";
import type { IntentDto } from "@/lib/spoils-pay/ledger";
import { Paged } from "@/components/paged";
import { VerifiedBadge } from "../verified-badge";
import { timeLeftText } from "@/lib/season/format";
import { PreseasonNote } from "@/components/season/preseason-note";

/**
 * Guild · Season (lib/season, docs/GUILDS.md «Сезон»): the season (name, time left, live prize pool),
 * the season pass ($5 in SPOILS → «verified», eligible for season prizes; Buy pays through PayBox) and
 * the caller's guild standing (rank, points, this week against the week's knee — GS P-13: full value up
 * to it, a share past it, no hard cap — and every member's contribution). Links to the public /season page. While the preseason runs (GS §1) the banner sits
 * on top and next to the pass purchase. No <form>.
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
const usd = (cents: number) => `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;

export function SeasonTab({ inGuild, onGuild }: { inGuild: boolean; onGuild: () => void }) {
  const { visible } = useLobby();
  const [me, setMe] = useState<SeasonMeDto | null>(null);
  const [pub, setPub] = useState<SeasonPublicDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [buying, setBuying] = useState<IntentDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, p] = await Promise.all([api<SeasonMeDto>("/api/season/me"), api<SeasonPublicDto>("/api/season")]);
      setMe(m);
      setPub(p);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the season.");
    }
  }, []);
  useEffect(() => {
    if (!visible) return;
    void load();
    const t = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(t);
  }, [visible, load, inGuild]);

  const buy = async () => {
    setBusy(true);
    setNote(null);
    try {
      setBuying((await api<SeasonPassBuyDto>("/api/season/pass", { body: {} })).intent);
    } catch (e) {
      setNote({ ok: false, text: e instanceof Error ? e.message : "Try again in a moment." });
    } finally {
      setBusy(false);
    }
  };

  if (!me || !pub) {
    return <p className="font-body text-sm text-white/70">{error ?? "Loading the season…"}</p>;
  }
  const s = me.season;
  const g = me.guild;
  const weekTotal = g ? g.week.points + g.week.bonus : 0;
  const weekUsed = g ? Math.min(100, Math.round((weekTotal / Math.max(1, g.week.knee)) * 100)) : 0;

  return (
    <Paged gap={8} minCol={340} maxCols={2} label="Season pages">
      <section aria-labelledby="s-head" className="flex flex-col gap-2 rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-3">
        <h3 id="s-head" className="text-xl tracking-wide text-zooa-lime">
          {s.name}
        </h3>
        <p className="font-body text-sm text-white/80">
          Prize pool <b className="tabular-nums text-amber-300">{n(Number(pub.pool.total))} SPOILS</b>
          {s.endsAt !== null && <> · {s.open ? timeLeftText(s.endsAt - me.serverTime) : "season ended"}</>}
        </p>
        <p className="font-body text-xs text-white/65">Guilds race for the top. Prizes: champion NFTs and SPOILS from the pool, for verified members only.</p>
        {s.preseason && <PreseasonNote />}
        <Link href="/season" className="font-body text-sm text-sky-300 underline">
          Season page and leaderboard ↗
        </Link>
        {/* WP-16: an ended season's published results (GS §7.5); the page shows the latest one with results out. */}
        {s.endsAt !== null && me.serverTime >= s.endsAt && !s.preseason && (
          <Link href="/season/results" className="font-body text-sm text-sky-300 underline">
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
            <ul className={BULLETS}>
              <li>Eligible for the season prizes (NFT + SPOILS) when your guild places.</li>
              <li>The verified check next to your name — guild leaders see it when recruiting.</li>
              <li>
                +{pub.rules.verifiedDaily} points for your guild each day you play a raid of {pub.rules.raidMinMinutes}+ min (pass held when the raid starts,{" "}
                {pub.rules.verifiedTenureHours} h in the guild).
              </li>
            </ul>
            <p className="font-body text-xs text-white/60">Everyone can play and earn points for a guild; only verified members can receive prizes.</p>
            {s.preseason && <PreseasonNote />}
            {buying ? (
              <PayBox
                intent={buying}
                label="Season pass"
                onDone={() => {
                  setBuying(null);
                  setNote({ ok: true, text: "Season pass bought — you are verified!" });
                  void load();
                }}
                onCancel={() => setBuying(null)}
              />
            ) : s.open ? (
              <button type="button" onClick={() => void buy()} disabled={busy} className={clsx(BTN, "self-start bg-zooa-lime text-black")}>
                {busy ? "Getting the price…" : `Buy · ${usd(me.pass.usdCents)} in SPOILS`}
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
            [{g.tag}] season points
          </h3>
          <p className="font-body text-sm text-white/80">
            <b className="tabular-nums text-zooa-lime">{n(g.points)}</b> points{g.rank !== null ? ` · rank #${g.rank}` : ""} · you: {n(me.myPoints)}
          </p>
          {g.tieLabel && <p className="font-body text-xs text-white/60">{g.tieLabel}</p>}
          <div className="font-body text-xs text-white/70">
            This week: {n(weekTotal)} points{g.week.bonus > 0 ? ` (${n(g.week.bonus)} verified bonus)` : ""}
            {weekTotal > g.week.knee
              ? ` · ${n(g.week.counted)} count: past ${n(g.week.knee)} a week, points count at ${pub.rules.weekKneePct}%`
              : ` · full value up to ${n(g.week.knee)}`}
            <div className="mt-1 h-2 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-valuenow={weekUsed} aria-valuemin={0} aria-valuemax={100} aria-label="Full-value points used this week">
              <div className="h-full bg-zooa-lime" style={{ width: `${weekUsed}%` }} />
            </div>
          </div>
          <ul className="flex flex-col gap-1">
            {g.members.map((m) => (
              <li key={m.nickname} className={clsx("font-body flex items-center gap-2 rounded-lg px-2 py-1 text-sm", m.you ? "bg-zooa-lime/10" : "bg-white/[0.04]")}>
                <span className={clsx("min-w-0 flex-1 truncate", m.member ? "text-white" : "text-white/50")}>
                  {m.nickname}
                  {!m.member && " (left)"}
                </span>
                {m.verified && <VerifiedBadge />}
                <span className="tabular-nums text-white/85">{n(m.points)}</span>
              </li>
            ))}
          </ul>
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
            Extract ({pub.rules.raidMinMinutes}+ min on the map): {pub.rules.extract} + 1 per {n(pub.rules.lootCrPerPoint)} CR of loot found in that raid (up to{" "}
            {pub.rules.lootMax}). Gear brought in — yours or a guildmate&apos;s — adds nothing.
          </li>
          <li>Boss kill: {pub.rules.boss}, if you extract.</li>
          <li>
            Killing a raider of another guild: {pub.rules.pvp}, if you extract (same anti-farm rules as PvP XP; their guild {pub.rules.pvpGuildMinHours} h+ old; each
            raider counts once a day; up to {pub.rules.pvpKillerDaily} kills a day).
          </li>
          <li>
            Each verified member who plays a raid of {pub.rules.raidMinMinutes}+ min that day: +{pub.rules.verifiedDaily} (pass held at the raid&apos;s start,{" "}
            {pub.rules.verifiedTenureHours} h in the guild).
          </li>
          <li>Points go to the guild you were in when the raid started; join or leave mid-raid and that raid scores for nobody.</li>
          <li>
            A guild&apos;s first {n(pub.rules.weekKnee)} points of a week count in full, the rest at {pub.rules.weekKneePct}% (the week resets Monday, midnight UTC). No hard cap.
          </li>
        </ul>
      </section>
    </Paged>
  );
}
