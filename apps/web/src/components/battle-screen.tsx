"use client";

import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import type { Room } from "colyseus.js";
import {
  BattleState,
  ROOMS,
  S2C,
  WORLD,
  WORLD_JOIN_ERR,
  generateMap,
  hexLayout,
  mapHash,
  parseHexMapId,
  tierName,
  type BattleJoinOptions,
  type JoinTicket,
  type JoinedMsg,
  type MapData,
  type MatchSummaryMsg,
  type OutcomeMsg,
} from "@extract/shared";
import { getColyseusClient } from "@/lib/colyseus";
import { CrossingCard } from "./crossing-card";
import { joinRoomById } from "@/lib/room-join";
import { describeJoinFailure, describeRoomExit, errorCodeAndReason, reloadForNewVersion, type RoomExit } from "@/lib/room-exit";
import { createHudStore, shallowEqual, type HudStore } from "@/game/hud";
import type { GameRendererApi, HudSnapshot, PanelActions, RendererOptions } from "@/game/types";
import { createRoomInventoryClient } from "@/game/inventory-client";
import { mapCache } from "@/game/map-cache";
import { markCrossing } from "@/game/crossing";
import { CLIENT_PROTOCOL_V, DEFAULT_SERVER_ID, HOP_PROTOCOL, isTransitMsg, leaveAfterTransit, ticketWorldId, type JoinHexDto, type TransitMsg } from "@/lib/lobby/hex-dto";
import { RaidWorldMap } from "./raid-world-map";
import { FirstCrossingPanel } from "./first-crossing-panel";
import { cineExitOf, outcomeHoldMs } from "@/game/outcome-hold";
import { warmSpritesFor } from "@/game/sprite-cache";
import { shouldUseTouch } from "@/game/touch-mode";
import { Hud, useHud } from "./hud";
import { InventoryOverlay } from "./inventory/inventory-overlay";
import { MatchOutcomeOverlay } from "./match-outcome-overlay";
import { ReplayOverlay, SpectateBar, nextMateKey } from "./spectate-replay";
import { writeLastRaidSeen } from "@/lib/lobby/news-seen";
import { RECONNECT, fetchRejoinTicket, reconnectDelayMs, rejoinStepAfter, shouldAutoReconnect } from "@/lib/lobby/reconnect";
import { TutorialOverlay } from "./tutorial-overlay";
import { GfxNotices } from "./gfx-notice";
import { useTouchMode } from "./use-touch-mode";
import { RotateOverlay, usePortrait } from "./rotate-overlay";
import { useBackTrap } from "./use-back-trap";
import { reloadOnChunkError } from "@/lib/chunk-reload";
import { keepLandscape } from "@/game/orientation";
import { LEAVE_RAID_NOTE, backPressAction, dropInClockMs } from "@/lib/raid-screen";

interface Props {
  ticket: JoinTicket;
  battleRoomId: string;
  nickname: string;
  onLeave: () => void;
  /**
   * Optional: the join was refused with a "retry" reason (RoomExit.action). The menu runs
   * /api/world/join again for a fresh ticket. "exit_settling" calls it at once (the menu waits 2 s,
   * at most 5 times); other retry reasons offer a "Try again" button. Without it only "Back to lobby".
   */
  onRetry?: (exit: RoomExit) => void;
  /** Registered player (guests earn no XP): the HUD shows the extract XP timer. */
  earnsXp?: boolean;
  /**
   * The map's wipe on this device's clock (the join answer's wipeAt, lib/raid-screen.ts localWipeAt):
   * the wipe pill counts down to it while "Dropping in…" runs. Missing = the pill waits for the map.
   */
  wipeAt?: number;
  /** The result screen's "Play again": back to the menu, which presses PLAY for the player. */
  onPlayAgain?: () => void;
  /**
   * Hex world (WP-7 `WorldJoinResponse.hex`): the tile's map id and hash, the host path. The ticket carries
   * only worldId / tileKey / protoV; null / absent = the Steppe (bare game-server URL, the Steppe's hash).
   */
  hex?: JoinHexDto | null;
}

const EMPTY_HUD: HudSnapshot = {
  phase: "drop",
  clockMs: 0,
  durationMs: WORLD.MAP_MS,
  extractOpenAtMs: WORLD.EXTRACT_ARM_MS,
  wipeWarn: 0,
  boss: null,
  enteredAtMs: 0,
  self: null,
  aliveCount: 0,
  totalPlayers: 0,
  nearestExtract: null,
  extracts: [],
  interactHint: null,
  killFeed: [],
  pingMs: null,
};

/** What an in-raid overlay (inventory, search panel, full map) gets once the room is joined. */
export interface BattleOverlayContext {
  room: Room<BattleState>;
  /** The local player's key in state.self (S2C.JOINED), null until known. */
  selfKey: () => string | null;
  /** The static map once the renderer built it. */
  map: () => MapData | null;
  hud: HudStore;
}

