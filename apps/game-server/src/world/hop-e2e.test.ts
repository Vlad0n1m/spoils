/**
 * A hop over the real network path (WP-8; HW §7.6, §12.3): a Colyseus server running the TileDirectory with the
 * production deps (net/web-api.ts) against a stub web whose hop routes are the in-memory W (fake-w.ts), driven by the
 * web app's colyseus.js client:
 *   - the raider joins T1 with a hex ticket, sends C2S.GATE inside the gate's half-circle; the host reserves at 3 s,
 *     freezes at 5 s and commits; the client gets S2C.TRANSIT and the close code 4106;
 *   - a reconnect into A while frozen is refused `in_transit`;
 *   - the client joins B by roomId with the transit ticket (signed, with its hop); B's admission takes the arrival
 *     path (W's arrive, once), JOINED; C2S.READY ends the arrival shield GATE.SHIELD_READY_MS later;
 *   - the same transit ticket again is a plain rejoin of the runtime B placed (no second arrival).
 * The world clock is shifted (WORLD_DEV_CLOCK_OFFSET_MS) to two minutes into the T1 tile's cycle.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import { Encoder } from "@colyseus/schema";
import {
  C2S,
  CLOSE_CODES,
  GATE,
  HOP_CROSSING_CLOSED,
  NET,
  PROTOCOL_V,
  S2C,
  TILE,
  hexLayout,
  tileCycleNow,
  worldTileMeta,
  type JoinTicket,
  type JoinedMsg,
  type NeighbourState,
  type TransitMsg,
} from "@extract/shared";
import { FakeW } from "./fake-w.js";

Encoder.BUFFER_SIZE = NET.ENCODER_BUFFER_BYTES;

const { Server, matchMaker } = await import("@colyseus/core");
const { WebSocketTransport } = await import("@colyseus/ws-transport");
const { defineRooms } = await import("../rooms/define.js");
const { signJoinTicket } = await import("../auth/ticket.js");
const { TileDirectory, defaultTileDeps } = await import("./tile-directory.js");
const { standaloneAssignment } = await import("./assignment.js");
const { setAdmitter } = await import("./admission.js");
type Dir = InstanceType<typeof TileDirectory>;
type MatchT = import("../sim/match.js").Match;

interface SdkRoom {
  sessionId: string;
  roomId: string;
  onMessage(type: string, cb: (msg: unknown) => void): void;
  onLeave(cb: (code: number, reason?: string) => void): void;
  send(type: string, msg?: unknown): void;
  leave(consented?: boolean): Promise<number>;
}
interface SdkClient {
  joinById(roomId: string, options?: unknown): Promise<SdkRoom>;
}
const webRequire = createRequire(new URL("../../../web/package.json", import.meta.url));
const sdk = (await import(pathToFileURL(webRequire.resolve("colyseus.js")).href)) as { Client: new (url: string) => SdkClient };

const SECRET = "hop-e2e-secret-0123456789abcdef0123";
const WORLD = "eu1";
const L = hexLayout();
const A = "1,0";
const B = "2,0";
const saved: Record<string, string | undefined> = {};
function setEnv(k: string, v: string | undefined) {
  if (!(k in saved)) saved[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}
const worldNowT = () => Date.now() + Number(process.env.WORLD_DEV_CLOCK_OFFSET_MS ?? 0);

const W = new FakeW(worldNowT, (t) => signJoinTicket({ ...t, issuedAt: Date.now() }, SECRET));
W.worldId = WORLD;
W.protoV = PROTOCOL_V;
W.hostPath = "";
/** Rooms the host registered (raids/open): tile → match, room, wipe. */
const opened = new Map<string, { matchId: string; roomId: string; endsAt: number }>();
let commitDelayMs = 0;
/** Users whose commit and abort answers the stub web drops (W applies the call, the socket is cut). */
const dropHopAnswers = new Set<string>();
/** raids/end waits this long before W settles it and answers (a slow web at the wipe). */
let endDelayMs = 0;
let web: HttpServer;
let http: HttpServer;
let gameServer: InstanceType<typeof Server>;
let client: SdkClient;
let dir: Dir;
const joined: SdkRoom[] = [];

