"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { weekCountedLabel } from "@extract/shared";
import { api } from "@/components/lobby/use-lobby";
import { useLobby } from "@/lib/lobby/lobby-context";
import type { BoardMeDto, SeasonMeDto } from "@/lib/season/types";
import { Paged } from "@/components/paged";
import { VerifiedBadge } from "../verified-badge";
import { journalDetail, journalReason, prizeMissingLine, sourceLabel } from "@/components/season/board-text";

/**
 * Guild · Contribution (GS §6.3, §9.5; WP-15): where the player's season points come from and what they are worth.
 * - `You`: the weekly account limit (P-11, weeklyAccountLimitLabel), the share of the guild prize if the season ended
 *   now (prizeShareLabel — a percent, never an amount), the prize checklist (prizeEligible → prizeCheckLabel) and one
 *   line on what is missing;
 * - this week by source, raw and counted, and the guild's week (weekCountedLabel);
 * - the journal: the latest rows, each with its zero reason (`Weekly account limit`, `Victim already counted today`,
 *   `Removed: rule P-12`, `Under review` — the answer to «where do my 118 come from», GS §9.5) and what it comes from:
 *   tier and leg, the PvP victim's guild, a donation's units × weight, the entry / kill / donation and event reference
 *   (journalDetail);
 * - every member's contribution this season (members only; the board shows the public top 5).
 * Reads GET /api/season/board/me and /api/season/me every 30 s while shown. No <form>.
 */
const n = (v: number) => Math.round(v).toLocaleString("en-US");
const time = (at: number) => {
  const d = new Date(at);
  return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" })} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
};

const CARD = "flex flex-col gap-2 rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-3";

