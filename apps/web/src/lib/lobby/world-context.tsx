"use client";

/**
 * The lobby's hex world (HW §12.1, §12.2, §12.5): the selected server's world map, the server list, the
 * caller's server data, "where are mine" while the map is open, and the drop choice (server + tile or
 * Auto). One provider under LobbyProvider: the world card preview, the World panel and PLAY read it.
 *
 * The hex world is under the client-config flag (HW §15, WP-7 `features.hex`, polled every CLIENT_CONFIG_POLL_MS):
 * off — or not answered yet — `hexOn` is false, nothing below is fetched and the lobby keeps the Steppe card
 * and PLAY. A map answer `{error:"no_server"}` (a stale server pick) drops the pick back to the default server.
 *
 * Polling (light, the CDN serves the public routes): servers every SERVERS_POLL_MS; the map every
 * HEX_POLL_MS in the menu and HEX_OPEN_POLL_MS while the World panel is open; /hex/me while it is open
 * (HW §12.1) and, map closed, only in the raider's last WORLD_MAP.WIPE_SOON_MS before its wipe (me/world's
 * activeEntry.wipeAt), every HEX_ME_BANNER_POLL_MS — the lobby's wipe banner names the tile (plan §5 p. 413).
 * Server picks: a registered account's go to POST /api/world/server; a guest's or a signed-out viewer's stay
 * on this page (WP-7's picker routes are registered-only) and ride with the join as `server`. Every answer's serverTime feeds the lobby clock (`skew`, adoptServerTime): timers never
 * run on the device clock. Data comes through hex-api.ts (live, or the mock until WP-7 is merged).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { WorldApiError, fetchClientConfig, fetchHexMe, fetchServers, fetchServersMe, fetchWorldHex, selectServer, type SelectServerResult, type WorldApiSource } from "./hex-api";
import { hexFeatureOn, type ClientConfigDto, type WorldHexDto, type WorldHexMeDto, type WorldServerDto, type WorldServersMeDto } from "./hex-dto";
import { WORLD_MAP } from "@extract/shared";
import { useLobby, useNow } from "./lobby-context";
import { usePoll } from "./use-world";
import { publicServersMe, type DropChoice } from "./world-map";

export const HEX_POLL_MS = 15_000;
export const HEX_OPEN_POLL_MS = 5_000;
export const SERVERS_POLL_MS = 60_000;
/** GET /api/client-config: its s-maxage (WP-7 WORLD_MAP.CLIENT_CONFIG_S_MAXAGE_S). */
export const CLIENT_CONFIG_POLL_MS = 60_000;
/** /hex/me with the map closed: only for the lobby wipe banner, in the raider's last minutes. */
export const HEX_ME_BANNER_POLL_MS = 30_000;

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
  /** The client-config flag `features.hex` (HW §15): the lobby's world is the hex world. */
  hexOn: boolean;
  /** /api/client-config has answered at least once (hexOn is decided). */
  configKnown: boolean;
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
  /** Forget the page's server pick (and its tile): a join refused it (server_full / server_closed / no_server). */
  clearServer: () => void;
  /** The World panel is open: faster map polls and /hex/me. */
  setMapOpen: (open: boolean) => void;
  reloadHex: () => Promise<void>;
}

const WorldCtx = createContext<WorldValue | null>(null);