export interface BattleOverlayInstance {
  node: ReactNode;
  /** True while the overlay owns the mouse (no fire, aim frozen). */
  isInputBlocked?(): boolean;
  /** Panel keys the game input forwards (Tab / T / Esc / M). */
  panelActions?: PanelActions;
  dispose?(): void;
}

export interface BattleOverlay {
  id: string;
  create(ctx: BattleOverlayContext): BattleOverlayInstance;
}

/**
 * In-raid overlays mounted over the canvas (the `<OverlaySlot>` of the critique). Feature lanes
 * register here at the integration step (e.g. the inventory overlay: createRoomInventoryClient +
 * <InventoryOverlay client/>), so they never edit the screen or the renderer themselves.
 */
export const BATTLE_OVERLAYS: BattleOverlay[] = [
  {
    // Tab inventory + search panel. Keys arrive through the renderer's input (panelActions), so
    // bindInventoryHotkeys is NOT used here (it would toggle twice).
    id: "inventory",
    create(ctx) {
      const client = createRoomInventoryClient(ctx.room, {
        selfKey: ctx.selfKey,
        containers: () => ctx.map()?.containers ?? null,
      });
      return {
        node: <InventoryOverlay client={client} />,
        isInputBlocked: client.isBlocking,
        panelActions: {
          toggleInventory: client.toggle,
          // T outside a search would only toast "not searching".
          takeAll: () => {
            if (client.getSnapshot().search) client.takeAll();
          },
          closePanel: () => void client.escape(),
        },
        dispose: client.dispose,
      };
    },
  },
];

/** mapHash of the v2 map, sent on join so the server can log generator drift (computed once). */
let steppeHash: string | null = null;
/** The Steppe's hash (generateMap, memoised there), "" when the build throws. */
function steppeMapHash(): string {
  if (steppeHash === null) {
    try {
      steppeHash = mapHash(generateMap("steppe"));
    } catch {
      steppeHash = "";
    }
  }
  return steppeHash;
}

/**
 * The hash of the map this client will draw, sent on join (WP-7 refuses a mismatch with 409 map_mismatch):
 * on a hex tile (`WorldJoinResponse.hex`) the client's own build — made now, beside the sprite warm-up, when
 * the lobby did not prepare it (Auto, guests, newcomers) — never the answer's hash echoed back; else the
 * Steppe's. A tile this page cannot build reads as the server's `map_mismatch` (the page is older than the
 * world: reload once).
 */
async function clientMapHash(hex: JoinHexDto | null): Promise<string> {
  if (!hex?.mapId) return steppeMapHash();
  try {
    return await mapCache.ownHash(hex.mapId);
  } catch (err) {
    console.warn(`[battle] tile map ${hex.mapId} did not build`, err);
    throw Object.assign(new Error(`${WORLD_JOIN_ERR.MAP_MISMATCH}:${hex.mapHash}`), { code: 409 });
  }
}

/** The host path of a hex room (`/h1`) from the join answer, null on the Steppe (the bare game-server URL). */
export function joinHostPath(hex: JoinHexDto | null): string | null {
  return hex?.hostPath ? hex.hostPath : null;
}

/** WebSocket "abnormal closure": a failed hop reads as a lost connection (the reconnect path). */
const CLOSE_ABNORMAL = 1006;

/** "Ridgeback · T2" for the Crossing… card (layout), the key when the layout does not know it. */
function transitDestName(t: TransitMsg): string {
  const hex = parseHexMapId(t.mapId);
  try {
    const tile = hex ? hexLayout(hex.layoutId).byKey.get(t.tileKey) : undefined;
    return tile ? `${tile.name} · ${tierName(tile.tier)}` : t.tileKey;
  } catch {
    return t.tileKey;
  }
}

interface BattleCallbacks {
  hud: HudStore;
  onHud: (s: HudSnapshot) => void;
  onOutcome: (o: OutcomeMsg) => void;
  onSettled: (p: MatchSummaryMsg) => void;
  onOverlays: (nodes: Array<{ id: string; node: ReactNode }>) => void;
  /** The room closed on us; `exit` explains a kick (e.g. JOINED_ELSEWHERE), null = plain close. */
  onDisconnect: (exit: RoomExit | null) => void;
  onError: (exit: RoomExit) => void;
  /** S2C.JOINED arrived: the raider is on the map with this connection. */
  onJoined?: () => void;
  /** The screen itself holds the mouse (the leave question): no fire, aim frozen. */
  inputBlocked?: () => boolean;
  /** Hex hop: `Crossing…` toward this tile ("Ridgeback · T2"), null once B is drawn (or the hop failed). */
  onCrossing?: (dest: string | null) => void;
}