function neighbours(): NeighbourState[] {
  return [...opened.entries()].map(([key, r]) => ({ key, alive: true, sealed: false, cycle: 0, wipeAt: r.endsAt, held: 0, cap: 24, protocolV: PROTOCOL_V, matchId: r.matchId, hostPath: "" }));
}

function startWeb(): Promise<number> {
  web = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      void (async () => {
        const path = (req.url ?? "").split("?")[0]!;
        const body = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
        let status = 200;
        let out: unknown = { ok: true };
        if (path === "/api/world/assignment") {
          const a = standaloneAssignment({ worldId: WORLD, serverId: "eu1-h1", hostPath: "" }, worldNowT(), 1);
          // W's hopsInto: the open hops into the host's rooms, a committed one with W's commit time (B claims it after
          // HOP.ARRIVE_GRACE_MS — world/tile-directory-hops.test.ts runs that path).
          out = { ...a, neighbours: neighbours(), hops: W.assigned([...opened.values()].map((r) => r.matchId)) };
        } else if (path === "/api/raids/open") {
          const t = body.tile as { tileKey: string; mapHash: string };
          opened.set(t.tileKey, { matchId: String(body.matchId), roomId: String(body.roomId), endsAt: Number(body.endsAt) });
          W.addRoom(String(body.matchId), t.tileKey, Number(body.endsAt), { roomId: String(body.roomId), mapId: String(body.mapId), mapHash: t.mapHash });
          out = { status: "opened", autosellMult: 1, mintMult: 1 };
        } else if (path === "/api/raids/enter") {
          W.admit(String(body.entryId), String(body.userId), String(body.matchId), []);
          out = { status: "accepted", snapshot: null, level: 5, guest: false, pool: [], bossFill: [], autosellMult: 1, side: `u:${String(body.userId)}` };
        } else if (path === "/api/world/heartbeat") out = { accepted: 1 };
        else if (path === "/api/raids/hop/reserve") out = await W.reserve(body as never);
        else if (path === "/api/raids/hop/commit") {
          if (commitDelayMs > 0) await new Promise((r) => setTimeout(r, commitDelayMs));
          const r = await W.commit(body as never);
          if (dropHopAnswers.has(String((body.snapshot as { userId?: string } | undefined)?.userId))) return void res.destroy();
          if (r?.status === "refused") status = 409;
          out = r;
        } else if (path === "/api/raids/hop/abort") {
          const h = W.hops.get(String(body.hopId));
          out = await W.abort(body as never);
          if (h && dropHopAnswers.has(h.userId)) return void res.destroy();
        } else if (path === "/api/raids/end") {
          // W's raids/end (apps/web applyEnd): the hops in flight, the entries the room listed; its transit tickets.
          if (endDelayMs > 0) await new Promise((r) => setTimeout(r, endDelayMs));
          const transit = W.end(String(body.matchId), (body.inflight ?? []) as never, (body.entries ?? []) as string[]);
          out = { status: "applied", destroyed: 0, swept: 0, skipped: [], voidedEntries: [], ...(transit.length > 0 ? { transit } : {}) };
        }
        else if (path === "/api/raids/hop/arrive") {
          const r = await W.arrive(body as never);
          if (r?.status === "refused") status = 409;
          out = r;
        }
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(out));
      })();
    });
  });
  return new Promise((resolve) => web.listen(0, "127.0.0.1", () => resolve((web.address() as AddressInfo).port)));
}

