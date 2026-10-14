"use client";

/**
 * The M overlay's `Tile | World` tabs on a hex tile (docs/HEX_WORLD.md §12.3, §7.7). Tile is the canvas
 * map (game/fullmap.ts); World is the lobby's <HexMap> over it: every tile's wipe timer, load and events
 * on the server clock, the `You` pin on this room's tile, party mates on theirs and the guildmates badges as in
 * the lobby. /api/world/hex and /api/world/hex/me (guild counts, this raider's tile and wipe) are polled every
 * WORLD_MAP.RAID_HEX_POLL_MS and /api/party/where every WORLD_MAP.PARTY_WHERE_POLL_MS — only while the World
 * tab is open. Mock data carries the lobby's `Preview data` mark. Tab targets are 44 px (phones).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { WORLD_MAP } from "@extract/shared";
import type { HudStore } from "@/game/hud";
import type { HudSnapshot } from "@/game/types";
import { fetchHexMe, fetchPartyWhere, fetchWorldHex, type WorldApiSource } from "@/lib/lobby/hex-api";
import type { WorldHexDto, WorldHexMeDto } from "@/lib/lobby/hex-dto";
import { hexSkewMs, hexTileViews, raidWorldMe } from "@/lib/lobby/world-map";
import { HexMap } from "./menu/hex-map";
import { useHud } from "./hud";

const slice = (s: HudSnapshot) => (s.mapOpen === true && s.hexTile ? s.hexTile : null);

export function RaidWorldMap({ store, serverId }: { store: HudStore; serverId: string }) {
  const tile = useHud(store, slice);
  const [tab, setTab] = useState<"tile" | "world">("tile");
  const [hex, setHex] = useState<WorldHexDto | null>(null);
  const [source, setSource] = useState<WorldApiSource | null>(null);
  const [skew, setSkew] = useState(0);
  // The polls read the latest skew (a closure would keep the first one for as long as the tab stays open).
  const skewRef = useRef(0);
  const [party, setParty] = useState<WorldHexMeDto["party"]>([]);
  const [mine, setMine] = useState<Pick<WorldHexMeDto, "here" | "guild"> | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const open = tile !== null && tab === "world";

  // Back to Tile whenever the map closes.
  useEffect(() => {
    if (tile === null) setTab("tile");
  }, [tile]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const load = async () => {
      try {
        const r = await fetchWorldHex(serverId, Date.now() + skewRef.current);
        if (!alive) return;
        setHex(r.data);
        setSource(r.source);
        const k = hexSkewMs(r.data.serverTime, Number(r.age ?? 0), Date.now());
        skewRef.current = k;
        setSkew(k);
      } catch {
        /* keep the last map */
      }
    };
    // The lobby's badges (guildmates per tile) and this raider's own tile with its wipe: /hex/me, while open.
    const loadMine = async () => {
      try {
        const r = await fetchHexMe(true, Date.now() + skewRef.current);
        if (alive) setMine({ here: r.data.here, guild: r.data.guild });
      } catch {
        /* keep */
      }
    };
    const loadParty = async () => {
      try {
        const r = await fetchPartyWhere(Date.now() + skewRef.current);
        if (alive) setParty(r.data.members);
      } catch {
        /* keep */
      }
    };
    void load();
    void loadMine();
    void loadParty();
    const a = window.setInterval(() => {
      void load();
      void loadMine();
    }, WORLD_MAP.RAID_HEX_POLL_MS);
    const b = window.setInterval(() => void loadParty(), WORLD_MAP.PARTY_WHERE_POLL_MS);
    const c = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      alive = false;
      window.clearInterval(a);
      window.clearInterval(b);
      window.clearInterval(c);
    };
  }, [open, serverId]);

  const me = useMemo<WorldHexMeDto | null>(() => (tile ? raidWorldMe(tile, mine, party) : null), [tile, mine, party]);
  const views = useMemo(() => (open ? hexTileViews(hex, now + skew, me) : []), [open, hex, now, skew, me]);

  if (tile === null) return null;
  return (
    <>
      <div className="pointer-events-auto absolute left-1/2 top-[calc(0.5rem+var(--safe-t,0px))] z-30 flex -translate-x-1/2 gap-1 rounded-2xl border-[3px] border-black bg-[#121722]/95 p-1" role="tablist" aria-label="Map">
        {(["tile", "world"] as const).map((t) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={clsx(
              "min-h-11 min-w-[5.5rem] rounded-xl px-4 font-body text-sm font-extrabold uppercase tracking-wider focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70",
              tab === t ? "bg-zooa-lime text-black" : "text-white/80 hover:bg-white/10",
            )}
          >
            {t === "tile" ? "Tile" : "World"}
          </button>
        ))}
      </div>
      {open && (
        <div className="pointer-events-auto absolute inset-0 z-20 bg-[#0b0f17]/95 pb-3 pl-[calc(0.75rem+var(--safe-l,0px))] pr-[calc(0.75rem+var(--safe-r,0px))] pt-16">
          {source === "mock" && (
            <span className="pointer-events-none absolute right-[calc(0.75rem+var(--safe-r,0px))] top-4 z-10 rounded-full bg-amber-300 px-2 py-0.5 font-body text-[0.625rem] font-black uppercase tracking-wider text-black">
              Preview data
            </span>
          )}
          {hex ? (
            <HexMap views={views} layoutId={hex.layoutId} selected={tile} fitOpen label="World map" />
          ) : (
            <div className="grid h-full place-items-center font-body text-sm font-bold text-white/60">Loading the world…</div>
          )}
        </div>
      )}
    </>
  );
}
