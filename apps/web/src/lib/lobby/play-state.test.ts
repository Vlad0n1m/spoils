/**
 * T23 PLAY states (WORLD v6 spec §6.5): every row of the PlayState table, the press actions and the
 * join failure mapping.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/lobby/play-state.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WORLD, freeKitLimitLabel, worldCycleOf, type MeWorldDto, type WorldStatusDto } from "@extract/shared";
import {
  SETTLE_GRACE_MS,
  classifyJoinFailure,
  derivePlayState,
  guestStartFailure,
  playAction,
  riskLine,
  type PlayInput,
  type PlayState,
} from "./play-state";
import type { WorldJoinErrorBody } from "./api-types";

const K = 650_000;
const C = worldCycleOf(K);
/** Wall ms at mm:ss into map K (0:00 = its opening; it wipes at 55:00, entry closes at 45:00). */
const at = (min: number, sec = 0) => C.startAt + min * 60_000 + sec * 1000;
const fmtTime = (ms: number) => `T${ms}`;

function status(over: Partial<WorldStatusDto> = {}): WorldStatusDto {
  return {
    v: 1,
    serverTime: at(5),
    cycle: K,
    mapNumber: 1,
    phase: "open",
    openAt: C.openAt,
    entryClosesAt: C.entryClosesAt,
    wipeAt: C.wipeAt,
    online: true,
    humans: 3,
    capacity: WORLD.CAPACITY,
    shards: 1,
    boss: null,
    next: { cycle: K + 1, mapNumber: 2, openAt: worldCycleOf(K + 1).openAt },
    closing: null,
    last: null,
    ...over,
  };
}

const ME_NONE: MeWorldDto = { serverTime: at(5), activeEntry: null, lastRaid: null };

function input(over: Partial<Omit<PlayInput, "local">> & { local?: Partial<PlayInput["local"]> } = {}): PlayInput {
  const { local, ...rest } = over;
  return {
    session: { loading: false, kind: "user" },
    stash: { loaded: true, inRaid: false, atRisk: 4, starterClaimed: true },
    world: status(),
    worldError: false,
    me: ME_NONE,
    now: at(5),
    fmtTime,
    ...rest,
    local: { joining: false, armedCycle: null, error: null, hidden: false, inRaidUntil: null, ...local },
  };
}

const kind = (s: PlayState) => s.kind;

