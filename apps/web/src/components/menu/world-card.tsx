"use client";

import { useMemo } from "react";
import clsx from "clsx";
import { hexLayout, tierName } from "@extract/shared";
import { BRAND } from "@/lib/brand";
import { useLobby, useNow } from "@/lib/lobby/lobby-context";
import { SHORT_RAID_MS } from "@/lib/lobby/play-state";
import { fmtClockS, mapLabel, secsUntil, worldView } from "@/lib/lobby/world-clock";
import { useWorld } from "@/lib/lobby/world-context";
import { worldServerName } from "@/lib/lobby/hex-dto";
import { dropTarget, hexTileViews, layoutFor, shellOutdated, stalePickNote } from "@/lib/lobby/world-map";
import { BossBadge } from "./boss-badge";
import { HexMap } from "./hex-map";
import { useDropRights } from "./use-drop-rights";

/** The preview's clock step: wipe-soon dots and the Auto pick move at most this often. */
const PREVIEW_TICK_MS = 10_000;

/**
 * World card above PLAY. The hex world (client-config `features.hex`, HW §15) shows the hex preview
 * (HexWorldCard); off — or before the flag is known — the Steppe card (SteppeWorldCard).
 */
export function WorldCard({ className, onOpenMap }: { className?: string; onOpenMap?: () => void }) {
  const { hexOn } = useWorld();
  return hexOn ? <HexWorldCard className={className} onOpenMap={onOpenMap} /> : <SteppeWorldCard className={className} />;
}

/**
 * World card above PLAY (HW §12.2): a mini preview of the hex world with `Open map` (the World panel, key
 * M). Public: everyone sees it, signed in or not. The line under the preview says where PLAY drops, by the
 * same rule as PLAY (world-map.ts dropTarget): a follower's leader pick, the player's own choice when they
 * may choose and it still takes drops, else `Auto` with the tile the server's Auto would pick now (first-raid
 * rule for a newcomer, guildmates when /hex/me is known), and that tile's wipe on the server clock. A pick
 * that went stale (entry closed, sealed, full) is said in amber: `Mill Creek is full — PLAY uses Auto`.
 * A phone held sideways (`short`) drops the preview and turns `Open map` into a map icon, so the drop line
 * keeps the tile's whole name.
 */
