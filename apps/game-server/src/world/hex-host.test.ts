/**
 * A hex world host end to end (WP-7; HW §5.4–§5.5, §7.8, §8.1): a real Colyseus server running the
 * TileDirectory with the production deps (net/web-api.ts) against a stub web (a local HTTP server answering
 * the HMAC routes with an L1 assignment), driven by the real colyseus.js client (the web app's copy).
 *   - boot: `prepare` builds the static runtimes of the 9 L1 tiles before the process listens;
 *   - rooms: one per open tile cycle, each registered with raids/open (the tile part);
 *   - admission over WebSocket into a T1 room with a hex ticket (world, tile, protocol), JOINED;
 *   - the heartbeat: the seat holder on its side;
 *   - sleep: an empty room drops to SERVER.SLEEP_TICK_HZ and records no replay; an admission wakes it;
 *   - the paid T2 extract: the flare burns at the channel start and the host posts /api/world/evac with a
 *     use id (the same id on a retry);
 *   - the raid ticker (WP-14 client): an assignment's fresh feed lines reach a raider in a room of the host as
 *     `ev.ticker` with W's line id, a stale one does not, W's merged revision («×2») comes with the same id, the next
 *     poll sends the feed cursor back; an event plan's line (scheduleEventTicker) and a supply drop's announcement
 *     reach the raider too.
 * The world clock is shifted (WORLD_DEV_CLOCK_OFFSET_MS) to two minutes into a T1 tile's cycle.
 */

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { Encoder } from "@colyseus/schema";
import { EVAC, EVAC_FLARE_DEF, NET, PROTOCOL_V, S2C, SERVER, TILE, hexLayout, tileCycleNow, tilesAtLevel, type AssignmentFeedLine, type EventsMsg, type JoinedMsg, type JoinTicket } from "@extract/shared";

Encoder.BUFFER_SIZE = NET.ENCODER_BUFFER_BYTES;

const { Server, matchMaker } = await import("@colyseus/core");
const { WebSocketTransport } = await import("@colyseus/ws-transport");
const { defineRooms } = await import("../rooms/define.js");
const { signJoinTicket } = await import("../auth/ticket.js");
const { TileDirectory, defaultTileDeps } = await import("./tile-directory.js");
const { standaloneAssignment } = await import("./assignment.js");
const { setAdmitter } = await import("./admission.js");
const { ReplayRecorder } = await import("../sim/replay-recorder.js");
const { killPlayer } = await import("../sim/death.js");
const { giveStack } = await import("../sim/test-utils.js");
const { scheduleEventTicker } = await import("./feed-relay.js");
type Dir = InstanceType<typeof TileDirectory>;
type Rec = InstanceType<typeof ReplayRecorder>;

interface SdkRoom {
  sessionId: string;
  onMessage(type: string, cb: (msg: unknown) => void): void;
  leave(consented?: boolean): Promise<number>;
}
interface SdkClient {
  joinById(roomId: string, options?: unknown): Promise<SdkRoom>;
}
const webRequire = createRequire(new URL("../../../web/package.json", import.meta.url));
const sdk = (await import(pathToFileURL(webRequire.resolve("colyseus.js")).href)) as { Client: new (url: string) => SdkClient };

const SECRET = "hex-host-e2e-secret-0123456789abcdef";
const WORLD = "eu1";
const L = hexLayout();
const L1 = tilesAtLevel(1, L);
const T1 = L1.find((k) => L.byKey.get(k)!.tier === 1)!;
const T2 = L1.find((k) => L.byKey.get(k)!.tier === 2)!;
const saved: Record<string, string | undefined> = {};
function setEnv(k: string, v: string | undefined) {
  if (!(k in saved)) saved[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}
const worldNowT = () => Date.now() + Number(process.env.WORLD_DEV_CLOCK_OFFSET_MS ?? 0);

// ---------------------------------------------------------------- stub web

const calls: Array<{ path: string; body: Record<string, unknown>; query: string }> = [];
let evacFailFirst = 0;
/** The next assignment answer carries these feed lines and this cursor (WP-14 client), once. */
let feedNext: { lines: AssignmentFeedLine[]; cursor: number } | null = null;
let web: HttpServer;
let http: HttpServer;
let gameServer: InstanceType<typeof Server>;
let client: SdkClient;
let dir: Dir;
let warm: { tiles: number; built: number; ms: number };
let listenedAfterWarm = false;
const joined: SdkRoom[] = [];

function startWeb(): Promise<number> {
  web = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const [path = "", query = ""] = (req.url ?? "").split("?");
      const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
      calls.push({ path, body, query });
      let status = 200;
      let out: unknown = { ok: true };
      if (path === "/api/world/assignment") {
        // As W does: no new lines — the cursor the host sent comes back.
        const after = Number(new URLSearchParams(query).get("feedAfter") ?? 0);
        const feed = feedNext ?? { lines: [], cursor: Number.isFinite(after) && after > 0 ? after : 0 };
        out = { ...standaloneAssignment({ worldId: WORLD, serverId: "eu1-h1", hostPath: "/h1" }, worldNowT(), 1), feed };
        feedNext = null;
      }
      else if (path === "/api/raids/open") out = { status: "opened", autosellMult: 1, mintMult: 1, ...(body.tile && L.byKey.get((body.tile as { tileKey: string }).tileKey)?.tier === 2 ? { evacLeft: EVAC.PAID_PER_CYCLE } : {}) };
      else if (path === "/api/raids/enter") out = { status: "accepted", snapshot: null, level: 3, guest: false, pool: [], bossFill: [], autosellMult: 1, side: `u:${String(body.userId)}` };
      else if (path === "/api/world/heartbeat") out = { accepted: 1 };
      else if (path === "/api/world/evac") {
        if (evacFailFirst > 0) {
          evacFailFirst--;
          status = 503;
          out = {};
        } else out = { status: "ok", left: EVAC.PAID_PER_CYCLE - 1 };
      }
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => web.listen(0, "127.0.0.1", () => resolve((web.address() as AddressInfo).port)));
}