/**
 * Joins the battle room and boots the renderer. Lives outside React so a StrictMode
 * mount → unmount → mount cycle does not join the room twice (see the effect below).
 *
 * Hex hop (docs/HEX_WORLD.md §7.6 step 6–8, §12.3): room A sends S2C.TRANSIT and closes with
 * CLOSE_TRANSIT (not a connection loss, not an outcome). The session then joins room B on its host path
 * with the one-time transit ticket and the hash of B's map (built ahead by the map cache), hands the
 * Pixi Application over (GameRenderer.switchRoom — the fallback is a fresh renderer, safe because the
 * arrival shield waits for C2S.READY), re-creates the overlays for B and sends C2S.READY after B's first
 * frame. A failed hop falls into the reconnect path: the rejoin by hop state lands in B (or back in A).
 */
function startBattle(mountEl: HTMLElement, ticket: JoinTicket, battleRoomId: string, cb: BattleCallbacks, hex: JoinHexDto | null = null) {
  let disposed = false;
  let room: Room<BattleState> | null = null;
  let renderer: GameRendererApi | null = null;
  let Renderer: (new (o: RendererOptions) => GameRendererApi) | null = null;
  let selfKey: string | null = null;
  // The wipe close (CLOSE_CODES.WIPED) is benign once the player has a result on screen.
  let hadOutcome = false;
  /** The committed hop of the room we are leaving (S2C.TRANSIT), until its CLOSE_TRANSIT. */
  let transit: TransitMsg | null = null;
  const overlays: BattleOverlayInstance[] = [];

  const disposeOverlays = () => {
    for (const o of overlays.splice(0)) {
      try {
        o.dispose?.();
      } catch {
        /* best effort */
      }
    }
  };

  /** Message handlers of one room (A, then B after each hop). */
  const wire = (joined: Room<BattleState>) => {
    // JOINED arrives right after the join, long before the renderer module has loaded.
    joined.onMessage(S2C.JOINED, (msg: JoinedMsg) => {
      if (typeof msg?.selfKey === "string" && msg.selfKey) selfKey = msg.selfKey;
      cb.onJoined?.();
    });
    joined.onMessage(S2C.OUTCOME, (msg: OutcomeMsg) => {
      hadOutcome = true;
      cb.onOutcome(msg);
    });
    joined.onMessage(S2C.SETTLED, (msg: MatchSummaryMsg) => cb.onSettled(msg));
    // Party mates' positions (S2C.PARTY, ~2 Hz) start before the renderer module has loaded; the
    // renderer adds its own handler (game/party.ts). This one only keeps the console quiet.
    joined.onMessage(S2C.PARTY, () => {});
    joined.onMessage(HOP_PROTOCOL.TRANSIT, (msg: TransitMsg) => {
      if (!isTransitMsg(msg)) return;
      transit = msg;
      cb.onCrossing?.(transitDestName(msg));
      mapCache.prefetch(msg.mapId);
    });
    joined.onLeave((code, reason) => {
      if (disposed || room !== joined) return;
      const t = transit;
      transit = null;
      if (leaveAfterTransit(code, t) === "hop") {
        void hopTo(t!);
        return;
      }
      // A TRANSIT this room never closed with (the socket dropped first): void — the card goes, the reconnect's
      // rejoin by hop state takes the raider to B.
      if (t) cb.onCrossing?.(null);
      cb.onDisconnect(describeRoomExit(code, reason, { hadOutcome }));
    });
  };

  /** Overlays of one room (the inventory client is bound to its room). */
  const createOverlays = (joined: Room<BattleState>) => {
    disposeOverlays();
    const ctx: BattleOverlayContext = {
      room: joined,
      selfKey: () => selfKey ?? renderer?.selfKey?.() ?? null,
      map: () => renderer?.map?.() ?? null,
      hud: cb.hud,
    };
    for (const o of BATTLE_OVERLAYS) {
      try {
        overlays.push(o.create(ctx));
      } catch (err) {
        console.error(`[battle] overlay ${o.id} failed`, err);
      }
    }
    cb.onOverlays(overlays.map((o, i) => ({ id: BATTLE_OVERLAYS[i]?.id ?? String(i), node: o.node })));
  };

  const rendererOpts = (): Omit<RendererOptions, "room"> => {
    // First overlay that handles a panel key wins.
    const panel = (k: keyof PanelActions) => () => {
      for (const o of overlays) {
        const f = o.panelActions?.[k];
        if (f) return f();
      }
    };
    // Only forward a key some overlay handles: an unhandled M must stay with the map system.
    const has = (k: keyof PanelActions) => overlays.some((o) => o.panelActions?.[k]);
    return {
      mountEl,
      onHud: cb.onHud,
      selfKey: () => selfKey,
      isInputBlocked: () => cb.inputBlocked?.() === true || overlays.some((o) => o.isInputBlocked?.() === true),
      panelActions: overlays.some((o) => o.panelActions)
        ? {
            toggleInventory: panel("toggleInventory"),
            takeAll: has("takeAll") ? panel("takeAll") : undefined,
            closePanel: panel("closePanel"),
            toggleMap: has("toggleMap") ? panel("toggleMap") : undefined,
          }
        : undefined,
    };
  };

  /** HW §7.6 step 7: C → B on B's host path, the same Application (switchRoom), READY after B's first frame. */
  const hopTo = async (t: TransitMsg) => {
    try {
      selfKey = null;
      // The worker usually built it during the channel; a miss builds it now, under `Crossing…`. The hash is
      // this client's own: a build that fails is a failed hop (the reconnect path), never TRANSIT's hash echoed.
      const ownHash = await mapCache.ownHash(t.mapId);
      if (disposed) return;
      // A hop stays on this world server (its tiles share one public address): the join's world id.
      const client = await getColyseusClient(t.hostPath, hex?.worldId ?? ticketWorldId(ticket));
      const options = {
        ticket: t.ticket as JoinTicket,
        mapHash: ownHash,
        protoV: CLIENT_PROTOCOL_V,
        ...(shouldUseTouch() ? { touch: true } : {}),
      } as BattleJoinOptions;
      const joined = await joinRoomById(client, t.roomId, options, BattleState);
      if (disposed) {
        void joined.leave().catch(() => {});
        return;
      }
      if (joined.name && joined.name !== ROOMS.BATTLE) {
        // The same guard as the first join: never feed a non-battle state to the renderer.
        void joined.leave().catch(() => {});
        throw new Error(`unexpected_room_${joined.name}`);
      }
      room = joined;
      wire(joined);
      createOverlays(joined);
      markCrossing();
      const prev = renderer;
      let next: GameRendererApi;
      try {
        next = prev?.switchRoom ? prev.switchRoom(joined, rendererOpts()) : (prev?.stop(), new Renderer!({ ...rendererOpts(), room: joined }));
      } catch (err) {
        console.warn("[battle] switchRoom failed, fresh renderer", err);
        prev?.stop();
        next = new Renderer!({ ...rendererOpts(), room: joined });
      }
      renderer = next;
      await next.start();
      // The arrival shield counts SHIELD_READY_MS from READY: send it once B's first frame is drawn.
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          try {
            if (!disposed && room === joined) joined.send(HOP_PROTOCOL.READY, {});
          } catch {
            /* the room closed meanwhile */
          }
        }),
      );
      cb.onCrossing?.(null);
    } catch (e) {
      if (disposed) return;
      cb.onCrossing?.(null);
      const { code, reason } = errorCodeAndReason(e);
      console.warn(`[battle] hop failed: ${code ?? "-"} ${reason}`);
      // The rejoin by hop state (committed → a fresh transit ticket into B) takes it from here.
      cb.onDisconnect(describeRoomExit(CLOSE_ABNORMAL, "hop_failed", { hadOutcome }));
    }
  };

  void (async () => {
    try {
      // The server puts us on the map at the join and nothing is drawn until every sprite is in:
      // fetch the renderer module and finish the sprite warm-up (sprite-cache.ts, capped) first, so
      // the time on the map unseen is only the GPU upload. The menu already warmed most of them.
      const rendererMod = import("@/game/renderer");
      rendererMod.catch(() => {});
      // A hex tile's map builds (MapWorker) while the sprites warm up.
      const hashP = clientMapHash(hex);
      hashP.catch(() => {});
      await warmSpritesFor();
      if (disposed) return;
      const ownHash = await hashP;
      if (disposed) return;
      const client = await getColyseusClient(joinHostPath(hex), hex?.worldId ?? null);
      // touch: the Alpha Pass "phone" tester task (the server only echoes it into the exit report).
      const options: BattleJoinOptions = { ticket, mapHash: ownHash, ...(shouldUseTouch() ? { touch: true } : {}) };
      // joinById with a deadline on the attach after the matchmake answer (lib/room-join.ts).
      const joined = await joinRoomById(client, battleRoomId, options, BattleState);
      if (disposed) {
        void joined.leave().catch(() => {});
        return;
      }
      room = joined;
      if (joined.name && joined.name !== ROOMS.BATTLE) {
        // A stale or wrong room id: never feed a non-battle state to the renderer.
        void joined.leave().catch(() => {});
        throw new Error(`unexpected_room_${joined.name}`);
      }
      wire(joined);

      // Dynamic import keeps Pixi out of the server bundle and out of the lobby's first load.
      const mod = await rendererMod;
      if (disposed) return;
      // src/game/types.ts is the contract; the renderer module is built against it separately.
      Renderer = mod.GameRenderer as unknown as new (o: RendererOptions) => GameRendererApi;
      createOverlays(joined);
      renderer = new Renderer({ ...rendererOpts(), room: joined });
      await renderer.start();
    } catch (e) {
      if (disposed) return;
      // A page opened before a deploy asks for chunks that no longer exist: reload into the new build.
      if (reloadOnChunkError(e)) return;
      const { code, reason } = errorCodeAndReason(e);
      // The player reads plain words (describeJoinFailure); the technical reason goes to the console.
      console.warn(`[battle] join failed: ${code ?? "-"} ${reason}`);
      cb.onError(describeJoinFailure(code, reason));
    }
  })();

  return {
    /** The renderer once booted (spectate / replay controls), else null. */
    renderer: () => renderer,
    dispose() {
      disposed = true;
      // A throw in the renderer's teardown must not keep the room: an un-left room kept its socket, its state
      // patches and the inventory overlay's listener alive behind the lobby (docs/perf/2026-10-21-lag.md).
      try {
        renderer?.stop();
      } catch (err) {
        console.error("[battle] renderer stop failed", err);
      }
      disposeOverlays();
      void room?.leave().catch(() => {});
    },
  };
}