describe("derivePlayState", () => {
  it("loading while the session, /api/me/world or a registered stash is pending", () => {
    assert.equal(kind(derivePlayState(input({ session: { loading: true, kind: "anon" } }))), "loading");
    assert.equal(kind(derivePlayState(input({ me: undefined }))), "loading");
    assert.equal(kind(derivePlayState(input({ stash: { loaded: false, inRaid: false, atRisk: 0, starterClaimed: false } }))), "loading");
    assert.equal(kind(derivePlayState(input({ stash: null }))), "loading");
  });

  it("signed_out without a session (the world card still runs)", () => {
    assert.deepEqual(derivePlayState(input({ session: { loading: false, kind: "anon" }, me: null, stash: null })), { kind: "signed_out" });
  });

  it("ready (lime) with the risk line only (the wipe countdown is on the world card)", () => {
    assert.deepEqual(derivePlayState(input()), { kind: "ready", sub: "4 items at risk", tone: "lime" });
    const one = derivePlayState(input({ stash: { loaded: true, inRaid: false, atRisk: 1, starterClaimed: true } }));
    assert.deepEqual(one, { kind: "ready", sub: "1 item at risk", tone: "lime" });
    const empty = derivePlayState(input({ stash: { loaded: true, inRaid: false, atRisk: 0, starterClaimed: false } }));
    assert.deepEqual(empty, { kind: "ready", sub: "Basic gear · nothing at risk", tone: "lime" });
  });

  it("ready for a guest: basic gear, loot isn't kept (no stash needed)", () => {
    const s = derivePlayState(input({ session: { loading: false, kind: "guest" }, stash: null }));
    assert.deepEqual(s, { kind: "ready", sub: "Basic gear · loot isn't kept", tone: "lime" });
  });

  it("ready turns amber when the wipe is under 15 minutes away", () => {
    const s = derivePlayState(input({ now: at(42, 20) }));
    assert.deepEqual(s, { kind: "ready", sub: "Short raid · 4 items at risk", tone: "amber" });
    assert.equal((derivePlayState(input({ now: at(39, 59) })) as { tone: string }).tone, "lime");
  });

  it("joining while the join is in flight", () => {
    assert.deepEqual(derivePlayState(input({ local: { joining: true } })), { kind: "joining" });
  });

  it("never closed: in a map's last 10 minutes the next map is already open (overlapping maps)", () => {
    // 47:42 into map K: entry to K closed at 45:00, map K + 1 opened then and wipes 45 min after K.
    const s = derivePlayState(input({ now: at(47, 42) }));
    assert.deepEqual(s, { kind: "ready", sub: "4 items at risk", tone: "lime" });
    assert.equal(worldCycleOf(K + 1).wipeAt - at(47, 42), (52 * 60 + 18) * 1000);
    // No reset gap either: a map takes entries from its first second.
    assert.deepEqual(derivePlayState(input({ now: at(0, 6) })), { kind: "ready", sub: "4 items at risk", tone: "lime" });
  });

  it("the clock decides the phase even with a stale status (from the previous map)", () => {
    const stale = status({ cycle: K - 1, online: false });
    assert.equal(kind(derivePlayState(input({ world: stale }))), "ready");
  });

  it("armed: an arm left from before fires for the open map at once; an older cycle's arm is ignored", () => {
    assert.deepEqual(derivePlayState(input({ now: at(0, 10), local: { armedCycle: K } })), { kind: "armed", nextInS: 0 });
    assert.equal(kind(derivePlayState(input({ now: at(47), local: { armedCycle: K } }))), "ready");
  });

  it("armed at 0 once the map opens (the menu fires the auto-enter); a hidden tab gets ready instead", () => {
    assert.deepEqual(derivePlayState(input({ now: at(0, 21), local: { armedCycle: K } })), { kind: "armed", nextInS: 0 });
    assert.equal(kind(derivePlayState(input({ now: at(0, 21), local: { armedCycle: K, hidden: true } }))), "ready");
  });

  it("rejoin while the caller's raider is still on this map, whatever the phase", () => {
    const me: MeWorldDto = { ...ME_NONE, activeEntry: { matchId: "m", entryId: "e", cycle: K, wipeAt: C.wipeAt, rejoinable: true } };
    assert.deepEqual(derivePlayState(input({ me })), { kind: "rejoin" });
    assert.deepEqual(derivePlayState(input({ me, now: at(40) })), { kind: "rejoin" });
  });

  it("gear_in_raid with the local settle time when the entry cannot be rejoined", () => {
    const me: MeWorldDto = { ...ME_NONE, activeEntry: { matchId: "m", entryId: "e", cycle: K - 1, wipeAt: C.startAt, rejoinable: false } };
    assert.deepEqual(derivePlayState(input({ me })), { kind: "gear_in_raid", settlesAtLocal: fmtTime(C.startAt + SETTLE_GRACE_MS) });
  });

  it("gear_in_raid after a join answered in_raid, until its settle time", () => {
    const until = at(8);
    assert.deepEqual(derivePlayState(input({ local: { inRaidUntil: until } })), { kind: "gear_in_raid", settlesAtLocal: fmtTime(until) });
    assert.equal(kind(derivePlayState(input({ now: at(8, 1), local: { inRaidUntil: until } }))), "ready");
  });

  it("gear_in_raid (time unknown) when the stash says the loadout is in a raid", () => {
    const s = derivePlayState(input({ stash: { loaded: true, inRaid: true, atRisk: 2, starterClaimed: true } }));
    assert.deepEqual(s, { kind: "gear_in_raid", settlesAtLocal: "" });
  });

  it("offline when the status keeps failing, or the current map has no running shard", () => {
    assert.deepEqual(derivePlayState(input({ world: null, worldError: true })), { kind: "offline" });
    assert.deepEqual(derivePlayState(input({ world: status({ online: false }) })), { kind: "offline" });
    // A failing poll with a good cached status keeps PLAY usable.
    assert.equal(kind(derivePlayState(input({ worldError: true }))), "ready");
    // Not yet answered at all: the clock alone decides.
    assert.equal(kind(derivePlayState(input({ world: null }))), "ready");
    // The next map is open during the last 10 minutes too: still offline without a status.
    assert.equal(kind(derivePlayState(input({ world: null, worldError: true, now: at(47) }))), "offline");
  });

  it("error wraps the base state with the API message and a fix", () => {
    const s = derivePlayState(input({ local: { error: { message: "No backpack slot", fix: "inventory" } } }));
    assert.equal(s.kind, "error");
    if (s.kind !== "error") return;
    assert.equal(s.base.kind, "ready");
    assert.equal(s.message, "No backpack slot");
    assert.equal(s.fix, "inventory");
    const late = derivePlayState(input({ now: at(47), local: { error: { message: "x" } } }));
    assert.equal(late.kind === "error" && late.base.kind, "ready");
    assert.equal(late.kind === "error" && late.fix, undefined);
  });

  it("an error never hides loading or joining", () => {
    const error = { message: "boom", fix: "retry" as const };
    assert.equal(kind(derivePlayState(input({ local: { joining: true, error } }))), "joining");
    assert.equal(kind(derivePlayState(input({ session: { loading: true, kind: "user" }, local: { error } }))), "loading");
  });

  it("signed out: a failed guest start or an expired session shows its bubble over PLAY", () => {
    const error = { message: "Too many new guests", fix: "retry" as const };
    const s = derivePlayState(input({ session: { loading: false, kind: "anon" }, me: null, stash: null, local: { error } }));
    assert.equal(s.kind, "error");
    assert.equal(s.kind === "error" && s.base.kind, "signed_out");
    assert.equal(playAction(s), "signin");
  });

  it("one-tap guest play: DROPPING IN… while the guest session starts (no session yet)", () => {
    const s = derivePlayState(input({ session: { loading: false, kind: "anon" }, me: null, stash: null, local: { joining: true } }));
    assert.deepEqual(s, { kind: "joining" });
  });

  it("riskLine wording", () => {
    assert.equal(riskLine("guest", 3), "Basic gear · loot isn't kept");
    assert.equal(riskLine("user", 0), "Basic gear · nothing at risk");
    assert.equal(riskLine("user", 2), "2 items at risk");
  });
});

