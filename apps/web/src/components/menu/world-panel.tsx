"use client";

/**
 * World panel (HW §12.2, key M): the global hex map and the server picker. Anyone may open it — a guest, a
 * newcomer before the first extraction, a player without a guild or a pass (Vlad 14.10): the map, the
 * timers, the events and the load are public. Only the drop choice (`Drop here`, the explicit tile on
 * PLAY) is limited (world-map.ts canChooseTile). Tabs: Map | Servers.
 */
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { OPEN_LEVEL, RES_EVENTS, TILE_TIERS, WORLD_MAP, tierName, type HexLayout, type ResEventKind } from "@extract/shared";
import { useLobby, useNow } from "@/lib/lobby/lobby-context";
import { useWorld } from "@/lib/lobby/world-context";
import { setPartyTile } from "@/lib/lobby/hex-api";
import { fmtLocalHm } from "@/lib/lobby/world-clock";
import { worldServerName } from "@/lib/lobby/hex-dto";
import {
  dropTarget,
  hexTileViews,
  layoutFor,
  TIER_CSS,
  raiderWipeBanner,
  stalePickNote,
  tileSheet,
  type HexEventView,
  type HexTileView,
} from "@/lib/lobby/world-map";
import { HEX_PLATE, SEALED_HEX, resourceIcon } from "@/lib/hex-art";
import { HexMap } from "./hex-map";
import { ServerPicker } from "./server-picker";
import { useDropRights } from "./use-drop-rights";

/** The flat-top hexagon of a plate thumbnail (the plate is a regular hexagon's box). */
const HEX_CLIP = "polygon(25% 0, 75% 0, 100% 50%, 75% 100%, 25% 100%, 0 50%)";
/** The same hexagon in the 58 × 50 thumbnail box, inset for its edge. */
const SEALED_THUMB_POINTS = "14.75,1 43.25,1 57,25 43.25,49 14.75,49 1,25";
const THUMB_SIZE = "h-[50px] w-[58px] shrink-0 [@media(max-height:500px)]:h-[38px] [@media(max-height:500px)]:w-[44px]";

function EventLine({ e }: { e: HexEventView }) {
  const def = Object.prototype.hasOwnProperty.call(RES_EVENTS.KINDS, e.kind) ? RES_EVENTS.KINDS[e.kind as ResEventKind] : null;
  const name = def?.name ?? e.kind;
  // The resource the event yields: its item icon (lib/hex-art.ts).
  const art = def ? resourceIcon(def.resource) : undefined;
  return (
    <li className="flex items-center gap-2">
      <span className={clsx("h-2 w-2 shrink-0 rounded-full", e.state === "active" ? "bg-zooa-lime" : e.state === "planned" ? "bg-amber-300" : "bg-white/30")} aria-hidden />
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {art && <img src={art} alt="" title={def?.unitName} className={clsx("h-5 w-5 shrink-0 object-contain", e.state === "done" && "opacity-45")} draggable={false} />}
      <span className={clsx("min-w-0 flex-1 truncate", e.state === "done" && "text-white/45")} title={name}>
        {e.label}
      </span>
      {e.state === "active" && e.left !== null && (
        <span className="flex h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-black/60" aria-label="Event resources left">
          <span className="h-full rounded-full bg-zooa-lime" style={{ width: `${(e.left / WORLD_MAP.LEFT_BUCKETS) * 100}%` }} />
        </span>
      )}
    </li>
  );
}