/** What this screen itself needs from the HUD: whether to show the loader / outcome overlay. */
function screenSlice(s: HudSnapshot) {
  const self = s.self;
  return {
    hasSelf: Boolean(self),
    selfOut: Boolean(self && (!self.alive || self.extractedAt > 0)),
    /** Which canvas beat plays (cinematics.ts): the overlay waits for it. */
    selfExit: cineExitOf(self, null),
    phase: s.phase,
    enteredAtMs: s.enteredAtMs,
  };
}

const killTallySlice = (s: HudSnapshot) => s.killTally ?? null;

/** Death replay and spectate state the screen itself switches on. */
function afterRunSlice(s: HudSnapshot) {
  const sp = s.spectate;
  return {
    replayAvailable: s.replay?.available ?? false,
    replayPlaying: s.replay?.playing ?? false,
    replayAuto: s.replay?.autoPlay ?? true,
    watching: sp?.watching?.key ?? null,
    pending: sp?.pending ?? false,
    // Joined to one string so the slice compares by value (the renderer builds a new array each push).
    mates: sp ? sp.mates.map((m) => `${m.key}\u0001${m.name}`).join("\u0002") : "",
    endedReason: sp?.ended?.reason ?? null,
    endedName: sp?.ended?.name ?? "",
  };
}

