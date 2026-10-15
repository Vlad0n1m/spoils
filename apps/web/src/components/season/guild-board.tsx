"use client";

import { useCallback, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { SEASON_RULES, membersLabel, seasonScoreColumnLabel, weekCountedLabel } from "@extract/shared";
import type { BoardDto, BoardMeDto, BoardRowDto } from "@/lib/season/types";
import { spoilsText } from "@/lib/season/format";
import { Paged } from "@/components/paged";
import { GuildTag } from "@/components/menu/guild-look";
import { endsInLabel, notCountedLines, ownRowOf, sourceLines, stateBanner, trendLabel, weekHeaderBits, type BoardTab } from "./board-text";
import { useVisiblePoll } from "./use-visible-poll";

/**
 * The guild board v1 (GS §6.1, §6.5, §6.8; WP-15) — one component for the lobby's Leaderboards · Guilds (`panel`:
 * pages instead of a scroll, the menu's look) and the public /season (`page`). Tabs `Season | This week | Last week`
 * read GET /api/season/board (public, memo 30 s), refreshed every 30 s while shown and the browser tab is visible
 * (phones: no poll in a background tab; the first answer comes whatever the visibility, and a tab that turns visible
 * again reads at once); the signed-in player's guild row comes from GET /api/season/board/me (the week tabs ask for
 * its week rows, `?weeks=1`) and is pinned under the list on every tab when it is outside the top (GS §6.1).
 *
 * Header: the season and its countdown, the live prize pool with the places' split and NFTs (prizePoolLabel), the
 * rules version linking /season/rules, `Roster locked for prizes` from T−21 and the season state (GS §6.5; while
 * `provisional`, `How to appeal` links the appeal contact of the Official Season Rules until WP-16's button). Then the
 * column heads (place, guild, the tab's score — seasonScoreColumnLabel on `Season` — and `Prize`); a row:
 * the unique place (P-15) and the trend against yesterday's snapshot, `[TAG]` in the guild's tag colour and frame
 * (GuildTag, B-7) and the name with `(disbanded)` / `STAFF` and
 * last week's honour, members and verified (membersLabel), base level and home server when known, the week and
 * the season score (seasonScoreColumnLabel), the prize column (`1st` … `4–10` or why not) and the prize-eligible
 * count. A tap opens the row: counted points by source, `Not counted` (zero reasons, the knee, compensations, members
 * who left — open maps: unknown keys still get a line), PvP still provisional, the public top contributors.
 */

export type { BoardTab };
const TABS: ReadonlyArray<{ id: BoardTab; label: string }> = [
  { id: "season", label: "Season" },
  { id: "week", label: "This week" },
  { id: "last", label: "Last week" },
];
const query = (t: BoardTab) => (t === "season" ? "scope=season&week=current" : t === "week" ? "scope=week&week=current" : "scope=week&week=prev");


const REFRESH_MS = 30_000;
const n = (v: number) => Math.round(v).toLocaleString("en-US");

export function GuildBoard({
  variant,
  initial = null,
  active = true,
  signedIn = false,
  myGuildId = null,
}: {
  variant: "panel" | "page";
  /** The season tab's board, server-rendered (the page). */
  initial?: BoardDto | null;
  /** Read and poll only while shown (false: the parent hides the board); the browser tab's visibility is handled here. */
  active?: boolean;
  /** Read the caller's own guild row (GET /api/season/board/me). */
  signedIn?: boolean;
  /** The caller's guild, when the parent knows it already (highlights the row before /board/me answers). */
  myGuildId?: string | null;
}) {
  const [tab, setTab] = useState<BoardTab>("season");
  const [data, setData] = useState<BoardDto | null>(initial);
  const [error, setError] = useState(false);
  const [me, setMe] = useState<BoardMeDto["guild"] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [now, setNow] = useState(() => initial?.updatedAt ?? Date.now());
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const [res, meRes] = await Promise.all([
        fetch(`/api/season/board?${query(tab)}`, { credentials: "omit" }),
        signedIn
          ? // Only the guild block: the board never pays for the caller's own journal (`journal=0`).
            fetch(`/api/season/board/me?journal=0${tab === "season" ? "" : "&weeks=1"}`, { credentials: "include", cache: "no-store" }).catch(() => null)
          : Promise.resolve(null),
      ]);
      const body = (await res.json().catch(() => null)) as BoardDto | null;
      const meBody = meRes && meRes.ok ? ((await meRes.json().catch(() => null)) as BoardMeDto | null) : null;
      if (my !== seq.current) return;
      if (!res.ok || !body || !Array.isArray(body.rows)) throw new Error("bad");
      setData(body);
      setMe(meBody?.guild ?? null);
      setNow(Date.now());
      setError(false);
    } catch {
      if (my === seq.current) setError(true);
    }
  }, [tab, signedIn]);

  // The first answer whatever the visibility (a hidden webview still needs it), then the poll only while visible.
  useVisiblePoll(load, REFRESH_MS, active);

  const pick = (t: BoardTab) => {
    if (t === tab) return;
    setTab(t);
    setOpen(null);
    setData((d) => (d && t === "season" && d.scope === "season" ? d : null));
  };

  const mine = (me?.guildId ?? myGuildId)?.toLowerCase() ?? null;
  const rows = data?.rows ?? [];
  const own = ownRowOf(me, tab);
  const myRow = own && !rows.some((r) => r.guildId === own.guildId) ? own : null;
  const honor = new Map((data?.honor ?? []).map((h) => [h.guildId, h.label] as const));
  const panel = variant === "panel";

  const list = rows.map((r) => (
    <Row key={r.guildId} r={r} tab={tab} mine={r.guildId === mine} honor={honor.get(r.guildId) ?? null} open={open === r.guildId} onToggle={() => setOpen((o) => (o === r.guildId ? null : r.guildId))} panel={panel} />
  ));

  return (
    <div className={clsx("flex min-h-0 flex-col", panel ? "flex-1 gap-3 short:gap-2" : "gap-4")}>
      <div role="tablist" aria-label="Board" className="flex shrink-0 flex-wrap gap-1.5">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={t.id === tab}
            onClick={() => pick(t.id)}
            className={clsx(
              "font-body min-h-10 rounded-xl border-[3px] border-black px-3 text-sm font-bold focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70",
              t.id === tab ? "bg-white text-black shadow-[0_3px_0_#000]" : "bg-[#1d2333]/90 text-white/75 hover:text-white",
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      {data && <Header data={data} tab={tab} now={now} panel={panel} />}

      {error && !data ? (
        <div className="toon-panel bg-[#161b28]/95 p-6 text-center">
          <p className="font-body text-white/75">Couldn&apos;t load the board.</p>
          <button type="button" onClick={() => void load()} className="toon-btn-ghost mt-4 min-h-11 px-5 text-sm">
            <span className="optical-center">Retry</span>
          </button>
        </div>
      ) : !data ? (
        <ul className={clsx("flex flex-col gap-1.5 overflow-hidden", panel && "min-h-0 flex-1")} aria-busy="true" aria-label="Loading the board">
          {Array.from({ length: panel ? 6 : 8 }, (_, i) => (
            <li key={i} className="h-14 animate-pulse rounded-xl bg-white/[0.06] motion-reduce:animate-none" />
          ))}
        </ul>
      ) : rows.length === 0 ? (
        <p className="font-body rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-6 text-center text-white/75">
          {tab === "last" ? "No guild scored last week." : "No guild has scored yet. The first extract of a guild puts it on the board."}
        </p>
      ) : panel ? (
        <>
          <ColumnHeads tab={tab} />
          <Paged as="ol" gap={6} minCol={340} maxCols={2} resetKey={tab} seek={'[aria-current="true"]'} label="Board pages">
            {list}
          </Paged>
        </>
      ) : (
        <div className="flex flex-col gap-1">
          <ColumnHeads tab={tab} />
          <ol className="flex flex-col gap-1.5">{list}</ol>
        </div>
      )}

      {myRow && (
        <div className="shrink-0">
          <p className="font-body mb-1 text-xs font-bold uppercase tracking-wider text-white/60">Your guild</p>
          <ol>
            <Row r={myRow} tab={tab} mine honor={honor.get(myRow.guildId) ?? null} open={open === `me:${myRow.guildId}`} onToggle={() => setOpen((o) => (o === `me:${myRow.guildId}` ? null : `me:${myRow.guildId}`))} panel={panel} />
          </ol>
        </div>
      )}
    </div>
  );
}

/**
 * The board's column heads (GS §6.1): place, guild, the score of the tab — `Season (best 10 of 15)`
 * (seasonScoreColumnLabel) with this week under it, or the week's counted points — and the `Prize` column under the
 * score. One strip over the list (in the lobby's two-column pages it heads the strip's right end).
 */
function ColumnHeads({ tab }: { tab: BoardTab }) {
  const score = tab === "season" ? seasonScoreColumnLabel() : tab === "week" ? "This week, counted" : "Last week, counted";
  return (
    <div className="font-body flex shrink-0 items-end gap-2.5 px-2 text-[11px] font-bold leading-tight text-white/55">
      <span className="w-10 shrink-0 text-center">Place</span>
      <span className="min-w-0 flex-1">Guild</span>
      <span className="shrink-0 text-right">
        {score}
        <span className="block font-normal">{tab === "season" ? "Week · Prize" : "Prize"}</span>
      </span>
    </div>
  );
}

function Header({ data, tab, now, panel }: { data: BoardDto; tab: BoardTab; now: number; panel: boolean }) {
  const ends = endsInLabel(data.season.endsAt, now);
  const donateUntil = data.season.endsAt !== null ? data.season.endsAt + SEASON_RULES.DONATE_GRACE_MS : null;
  const state = stateBanner(data.state, donateUntil);
  const wk = weekHeaderBits(data, tab);
  return (
    <div className={clsx("flex shrink-0 flex-col gap-1.5 rounded-2xl border-[3px] border-black bg-[#161b28]/95", panel ? "p-2.5" : "p-4")}>
      <p className="font-body text-sm text-white/85">
        <b className="text-white">{data.season.name}</b>
        {ends && <> · {ends}</>}
        {wk.week && <> · {wk.week}</>}
      </p>
      {data.pool && (
        <p className="font-body text-sm text-white/80">
          Prize pool <b className="tabular-nums text-amber-300">{spoilsText(data.pool.total)} SPOILS</b> · {data.pool.label} · gold, silver and bronze NFT
        </p>
      )}
      <p className="font-body flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-white/65">
        {/* In the lobby (and the iDos frame) the pages open beside the game, never over it. */}
        <Link href="/season/rules" target={panel ? "_blank" : undefined} rel={panel ? "noreferrer" : undefined} className="text-sky-300 underline-offset-4 hover:underline">
          Rules v{data.rulesVersion} · How points work
        </Link>
        <Link href="/season#daily" target={panel ? "_blank" : undefined} rel={panel ? "noreferrer" : undefined} className="text-sky-300 underline-offset-4 hover:underline">
          Daily standings
        </Link>
        {wk.provisional && <span>{wk.provisional}</span>}
      </p>
      {data.rosterLocked && (
        <p role="note" className="font-body self-start rounded-lg border-2 border-black bg-amber-300 px-2 py-0.5 text-xs font-bold text-black">
          Roster locked for prizes
        </p>
      )}
      {state && (
        <p role="status" className="font-body flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <span className="rounded-lg border-2 border-black bg-sky-300 px-2 py-0.5 font-bold text-black">{state}</span>
          {/* Until the board's own appeal button (WP-16) an appeal goes to the contact of the Official Season Rules. */}
          {data.state === "provisional" && (
            <Link href="/season/rules#official-contact" target={panel ? "_blank" : undefined} rel={panel ? "noreferrer" : undefined} className="text-sky-300 underline-offset-4 hover:underline">
              How to appeal
            </Link>
          )}
        </p>
      )}
    </div>
  );
}

function Row({
  r,
  tab,
  mine,
  honor,
  open,
  onToggle,
  panel,
}: {
  r: BoardRowDto;
  tab: BoardTab;
  mine: boolean;
  honor: string | null;
  open: boolean;
  onToggle: () => void;
  panel: boolean;
}) {
  // The medal colours the place circle on the season tab only: `prizeRank` is the season's prize place (boardDto), so
  // on a week tab a guild's week place would wear another place's medal; its `Prize` chip still says the season place.
  const medal =
    tab === "season" && r.prizeRank !== null && r.prizeRank <= SEASON_RULES.PRIZE.POOL_BPS.length ? (["#ffc93c", "#cbd5e1", "#d97706"] as const)[r.prizeRank - 1] : undefined;
  const trend = trendLabel(r.trend);
  const weekW = tab === "season" ? r.w : r.counted;
  const weekS = tab === "season" ? r.s : r.raw;
  const sources = sourceLines(r.bySource);
  const notCounted = notCountedLines(r.notCounted);
  return (
    <li
      aria-current={mine ? "true" : undefined}
      className={clsx(
        "rounded-xl border-[3px]",
        mine ? "border-black bg-zooa-lime/15 outline outline-2 -outline-offset-2 outline-zooa-lime/70" : "border-transparent bg-white/[0.04]",
      )}
    >
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-center gap-2.5 px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70">
        <span className="flex w-10 shrink-0 flex-col items-center">
          <span
            className={clsx("grid h-9 min-w-9 place-items-center rounded-full border-[3px] px-1 text-sm tabular-nums", medal ? "border-black text-black shadow-[0_2px_0_#000]" : "border-transparent text-white/75")}
            style={medal ? { background: medal } : undefined}
          >
            {r.pos}
          </span>
          {trend && <span className={clsx("font-body text-[11px] font-bold leading-none", (r.trend ?? 0) > 0 ? "text-zooa-lime" : "text-rose-300")}>{trend}</span>}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
            <GuildTag tag={r.tag} look={r.look} className="text-xs" />
            <span className={clsx("truncate text-base tracking-wide", r.disbanded ? "text-white/50" : "text-white")}>{r.name}</span>
            {r.disbanded && <span className="font-body text-xs text-white/55">(disbanded)</span>}
            {r.staff && <span className="font-body rounded border border-white/40 px-1 text-[10px] font-bold text-white/75">STAFF</span>}
            {honor && <span className="font-body rounded-full border-2 border-black bg-amber-300 px-1.5 text-[10px] font-bold text-black">{honor}</span>}
          </span>
          <span className="font-body block truncate text-xs text-white/60">
            {membersLabel(r.members, r.verified)}
            {r.baseLevel !== null && <> · Base Lv {r.baseLevel}</>}
            {r.homeServer && <> · Home {r.homeServer}</>}
            {r.prizeEligible !== null && <> · Prize-eligible {r.prizeEligible}</>}
          </span>
          {r.tieLabel && <span className="font-body block text-[11px] leading-tight text-white/55">{r.tieLabel}</span>}
        </span>
        <span className="flex shrink-0 flex-col items-end">
          <span className={clsx("font-display text-lg leading-none tabular-nums", medal ? "text-zooa-lime" : "text-white")}>{n(r.counted)}</span>
          {tab === "season" && <span className="font-body text-[11px] text-white/55">Week {n(r.w)}</span>}
          {r.prizeStatus && (
            <span className={clsx("font-body mt-0.5 rounded px-1 text-[10px] font-bold", r.prizeRank !== null && /^\d/.test(r.prizeStatus) ? "bg-zooa-lime text-black" : "bg-white/10 text-white/75")}>
              {r.prizeStatus}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div className={clsx("font-body flex flex-col gap-2.5 border-t-2 border-black/50 text-xs text-white/80", panel ? "px-2 py-2" : "px-3 py-3")}>
          {tab === "season" && <p className="text-white/70">{seasonScoreColumnLabel()}: {n(r.counted)}</p>}
          {weekS > 0 && <p>{weekCountedLabel(weekW, weekS)}</p>}
          {r.pvpProvisional > 0 && <p className="text-amber-200">PvP {n(r.pvpProvisional)} · provisional until the week closes</p>}
          {sources.length > 0 && (
            <div>
              <p className="font-bold uppercase tracking-wider text-white/55">Counted by source</p>
              <ul className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1.5">
                {sources.map((s) => (
                  <li key={s.key} className="flex justify-between gap-2">
                    <span>{s.label}</span>
                    <span className="tabular-nums text-white">{n(s.points)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {notCounted.length > 0 && (
            <div>
              <p className="font-bold uppercase tracking-wider text-white/55">Not counted</p>
              <ul className="mt-1.5 flex flex-col gap-1.5">
                {notCounted.map((x) => (
                  <li key={x.key} className="flex justify-between gap-2">
                    <span>{x.label}</span>
                    {!x.inLabel && <span className="tabular-nums text-rose-200">−{n(x.points)}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {r.topContributors.length > 0 && (
            <div>
              <p className="font-bold uppercase tracking-wider text-white/55">Top contributors</p>
              <ol className="mt-1.5 flex flex-col gap-1.5">
                {r.topContributors.map((c, k) => (
                  <li key={c.nickname} className="flex justify-between gap-2">
                    <span className="truncate">
                      {k + 1}. {c.nickname}
                    </span>
                    <span className="tabular-nums text-white">{n(c.points)}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}
          <Link href={`/g/${r.tag}`} target={panel ? "_blank" : undefined} rel={panel ? "noreferrer" : undefined} className="self-start text-sky-300 underline-offset-4 hover:underline">
            Guild page
          </Link>
        </div>
      )}
    </li>
  );
}