const waitFor = async (cond: () => boolean, ms = 10_000) => {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

function hexTicket(userId: string, matchId: string, tileKey: string): JoinTicket {
  return signJoinTicket({ userId, nickname: `u${userId.slice(0, 5)}`, issuedAt: Date.now(), matchId, entryId: randomUUID(), worldId: WORLD, tileKey, protoV: PROTOCOL_V }, SECRET);
}

async function joinRoom(roomId: string, opts: { ticket: JoinTicket; mapHash: string }): Promise<{ room: SdkRoom; hello: JoinedMsg; transit: Promise<TransitMsg>; closed: Promise<number>; reason: () => string; seen: Array<{ type: string; at: number }> }> {
  const room = await client.joinById(roomId, opts);
  room.onMessage(S2C.EV, () => {});
  room.onMessage(S2C.PARTY, () => {});
  joined.push(room);
  /** The order of the end messages this client got (SETTLED, TRANSIT). */
  const seen: Array<{ type: string; at: number }> = [];
  room.onMessage(S2C.SETTLED, () => seen.push({ type: "settled", at: Date.now() }));
  room.onMessage(S2C.OUTCOME, () => {});
  const transit = new Promise<TransitMsg>((resolve) =>
    room.onMessage(S2C.TRANSIT, (m) => {
      seen.push({ type: "transit", at: Date.now() });
      resolve(m as TransitMsg);
    }),
  );
  let reason = "";
  const closed = new Promise<number>((resolve) =>
    room.onLeave((code, why) => {
      reason = why ?? "";
      resolve(code);
    }),
  );
  const hello = await new Promise<JoinedMsg>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("no JOINED")), 5_000);
    room.onMessage(S2C.JOINED, (m) => {
      clearTimeout(to);
      resolve(m as JoinedMsg);
    });
  });
  return { room, hello, transit, closed, reason: () => reason, seen };
}

function roomOf(key: string): { matchId: string; roomId: string; m: MatchT } {
  const e = dir.allRooms().find((x) => x.key === key && !x.wiped)!;
  const room = matchMaker.getLocalRoomById(e.roomId) as unknown as { match: MatchT };
  return { matchId: e.matchId, roomId: e.roomId, m: room.match };
}

before(async () => {
  const webPort = await startWeb();
  setEnv("GAME_SERVER_HMAC_SECRET", SECRET);
  setEnv("WEB_API_BASE_URL", `http://127.0.0.1:${webPort}`);
  setEnv("NODE_ENV", "test");
  setEnv("WORLD_SERVER_ID", WORLD);
  setEnv("GAME_SERVER_ID", "eu1-h1");
  setEnv("GAME_HOST_PATH", "");
  const now = Date.now();
  const next = tileCycleNow(L.byKey.get(A)!.phase, now).cycle + 1;
  const startsAt = next * TILE.CYCLE_MS + L.byKey.get(A)!.phase * TILE.PHASE_STEP_MS;
  setEnv("WORLD_DEV_CLOCK_OFFSET_MS", String(startsAt + 2 * 60_000 - now));
  http = createServer();
  gameServer = new Server({ transport: new WebSocketTransport({ server: http }), gracefullyShutdown: false, greet: false });
  defineRooms(gameServer);
  dir = new TileDirectory(defaultTileDeps({ worldId: WORLD, serverId: "eu1-h1", hostPath: "" }));
  setAdmitter(dir);
  await dir.prepare();
  await gameServer.listen(0);
  client = new sdk.Client(`ws://127.0.0.1:${(http.address() as AddressInfo).port}`);
  await dir.start();
  await waitFor(() => dir.allRooms().length > 0 && dir.allRooms().every((e) => e.registered));
  // The neighbours of the rooms (the next assignment poll carries them).
  await dir.poll();
});