function parseMates(s: string): Array<{ key: string; name: string }> {
  if (!s) return [];
  return s.split("\u0002").map((x) => {
    const [key = "", name = ""] = x.split("\u0001");
    return { key, name };
  });
}

export function BattleScreen({ ticket, battleRoomId, nickname, onLeave, onRetry, earnsXp = true, wipeAt, onPlayAgain, hex }: Props) {
  /** The world server of the session after a reconnect's rejoin (its answer's `hex`); null = the join's. */
  const [worldId, setWorldId] = useState<string | null>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<{ dispose: () => void; renderer: () => GameRendererApi | null } | null>(null);
  /** Mounted (StrictMode-safe): a reconnect finishing after unmount does nothing. */
  const alive = useRef(true);
  const disposeTimerRef = useRef<number | undefined>(undefined);
  // The renderer pushes HUD snapshots ~30×/s into this store; React reads throttled slices of it
  // (≤ 10 commits/s) instead of re-rendering the whole tree on every push. Until its first push the
  // map clock comes from the join answer's wipe, so the wipe pill never shows a whole map's 55:00.
  const [hudStore] = useState(() =>
    createHudStore(wipeAt ? { ...EMPTY_HUD, clockMs: dropInClockMs(wipeAt, Date.now()) } : EMPTY_HUD),
  );
  /** The renderer pushed its first HUD snapshot: the drop-in countdown below stops. */
  const rendererHud = useRef(false);
  /** The leave question (browser Back mid-raid) is open; the renderer's input reads it. */
  const [leaveAsk, setLeaveAsk] = useState(false);
  const leaveAskRef = useRef(false);
  leaveAskRef.current = leaveAsk;
  const [err, setErr] = useState<RoomExit | null>(null);
  const [outcome, setOutcome] = useState<OutcomeMsg | null>(null);
  const [settlement, setSettlement] = useState<MatchSummaryMsg | null>(null);
  const [overlayNodes, setOverlayNodes] = useState<Array<{ id: string; node: ReactNode }>>([]);
  const [disconnected, setDisconnected] = useState(false);
  /** Hex hop in progress: `Crossing…` toward this tile (HW §12.3), null otherwise. */
  const [crossing, setCrossing] = useState<string | null>(null);
  const [kick, setKick] = useState<RoomExit | null>(null);
  /** Automatic reconnect after a socket drop mid-raid: the try in progress (1..MAX_TRIES), 0 = none. */
  const [reconnecting, setReconnecting] = useState(0);
  const reconnectTries = useRef(0);
  /** in_transit waits of this drop (rejoinStepAfter): not reconnect tries, capped on their own. */
  const transitWaits = useRef(0);
  const reconnectTimer = useRef<number | undefined>(undefined);
  const outcomeRef = useRef<OutcomeMsg | null>(null);
  const retryRef = useRef(onRetry);
  useEffect(() => {
    retryRef.current = onRetry;
  });

  // "Settling your last raid…": the menu re-runs the join by itself (after 2 s, at most 5 times).
  useEffect(() => {
    if (err?.code === "exit_settling") retryRef.current?.(err);
    // A new version is out (map_mismatch): load it by itself, once per server build.
    if (err?.action === "reload") reloadForNewVersion(err.detail ?? "");
  }, [err]);

  useEffect(() => {
    // StrictMode runs cleanup + effect back to back: the deferred dispose is cancelled by the
    // second run, so the room is joined once and left only on a real unmount.
    window.clearTimeout(disposeTimerRef.current);
    // A socket drop mid-raid (not a kick, no outcome yet): fetch a rejoin-only ticket and reconnect
    // in place, RECONNECT.MAX_TRIES times with backoff, before the exit screen shows. The server keeps
    // an out-of-combat raider hidden and safe meanwhile (WORLD.DISCONNECT_SHELTER_MS).
    const giveUp = (exit: RoomExit | null) => {
      setReconnecting(0);
      setKick(exit);
      setDisconnected(true);
    };
    // One rejoin-only POST and, on a ticket, the new session. 409 in_transit (the raider is mid-hop, HW §7.6
    // step 10) asks again after its retryInMs without spending a try (rejoinStepAfter).
    const rejoin = async (exit: RoomExit) => {
      sessionRef.current?.dispose();
      sessionRef.current = null;
      const r = await fetchRejoinTicket();
      if (!alive.current) return;
      if (!r.ok) {
        const step = rejoinStepAfter(r, transitWaits.current);
        if (step.kind === "wait_transit") {
          transitWaits.current++;
          reconnectTimer.current = window.setTimeout(() => void rejoin(exit), step.waitMs);
          return;
        }
        return step.kind === "give_up" ? giveUp(exit) : scheduleReconnect(exit);
      }
      if (!mountRef.current) return;
      sessionRef.current = startBattle(mountRef.current, r.ticket, r.roomId, callbacks(r.ticket, exit), r.hex);
      setWorldId(r.hex?.worldId ?? null);
    };
    const scheduleReconnect = (exit: RoomExit) => {
      const n = ++reconnectTries.current;
      if (n > RECONNECT.MAX_TRIES) return giveUp(exit);
      setReconnecting(n);
      reconnectTimer.current = window.setTimeout(() => void rejoin(exit), reconnectDelayMs(n));
    };
    const callbacks = (t: JoinTicket, lastDrop: RoomExit | null): BattleCallbacks => ({
      hud: hudStore,
      onHud: (s) => {
        rendererHud.current = true;
        hudStore.push(s);
      },
      inputBlocked: () => leaveAskRef.current,
      onOverlays: setOverlayNodes,
      onCrossing: setCrossing,
      onOutcome: (o) => {
        outcomeRef.current = o;
        setOutcome(o);
        // The outcome screen already shows this raid's result: the menu must not repeat it as a card.
        if (t.entryId) writeLastRaidSeen(t.entryId);
      },
      onSettled: setSettlement,
      onJoined: () => {
        reconnectTries.current = 0;
        transitWaits.current = 0;
        setReconnecting(0);
      },
      onDisconnect: (exit) => {
        if (shouldAutoReconnect(exit, outcomeRef.current !== null)) return scheduleReconnect(exit!);
        giveUp(exit);
      },
      // A reconnect whose room join fails tries again (then gives up with the drop's message).
      onError: (exit) => (lastDrop ? scheduleReconnect(lastDrop) : setErr(exit)),
    });
    alive.current = true;
    if (!sessionRef.current && mountRef.current) {
      sessionRef.current = startBattle(mountRef.current, ticket, battleRoomId, callbacks(ticket, null), hex ?? null);
    }
    return () => {
      alive.current = false;
      window.clearTimeout(reconnectTimer.current);
      disposeTimerRef.current = window.setTimeout(() => {
        sessionRef.current?.dispose();
        sessionRef.current = null;
        hudStore.dispose();
      }, 0);
    };
    // The parent remounts this component (key) for a new battle; props never change in place.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // "Dropping in…": the wipe pill ticks down once a second until the renderer's snapshots take over.
  useEffect(() => {
    if (!wipeAt) return;
    const id = window.setInterval(() => {
      if (rendererHud.current) return window.clearInterval(id);
      hudStore.push({ ...hudStore.getSnapshot(), clockMs: dropInClockMs(wipeAt, Date.now()) });
    }, 1000);
    return () => window.clearInterval(id);
  }, [hudStore, wipeAt]);

  const { hasSelf, selfOut, selfExit, phase, enteredAtMs } = useHud(hudStore, screenSlice, shallowEqual);
  // The renderer keeps the same tally object until a kill lands, so identity is enough here.
  const killTally = useHud(hudStore, killTallySlice);
  const touch = useTouchMode();
  const portrait = usePortrait();
  // Phones: ask for landscape for the whole raid (manifest + TWA ask too; refusals are ignored).
  useEffect(() => (touch ? keepLandscape() : undefined), [touch]);
  // The extraction / death cinematic plays on the canvas first; the overlay's dim and card would
  // hide it. Once the hold ran out it stays (one battle per mount).
  const cineExit = selfExit ?? cineExitOf(null, outcome?.exit);
  const holdMs = outcomeHoldMs(cineExit, phase, disconnected);
  const [holdDone, setHoldDone] = useState(false);
  useEffect(() => {
    if (!cineExit || holdMs === 0) return;
    const t = window.setTimeout(() => setHoldDone(true), holdMs);
    return () => window.clearTimeout(t);
  }, [cineExit, holdMs]);

  // After the run: the death replay (once by itself, game/killcam.ts) and watching a party mate.
  const after = useHud(hudStore, afterRunSlice, shallowEqual);
  const mates = parseMates(after.mates);
  const [replayAutoDone, setReplayAutoDone] = useState(false);
  const replayDue =
    cineExit === "death" && holdDone && !replayAutoDone && after.replayAvailable && after.replayAuto && !disconnected && phase !== "ended";
  useEffect(() => {
    if (!replayDue) return;
    setReplayAutoDone(true);
    sessionRef.current?.renderer()?.startReplay?.();
  }, [replayDue]);
  const watchingNow = after.watching !== null || after.pending;
  const spectate = useCallback((key: string | null) => sessionRef.current?.renderer()?.spectate?.(key), []);
  const skipReplay = useCallback(() => sessionRef.current?.renderer()?.stopReplay?.(), []);
  const watchReplay = useCallback(() => {
    sessionRef.current?.renderer()?.startReplay?.();
  }, []);
  const canWatchMates = !disconnected && phase !== "ended" && mates.length > 0;

  const overlayVisible =
    (phase === "ended" || disconnected || ((Boolean(outcome) || selfOut) && (holdMs === 0 || holdDone))) &&
    !(after.replayPlaying && !disconnected) &&
    !replayDue &&
    !(watchingNow && !disconnected && phase !== "ended");

  // Browser Back mid-raid: asks first while the raider is (about to be) on the map; with a result, a
  // replay, spectating or a failed join on screen it is simply the way back to the lobby.
  const atStake = !err && !outcome && !selfOut && !disconnected && phase !== "ended";
  const atStakeRef = useRef(atStake);
  atStakeRef.current = atStake;
  const leaveRef = useRef(onLeave);
  leaveRef.current = onLeave;
  useBackTrap(() => {
    const a = backPressAction(atStakeRef.current, leaveAskRef.current);
    if (a === "leave") leaveRef.current();
    else setLeaveAsk(a === "ask");
  });
  const stayInRaid = useCallback(() => setLeaveAsk(false), []);
  // Died or got out while the question was up: it has no answer any more.
  useEffect(() => {
    if (!atStake) setLeaveAsk(false);
  }, [atStake]);

  return (
    <div
      className="fixed inset-0 z-[60] overflow-hidden bg-[#0b0f0a]"
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* viewport-fit=cover: the canvas fills the whole screen, under a landscape phone's camera
          cutout and home indicator too. What the player reads or taps stays inside the safe area:
          the HUD (hud.tsx) and the touch controls (touch-controls.ts) by the --safe-* insets
          (globals.css), the canvas HUD (minimap, full map, party arrows) by game/safe-area.ts. */}
      <div ref={mountRef} className="absolute inset-0 touch-none select-none" />

      {err ? (
        <div className="absolute inset-0 grid place-items-center bg-black/70 p-4">
          <div className="toon-panel w-full max-w-md bg-[#161b28]/95 p-8 text-center">
            <h2 className="toon-text text-3xl tracking-wide text-rose-400">{err.title}</h2>
            <p className="font-body mt-4 break-words text-base leading-relaxed text-white/70" role="alert">
              {err.message}
            </p>
            {err.action === "retry" && onRetry && err.code !== "exit_settling" && (
              <button
                type="button"
                onClick={() => onRetry(err)}
                className="toon-btn mt-8 min-h-12 w-full text-lg tracking-wide"
              >
                Try again
              </button>
            )}
            {err.action === "reload" && (
              <button
                type="button"
                onClick={() => reloadForNewVersion(err.detail ?? "", true)}
                className="toon-btn mt-8 min-h-12 w-full text-lg tracking-wide"
              >
                Reload
              </button>
            )}
            <button
              type="button"
              onClick={onLeave}
              className={clsx(
                "toon-btn min-h-12 w-full text-lg tracking-wide",
                (err.action === "retry" && onRetry && err.code !== "exit_settling") || err.action === "reload" ? "mt-3 opacity-80" : "mt-8",
              )}
            >
              Back to lobby
            </button>
          </div>
        </div>
      ) : (
        <>
          <Hud store={hudStore} selfNickname={nickname} onLeave={onLeave} earnsXp={earnsXp} />
          {/* Weak PCs (game/gfx-quality.ts): no graphics card behind WebGL, or Auto stepped down to Low. */}
          <GfxNotices hidden={overlayVisible} />
          {/* Hex tiles: the M overlay's Tile | World tabs (HW §12.3). */}
          <RaidWorldMap store={hudStore} serverId={worldId ?? hex?.worldId ?? ticketWorldId(ticket) ?? DEFAULT_SERVER_ID} />
          {/* First raid (the server runs the quest chain: SelfState.quest): the quest line, for guests and
              accounts alike and across a rejoin; nothing shows on any other raid. */}
          {hasSelf && !overlayVisible && <TutorialOverlay store={hudStore} touch={touch} />}
          {hasSelf && !overlayVisible && <FirstCrossingPanel store={hudStore} touch={touch} />}
          {overlayNodes.map((o) => (
            <Fragment key={o.id}>{o.node}</Fragment>
          ))}
          {!hasSelf && !overlayVisible && crossing === null && (
            <div className="pointer-events-none absolute inset-0 grid place-items-center">
              <div className="toon-panel flex items-center gap-3 px-6 py-4 text-xl tracking-wide">
                <span className="h-6 w-6 animate-spin rounded-full border-4 border-black border-t-zooa-lime" aria-hidden />
                <span className="toon-text-thin">Dropping in…</span>
              </div>
            </div>
          )}
        </>
      )}

      {/* Hex hop (HW §12.3): the screen between room A's TRANSIT and room B's first frame. */}
      {!err && crossing !== null && !disconnected && <CrossingCard dest={crossing} />}
      {!err && reconnecting > 0 && !disconnected && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/40" role="status" aria-live="polite">
          <div className="toon-panel flex items-center gap-3 px-6 py-4 text-xl tracking-wide">
            <span className="h-6 w-6 animate-spin rounded-full border-4 border-black border-t-zooa-lime motion-reduce:animate-none" aria-hidden />
            <span className="toon-text-thin">
              Reconnecting… {reconnecting}/{RECONNECT.MAX_TRIES}
            </span>
          </div>
        </div>
      )}
      {!err && after.replayPlaying && !disconnected && <ReplayOverlay store={hudStore} onSkip={skipReplay} />}
      {!err && watchingNow && !disconnected && phase !== "ended" && (
        <SpectateBar
          store={hudStore}
          touch={touch}
          onNext={() => {
            const k = nextMateKey(mates, after.watching);
            if (k && k !== after.watching) spectate(k);
          }}
          onStop={() => spectate(null)}
          onLeave={onLeave}
        />
      )}

      {leaveAsk && atStake && <LeaveRaidDialog onStay={stayInRaid} onLeave={onLeave} />}

      {touch && portrait && <RotateOverlay />}

      <MatchOutcomeOverlay
        visible={!err && overlayVisible}
        spectate={
          canWatchMates || after.endedReason
            ? {
                mates: canWatchMates ? mates : [],
                ended: after.endedReason ? { reason: after.endedReason, name: after.endedName } : null,
                onSpectate: spectate,
              }
            : null
        }
        onWatchReplay={after.replayAvailable && !disconnected && phase !== "ended" ? watchReplay : undefined}
        outcome={outcome}
        settlement={settlement}
        raidEnded={phase === "ended" || settlement !== null}
        disconnected={disconnected}
        kick={kick}
        killTally={killTally}
        enteredAtMs={enteredAtMs}
        onContinue={onLeave}
        onPlayAgain={kick ? undefined : onPlayAgain}
      />
    </div>
  );
}

