"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WORLD, type JoinTicket, type WorldJoinResponse } from "@extract/shared";
import { BRAND } from "@/lib/brand";
import { PlayProvider, useLobby, useNow, type PlayValue } from "@/lib/lobby/lobby-context";
import { flushDraft } from "@/lib/lobby/draft-flush";
import { readArmedCycle, writeArmedCycle } from "@/lib/lobby/news-seen";
import { classifyJoinFailure, derivePlayState, guestStartFailure, playAction, type PlayError } from "@/lib/lobby/play-state";
import { autoRejoinStep } from "@/lib/lobby/reconnect";
import { localWipeAt } from "@/lib/raid-screen";
import type { WorldJoinErrorBody } from "@/lib/lobby/api-types";
import { worldView } from "@/lib/lobby/world-clock";
import { useWorld } from "@/lib/lobby/world-context";
import { joinWorldBody, playWorldLabel, shellOutdated } from "@/lib/lobby/world-map";
import { joinHexOf, type JoinHexDto } from "@/lib/lobby/hex-dto";
import { setPartyTile } from "@/lib/lobby/hex-api";
import { playPageUrl } from "@/lib/play-url";
import { useSession, type MeUser } from "@/lib/session-context";
import { autoFollow } from "@/lib/social/menu";
import { playUi } from "@/game/audio/ui-sounds";
import { usePortrait } from "@/components/rotate-overlay";
import { useTouchMode } from "@/components/use-touch-mode";
import { needsTurn, requestGameFullscreen } from "./drop-landscape";
import { atRiskOf, loadoutOf } from "./gear-strip";
import { useParty } from "./party-context";
import { RotateHint } from "./rotate-hint";
import { useDropRights } from "./use-drop-rights";

/** What the menu needs to switch to the battle stage. */
export interface BattleStart {
  ticket: JoinTicket;
  roomId: string;
  cycle: number;
  /** The map's wipe on this device's clock (the join answer's wipeAt): the "Dropping in…" wipe pill. */
  wipeAt?: number;
  /** Hex world (WP-7 `WorldJoinResponse.hex`): the tile's map, its hash and the host path; null on the Steppe. */
  hex?: JoinHexDto | null;
}

/** A re-join the battle screen asked for (RoomExit "retry"): run the join after `delayMs`. */
export interface RetryRequest {
  seq: number;
  delayMs: number;
}

/** world_starting / world_full: this many tries in all (spec §6.5). */
const MAX_JOIN_TRIES = 3;
/** An in_raid answer without settlesAt shows GEAR IN RAID this long before the reloads decide. */
const IN_RAID_FALLBACK_MS = 30_000;

function isJoinResponse(v: unknown): v is WorldJoinResponse {
  const r = v as Partial<WorldJoinResponse> | null;
  return (
    !!r &&
    typeof r === "object" &&
    typeof r.roomId === "string" &&
    r.roomId.length > 0 &&
    typeof r.cycle === "number" &&
    !!r.ticket &&
    typeof r.ticket === "object" &&
    typeof r.ticket.userId === "string" &&
    typeof r.ticket.sig === "string"
  );
}

const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

/** What one join runs: follow a party drop, and/or start a guest session first (one-tap guest play). */
interface JoinOpts {
  dropId?: string;
  asGuest?: boolean;
}

/**
 * One-tap guest play: POST /api/auth/guest with no nickname (the server names the guest; the account
 * menu renames it), so PLAY → Play as guest drops in without a form.
 */