export function WorldProvider({ active = true, children }: { active?: boolean; children: React.ReactNode }) {
  const { user, visible, adoptServerTime, me: lobbyMe } = useLobby();
  const signedIn = Boolean(user);
  /** A registered account (not a guest): the picker's routes are theirs (WP-7 registeredOnly). */
  const registered = Boolean(user && !user.isGuest);
  const [choice, setChoice] = useState<DropChoice>({ server: null, tile: null });
  useEffect(() => setChoice(readChoice()), []);

  const [config, setConfig] = useState<ClientConfigDto | null>(null);
  const loadConfig = useCallback(async () => {
    try {
      setConfig((await fetchClientConfig()).data);
    } catch {
      /* keep the last answer (none yet: the Steppe lobby) */
    }
  }, []);
  usePoll(() => void loadConfig(), CLIENT_CONFIG_POLL_MS, visible && active, "config");
  const hexOn = hexFeatureOn(config);
  // A Poller fetches once on mount whatever its `active`: the loaders below do nothing while the flag is off,
  // and the flag in each poll key refetches the moment it turns on.
  const hexOnRef = useRef(hexOn);
  hexOnRef.current = hexOn;

  const [servers, setServers] = useState<WorldServerDto[] | null>(null);
  const [serversMe, setServersMe] = useState<WorldServersMeDto | null>(null);
  const [hex, setHex] = useState<WorldHexDto | null>(null);
  const [source, setSource] = useState<WorldApiSource | null>(null);
  const [fails, setFails] = useState(0);
  const [me, setMe] = useState<WorldHexMeDto | null>(null);
  const [mapOpen, setMapOpen] = useState(false);

  const serverId = choice.server ?? serversMe?.selected ?? serversMe?.recommended ?? servers?.find((s) => s.status === "open")?.id ?? null;
  const live = visible && active && hexOn;

  const loadServers = useCallback(async () => {
    if (!hexOnRef.current) return;
    try {
      // A guest or a signed-out viewer has no servers/me (WP-7 registeredOnly): the list's public default.
      const [list, mine] = await Promise.all([fetchServers(), registered ? fetchServersMe() : null]);
      setServers(list.data);
      setServersMe(mine ? mine.data : publicServersMe(list.data));
    } catch {
      /* keep the last answer */
    }
  }, [registered]);
  usePoll(() => void loadServers(), SERVERS_POLL_MS, live, `${user?.id ?? "anon"}:${hexOn}`);

  const seq = useRef(0);
  const reloadHex = useCallback(async () => {
    if (!serverId || !hexOnRef.current) return;
    const my = ++seq.current;
    try {
      const r = await fetchWorldHex(serverId, Date.now());
      if (my !== seq.current) return;
      adoptServerTime(r.data.serverTime, r.age);
      setHex(r.data);
      setSource(r.source);
      setFails(0);
    } catch (err) {
      if (my !== seq.current) return;
      // `{error:"no_server"}`: the picked server is gone (a stale sessionStorage pick): back to the default one.
      if (err instanceof WorldApiError && err.code === "no_server" && choice.server === serverId) {
        setChoice(() => {
          const next = { server: null, tile: null };
          writeChoice(next);
          return next;
        });
        return;
      }
      setFails((f) => f + 1);
    }
  }, [serverId, choice.server, adoptServerTime]);
  usePoll(() => void reloadHex(), mapOpen ? HEX_OPEN_POLL_MS : HEX_POLL_MS, live && serverId !== null, `${serverId}:${hexOn}`);

  // The raider is still on a tile and its wipe is close: the lobby banner needs the tile (HW §12.2). The
  // minute tick re-evaluates the window; before it, /hex/me is not asked with the map closed (HW §12.1).
  const ae = lobbyMe?.activeEntry;
  // The lobby clock (server time); the window opens a minute early so the banner has its tile at 5:00.
  const now = useNow();
  const bannerWindow = Boolean(ae?.rejoinable && ae.wipeAt > 0 && ae.wipeAt - now <= WORLD_MAP.WIPE_SOON_MS + 60_000);
  const wantMe = (mapOpen || bannerWindow) && signedIn && hexOn;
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
  usePoll(() => void loadMe(), mapOpen ? HEX_OPEN_POLL_MS : HEX_ME_BANNER_POLL_MS, live && wantMe, `${user?.id ?? ""}:${wantMe}:${mapOpen}`);

  const setTile = useCallback((tile: string | null) => {
    setChoice((c) => {
      const next = { ...c, tile };
      writeChoice(next);
      return next;
    });
  }, []);

  const pickServer = useCallback(
    async (id: string) => {
      const r = registered ? await selectServer(id) : ({ ok: true } as const);
      if (r.ok) {
        // A map request of the previous server still in flight must not land under the new one.
        seq.current++;
        setChoice(() => {
          const next = { server: id, tile: null };
          writeChoice(next);
          return next;
        });
        setHex(null);
        if (registered) void loadServers();
      }
      return r;
    },
    [registered, loadServers],
  );

  const clearServer = useCallback(() => {
    // A map request for the refused server still in flight must not land under the default one.
    seq.current++;
    setChoice(() => {
      const next = { server: null, tile: null };
      writeChoice(next);
      return next;
    });
    void loadServers();
  }, [loadServers]);

  const value = useMemo<WorldValue>(
    () => ({ hexOn, configKnown: config !== null, hex, source, hexError: fails >= 2, servers, serversMe, me, serverId, choice, setTile, pickServer, clearServer, setMapOpen, reloadHex }),
    [hexOn, config, hex, source, fails, servers, serversMe, me, serverId, choice, setTile, pickServer, clearServer, reloadHex],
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