/**
 * "Leave the raid?" after a browser Back mid-raid (useBackTrap), saying what leaving really does
 * (LEAVE_RAID_NOTE). Stay is the default: focused, and Esc or a click outside means Stay.
 */
function LeaveRaidDialog({ onStay, onLeave }: { onStay: () => void; onLeave: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onStay();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onStay]);
  return (
    <div
      className="absolute inset-0 z-[95] grid place-items-center bg-black/60 p-4 pl-[max(1rem,var(--safe-l))] pr-[max(1rem,var(--safe-r))]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="leave-raid-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onStay();
      }}
    >
      <div className="toon-panel w-full max-w-md bg-[#161b28]/95 p-6 text-center animate-outcome-enter short:p-4">
        <h2 id="leave-raid-title" className="toon-text text-3xl tracking-wide text-amber-300 short:text-2xl">
          Leave the raid?
        </h2>
        <p className="font-body mt-3 text-base leading-relaxed text-white/75 short:mt-2 short:text-sm">{LEAVE_RAID_NOTE}</p>
        <div className="mt-6 flex gap-3 short:mt-4">
          <button type="button" onClick={onLeave} className="toon-btn-ghost min-h-12 flex-1 px-3 text-base tracking-wide">
            Leave to lobby
          </button>
          <button type="button" onClick={onStay} autoFocus className="toon-btn min-h-12 flex-1 px-3 text-lg tracking-wide">
            Stay
          </button>
        </div>
      </div>
    </div>
  );
}