describe("playAction", () => {
  it("maps every state to what pressing PLAY does", () => {
    assert.equal(playAction({ kind: "ready", sub: "", tone: "lime" }), "join");
    assert.equal(playAction({ kind: "rejoin" }), "join");
    assert.equal(playAction({ kind: "closed", label: "NEXT MAP", nextInS: 5 }), "arm");
    assert.equal(playAction({ kind: "armed", nextInS: 5 }), "disarm");
    assert.equal(playAction({ kind: "signed_out" }), "signin");
    assert.equal(playAction({ kind: "offline" }), "retry_status");
    assert.equal(playAction({ kind: "loading" }), null);
    assert.equal(playAction({ kind: "joining" }), null);
    assert.equal(playAction({ kind: "gear_in_raid", settlesAtLocal: "" }), null);
    assert.equal(playAction({ kind: "error", base: { kind: "ready", sub: "", tone: "lime" }, message: "x" }), "join");
    assert.equal(playAction({ kind: "error", base: { kind: "closed", label: "NEW MAP", nextInS: 1 }, message: "x" }), "arm");
  });
});

describe("classifyJoinFailure", () => {
  const T = at(5);
  it("entry_closed lets the clock show NEXT MAP / NEW MAP", () => {
    assert.deepEqual(classifyJoinFailure(409, { error: "entry_closed", message: "closed", serverTime: T, openAt: T + 1 }), { kind: "closed" });
  });
  it("world_starting retries after retryInMs (3 s by default), world_full too", () => {
    assert.deepEqual(classifyJoinFailure(503, { error: "world_starting", message: "m", serverTime: T, retryInMs: 3000 }), {
      kind: "retry",
      afterMs: 3000,
      message: "m",
    });
    const full = classifyJoinFailure(503, { error: "world_full" as never, message: "", serverTime: T });
    assert.equal(full.kind === "retry" && full.afterMs, 3000);
  });
  it("hex join refusals of the choice (WP-7): a tile one goes back to Auto, a server one opens the server list", () => {
    for (const code of ["tile_closed", "tile_full", "side_full", "bad_tile"]) {
      const f = classifyJoinFailure(409, { error: code as never, message: "That tile is full. Try another one.", serverTime: T });
      assert.equal(f.kind, "pick", code);
      if (f.kind !== "pick") continue;
      assert.equal(f.reset, "tile", code);
      assert.equal(f.error.fix, "retry", code);
      assert.match(f.error.message, /switched to Auto\.$/, code);
    }
    for (const code of ["server_full", "server_closed", "no_server"]) {
      const f = classifyJoinFailure(code === "no_server" ? 404 : 409, { error: code as never, message: "", serverTime: T });
      assert.equal(f.kind === "pick" && f.reset, "server", code);
      assert.equal(f.kind === "pick" && f.error.fix, "server", code);
      assert.ok(f.kind === "pick" && f.error.message.length > 0, code);
    }
    // The API's own sentence wins (server_full names the other server).
    const full = classifyJoinFailure(409, { error: "server_full" as never, message: "EU-1 is full. Try EU-2.", serverTime: T });
    assert.equal(full.kind === "pick" && full.error.message, "EU-1 is full. Try EU-2.");
  });
  it("in_transit (HW §7.6 step 10: mid-hop) retries after retryInMs, 1 s by default, at most 5 s", () => {
    assert.deepEqual(classifyJoinFailure(409, { error: "in_transit" as never, message: "", serverTime: T, retryInMs: 1000 }), {
      kind: "retry",
      afterMs: 1000,
      message: "Your raider is crossing to another tile. Try again in a moment.",
    });
    const none = classifyJoinFailure(409, { error: "in_transit" as never, message: "", serverTime: T });
    assert.equal(none.kind === "retry" && none.afterMs, 1000);
    const long = classifyJoinFailure(409, { error: "in_transit" as never, message: "", serverTime: T, retryInMs: 60_000 });
    assert.equal(long.kind === "retry" && long.afterMs, 5000);
  });
  it("in_raid carries settlesAt", () => {
    assert.deepEqual(classifyJoinFailure(409, { error: "in_raid", message: "m", serverTime: T, settlesAt: T + 60_000 }), {
      kind: "in_raid",
      settlesAt: T + 60_000,
    });
    assert.deepEqual(classifyJoinFailure(409, { error: "in_raid", message: "m", serverTime: T }), { kind: "in_raid", settlesAt: null });
    // Hex world (WP-7 hexJoin): another PROTOCOL_V or world digest → 426 update_required → PLAY becomes UPDATE.
    assert.deepEqual(classifyJoinFailure(426, { error: "update_required" as never, message: "Update required", serverTime: T }), { kind: "update_required" });
    assert.deepEqual(classifyJoinFailure(426, null), { kind: "update_required" });
  });
  it("loadout codes offer Fix loadout; 401 offers Sign in; conflict and 5xx offer Try again", () => {
    for (const code of ["bad_item", "dup_slot", "bad_slot", "no_backpack_room", "item_unavailable", "bad_qty", "not_enough"] as const) {
      const f = classifyJoinFailure(400, { error: code, message: `msg ${code}`, serverTime: T });
      assert.deepEqual(f, { kind: "error", error: { message: `msg ${code}`, fix: "inventory" } }, code);
    }
    const auth = classifyJoinFailure(401, { error: "unauthenticated", message: "Sign in first.", serverTime: T });
    assert.deepEqual(auth, { kind: "error", error: { message: "Your session expired. Sign in again or play as a guest.", fix: "signin" } });
    const conflict = classifyJoinFailure(409, { error: "conflict", message: "busy", serverTime: T });
    assert.equal(conflict.kind === "error" && conflict.error.fix, "retry");
    const crash = classifyJoinFailure(500, null);
    assert.equal(crash.kind === "error" && crash.error.fix, "retry");
    const net = classifyJoinFailure(0, null);
    assert.equal(net.kind === "error" && net.error.fix, "retry");
  });
  it("entry_limit is a plain message (nothing to fix until the next map)", () => {
    const f = classifyJoinFailure(409, { error: "entry_limit", message: "4 times", serverTime: T });
    assert.deepEqual(f, { kind: "error", error: { message: "4 times" } });
  });
  it("the free-kit limit (entry_limit + retryInMs, HW §8.6) counts `next in` down on the PLAY bubble and goes away at 0", () => {
    const wait = 12 * 60_000 + 30_000;
    const f = classifyJoinFailure(409, { error: "entry_limit", message: freeKitLimitLabel(wait), serverTime: T, retryInMs: wait });
    assert.deepEqual(f, { kind: "error", error: { message: freeKitLimitLabel(wait), fix: "gear", freeKitUntil: T + wait } });
    const err = f.kind === "error" ? f.error : null;
    const s0 = derivePlayState(input({ now: T, local: { error: err } }));
    assert.equal(s0.kind === "error" && s0.message, "Free-kit entries: next in 12:30 — or bring your own gear");
    assert.equal(s0.kind === "error" && s0.fix, "gear");
    const s1 = derivePlayState(input({ now: T + 90_000, local: { error: err } }));
    assert.equal(s1.kind === "error" && s1.message, "Free-kit entries: next in 11:00 — or bring your own gear");
    assert.notEqual(derivePlayState(input({ now: T + wait, local: { error: err } })).kind, "error", "free again: the bubble is gone");
    // No server time in the answer: the local clock anchors it.
    const g = classifyJoinFailure(409, { error: "entry_limit", message: "", retryInMs: 1000 }, 5_000);
    assert.equal(g.kind === "error" && g.error.freeKitUntil, 6_000);
  });
  it("every other refusal gets player words and a next action, never a bare code or HTTP status", () => {
    const cases: Array<[number, Partial<WorldJoinErrorBody> | null, RegExp, string]> = [
      [403, { error: "guest_play_disabled", message: "", serverTime: T }, /Guest play is off/, "signin"],
      [409, { error: "not_on_map", message: "Your raider is no longer on the map.", serverTime: T }, /Drop in again/, "retry"],
      [400, { error: "bad_body", message: "Loadout data is malformed.", serverTime: T }, /Reload the page/, "reload"],
      [403, { error: "cross_site" as never, message: "", serverTime: T }, /blocked the request/, "reload"],
      [429, null, /Too many tries/, "retry"],
      [502, null, /restarting/, "retry"],
      [0, null, /Couldn't reach the server/, "retry"],
      [418, null, /^Couldn't drop in\. Try again\.$/, "retry"],
      [409, { error: "weird_failure" as never, message: "", serverTime: T }, /^Couldn't drop in\. Try again\.$/, "retry"],
    ];
    for (const [status, body, text, fix] of cases) {
      const f = classifyJoinFailure(status, body);
      assert.equal(f.kind, "error", String(status));
      if (f.kind !== "error") continue;
      assert.match(f.error.message, text, String(status));
      assert.doesNotMatch(f.error.message, /^[a-z_]+$/);
      assert.doesNotMatch(f.error.message, /\d{3}|weird_failure/, "no raw status or code");
      assert.equal(f.error.fix, fix, String(status));
    }
    const full = classifyJoinFailure(503, { error: "world_full" as never, message: "", serverTime: T });
    assert.match(full.kind === "retry" ? full.message : "", /map is full/);
  });
});

describe("guestStartFailure", () => {
  it("the throttle names the wait; other refusals say what to do", () => {
    assert.deepEqual(guestStartFailure(429, "rate_limited", 42), {
      message: "Too many new guests from your network. Try again in 42 s, or sign in.",
      fix: "retry",
    });
    assert.match(guestStartFailure(429, undefined).message, /in a minute/);
    assert.deepEqual(guestStartFailure(403, "guest_play_disabled").fix, "signin");
    assert.deepEqual(guestStartFailure(403, "cross_site").fix, "reload");
    assert.match(guestStartFailure(0, undefined).message, /Check your connection/);
    assert.match(guestStartFailure(503, "busy").message, /restarting/);
    assert.equal(guestStartFailure(400, "bad_body").fix, "retry");
  });
});

describe("hex world (WP-9, HW §12.2)", () => {
  const signedIn = (hex: PlayInput["hex"]): PlayInput => ({
    session: { loading: false, kind: "user" },
    stash: { loaded: true, inRaid: false, atRisk: 0, starterClaimed: true },
    world: null,
    worldError: false,
    me: { serverTime: 0, activeEntry: null, lastRaid: null } as unknown as PlayInput["me"],
    local: { joining: false, armedCycle: null, error: null, hidden: false, inRaidUntil: null },
    now: Date.UTC(2026, 9, 14, 12, 3),
    hex,
  });

  it("a stale shell reads Update required and reloads; it never offers a join", () => {
    const s = derivePlayState(signedIn({ outdated: true, line: "PLAY · Auto" }));
    assert.equal(s.kind, "update_required");
    assert.equal(playAction(s), "reload");
  });

  it("ready carries the world line; without one (a newcomer) the state is the old ready", () => {
    const s = derivePlayState(signedIn({ outdated: false, line: "PLAY · Mill Creek (T1)" }));
    assert.equal(s.kind, "ready");
    assert.equal(s.kind === "ready" ? s.world : null, "PLAY · Mill Creek (T1)");
    const n = derivePlayState(signedIn({ outdated: false, line: null }));
    assert.equal(n.kind === "ready" ? n.world : "x", undefined);
  });
});