export function GuildContributionTab({ onSeason }: { onSeason: () => void }) {
  const { visible } = useLobby();
  const [me, setMe] = useState<BoardMeDto | null>(null);
  const [legacy, setLegacy] = useState<SeasonMeDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [m, l] = await Promise.all([api<BoardMeDto>("/api/season/board/me"), api<SeasonMeDto>("/api/season/me").catch(() => null)]);
      setMe(m);
      setLegacy(l);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load your season points.");
    }
  }, []);
  useEffect(() => {
    if (!visible) return;
    void load();
    const t = window.setInterval(() => void load(), 30_000);
    return () => window.clearInterval(t);
  }, [visible, load]);

  if (!me) return <p className="font-body text-sm text-white/70">{error ?? "Loading your season points…"}</p>;

  const g = me.guild;
  const used = Math.min(100, Math.round((me.account.weekCounted / Math.max(1, me.account.weekLimit)) * 100));
  const missing = g ? prizeMissingLine({ eligible: g.eligible, spoils: g.spoils, checks: g.checks, labels: g.checkLabels }) : null;
  const weekRaw = me.week.bySource.reduce((s, x) => s + x.raw, 0);
  const weekCounted = me.week.bySource.reduce((s, x) => s + x.counted, 0);
  const members = legacy?.guild?.members ?? [];

  return (
    <Paged gap={8} minCol={340} maxCols={2} label="Contribution pages">
      <section aria-labelledby="c-you" className={CARD}>
        <h3 id="c-you" className="text-xl tracking-wide text-zooa-lime">
          You · {me.season.name}
        </h3>
        <div className="font-body text-sm text-white/80">
          {me.account.label}
          <div className="mt-1 h-2 overflow-hidden rounded-full bg-white/10" role="progressbar" aria-valuenow={used} aria-valuemin={0} aria-valuemax={100} aria-label="Weekly account limit used">
            <div className="h-full bg-zooa-lime" style={{ width: `${used}%` }} />
          </div>
        </div>
        <p className="font-body text-sm text-white/80">
          Season points counted: <b className="tabular-nums text-white">{n(me.seasonCounted)}</b>
          {g && !me.season.preseason && (
            <>
              {" "}
              · prize contribution <b className="tabular-nums text-white">{n(Math.floor(g.contributionMilli / 1000))}</b>
            </>
          )}
        </p>
        {g && !me.season.preseason && <p className="font-body text-sm font-bold text-amber-300">{g.shareLabel}</p>}
        {g && g.checkLabels.length > 0 && (
          <ul className="font-body flex flex-wrap gap-x-3 gap-y-1 text-sm" aria-label="Prize checklist">
            {g.checkLabels.map((l, k) => (
              <li key={g.checks[k]?.key ?? k} className={g.checks[k]?.ok ? "text-zooa-lime" : "text-rose-300"}>
                {l}
              </li>
            ))}
          </ul>
        )}
        {missing && <p className="font-body text-xs text-white/70">{missing}</p>}
        {me.season.preseason && <p className="font-body text-xs text-white/65">Preseason points do not carry over: prizes start with the season.</p>}
        {!g && <p className="font-body text-xs text-white/65">Points count for a guild only. Join or found one to take part in the season.</p>}
        <button type="button" onClick={onSeason} className="font-body self-start text-sm text-sky-300 underline underline-offset-4">
          Season pass and the guild standing
        </button>
      </section>

      <section aria-labelledby="c-week" className={CARD}>
        <h3 id="c-week" className="text-lg tracking-wide text-white">
          This week · Week {me.weekNo}
        </h3>
        {me.week.bySource.length === 0 ? (
          <p className="font-body text-sm text-white/70">No points this week yet.</p>
        ) : (
          <table className="font-body w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-white/55">
                <th className="py-0.5 font-bold">Source</th>
                <th className="py-0.5 text-right font-bold">Raw</th>
                <th className="py-0.5 text-right font-bold">Counted</th>
              </tr>
            </thead>
            <tbody>
              {me.week.bySource.map((x) => (
                <tr key={x.source} className="border-t border-white/10">
                  <td className="py-0.5">{sourceLabel(x.source)}</td>
                  <td className="py-0.5 text-right tabular-nums text-white/70">{n(x.raw)}</td>
                  <td className="py-0.5 text-right tabular-nums text-white">{n(x.counted)}</td>
                </tr>
              ))}
              <tr className="border-t-2 border-white/25 font-bold">
                <td className="py-0.5">Total</td>
                <td className="py-0.5 text-right tabular-nums text-white/70">{n(weekRaw)}</td>
                <td className="py-0.5 text-right tabular-nums text-zooa-lime">{n(weekCounted)}</td>
              </tr>
            </tbody>
          </table>
        )}
        {g?.row && g.row.s > 0 && (
          <p className="font-body text-xs text-white/70">
            [{g.tag}] this week: {weekCountedLabel(g.row.w, g.row.s)}
          </p>
        )}
      </section>

      <section aria-labelledby="c-log" className={CARD}>
        <h3 id="c-log" className="text-lg tracking-wide text-white">
          Your points journal
        </h3>
        {me.rows.length === 0 ? (
          <p className="font-body text-sm text-white/70">Every raid writes its rows here — counted or not, with the reason.</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {me.rows.map((r) => {
              const why = journalReason(r);
              const detail = journalDetail(r);
              return (
                <li key={r.id} className="font-body flex items-start gap-2 rounded-lg bg-white/[0.04] px-2 py-1 text-sm">
                  <span className="min-w-0 flex-1">
                    <span className="text-white">{sourceLabel(r.source)}</span>
                    {r.guildTag && <span className="ml-1 text-xs text-white/55">[{r.guildTag}]</span>}
                    <span className="block text-[11px] text-white/50">{time(r.at)} UTC</span>
                    {detail.length > 0 && (
                      <span className="block break-words text-[11px] text-white/60" title={r.ref}>
                        {detail.join(" · ")}
                      </span>
                    )}
                    {why && <span className={clsx("block text-xs", r.held ? "text-amber-200" : "text-rose-200")}>{why}</span>}
                  </span>
                  <span className="shrink-0 text-right tabular-nums">
                    <span className={clsx("block", r.points > 0 ? "text-zooa-lime" : r.points < 0 ? "text-rose-300" : "text-white/60")}>{n(r.points)}</span>
                    {r.raw !== r.points && r.points >= 0 && <span className="block text-[11px] text-white/45">of {n(r.raw)}</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {members.length > 0 && legacy?.guild && (
        <section aria-labelledby="c-members" className={CARD}>
          <h3 id="c-members" className="text-lg tracking-wide text-white">
            [{legacy.guild.tag}] contributions
          </h3>
          <p className="font-body text-xs text-white/60">Each member&apos;s counted points this season, after the guild&apos;s weekly knee. Members only.</p>
          <ul className="flex flex-col gap-1">
            {members.map((m) => (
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
      )}
    </Paged>
  );
}