function HexWorldCard({ className, onOpenMap }: { className?: string; onOpenMap?: () => void }) {
  const { hex, hexError, source, serverId, servers, choice, reloadHex, me } = useWorld();
  const rights = useDropRights();
  const { reloadStatus } = useLobby();
  const now = useNow();
  // The preview shows no timers: a coarse clock keeps its 27 hexes from re-rendering every second (phones).
  const coarse = Math.floor(now / PREVIEW_TICK_MS) * PREVIEW_TICK_MS;
  const views = useMemo(() => hexTileViews(hex, coarse), [hex, coarse]);
  // The DTO's layout; one this build does not have (a stale shell: `Update`) falls back to the build's own for names.
  const layout = layoutFor(hex?.layoutId) ?? hexLayout();
  const drop = dropTarget({ hex, now, choice, mayChoose: rights.mayChoose, me, firstRaid: rights.firstRaid, leaderTile: rights.leaderTile, follower: rights.follower });
  const target = drop.key;
  const tv = useMemo(() => hexTileViews(hex, now).find((v) => v.key === target) ?? null, [hex, now, target]);
  const server = servers?.find((s) => s.id === serverId);
  const open = views.filter((v) => v.open).length;
  const offline = hexError && !hex;
  const outdated = shellOutdated(hex);
  const tile = target ? layout.byKey.get(target) : undefined;

  return (
    <section
      aria-label="World"
      className={clsx("menu-chip w-full flex-col items-stretch gap-1.5 bg-[#141a29]/95 px-3 pb-2.5 pt-2 short:gap-1 short:px-2.5 short:pb-1.5 short:pt-1.5", className)}
    >
      <div className="flex min-w-0 items-center gap-2">
        <h2 className="menu-label flex min-w-0 flex-1 items-baseline gap-1.5 text-xl leading-none tracking-wide text-white md:text-2xl short:!text-lg">
          <span className="optical-center truncate">WORLD</span>
          <span className="font-body shrink-0 text-xs font-bold tracking-normal text-white/55 [text-shadow:none] short:text-[0.6875rem]">
            {server?.name ?? (serverId ? worldServerName(serverId) : "")}
          </span>
        </h2>
        {source === "mock" && (
          <span
            className="font-body shrink-0 rounded-full bg-amber-300 px-1.5 py-px text-[0.5625rem] font-black uppercase tracking-wider text-black short:px-1 short:text-[0.5rem]"
            title="World data is a preview until the world servers are live"
          >
            Preview
          </span>
        )}
        <span
          className={clsx(
            "font-body inline-flex h-6 shrink-0 items-center gap-1 rounded-full border-2 border-black px-2 text-[0.6875rem] font-extrabold uppercase leading-none tracking-wider short:h-5",
            offline ? "bg-zinc-400 text-black" : outdated ? "bg-amber-300 text-black" : "bg-zooa-lime text-black",
          )}
        >
          <span className={clsx("h-2 w-2 shrink-0 rounded-full bg-black/75", !offline && !outdated && "animate-pulse motion-reduce:animate-none")} aria-hidden />
          {offline ? "Offline" : outdated ? "Update" : hex ? (
            <>
              {open}
              <span className="short:sr-only">&nbsp;open</span>
            </>
          ) : (
            "…"
          )}
        </span>
      </div>

      <button
        type="button"
        onClick={onOpenMap}
        aria-label="Open the world map"
        className="relative h-36 w-full overflow-hidden rounded-xl border-2 border-black bg-[radial-gradient(circle_at_50%_50%,#1d2638,#0b0f17)] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70 short:h-16 [@media(max-height:420px)]:hidden"
      >
        {hex && <HexMap views={views} layoutId={hex.layoutId} selected={target} compact fitOpen label="World map preview" />}
      </button>

      {drop.stale && !offline && (
        <p role="status" className="font-body truncate text-[0.6875rem] font-bold leading-tight text-amber-300 lg:text-xs" title={stalePickNote(drop.stale.key, drop.stale.why, layout)}>
          {stalePickNote(drop.stale.key, drop.stale.why, layout)}
        </p>
      )}

      <div className="flex min-w-0 items-center gap-2 short:gap-1.5">
        {/* A phone held sideways (`short`) keeps the whole name of the longest T1 (`Northgate Fields`, ≥ 740 px wide):
            a smaller line, no tier (always T1 here; PLAY below says it) and no dot before the timer. */}
        <p className="font-body flex min-w-0 flex-1 items-baseline gap-1.5 truncate text-xs font-bold text-white/70 lg:text-[0.8125rem] short:gap-1 short:text-[0.6875rem]">
          {offline ? (
            <>
              World server unreachable
              <button
                type="button"
                onClick={() => {
                  void reloadHex();
                  void reloadStatus();
                }}
                className="min-h-8 rounded-lg px-1 text-zooa-lime underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zooa-lime"
              >
                Retry
              </button>
            </>
          ) : tile && tv ? (
            <>
              <span className={clsx("shrink-0 uppercase tracking-wider short:tracking-normal", drop.stale ? "text-amber-300" : "text-white/55")}>
                {drop.kind === "drop" ? "Drop" : drop.kind === "leader" ? "Leader" : "Auto"}
              </span>
              <span className="min-w-0 truncate text-white">
                {tile.name}
                <span className="short:hidden">
                  {" "}
                  <span style={{ color: tv.color }}>{tierName(tile.tier)}</span>
                </span>
              </span>
              <span className={clsx("shrink-0 tabular-nums", tv.wipeSoon ? "text-red-300" : "text-white/80")}>
                <span className="short:hidden">· </span>
                {tv.timer}
              </span>
            </>
          ) : (
            <span>{hex ? "No open entry right now" : "Loading the world…"}</span>
          )}
        </p>
        <button
          type="button"
          onClick={onOpenMap}
          aria-label="Open map"
          className="font-body inline-flex min-h-8 shrink-0 items-center justify-center rounded-lg border-2 border-black bg-white px-2.5 text-xs font-extrabold uppercase tracking-wider text-black hover:bg-zooa-lime focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70 short:h-8 short:w-9 short:px-0"
        >
          <span className="short:hidden">Open map</span>
          <svg viewBox="0 0 24 24" className="hidden h-5 w-5 short:block" aria-hidden fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinejoin="round">
            <path d="M3 6.5 9 4l6 2.5L21 4v13.5L15 20l-6-2.5L3 20z" />
            <path d="M9 4v13.5M15 6.5V20" />
          </svg>
        </button>
      </div>
    </section>
  );
}

type Status = { label: string; tone: string; dot: string };

