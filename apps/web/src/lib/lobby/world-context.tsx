"use client";

/**
 * The lobby's hex world (HW §12.1, §12.2, §12.5): the selected server's world map, the server list, the
 * caller's server data, "where are mine" while the map is open, and the drop choice (server + tile or
 * Auto). One provider under LobbyProvider: the world card preview, the World panel and PLAY read it.
 *
 * Polling (light, the CDN serves the public routes): servers every SERVERS_POLL_MS; the map every
 * HEX_POLL_MS in the menu and HEX_OPEN_POLL_MS while the World panel is open; /hex/me only while it is
 * open (HW §12.1). Every answer's serverTime feeds the lobby clock (`skew`, adoptServerTime): timers never
 * run on the device clock. Data comes through hex-api.ts (live, or the mock until WP-7 is merged).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { fetchHexMe, fetchServers, fetchServersMe, fetchWorldHex, selectServer, type SelectServerResult, type WorldApiSource } from "./hex-api";
import type { WorldHexDto, WorldHexMeDto, WorldServerDto, WorldServersMeDto } from "./hex-dto";
import { useLobby } from "./lobby-context";
import { usePoll } from "./use-world";
import type { DropChoice } from "./world-map";

export const HEX_POLL_MS = 15_000;
export const HEX_OPEN_POLL_MS = 5_000;
export const SERVERS_POLL_MS = 60_000;

const CHOICE_KEY = "spoils.drop";

function readChoice(): DropChoice {
  try {
    const raw = window.sessionStorage.getItem(CHOICE_KEY);
    const v = raw ? (JSON.parse(raw) as Partial<DropChoice>) : null;
    return {
      server: typeof v?.server === "string" && /^[a-z0-9]{1,16}$/.test(v.server) ? v.server : null,
      tile: typeof v?.tile === "string" && /^-?\d{1,2},-?\d{1,2}$/.test(v.tile) ? v.tile : null,
    };
  } catch {
    return { server: null, tile: null };
  }
}

function writeChoice(c: DropChoice): void {
  try {
    window.sessionStorage.setItem(CHOICE_KEY, JSON.stringify(c));
  } catch {
    /* private mode: the choice lives for this page only */
  }
}

export interface WorldValue {
  /** The map of the shown server; null until the first answer. */
  hex: WorldHexDto | null;
  /** Where the data came from (mock until WP-7's routes exist). */
  source: WorldApiSource | null;
  /** The last map request failed twice in a row (the last good map is kept). */
  hexError: boolean;
  servers: WorldServerDto[] | null;
  serversMe: WorldServersMeDto | null;
  /** /api/world/hex/me while the map is open or the raider is still on a tile (null otherwise or signed out). */
  me: WorldHexMeDto | null;
  /** The server the map shows: the choice, else the account's selection, else the recommended one. */
  serverId: string | null;
  choice: DropChoice;
  /** Pick a T1 tile (null = Auto). */
  setTile: (tile: string | null) => void;
  /** Pick a server (POST /api/world/server); resets the tile. */
  pickServer: (serverId: string) => Promise<SelectServerResult>;
  /** The World panel is open: faster map polls and /hex/me. */
  setMapOpen: (open: boolean) => void;
  reloadHex: () => Promise<void>;
}

const WorldCtx = createContext<WorldValue | null>(null);

export function WorldProvider({ active = true, children }: { active?: boolean; children: React.ReactNode }) {
  const { user, visible, adoptServerTime, me: lobbyMe } = useLobby();
  // The raider is still on a tile: /hex/me also feeds the lobby's wipe banner (HW §12.2), map open or not.
  const raidLive = Boolean(lobbyMe?.activeEntry?.rejoinable);
  const signedIn = Boolean(user);
  const [choice, setChoice] = useState<DropChoice>({ server: null, tile: null });
  useEffect(() => setChoice(readChoice()), []);

  const [servers, setServers] = useState<WorldServerDto[] | null>(null);
  const [serversMe, setServersMe] = useState<WorldServersMeDto | null>(null);
  const [hex, setHex] = useState<WorldHexDto | null>(null);
  const [source, setSource] = useState<WorldApiSource | null>(null);
  const [fails, setFails] = useState(0);
  const [me, setMe] = useState<WorldHexMeDto | null>(null);
  const [mapOpen, setMapOpen] = useState(false);

  const serverId = choice.server ?? serversMe?.selected ?? serversMe?.recommended ?? servers?.find((s) => s.status === "open")?.id ?? null;
  const live = visible && active;

  const loadServers = useCallback(async () => {
    try {
      const [list, mine] = await Promise.all([fetchServers(), fetchServersMe(signedIn)]);
      setServers(list.data);
      setServersMe(mine.data);
    } catch {
      /* keep the last answer */
    }
  }, [signedIn]);
  usePoll(() => void loadServers(), SERVERS_POLL_MS, live, user?.id ?? "anon");

  const seq = useRef(0);
  const reloadHex = useCallback(async () => {
    if (!serverId) return;
    const my = ++seq.current;
    try {
      const r = await fetchWorldHex(serverId, Date.now());
      if (my !== seq.current) return;
      adoptServerTime(r.data.serverTime, r.age);
      setHex(r.data);
      setSource(r.source);
      setFails(0);
    } catch {
      if (my === seq.current) setFails((f) => f + 1);
    }
  }, [serverId, adoptServerTime]);
  usePoll(() => void reloadHex(), mapOpen ? HEX_OPEN_POLL_MS : HEX_POLL_MS, live && serverId !== null, serverId);

  const wantMe = (mapOpen || raidLive) && signedIn;
  const loadMe = useCallback(async () => {
    if (!wantMe) {
      setMe(null);
      return;
    }
    try {
      const r = await fetchHexMe(true, Date.now());
      setMe(r.data);
    } catch {
      /* keep */
    }
  }, [wantMe]);
  usePoll(() => void loadMe(), mapOpen ? HEX_OPEN_POLL_MS : HEX_POLL_MS, live && wantMe, `${user?.id ?? ""}:${wantMe}`);

  const setTile = useCallback((tile: string | null) => {
    setChoice((c) => {
      const next = { ...c, tile };
      writeChoice(next);
      return next;
    });
  }, []);

  const pickServer = useCallback(
    async (id: string) => {
      const r = signedIn ? await selectServer(id) : ({ ok: true } as const);
      if (r.ok) {
        setChoice(() => {
          const next = { server: id, tile: null };
          writeChoice(next);
          return next;
        });
        setHex(null);
        if (signedIn) void loadServers();
      }
      return r;
    },
    [signedIn, loadServers],
  );

  const value = useMemo<WorldValue>(
    () => ({ hex, source, hexError: fails >= 2, servers, serversMe, me, serverId, choice, setTile, pickServer, setMapOpen, reloadHex }),
    [hex, source, fails, servers, serversMe, me, serverId, choice, setTile, pickServer, reloadHex],
  );
  return <WorldCtx.Provider value={value}>{children}</WorldCtx.Provider>;
}

export function useWorld(): WorldValue {
  const v = useContext(WorldCtx);
  if (!v) throw new Error("useWorld outside WorldProvider");
  return v;
}

/** useWorld when a provider may be missing (the battle screen's World tab mounts its own fetch). */
export function useWorldMaybe(): WorldValue | null {
  return useContext(WorldCtx);
}
