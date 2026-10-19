/**
 * The host's event runner (WP-10; HW §9.2, §9.12, §11.1 Tile; plan §0.3 «world/event-runner.ts × world/feed-relay.ts»):
 * a plan reaches its room and runs once; its ticker lines are scheduled (`Oil pump starts in 1:00`, `Boss is awake`)
 * and a void or skipped plan cancels them; a plan first seen too late is skipped and W is told once; an event boss
 * stands at its spot; the room's mints and summary go through the post queue in order, buffered while W is away.
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  CHAT,
  EVAC,
  SERVER_TICK_MS,
  RES_EVENTS,
  RES_PLAN,
  eventCapUnits,
  hexLayout,
  mulberry32,
  tileCycleOf,
  type DeepTier,
  type MapId,
  type SiteKind,
  type WorldAssignment,
  type WorldEventPlan,
} from "@extract/shared";
import { Match } from "../sim/match.js";
import { counterUid } from "../sim/test-utils.js";
import { TickerOutbox } from "./feed-relay.js";
import { applyEventPlans, applyPlanToRoom, resetEventRunner, setResPostQueue } from "./event-runner.js";
import { ResPostQueue } from "./res-posts.js";
import type { TileDirectory, TileRoom } from "./tile-directory.js";
import type { ResPost } from "../net/web-api.js";

const L = hexLayout();
const CYCLE = 1000;
const MIN = 60_000;

function room(key: string, siteKind: SiteKind, bossEvent: null = null): { r: TileRoom & { ticker: TickerOutbox; t: number }; startsAt: number } {
  const t = L.byKey.get(key)!;
  const tc = tileCycleOf(t.phase, CYCLE);
  const clock = { t: tc.startsAt - 20_000 };
  const m = new Match({
    roster: [], rng: mulberry32(7), mapId: t.mapId as MapId, mapSeed: 5, lootSeed: 99, newUid: counterUid, now: () => clock.t,
    strictLedger: true, envSeed: 1, weatherOverride: "clear", npcBrains: false, mode: "live",
    world: { cycleId: CYCLE, shard: 0, cycleStartsAt: tc.startsAt, entryCloseMs: tc.lobbyCloseAt - tc.startsAt, bossEvent, tile: { worldId: "eu1", key, tier: t.tier, siteKind, reopenEmpty: false, evacLeft: EVAC.PAID_PER_CYCLE } },
  });
  const r = {
    match: m,
    disposed: false,
    ticker: new TickerOutbox(() => clock.t),
    get t() {
      return clock.t;
    },
    set t(v: number) {
      clock.t = v;
    },
    wipe() {},
    async forceDispose() {},
  };
  return { r: r as unknown as TileRoom & { ticker: TickerOutbox; t: number }, startsAt: tc.startsAt };
}

let n = 0;
function plan(key: string, kind: WorldEventPlan["kind"], startsAt: number, state: WorldEventPlan["state"] = "planned"): WorldEventPlan {
  const t = L.byKey.get(key)!;
  const res = kind in RES_EVENTS.KINDS;
  const d = res ? RES_EVENTS.KINDS[kind as keyof typeof RES_EVENTS.KINDS] : null;
  return {
    id: `00000000-0000-4000-9000-${String(++n).padStart(12, "0")}`, worldId: "eu1", tileKey: key, cycle: CYCLE, tier: t.tier as DeepTier, kind,
    startsAt: startsAt + (d?.startMs ?? 0), endsAt: startsAt + (d?.endMs ?? 45 * MIN), cap: d ? eventCapUnits(kind as "oil", t.tier as DeepTier) : 0, seedHash: "0".repeat(64), state,
  };
}

const sent: ResPost[] = [];
let up = true;
const queue = new ResPostQueue({ now: () => 0, send: async (p) => (up ? (sent.push(p), "ok") : "failed") });

beforeEach(() => {
  resetEventRunner();
  setResPostQueue(queue);
  sent.length = 0;
  up = true;
});

const T3 = L.tiles.find((t) => t.tier === 3)!.key;
const T2 = L.tiles.find((t) => t.tier === 2)!.key;

test("a resource plan runs in its room once and schedules `<Event> starts in 1:00` SOON_MS before its start", () => {
  const { r, startsAt } = room(T3, "oilfield");
  const p = plan(T3, "oil", startsAt);
  assert.equal(applyPlanToRoom(r, p, startsAt - 10 * MIN), "applied");
  assert.equal(applyPlanToRoom(r, p, startsAt - 10 * MIN), "same");
  assert.equal(r.ticker.plannedCount, 1);
  r.t = p.startsAt - CHAT.TICKER.SOON_MS;
  assert.deepEqual((r.ticker.take(null) ?? []).map((l) => l.t), ["Oil pump starts in 1:00"]);
  assert.equal(r.match.resEvents.plan?.id, p.id);
});

test("a plan first seen later than startsAt − SKIP_IF_LATER_THAN_MS is skipped: its lines cancelled, W told once", async () => {
  const { r, startsAt } = room(T3, "oilfield");
  const p = plan(T3, "oil", startsAt);
  assert.equal(applyPlanToRoom(r, p, p.startsAt - RES_PLAN.SKIP_IF_LATER_THAN_MS + 1), "skipped");
  assert.equal(applyPlanToRoom(r, p, p.startsAt - RES_PLAN.SKIP_IF_LATER_THAN_MS + 1), "skipped");
  await queue.flush();
  const states = sent.filter((s) => s.path === "/api/world/event");
  assert.equal(states.length, 1);
  assert.deepEqual(states[0]!.body, { kind: "res_state", eventId: p.id, matchId: r.match.state.matchId, state: "skipped" });
  assert.equal(r.ticker.plannedCount, 0);
  assert.equal(r.match.resEvents.plan, null);
  // Another yard set than the room's is skipped too.
  const { r: r2, startsAt: s2 } = room(T3, "idle");
  assert.equal(applyPlanToRoom(r2, plan(T3, "oil", s2), s2 - 10 * MIN), "skipped");
});

test("a void plan cancels its lines and stops the event before its start", () => {
  const { r, startsAt } = room(T3, "oilfield");
  const p = plan(T3, "oil", startsAt);
  applyPlanToRoom(r, p, startsAt - 10 * MIN);
  assert.equal(r.ticker.plannedCount, 1);
  assert.equal(applyPlanToRoom(r, { ...p, state: "void" }, startsAt), "void");
  assert.equal(r.ticker.plannedCount, 0);
  assert.equal(r.match.resEvents.state, "VOID");
});

test("an event boss stands at its spot with the plan, and `Boss is awake` comes at the cycle start", () => {
  const { r, startsAt } = room(T3, "idle");
  const kind = RES_PLAN.BOSS_KIND[3];
  const p = plan(T3, kind, startsAt);
  assert.equal(applyPlanToRoom(r, p, startsAt - 10 * MIN), "applied");
  assert.equal(r.match.state.bossKind, kind);
  assert.equal(r.match.state.bossState, 1);
  assert.ok(r.match.eventBoss()?.pub.alive);
  r.t = startsAt;
  assert.deepEqual((r.ticker.take(null) ?? []).map((l) => l.t), ["Boss is awake"]);
});

test("end to end on a T4 room: a Serum Lab plan through applyPlanToRoom — `Serum lab starts in 1:00` at 14:00, the Chemist stands and `Boss is awake` at 15:00", () => {
  const T4 = L.tiles.find((t) => t.tier === 4)!.key;
  const { r, startsAt } = room(T4, "lab");
  const p = plan(T4, "lab", startsAt);
  assert.equal(p.startsAt - startsAt, RES_EVENTS.KINDS.lab.startMs, "15:00 of the cycle");
  assert.equal(p.cap, eventCapUnits("lab", 4));
  assert.equal(applyPlanToRoom(r, p, startsAt - 10 * MIN), "applied");
  assert.equal(r.ticker.plannedCount, 2, "the countdown and the boss line");
  // The test's room holds a whole Match (room() above); the directory's TileMatch type shows only what it calls.
  const m = r.match as unknown as Match;
  const step = (to: number) => {
    while (r.t < to) {
      r.t = Math.min(to, r.t + 1_000);
      m.step(SERVER_TICK_MS);
      m.drainEvents();
    }
  };
  const said: string[] = [];
  const take = () => said.push(...(r.ticker.take(null) ?? []).map((l) => l.t));
  step(p.startsAt - CHAT.TICKER.SOON_MS - 1_000);
  take();
  assert.deepEqual(said, [], "nothing before 14:00");
  assert.equal(m.allRuntimes().some((rt) => rt.nickname === "Chemist" && rt.pub.alive), false, "the Chemist is not up before the lab starts");
  step(p.startsAt - CHAT.TICKER.SOON_MS);
  take();
  assert.deepEqual(said, ["Serum lab starts in 1:00"]);
  step(p.startsAt + 1_000);
  take();
  assert.deepEqual(said, ["Serum lab starts in 1:00", "Boss is awake"]);
  const chemist = m.allRuntimes().find((rt) => rt.nickname === "Chemist");
  assert.ok(chemist?.pub.alive, "the Chemist stands at 15:00");
  assert.equal(m.resEvents.kind, "lab");
  assert.equal(m.resEvents.cap, 400, "400 cases on T4 (caps in units)");
  // A repeat of the plan on the next assignment adds no second line.
  assert.equal(applyPlanToRoom(r, p, startsAt - 10 * MIN), "same");
  step(p.startsAt + 5_000);
  take();
  assert.deepEqual(said, ["Serum lab starts in 1:00", "Boss is awake"]);
});

test("applyEventPlans: plans by their room (tile, cycle); a later room gets them on the next assignment; lateness by first sight", () => {
  const { r, startsAt } = room(T3, "oilfield");
  const p = plan(T3, "oil", startsAt);
  const other = plan(T2, "oil", startsAt);
  let rooms: Array<{ key: string; cycle: number; room: TileRoom }> = [];
  const dir = {
    current: () => ({ serverTime: startsAt - 10 * MIN }) as WorldAssignment,
    roomOf: (key: string, cycle: number) => rooms.find((e) => e.key === key && e.cycle === cycle),
  } as unknown as TileDirectory;
  applyEventPlans(dir, [p, other]);
  const planOf = () => r.match.resEvents.plan;
  assert.equal(planOf(), null, "no room yet");
  rooms = [{ key: T3, cycle: CYCLE, room: r }];
  // The next poll comes after the skip line: the plan was first seen 10 min ahead, so it still runs.
  (dir as unknown as { current: () => WorldAssignment }).current = () => ({ serverTime: p.startsAt - 30_000 }) as WorldAssignment;
  applyEventPlans(dir, [p, other]);
  assert.equal(planOf()?.id, p.id);
});

test("the post queue keeps the order (a summary never overtakes its mints), buffers while W is away, drops past the buffer", async () => {
  let now = 0;
  const out: string[] = [];
  let ok = false;
  const q = new ResPostQueue({ now: () => now, send: async (p) => (ok ? (out.push(p.path), "ok") : "failed") });
  q.push({ path: "/api/world/resource-mint", body: { eventId: "E" } as never });
  q.push({ path: "/api/world/event-summary", body: { eventId: "E" } as never });
  await q.flush();
  assert.equal(q.size, 2);
  ok = true;
  await q.flush();
  assert.deepEqual(out, ["/api/world/resource-mint", "/api/world/event-summary"]);
  ok = false;
  q.push({ path: "/api/world/resource-mint", body: { eventId: "E" } as never });
  await new Promise((r) => setImmediate(r));
  now = RES_PLAN.HOST_BUFFER_MS + 1;
  ok = true;
  await q.flush();
  assert.equal(q.dropped, 1);
  assert.equal(q.size, 0);
});

test("the post queue: one lane per event — an event whose posts keep failing never holds back another room's mints and summary", async () => {
  let now = 0;
  const out: string[] = [];
  // W answers 5xx for every post of event A (its row is broken), and answers B's.
  const q = new ResPostQueue({ now: () => now, send: async (p) => ((p.body as { eventId: string }).eventId === "A" ? "failed" : (out.push(`${(p.body as { eventId: string }).eventId}${p.path}`), "ok")) });
  q.push({ path: "/api/world/resource-mint", body: { eventId: "A" } as never });
  q.push({ path: "/api/world/event-summary", body: { eventId: "A" } as never });
  q.push({ path: "/api/world/resource-mint", body: { eventId: "B" } as never });
  q.push({ path: "/api/world/event-summary", body: { eventId: "B" } as never });
  await q.flush();
  assert.deepEqual(out, ["B/api/world/resource-mint", "B/api/world/event-summary"], "B's posts land, in their order");
  assert.equal(q.size, 2, "A's wait in their own lane");
  assert.equal(q.laneCount, 1);
  // B's next event keeps landing while A still fails; past the buffer only A's posts age out — nothing else is dropped.
  now = RES_PLAN.HOST_BUFFER_MS - 1;
  q.push({ path: "/api/world/resource-mint", body: { eventId: "C" } as never });
  await q.flush();
  assert.equal(out.at(-1), "C/api/world/resource-mint");
  now = RES_PLAN.HOST_BUFFER_MS + 1;
  await q.flush();
  assert.equal(q.dropped, 2);
  assert.equal(q.sent, 3);
  assert.equal(q.size, 0);
  assert.equal(q.laneCount, 0);
});