/**
 * The Steppe world card (the lobby before the hex world, client-config `features.hex` off): the map name with
 * its number small, a status chip (OPEN lime / OFFLINE grey; ENTRY CLOSED amber and NEW MAP… white are only a
 * fallback for a wrong clock, overlapping maps keep one map open), the big wipe countdown and a boss yes / no
 * badge. Public: everyone sees it, signed in or not. Without a status the phase and countdown still run from
 * the cycle clock.
 */
function SteppeWorldCard({ className }: { className?: string }) {
  const { status, statusError, reloadStatus } = useLobby();
  const now = useNow();
  const v = worldView(status, now);
  const offline = (statusError && !status) || v.online === false;

  const st: Status = offline
    ? { label: "OFFLINE", tone: "bg-zinc-400 text-black", dot: "bg-black/70" }
    : v.phase === "open"
      ? { label: "OPEN", tone: "bg-zooa-lime text-black", dot: "bg-black/80 animate-pulse motion-reduce:animate-none" }
      : v.phase === "closing"
        ? { label: "ENTRY CLOSED", tone: "bg-amber-300 text-black", dot: "bg-black/70" }
        : { label: "NEW MAP…", tone: "bg-white text-black", dot: "bg-black/70" };

  const open = !offline && v.phase === "open";
  const short = v.phase === "open" && v.wipeAt - now < SHORT_RAID_MS;
  const what = v.phase === "open" ? "Wipe in" : v.phase === "closing" ? "Next map in" : "New map in";
  const clock = fmtClockS(secsUntil(v.phase === "open" ? v.wipeAt : v.entryOpensAt, now));

  return (
    <section
      aria-label={`${BRAND.mapName}, ${mapLabel(v.mapNumber)}, ${st.label.toLowerCase()}`}
      className={clsx("menu-chip w-full flex-col items-stretch gap-1.5 bg-[#141a29]/95 px-3 pb-2.5 pt-2 short:gap-1 short:px-2.5 short:pb-1.5 short:pt-1.5", className)}
    >
      <div className="flex min-w-0 items-center gap-2">
        <h2 className="menu-label flex min-w-0 flex-1 items-baseline gap-1.5 text-xl leading-none tracking-wide text-white md:text-2xl short:!text-lg">
          <span className="optical-center truncate">{BRAND.mapName.toUpperCase()}</span>
          <span className="font-body shrink-0 text-xs font-bold tracking-normal text-white/55 [text-shadow:none] short:text-[0.6875rem]">
            #{v.mapNumber}
          </span>
        </h2>
        {/* OPEN is the normal case: a pulsing lime dot on phones, the word from lg up. Any other state
            always spells itself out (it changes whether PLAY drops you in). */}
        <span
          title={st.label}
          className={clsx(
            "font-body inline-flex h-6 shrink-0 items-center gap-1 rounded-full border-2 border-black text-[0.6875rem] font-extrabold uppercase leading-none tracking-wider short:h-5",
            st.tone,
            open ? "w-6 justify-center lg:w-auto lg:px-2 short:w-5" : "px-2 short:px-1.5",
          )}
        >
          <span className={clsx("h-2 w-2 shrink-0 rounded-full", st.dot)} aria-hidden />
          <span className={clsx(open && "sr-only lg:not-sr-only")}>{st.label}</span>
        </span>
      </div>

      <div className="flex items-center justify-between gap-2">
        <p role="timer" aria-live="off" className="flex min-w-0 items-baseline gap-2 whitespace-nowrap">
          <span className="font-body text-xs font-bold uppercase tracking-wider text-white/70 lg:text-[0.8125rem]">{what}</span>
          <span
            className={clsx(
              "menu-label text-[1.9rem] leading-none tabular-nums tracking-wide md:text-[2.2rem] short:!text-[1.6rem]",
              v.phase === "open" ? (short ? "text-amber-300" : "text-white") : "text-amber-200",
            )}
          >
            <span className="optical-center">{clock}</span>
          </span>
        </p>
        {!offline && <BossBadge status={status} fresh={v.fresh} />}
      </div>

      {offline && (
        <p className="font-body flex items-center gap-2 text-xs font-bold text-white/75 lg:text-[0.8125rem]">
          Server unreachable
          <button
            type="button"
            onClick={() => void reloadStatus()}
            className="min-h-8 rounded-lg px-1 text-zooa-lime underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zooa-lime"
          >
            Retry
          </button>
        </p>
      )}
    </section>
  );
}