async function startGuest(): Promise<{ ok: true; user: MeUser } | { ok: false; error: PlayError }> {
  let status = 0;
  let body: { status?: string; error?: string; user?: MeUser } | null = null;
  let retryAfter: number | undefined;
  try {
    const res = await fetch("/api/auth/guest", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    status = res.status;
    retryAfter = Number(res.headers.get("retry-after")) || undefined;
    body = await res.json().catch(() => null);
  } catch {
    status = 0;
  }
  if (status === 200 && body?.status === "ok" && body.user) return { ok: true, user: body.user };
  return { ok: false, error: guestStartFailure(status, body?.error, retryAfter) };
}

/** The page-load auto-rejoin ran its one decision (module scope: once per page load, not per mount). */
let autoRejoinDecided = false;

/**
 * PLAY logic (WORLD v6 spec §6.5) around the pure derivePlayState: POST /api/world/join and its
 * failures, the armed auto-enter for the next map (sessionStorage `spoils.armed`, rand(0..4 s)
 * jitter, visible tabs only — a hidden tab gets "▶ Map open" in its title and the coin sound),
 * and the clock offset from every join answer. Party (useParty): a member with "Follow leader" on
 * joins the party's live drop (started by whichever member pressed PLAY first) by itself once per drop while PLAY could join (a hidden tab gets
 * "▶ Party dropping" in its title instead); `joinDrop` is the drop prompt's PLAY. One-tap guest play
 * (`guest`, the sign-in sheet's Play as guest) starts a guest session inside the join itself. A drop
 * the player pressed for asks for fullscreen + landscape on phones and waits for landscape behind a
 * "Turn your phone sideways" hint (dropIn). Renders the provider (and that hint): `children` come from
 * the menu, so the per-second state reaches the PLAY consumers alone.
 */
export function PlayController({
  onBattle,
  onSignIn,
  retry,
  children,
}: {
  onBattle: (b: BattleStart) => void;
  onSignIn: () => void;
  /** The battle screen's join was refused with a retry reason: join again (exit_settling after 2 s). */
  retry: RetryRequest | null;
  children: React.ReactNode;
}) {
  const lobby = useLobby();
  const { sessionLoading, sessionKind, stash, status, statusError, me, visible, adoptServerTime, reloadStatus, reloadMe, refreshSession } = lobby;
  const { setUser } = useSession();
  const now = useNow();
  const party = useParty();
  const world = useWorld();
  const touch = useTouchMode();
  const portrait = usePortrait();

  const [joining, setJoining] = useState(false);
  const joiningRef = useRef(false);
  const [armed, setArmed] = useState<number | null>(null);
  const jitter = useRef(0);
  const [error, setError] = useState<PlayError | null>(null);
  const [inRaidUntil, setInRaidUntil] = useState<number | null>(null);
  const meRef = useRef(me);
  meRef.current = me;
  /** The me/world answer the lobby held when /api/world/join said in_raid (only later answers count). */
  const meAtInRaid = useRef<typeof me | null>(null);
  const alive = useRef(true);
  // Set on every mount: StrictMode (dev) runs mount → cleanup → mount, and a ref left false by that
  // first cleanup made every join stop after flushDraft with DROPPING IN… stuck forever.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Armed survives a reload of the tab (session storage), not a closed tab.
  useEffect(() => {
    setArmed(readArmedCycle());
    jitter.current = Math.random() * WORLD.AUTO_ENTER_JITTER_MS;
  }, []);
  const setArmedCycle = useCallback((c: number | null) => {
    setArmed(c);
    writeArmedCycle(c);
  }, []);

  const stashInput = useMemo(() => {
    if (sessionKind !== "user") return null;
    const d = stash.data;
    return {
      loaded: Boolean(d) || Boolean(stash.error),
      inRaid: d?.active?.status === "in_raid",
      atRisk: atRiskOf(loadoutOf(d)),
      starterClaimed: d?.starterClaimed ?? true,
    };
  }, [sessionKind, stash.data, stash.error]);

  // Hex world (WP-9, HW §8.3, §12.2): who may pick the tile, the PLAY line, the join body, a stale shell. All of
  // it only under the client-config flag (HW §15, world.hexOn): off, PLAY is the Steppe's.
  const { mayChoose, follower, leaderTile, leader } = useDropRights();
  const hexOn = world.hexOn;
  /** The join itself said 426 update_required (another PROTOCOL_V or world digest): PLAY reads UPDATE. */
  const [joinOutdated, setJoinOutdated] = useState(false);
  const hexInput = useMemo(
    () => ({
      outdated: joinOutdated || (hexOn && shellOutdated(world.hex)),
      // A party member's drop follows the leader's pick (WP-7 PartyDto.tile): `Leader: Mill Creek`. A pick that
      // takes no drop now (entry closed, sealed, full) reads `PLAY · Auto`, as the join sends it.
      line: hexOn && world.hex ? playWorldLabel({ choice: world.choice, mayChoose, follower, leaderTile, hex: world.hex, now }) : null,
    }),
    [hexOn, world.hex, world.choice, mayChoose, follower, leaderTile, joinOutdated, now],
  );
  const bodyArgs = { hexOn, choice: world.choice, mayChoose, layoutId: world.hex?.layoutId ?? null, serverId: world.serverId, hex: world.hex, now };
  const joinBodyRef = useRef(joinWorldBody(bodyArgs));
  joinBodyRef.current = joinWorldBody(bodyArgs);
  // A refusal of the drop choice drops that part of it (play-state JoinFailure "pick"): the next press differs.
  const resetPickRef = useRef<(part: "tile" | "server") => void>(() => {});
  resetPickRef.current = (part) => {
    if (part === "server") return world.clearServer();
    world.setTile(null);
    if (leader) void setPartyTile(null);
  };

  const state = derivePlayState({
    session: { loading: sessionLoading, kind: sessionKind },
    stash: stashInput,
    world: status,
    worldError: statusError,
    me,
    local: { joining, armedCycle: armed, error, hidden: !visible, inRaidUntil },
    now,
    hex: hexInput,
  });

  const join = useCallback(async (opts: JoinOpts = {}) => {
    if (joiningRef.current) return;
    joiningRef.current = true;
    setJoining(true);
    setError(null);
    let tries = 0;
    try {
      if (opts.asGuest) {
        const g = await startGuest();
        if (!alive.current) return;
        if (!g.ok) {
          setError(g.error);
          playUi("error");
          return;
        }
        // The session is known at once (no /api/me round trip): the battle stage needs the user that
        // the ticket names.
        setUser(g.user);
      }
      // The join locks the saved draft: send a loadout edit still inside its autosave debounce first.
      await flushDraft();
      if (!alive.current) return;
      for (;;) {
        tries++;
        let status = 0;
        let body: unknown = null;
        try {
          const res = await fetch("/api/world/join", {
            method: "POST",
            credentials: "include",
            cache: "no-store",
            headers: { "content-type": "application/json" },
            // `server`, `tile` and `protocolV` are the hex world's (WP-7 reads them once its flag is on; the
            // Steppe route ignores unknown fields).
            body: JSON.stringify(opts.dropId ? { dropId: opts.dropId, ...joinBodyRef.current } : joinBodyRef.current),
          });
          status = res.status;
          body = await res.json().catch(() => null);
        } catch {
          status = 0;
        }
        if (!alive.current) return;
        const st = (body as { serverTime?: unknown } | null)?.serverTime;
        if (typeof st === "number") adoptServerTime(st);
        if (status >= 200 && status < 300 && isJoinResponse(body)) {
          setArmedCycle(null);
          const wipeAt = typeof body.wipeAt === "number" ? localWipeAt(body.wipeAt, body.serverTime, Date.now()) : undefined;
          onBattle({ ticket: body.ticket, roomId: body.roomId, cycle: body.cycle, wipeAt, hex: joinHexOf(body) });
          return;
        }
        const f = classifyJoinFailure(status, body as Partial<WorldJoinErrorBody> | null);
        // The player reads plain words; the status and the API's code go to the console.
        if (f.kind === "error" || f.kind === "pick") console.warn(`[play] join refused: ${status} ${String((body as { error?: unknown } | null)?.error ?? "")}`);
        if (f.kind === "retry" && tries < MAX_JOIN_TRIES) {
          await sleep(f.afterMs);
          if (!alive.current) return;
          continue;
        }
        if (f.kind === "retry") setError({ message: f.message, fix: "retry" });
        // HW §12.2, §15: a stale shell (another PROTOCOL_V or world digest) — PLAY turns into UPDATE (reload).
        else if (f.kind === "update_required") setJoinOutdated(true);
        else if (f.kind === "closed") void reloadStatus();
        else if (f.kind === "pick") {
          resetPickRef.current(f.reset);
          setError(f.error);
        }
        else if (f.kind === "in_raid") {
          meAtInRaid.current = meRef.current;
          setInRaidUntil(f.settlesAt ?? Date.now() + IN_RAID_FALLBACK_MS);
          void reloadMe();
          void stash.reload();
        } else {
          setError(f.error);
          if (f.error.fix === "signin") void refreshSession();
          if (f.error.fix === "inventory") void stash.reload();
        }
        playUi("error");
        return;
      }
    } finally {
      joiningRef.current = false;
      if (alive.current) setJoining(false);
    }
  }, [adoptServerTime, onBattle, reloadMe, reloadStatus, refreshSession, setArmedCycle, setUser, stash]);

  // A drop the player pressed for: fullscreen + landscape lock inside the tap (phones), and a phone held
  // upright waits behind "Turn your phone sideways" until it is landscape (FTUE 11.10: the raid's rotate
  // cover only showed once the raider was already on the map).
  const [turnFor, setTurnFor] = useState<JoinOpts | null>(null);
  const dropIn = useCallback(
    (opts: JoinOpts = {}) => {
      if (touch) requestGameFullscreen();
      if (needsTurn(touch)) {
        setTurnFor(opts);
        return;
      }
      void join(opts);
    },
    [touch, join],
  );
  useEffect(() => {
    if (turnFor === null || (touch && portrait)) return;
    setTurnFor(null);
    void join(turnFor);
  }, [turnFor, touch, portrait, join]);
  const cancelTurn = useCallback(() => setTurnFor(null), []);

  // The raid behind an in_raid answer often settles long before settlesAt (an exit report a few
  // seconds late): a me/world answer that arrived after it with no active entry, and no gear held by a
  // raid, frees PLAY at once instead of keeping GEAR IN RAID until the old map's ends_at + 5 min.
  const stashInRaid = stashInput?.inRaid ?? false;
  useEffect(() => {
    if (inRaidUntil === null || me === undefined || me === meAtInRaid.current) return;
    if (!me?.activeEntry && !stashInRaid) setInRaidUntil(null);
  }, [me, inRaidUntil, stashInRaid]);

  // A retry from the battle screen: show DROPPING IN… during the wait, then a fresh join.
  const retrySeq = retry?.seq ?? null;
  const retryDelay = retry?.delayMs ?? 0;
  useEffect(() => {
    if (retrySeq === null) return;
    setJoining(true);
    const t = window.setTimeout(() => {
      setJoining(false);
      void join();
    }, retryDelay);
    return () => window.clearTimeout(t);
    // One run per request (seq); join's identity may change meanwhile.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [retrySeq]);

  const disarm = useCallback(() => {
    setArmedCycle(null);
    playUi("click");
  }, [setArmedCycle]);

  const press = useCallback(() => {
    const a = playAction(state);
    if (a !== "join") setError(null);
    switch (a) {
      case "join":
        playUi("click");
        dropIn();
        return;
      case "arm": {
        const v = worldView(status, now);
        jitter.current = Math.random() * WORLD.AUTO_ENTER_JITTER_MS;
        setArmedCycle(v.armCycle);
        playUi("equip");
        return;
      }
      case "disarm":
        disarm();
        return;
      case "signin":
        onSignIn();
        return;
      case "retry_status":
        void reloadStatus();
        return;
      case "reload":
        window.location.assign(playPageUrl());
        return;
      default:
        return;
    }
  }, [state, dropIn, status, now, setArmedCycle, disarm, onSignIn, reloadStatus]);

  // A new map clears an old error (entry limit, closed entry, a stale loadout message).
  const cycle = worldView(status, now).cycle;
  const seenCycle = useRef(cycle);
  useEffect(() => {
    if (seenCycle.current === cycle) return;
    seenCycle.current = cycle;
    setError(null);
  }, [cycle]);

  // Armed auto-enter: at openAt + jitter of the armed cycle; a hidden tab is pinged instead.
  const pinged = useRef<string | null>(null);
  useEffect(() => {
    if (armed === null || joining) return;
    const v = worldView(status, now);
    if (v.phase !== "open") {
      if (armed < v.armCycle) setArmedCycle(null);
      return;
    }
    if (armed !== v.cycle) {
      if (armed < v.cycle) setArmedCycle(null);
      return;
    }
    if (now < v.openAt + jitter.current) return;
    setArmedCycle(null);
    if (visible) {
      void join();
      return;
    }
    if (pinged.current === null) pinged.current = document.title;
    document.title = `▶ Map open — ${BRAND.name}`;
    playUi("coin");
  }, [armed, joining, status, now, visible, join, setArmedCycle]);
  const baseKind = state.kind === "error" ? state.base.kind : state.kind;
  // Page reload mid-raid: back on the map without a press, once per page load (lib/lobby/reconnect.ts).
  // The server keeps an out-of-combat raider hidden for WORLD.DISCONNECT_SHELTER_MS meanwhile; if this
  // join fails, REJOIN stays on the button.
  useEffect(() => {
    if (autoRejoinDecided) return;
    const step = autoRejoinStep(baseKind, visible);
    if (step === "wait") return;
    autoRejoinDecided = true;
    if (step === "join") void join();
  }, [baseKind, visible, join]);
  // Party "Follow leader": once per drop, while PLAY could join; a hidden tab is pinged instead.
  const followed = useRef<string | null>(null);
  const partyDrop = party.state?.drop ?? null;
  const following = party.state?.party?.follow ?? false;
  useEffect(() => {
    if (joining) return;
    const dropId = autoFollow({ drop: partyDrop, follow: following, playKind: baseKind, now, attempted: followed.current });
    if (!dropId) return;
    followed.current = dropId;
    if (visible) {
      void join({ dropId });
      return;
    }
    if (pinged.current === null) pinged.current = document.title;
    document.title = `▶ Party dropping — ${BRAND.name}`;
    playUi("coin");
  }, [partyDrop, following, baseKind, now, joining, visible, join]);
  // A hidden tab that was pinged: join as soon as it is visible again while the drop is still open.
  useEffect(() => {
    if (!visible || !partyDrop || followed.current !== partyDrop.dropId || joining) return;
    if (pinged.current === null || baseKind !== "ready" || now >= partyDrop.expiresAt) return;
    void join({ dropId: partyDrop.dropId });
    // Only on becoming visible.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  useEffect(() => {
    if (!visible || pinged.current === null) return;
    document.title = pinged.current;
    pinged.current = null;
  }, [visible]);

  const value = useMemo<PlayValue>(
    () => ({
      state,
      press,
      disarm,
      // Signed out, the only bubble with Try again is a failed guest start: start it again.
      join: () => dropIn(sessionKind === "anon" ? { asGuest: true } : {}),
      joinDrop: (dropId: string) => dropIn({ dropId }),
      guest: () => {
        playUi("click");
        dropIn({ asGuest: true });
      },
      signIn: onSignIn,
    }),
    [state, press, disarm, dropIn, sessionKind, onSignIn],
  );
  return (
    <PlayProvider value={value}>
      {children}
      {turnFor !== null && <RotateHint onCancel={cancelTurn} />}
    </PlayProvider>
  );
}