after(async () => {
  dir.stop();
  for (const r of joined) await Promise.race([r.leave().catch(() => {}), new Promise((res) => setTimeout(res, 200))]);
  for (const e of dir.allRooms()) {
    e.driver?.stop();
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

test("T1 → T2 over WebSocket: GATE, TRANSIT + 4106, a reconnect into A while frozen is in_transit, the transit ticket joins B once, READY", async () => {
  const a = roomOf(A);
  const b = roomOf(B);
  const uid = randomUUID();
  const t = hexTicket(uid, a.matchId, A);
  const { room, hello, transit, closed } = await joinRoom(a.roomId, { ticket: t, mapHash: a.m.mapRt.hash });
  assert.equal(hello.matchId, a.matchId);
  const rt = a.m.currentOf(uid)!;
  // Into the half-circle of the gate toward B (server side: a test moves faster than walking).
  const v = a.m.gates.views.find((g) => g.to === B)!;
  const cx = a.m.map.shape!.cx;
  const cy = a.m.map.shape!.cy;
  const d = Math.hypot(cx - v.x, cy - v.y);
  rt.pub.x = v.x + ((cx - v.x) / d) * 120;
  rt.pub.y = v.y + ((cy - v.y) / d) * 120;
  commitDelayMs = 1_500;
  room.send(C2S.GATE, { slot: v.slot, mapHash: worldTileMeta(L.byKey.get(B)!.mapId)!.hash });
  await waitFor(() => !!rt.gate, 2_000);
  await waitFor(() => !!rt.transit, GATE.CHANNEL_MS + 3_000);
  // Frozen: a reconnect into A is refused in_transit (the client asks W where it lands).
  await assert.rejects(client.joinById(a.roomId, { ticket: hexTicket(uid, a.matchId, A), mapHash: a.m.mapRt.hash }), /in_transit/);
  const msg = await transit;
  assert.equal(await closed, CLOSE_CODES.TRANSIT);
  assert.equal(msg.toMatch, b.matchId);
  assert.equal(msg.ticket.hopId !== undefined, true);
  assert.equal(rt.hopped, true);
  // The transit ticket joins B: the arrival path, once.
  const joinedB = await joinRoom(msg.roomId, { ticket: msg.ticket, mapHash: b.m.mapRt.hash });
  assert.equal(joinedB.hello.matchId, b.matchId);
  const inB = b.m.currentOf(uid)!;
  assert.ok(inB?.pub.alive);
  assert.equal(inB.legNo, 1);
  assert.ok(b.m.gates.shielded(inB));
  joinedB.room.send(C2S.READY, {});
  await waitFor(() => inB.self.shieldUntil - b.m.clock <= GATE.SHIELD_READY_MS, 2_000);
  assert.equal(W.calls.filter((c) => c.call === "arrive").length, 1);
  // The same ticket again (a reload of the page within its TTL): a rejoin of the runtime B placed.
  await joinedB.room.leave();
  const again = await joinRoom(msg.roomId, { ticket: msg.ticket, mapHash: b.m.mapRt.hash });
  assert.equal(again.hello.matchId, b.matchId);
  assert.equal(b.m.allRuntimes().filter((r) => r.userId === uid).length, 1);
  assert.equal(W.calls.filter((c) => c.call === "arrive").length, 1, "no second arrival");
  commitDelayMs = 0;
});

test("a committed hop W closed with B before the arrival (a corrupt snapshot), A's answers lost meanwhile: the next abort is `settled` — the client is closed NOT_IN_WORLD crossing_closed, never TRANSIT (п. 570)", async () => {
  const a = roomOf(A);
  const b = roomOf(B);
  const uz = randomUUID();
  const z = await joinRoom(a.roomId, { ticket: hexTicket(uz, a.matchId, A), mapHash: a.m.mapRt.hash });
  const rt = a.m.currentOf(uz)!;
  const v = a.m.gates.views.find((g) => g.to === B)!;
  const cx = a.m.map.shape!.cx;
  const cy = a.m.map.shape!.cy;
  const d = Math.hypot(cx - v.x, cy - v.y);
  rt.pub.x = v.x + ((cx - v.x) / d) * 120;
  rt.pub.y = v.y + ((cy - v.y) / d) * 120;
  dropHopAnswers.add(uz);
  z.room.send(C2S.GATE, { slot: v.slot, mapHash: worldTileMeta(L.byKey.get(B)!.mapId)!.hash });
  await waitFor(() => [...W.hops.values()].some((h) => h.userId === uz && h.state === "committed"), GATE.CHANNEL_MS + 3_000);
  const hop = [...W.hops.values()].find((h) => h.userId === uz)!;
  assert.ok(rt.transit, "frozen: A never heard the commit's answer");
  // B claimed it after the grace and found the snapshot broken (hop/corrupt): W closed the hop and voided the session.
  assert.deepEqual(await W.corrupt({ hopId: hop.hopId, matchId: b.matchId, reason: "items_hash" }), { status: "voided" });
  dropHopAnswers.delete(uz);
  const code = await z.closed;
  assert.equal(code, CLOSE_CODES.NOT_IN_WORLD);
  assert.equal(z.reason(), HOP_CROSSING_CLOSED);
  assert.deepEqual(z.seen.map((m) => m.type), [], "no TRANSIT, no end screen");
  assert.equal(rt.hopped, true);
  assert.equal(a.m.gates.transit.has(hop.hopId), false);
  assert.equal(b.m.allRuntimes().some((r) => r.userId === uz), false);
});

test("A's wipe while a raider is frozen with a committed hop (the commit's answers lost) and raids/end slower than SETTLE_WAIT_MS: the end's transit ticket — TRANSIT + 4106, never SETTLED first; the others get SETTLED; the ticket joins B", async () => {
  const a = roomOf(A);
  const b = roomOf(B);
  const ux = randomUUID();
  const uy = randomUUID();
  const x = await joinRoom(a.roomId, { ticket: hexTicket(ux, a.matchId, A), mapHash: a.m.mapRt.hash });
  const y = await joinRoom(a.roomId, { ticket: hexTicket(uy, a.matchId, A), mapHash: a.m.mapRt.hash });
  const rt = a.m.currentOf(ux)!;
  const v = a.m.gates.views.find((g) => g.to === B)!;
  const cx = a.m.map.shape!.cx;
  const cy = a.m.map.shape!.cy;
  const d = Math.hypot(cx - v.x, cy - v.y);
  rt.pub.x = v.x + ((cx - v.x) / d) * 120;
  rt.pub.y = v.y + ((cy - v.y) / d) * 120;
  dropHopAnswers.add(ux);
  x.room.send(C2S.GATE, { slot: v.slot, mapHash: worldTileMeta(L.byKey.get(B)!.mapId)!.hash });
  await waitFor(() => [...W.hops.values()].some((h) => h.userId === ux && h.state === "committed"), GATE.CHANNEL_MS + 3_000);
  assert.ok(rt.transit, "frozen: A never heard the commit's answer");
  // The wipe of A (the directory's timer at wipeAt): the end report lists the frozen raider in `inflight`.
  endDelayMs = 5_500;
  const e = dir.allRooms().find((r) => r.key === A && !r.wiped)!;
  const t0 = Date.now();
  e.room.wipe();
  const msg = await x.transit;
  assert.equal(await x.closed, CLOSE_CODES.TRANSIT);
  assert.ok(Date.now() - t0 >= 5_000, "the end's answer came after SETTLE_WAIT_MS");
  assert.deepEqual(x.seen.map((m) => m.type), ["transit"], "the frozen raider never got the end screen");
  await waitFor(() => y.seen.length > 0, 2_000);
  assert.equal(y.seen[0]!.type, "settled");
  assert.ok(y.seen[0]!.at < x.seen[0]!.at, "the others got SETTLED at SETTLE_WAIT_MS, before the end answered");
  assert.equal(msg.toMatch, b.matchId);
  assert.equal(msg.ticket.hopId !== undefined, true);
  // The end's transit ticket joins B (the arrival path), once.
  const n = W.calls.filter((c) => c.call === "arrive").length;
  const inB = await joinRoom(msg.roomId, { ticket: msg.ticket, mapHash: b.m.mapRt.hash });
  assert.equal(inB.hello.matchId, b.matchId);
  assert.ok(b.m.currentOf(ux)?.pub.alive);
  assert.equal(W.calls.filter((c) => c.call === "arrive").length, n + 1);
  assert.equal(W.entries.get(rt.entryId)!.status, "active");
  assert.equal(W.entries.get(rt.entryId)!.matchId, b.matchId);
  endDelayMs = 0;
  dropHopAnswers.clear();
});
