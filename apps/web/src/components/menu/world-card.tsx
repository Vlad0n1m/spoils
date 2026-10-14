"use client";

import { useMemo } from "react";
import clsx from "clsx";
import { hexLayout, tierName } from "@extract/shared";
import { useLobby, useNow } from "@/lib/lobby/lobby-context";
import { useWorld } from "@/lib/lobby/world-context";
import { worldServerName } from "@/lib/lobby/hex-dto";
import { dropTarget, hexTileViews, shellOutdated } from "@/lib/lobby/world-map";
import { HexMap } from "./hex-map";
import { useDropRights } from "./use-drop-rights";

/** The preview's clock step: wipe-soon dots and the Auto pick move at most this often. */
const PREVIEW_TICK_MS = 10_000;

/**
 * World card above PLAY (HW §12.2): a mini preview of the hex world with `Open map` (the World panel, key
 * M). Public: everyone sees it, signed in or not. The line under the preview says where PLAY drops, by the
 * same rule as PLAY (world-map.ts dropTarget): a follower's leader pick, the player's own choice when they
 * may choose, else `Auto` with the tile the server's Auto would pick now (first-raid rule for a newcomer,
 * guildmates when /hex/me is known), and that tile's wipe on the server clock.
 */
export function WorldCard({ className, onOpenMap }: { className?: string; onOpenMap?: () => void }) {
  const { hex, hexError, source, serverId, servers, choice, reloadHex, me } = useWorld();
  const rights = useDropRights();
  const { reloadStatus } = useLobby();
  const now = useNow();
  // The preview shows no timers: a coarse clock keeps its 27 hexes from re-rendering every second (phones).
  const coarse = Math.floor(now / PREVIEW_TICK_MS) * PREVIEW_TICK_MS;
  const views = useMemo(() => hexTileViews(hex, coarse), [hex, coarse]);
  const layout = hexLayout(hex?.layoutId);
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
          <span className="font-body rounded-full bg-amber-300 px-1.5 py-px text-[0.5625rem] font-black uppercase tracking-wider text-black short:hidden" title="World data is a preview until the world servers are live">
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
          {offline ? "Offline" : outdated ? "Update" : hex ? `${open} open` : "…"}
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

      <div className="flex min-w-0 items-center gap-2">
        <p className="font-body flex min-w-0 flex-1 items-baseline gap-1.5 truncate text-xs font-bold text-white/70 lg:text-[0.8125rem]">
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
              <span className="shrink-0 uppercase tracking-wider text-white/55">{drop.kind === "drop" ? "Drop" : drop.kind === "leader" ? "Leader" : "Auto"}</span>
              <span className="truncate text-white">
                {tile.name} <span style={{ color: tv.color }}>{tierName(tile.tier)}</span>
              </span>
              <span className={clsx("shrink-0 tabular-nums", tv.wipeSoon ? "text-red-300" : "text-white/80")}>· {tv.timer}</span>
            </>
          ) : (
            <span>{hex ? "No open entry right now" : "Loading the world…"}</span>
          )}
        </p>
        <button
          type="button"
          onClick={onOpenMap}
          className="font-body min-h-8 shrink-0 rounded-lg border-2 border-black bg-white px-2.5 text-xs font-extrabold uppercase tracking-wider text-black hover:bg-zooa-lime focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70"
        >
          Open map
        </button>
      </div>
    </section>
  );
}
