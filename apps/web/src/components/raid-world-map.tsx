"use client";

/**
 * The M overlay's `Tile | World` tabs on a hex tile (docs/HEX_WORLD.md §12.3, §7.7). Tile is the canvas
 * map (game/fullmap.ts); World is the lobby's <HexMap> over it: every tile's wipe timer, load and events
 * on the server clock, the `You` pin on this room's tile and party mates on theirs. /api/world/hex is
 * polled every WORLD_MAP.RAID_HEX_POLL_MS and /api/party/where every WORLD_MAP.PARTY_WHERE_POLL_MS — only
 * while the World tab is open. Tab targets are 44 px (phones).
 */
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { WORLD_MAP } from "@extract/shared";
import type { HudStore } from "@/game/hud";
import type { HudSnapshot } from "@/game/types";
import { fetchPartyWhere, fetchWorldHex } from "@/lib/lobby/hex-api";
import type { WorldHexDto, WorldHexMeDto } from "@/lib/lobby/hex-dto";
import { hexSkewMs, hexTileViews } from "@/lib/lobby/world-map";
import { HexMap } from "./menu/hex-map";
import { useHud } from "./hud";

const slice = (s: HudSnapshot) => (s.mapOpen === true && s.hexTile ? s.hexTile : null);

export function RaidWorldMap({ store, serverId }: { store: HudStore; serverId: string }) {
  const tile = useHud(store, slice);
  const [tab, setTab] = useState<"tile" | "world">("tile");
  const [hex, setHex] = useState<WorldHexDto | null>(null);
  const [skew, setSkew] = useState(0);
  const [party, setParty] = useState<WorldHexMeDto["party"]>([]);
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
        const r = await fetchWorldHex(serverId, Date.now() + skew);
        if (!alive) return;
        setHex(r.data);
        setSkew(hexSkewMs(r.data.serverTime, Number(r.age ?? 0), Date.now()));
      } catch {
        /* keep the last map */
      }
    };
    const loadParty = async () => {
      try {
        const r = await fetchPartyWhere(Date.now());
        if (alive) setParty(r.data.members);
      } catch {
        /* keep */
      }
    };
    void load();
    void loadParty();
    const a = window.setInterval(() => void load(), WORLD_MAP.RAID_HEX_POLL_MS);
    const b = window.setInterval(() => void loadParty(), WORLD_MAP.PARTY_WHERE_POLL_MS);
    const c = window.setInterval(() => setNow(Date.now()), 1000);
    return () => {
      alive = false;
      window.clearInterval(a);
      window.clearInterval(b);
      window.clearInterval(c);
    };
    // skew only seeds the mock clock; the polls restart when the tab opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, serverId]);

  const me = useMemo<WorldHexMeDto | null>(() => (tile ? { here: { k: tile, wipeAt: 0, state: "active" }, party, guild: {} } : null), [tile, party]);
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