function TileSheetCard({ v, layout, now, onSelect }: { v: HexTileView; layout: HexLayout; now: number; onSelect: (k: string) => void }) {
  // The world DTO's layout (the views were built on it), never the build's default: names, gates, map ids.
  const s = tileSheet(v, layout, now);
  const { choice, setTile } = useWorld();
  const { toast } = useLobby();
  const { mayChoose, block, leader } = useDropRights();
  // A party leader's pick is the party's (WP-7 POST /api/party/tile): members read `Leader: <tile>`.
  const pick = (key: string | null) => {
    setTile(key);
    if (leader) void setPartyTile(key);
  };
  const chosen = choice.tile === v.key;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain pr-1 font-body text-sm text-white/85 [@media(max-height:500px)]:gap-1 [@media(max-height:500px)]:text-xs">
      <div className="flex items-center gap-3 [@media(max-height:500px)]:gap-2">
        {v.open ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={HEX_PLATE[v.tier]}
            alt=""
            width={58}
            height={50}
            decoding="async"
            draggable={false}
            data-sheet-thumb="plate"
            className={clsx(THUMB_SIZE, "object-fill")}
            style={{ clipPath: HEX_CLIP }}
          />
        ) : (
          // Sealed: the map's flat grey hex, no plate — a tier with no open tile costs no download (HW §12.2).
          <svg viewBox="0 0 58 50" aria-hidden data-sheet-thumb="sealed" className={THUMB_SIZE}>
            <polygon points={SEALED_THUMB_POINTS} fill={SEALED_HEX.fill} stroke={SEALED_HEX.stroke} strokeWidth={2} strokeLinejoin="round" />
          </svg>
        )}
        <div className="min-w-0 flex-1">
          <p className="menu-label flex items-baseline gap-2 text-2xl leading-tight tracking-wide text-white [@media(max-height:500px)]:text-lg">
            <span className="truncate">{s.title}</span>
            <span className="shrink-0 text-base" style={{ color: v.color }}>
              {v.tierLabel}
            </span>
          </p>
          <p className="mt-2 text-xs font-bold uppercase tracking-wider text-white/55 [@media(max-height:500px)]:mt-1.5 [@media(max-height:500px)]:text-[0.625rem]">{s.sub}</p>
        </div>
      </div>
      <p className={clsx("text-base font-extrabold tabular-nums [@media(max-height:500px)]:text-sm", v.wipeSoon ? "text-red-300" : "text-white")}>
        {s.wipe}
        {v.open && <span className="ml-2 text-xs font-bold text-white/55">Next wipe at {fmtLocalHm(s.nextWipeAt)}</span>}
      </p>
      {s.entry && (
        <p className={clsx("font-bold tabular-nums", s.entry.tone === "ok" ? "text-zooa-lime" : s.entry.tone === "warn" ? "text-amber-300" : "text-white/50")}>{s.entry.text}</p>
      )}
      {s.dropable && (
        <div className="flex flex-col gap-1.5">
          {mayChoose ? (
            chosen ? (
              <div className="flex items-center gap-2">
                <span className="flex-1 font-extrabold text-zooa-lime">PLAY drops you here</span>
                <button type="button" onClick={() => pick(null)} className="min-h-10 rounded-lg px-2 text-xs font-bold text-white/70 underline underline-offset-4">
                  Use Auto
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => {
                  pick(v.key);
                  toast(leader ? `Your party drops on ${v.name}` : `PLAY drops you on ${v.name}`);
                  // HW §6.9: the chosen tile's map is built ahead (MapWorker), off the lobby's first load.
                  const mapId = layout.byKey.get(v.key)?.mapId;
                  if (mapId) void import("@/game/map-cache").then((m) => m.mapCache.prefetch(mapId)).catch(() => {});
                }}
                className="toon-btn min-h-11 px-4 text-lg tracking-wide"
              >
                <span className="optical-center">Drop here</span>
              </button>
            )
          ) : (
            <p className="rounded-lg bg-black/30 px-2 py-1.5 text-xs font-bold text-white/60">{block}</p>
          )}
        </div>
      )}
      {v.open && (
        <p>
          <span className="text-white/55">Load </span>
          <span className="font-bold">{s.load}</span>
        </p>
      )}
      {s.events.length > 0 && <ul className="flex flex-col gap-1 font-bold">{s.events.map((e, i) => <EventLine key={i} e={e} />)}</ul>}
      {s.boss && (
        <p>
          <span className="text-white/55">Boss </span>
          <span className="font-bold">{s.boss}</span>
        </p>
      )}
      <p>
        <span className="text-white/55">Exit </span>
        <span className={clsx("font-bold", s.exit.kind === "none" ? "text-red-300" : s.exit.kind === "paid" ? "text-amber-300" : "text-zooa-lime")}>{s.exit.text}</span>
        {v.evacLabel && <span className="ml-2 text-xs font-bold text-amber-200">{v.evacLabel}</span>}
      </p>
      {s.neighbours.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {s.neighbours.map((n) => (
            <button
              key={n.key}
              type="button"
              onClick={() => onSelect(n.key)}
              className="min-h-8 rounded-lg border-2 border-black bg-white/10 px-2 text-xs font-extrabold text-white hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zooa-lime [@media(max-height:500px)]:min-h-7 [@media(max-height:500px)]:text-[0.6875rem]"
            >
              → {n.name} <span style={{ color: n.color }}>{n.tierLabel}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-body text-[0.6875rem] font-bold text-white/60">
      {TILE_TIERS.map((t) => (
        <span key={t} className="flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded-sm border border-black" style={{ background: TIER_CSS[t] }} aria-hidden />
          {tierName(t)}
        </span>
      ))}
      <span className="flex items-center gap-1">
        <span className="h-1 w-3 rounded-full bg-zooa-lime" aria-hidden /> Gate
      </span>
    </div>
  );
}

function MapTab() {
  const now = useNow();
  const { hex, me, source, hexError, serverId, servers, choice, setMapOpen } = useWorld();
  useEffect(() => {
    setMapOpen(true);
    return () => setMapOpen(false);
  }, [setMapOpen]);
  const views = useMemo(() => hexTileViews(hex, now, me), [hex, now, me]);
  const layout = useMemo(() => layoutFor(hex?.layoutId), [hex?.layoutId]);
  const rights = useDropRights();
  const target = dropTarget({ hex, now, choice, mayChoose: rights.mayChoose, me, firstRaid: rights.firstRaid, leaderTile: rights.leaderTile, follower: rights.follower });
  const [sel, setSel] = useState<string | null>(null);
  const selected = sel ?? me?.here?.k ?? target.key ?? views.find((v) => v.open && v.tier === 1)?.key ?? views[0]?.key ?? null;
  const view = views.find((v) => v.key === selected) ?? null;
  const banner = raiderWipeBanner(me, now, layout ?? undefined);
  const server = servers?.find((s) => s.id === serverId);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-3 md:p-4 [@media(max-height:500px)]:p-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-body text-xs font-bold text-white/70">
        <span className="font-extrabold text-white">{server?.name ?? (serverId ? worldServerName(serverId) : "World")}</span>
        {hex && (
          <span className="tabular-nums">
            {hex.players}/{hex.capacity} · {OPEN_LEVEL.LEVELS[hex.level]?.name}
          </span>
        )}
        {source === "mock" && <span className="rounded-full bg-amber-300 px-2 py-0.5 text-[0.625rem] font-black uppercase tracking-wider text-black">Preview data</span>}
        {hexError && <span className="text-red-300">Map is stale — retrying</span>}
        <span className="ml-auto hidden sm:block">
          <Legend />
        </span>
      </div>
      {target.stale && (
        <p role="status" className="font-body text-xs font-extrabold text-amber-300">
          {stalePickNote(target.stale.key, target.stale.why, layout ?? undefined)}
        </p>
      )}
      {banner && (
        <p role="status" className="rounded-xl border-2 border-black bg-red-900/80 px-3 py-1.5 font-body text-sm font-extrabold text-white [@media(max-height:500px)]:py-0.5 [@media(max-height:500px)]:text-xs">
          {banner.text} <span className="text-amber-200">Rejoin from PLAY</span>
        </p>
      )}
      <div className="flex min-h-0 flex-1 gap-3 port:flex-col">
        <div className="relative min-h-0 min-w-0 flex-[1.6] rounded-2xl border-[3px] border-black bg-[radial-gradient(circle_at_50%_50%,#1d2638,#0b0f17)] p-1">
          {hex ? (
            <HexMap views={views} layoutId={hex.layoutId} selected={selected} onSelect={setSel} fitOpen />
          ) : (
            <div className="grid h-full place-items-center font-body text-sm font-bold text-white/60">Loading the world…</div>
          )}
        </div>
        <aside className="flex min-h-0 w-full flex-col rounded-2xl border-[3px] border-black bg-black/35 p-3 land:w-[min(20rem,34%)] port:max-h-[45%] [@media(max-height:500px)]:w-[min(15rem,31%)] [@media(max-height:500px)]:p-2 [@media(max-height:500px)]:text-xs">
          {view && layout ? <TileSheetCard key={view.key} v={view} layout={layout} now={now} onSelect={setSel} /> : null}
        </aside>
      </div>
    </div>
  );
}

/** The World panel body (lobby key M). */
export function WorldPanel({ tab, onTab }: { tab: string; onTab: (t: string) => void }) {
  if (tab === "servers") return <ServerPicker onPicked={() => onTab("map")} />;
  return <MapTab />;
}