const waitFor = async (cond: () => boolean, ms = 8_000) => {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

function hexTicket(userId: string, matchId: string, tileKey: string): JoinTicket {
  return signJoinTicket({ userId, nickname: `u${userId.slice(0, 5)}`, issuedAt: Date.now(), matchId, entryId: randomUUID(), worldId: WORLD, tileKey, protoV: PROTOCOL_V }, SECRET);
}

async function joinTile(t: JoinTicket, roomId: string, mapHash: string): Promise<{ room: SdkRoom; hello: JoinedMsg }> {
  const room = await client.joinById(roomId, { ticket: t, mapHash });
  room.onMessage(S2C.EV, () => {});
  joined.push(room);
  const hello = await new Promise<JoinedMsg>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("no JOINED")), 5_000);
    room.onMessage(S2C.JOINED, (m) => {
      clearTimeout(to);
      resolve(m as JoinedMsg);
    });
  });
  return { room, hello };
}

before(async () => {
  const webPort = await startWeb();
  setEnv("GAME_SERVER_HMAC_SECRET", SECRET);
  setEnv("WEB_API_BASE_URL", `http://127.0.0.1:${webPort}`);
  setEnv("NODE_ENV", "test");
  setEnv("WORLD_SERVER_ID", WORLD);
  setEnv("GAME_SERVER_ID", "eu1-h1");
  setEnv("GAME_HOST_PATH", "/h1");
  // Two minutes into the T1 tile's next cycle: its lobby entry open, far from its wipe.
  const now = Date.now();
  const next = tileCycleNow(L.byKey.get(T1)!.phase, now).cycle + 1;
  const startsAt = next * TILE.CYCLE_MS + L.byKey.get(T1)!.phase * TILE.PHASE_STEP_MS;
  setEnv("WORLD_DEV_CLOCK_OFFSET_MS", String(startsAt + 2 * 60_000 - now));

  http = createServer();
  gameServer = new Server({ transport: new WebSocketTransport({ server: http }), gracefullyShutdown: false, greet: false });
  defineRooms(gameServer);
  dir = new TileDirectory(defaultTileDeps({ worldId: WORLD, serverId: "eu1-h1", hostPath: "/h1" }));
  setAdmitter(dir);
  // index.ts order: the tiles' static runtimes before listen.
  warm = await dir.prepare();
  await gameServer.listen(0);
  listenedAfterWarm = warm.built > 0;
  client = new sdk.Client(`ws://127.0.0.1:${(http.address() as AddressInfo).port}`);
  await dir.start();
  await waitFor(() => dir.allRooms().length > 0 && dir.allRooms().every((e) => e.registered));
});

after(async () => {
  dir.stop();
  for (const r of joined) await Promise.race([r.leave().catch(() => {}), new Promise((res) => setTimeout(res, 200))]);
  for (const e of dir.allRooms()) {
    const room = matchMaker.getLocalRoomById(e.roomId) as unknown as { reservedSeatTimeouts: Record<string, NodeJS.Timeout>; disconnect(): Promise<void> } | undefined;
    if (room) {
      for (const t of Object.values(room.reservedSeatTimeouts)) clearTimeout(t);
      await room.disconnect();
    }
  }
  gameServer.transport.shutdown();
  http.close(() => {});
  web.close();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const pm2 = createRequire(import.meta.resolve("@colyseus/core"))("@pm2/io") as { destroy(): void };
  pm2.destroy();
  const stats = (await import(new URL("./Stats.mjs", import.meta.resolve("@colyseus/core")).href)) as { clearAutoPersistInterval(): void };
  stats.clearAutoPersistInterval();
});

test("boot: the L1 tiles' runtimes are built before listen; one registered room per open tile cycle", () => {
  assert.equal(warm.tiles, L1.length);
  assert.ok(warm.built >= L1.length, `${warm.built} runtimes built before listen`);
  assert.ok(listenedAfterWarm);
  const keys = new Set(dir.allRooms().map((e) => e.key));
  assert.deepEqual([...keys].sort(), [...L1].sort(), "every L1 tile has its running cycle's room");
  const opens = calls.filter((c) => c.path === "/api/raids/open");
  assert.ok(opens.length >= L1.length);
  const t1 = opens.find((c) => (c.body.tile as { tileKey: string }).tileKey === T1)!;
  assert.equal((t1.body.tile as { worldId: string }).worldId, WORLD);
  assert.equal((t1.body.tile as { hostPath: string }).hostPath, "/h1");
  assert.equal((t1.body.tile as { protocolV: number }).protocolV, PROTOCOL_V);
});

test("a T1 admission over WebSocket, the heartbeat, sleep at SLEEP_TICK_HZ without replay, an admission wakes the room", async () => {
  const e = dir.allRooms().find((x) => x.key === T1 && worldNowT() < x.tc.lobbyCloseAt)!;
  assert.ok(e, "the T1 room of the running cycle");
  const room = matchMaker.getLocalRoomById(e.roomId) as unknown as { match: import("../sim/match.js").Match; sleepRate: boolean; replay: Rec | null };
  const chunks: Array<{ final: boolean; seq: number }> = [];
  room.replay = new ReplayRecorder(room.match, { onChunk: (c) => chunks.push({ final: c.final, seq: c.seq }), chunkMs: 60_000 });

  const uid = randomUUID();
  const { hello } = await joinTile(hexTicket(uid, e.matchId, T1), e.roomId, room.match.mapRt.hash);
  assert.equal(hello.matchId, e.matchId);
  const enter = calls.find((c) => c.path === "/api/raids/enter" && c.body.userId === uid)!;
  assert.equal(enter.body.matchId, e.matchId);
  const hb = dir.heartbeatBody().rooms.find((r) => r.matchId === e.matchId)!;
  assert.equal(hb.seatHolders, 1);
  assert.deepEqual(hb.bySide, { [`u:${uid}`]: 1 });
  await dir.heartbeat();
  assert.ok(calls.some((c) => c.path === "/api/world/heartbeat" && (c.body.rooms as Array<{ matchId: string }>).some((r) => r.matchId === e.matchId)));

  // The raider dies (the body empties nothing: sleep counts living humans only); the clock jumps past SLEEP_AFTER_MS.
  await waitFor(() => (room.replay?.stats.ticks ?? 0) > 5);
  const rt = room.match.currentOf(uid)!;
  killPlayer(room.match, rt, null, "rifle");
  await sleepMs(1_200);
  setEnv("WORLD_DEV_CLOCK_OFFSET_MS", String(Number(process.env.WORLD_DEV_CLOCK_OFFSET_MS) + SERVER.SLEEP_AFTER_MS + 2_000));
  await waitFor(() => room.match.asleep && room.sleepRate, 5_000);
  assert.ok(chunks.length >= 1 && chunks.every((c) => !c.final), "the open chunk was sealed when the room fell asleep");
  const ticks = room.replay!.stats.ticks;
  let steps = 0;
  const step = room.match.step.bind(room.match);
  room.match.step = (dt: number) => {
    steps++;
    step(dt);
  };
  await sleepMs(2_100);
  assert.ok(steps >= 1 && steps <= 3 * SERVER.SLEEP_TICK_HZ, `${steps} steps in 2.1 s asleep (SLEEP_TICK_HZ ${SERVER.SLEEP_TICK_HZ})`);
  assert.equal(room.replay!.stats.ticks, ticks, "no replay while asleep");

  // A new admission wakes the room: full rate, the replay goes on with a new chunk.
  await joinTile(hexTicket(randomUUID(), e.matchId, T1), e.roomId, room.match.mapRt.hash);
  assert.equal(room.match.asleep, false);
  assert.equal(room.sleepRate, false);
  steps = 0;
  await sleepMs(500);
  assert.ok(steps > 5, `${steps} steps in 0.5 s awake`);
  assert.ok(room.replay!.stats.ticks > ticks);
  room.match.step = step;
});

test("the paid T2 extract: the flare burns at the start, the host posts /api/world/evac with one use id, retried as is", async () => {
  const e = dir.allRooms().find((x) => x.key === T2 && !x.wiped)!;
  const room = matchMaker.getLocalRoomById(e.roomId) as unknown as { match: import("../sim/match.js").Match };
  const m = room.match;
  assert.equal(m.paidEvacLeft, EVAC.PAID_PER_CYCLE);
  const paid = m.map.extracts.find((x) => x.kind === "paid")!;
  m.wake();
  const rt = m.addHuman({ entryId: randomUUID(), userId: randomUUID(), nickname: "Flare", loadoutId: "", guest: false, level: 5, snapshot: null });
  rt.self.extractArmAt = 0;
  giveStack(m, rt.id, EVAC_FLARE_DEF, 2);
  evacFailFirst = 1;
  const before = calls.length;
  rt.pub.x = rt.prevX = paid.x;
  rt.pub.y = rt.prevY = paid.y;
  await waitFor(() => calls.slice(before).filter((c) => c.path === "/api/world/evac").length >= 2, 10_000);
  const posts = calls.slice(before).filter((c) => c.path === "/api/world/evac");
  assert.equal(posts[0]!.body.useId, posts[1]!.body.useId, "the retry repeats the use id");
  assert.match(String(posts[0]!.body.useId), /^[0-9a-f-]{36}$/);
  assert.equal(posts[0]!.body.entryId, rt.entryId);
  assert.equal(m.paidEvacLeft, EVAC.PAID_PER_CYCLE - 1);
  assert.equal(m.state.evacLeft, EVAC.PAID_PER_CYCLE - 1);
  const left = [...rt.self.slots.values()].filter((it) => it.def === EVAC_FLARE_DEF).reduce((n, it) => n + it.qty, 0);
  assert.equal(left, 1, "one flare burnt");
});

test("the raid ticker: fresh feed lines (W's id kept, a merged revision too), an event plan's line and a supply drop reach a raider as ev.ticker; the cursor goes back", async () => {
  // The raider admitted last into the T1 room (the admission test) is alive and connected.
  const sdkRoom = joined[joined.length - 1]!;
  const tickers: EventsMsg["ticker"][] = [];
  sdkRoom.onMessage(S2C.EV, (m) => {
    const t = (m as EventsMsg).ticker;
    if (t) tickers.push(t);
  });
  const now = worldNowT();
  const line = (rev: number, kind: string, text: string, at: number): AssignmentFeedLine => ({ rev, id: rev, kind, text, at, guildId: null, tag: null });
  feedNext = {
    lines: [line(41, "base_level", "[OLD] base reached level 2", now - 60_000), line(42, "base_level", "[ABC] base reached level 3", now)],
    cursor: 42,
  };
  await dir.poll();
  await waitFor(() => tickers.length > 0);
  assert.deepEqual(tickers[0], [{ k: "base_level", t: "[ABC] base reached level 3", i: 42 }], "the stale line stays behind");
  await sleepMs(300);
  assert.equal(tickers.length, 1, "a line goes out once, on one batch");
  // W merged a repeated event into the line (a new revision of id 42, «×2»): it comes with the same id, so the client
  // replaces the line it shows (game/feed-ticker.ts) instead of showing a second one.
  feedNext = { lines: [{ ...line(43, "base_level", "[ABC] base reached level 3 ×2", now), id: 42 }], cursor: 43 };
  await dir.poll();
  await waitFor(() => tickers.length > 1);
  assert.deepEqual(tickers[1], [{ k: "base_level", t: "[ABC] base reached level 3 ×2", i: 42 }]);
  await dir.poll();
  const last = calls.filter((c) => c.path === "/api/world/assignment").at(-1)!;
  assert.equal(new URLSearchParams(last.query).get("feedAfter"), "43");
  // The room's own lines take the same way: an event plan's line at its time (WP-10 schedules it) and the supply
  // drop's announcement read from the tick's match events (BattleRoom.dispatch hands a tile room's events over).
  const e = dir.allRooms().find((x) => x.key === T1 && !x.wiped)!;
  assert.equal(scheduleEventTicker(e.room, { id: "plan-1", kind: "warden", startsAt: worldNowT() }), 1);
  await waitFor(() => tickers.length > 2);
  assert.deepEqual(tickers[2], [{ k: "boss_awake", t: "Boss is awake" }]);
  (e.room as unknown as { match: import("../sim/match.js").Match }).match.emit({ type: "wev", ev: "drop_announce", n: 1, x: 0, y: 0, r: 0, zone: "" });
  await waitFor(() => tickers.length > 3);
  assert.deepEqual(tickers[3], [{ k: "airdrop", t: "Supply drop incoming" }]);
});
