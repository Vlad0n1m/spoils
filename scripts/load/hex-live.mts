/**
 * Local live run of the hex world (WP-7 «Готово, когда»: L1 on one host with a live web). Drives a local
 * `next dev` web (SPOILS_HEX=1, its own database) and a local hex host (apps/game-server index.ts with
 * WORLD_SERVER_ID, GAME_TEST_HOOKS=1) the way the client will (WP-9): guest sessions, POST /api/world/join
 * by tile, colyseus.js joinById with the hex ticket and the tile's map hash, the world map DTOs. Nothing
 * here talks to anything but the two local URLs; secrets come from the environment and are never printed.
 *
 *   tsx scripts/load/hex-live.mts pick-offset <changeAtWorldMs>   the WORLD_DEV_CLOCK_OFFSET_MS that puts
 *       "now" past one tile cycle after the level change, with a wipe due in ~2 min and a T1 lobby open
 *   tsx scripts/load/hex-live.mts phase-a     entries by tile, an extract and a death settled, the map DTO,
 *       a raider left on the map for the crash test (state saved to $LIVE_STATE)
 *   tsx scripts/load/hex-live.mts after-crash the raider's gear is back (void-orphans), a new PLAY lands in an
 *       empty reopen, the map says so
 *   tsx scripts/load/hex-live.mts phase-b     an in-process host (the same code as index.ts) instead of the
 *       killed one: a registered player buys an evac flare, locks it in a loadout, arrives on a T2 room
 *       (the arrival is simulated: gates and hops are WP-8) and takes the paid extract; W counts it
 *   tsx scripts/load/hex-live.mts hop-offset [minLeftMin]  WP-8: the WORLD_DEV_CLOCK_OFFSET_MS that puts "now" where
 *       every tile of the hop route (HOP_ROUTE) has minLeftMin (12) + min to its wipe and the first one's lobby is open
 *   tsx scripts/load/hex-live.mts phase-hop   WP-8 «Готово, когда»: a fresh database seeded at L1 (two hours ago), the
 *       in-process host, a registered player with T3 gear: PLAY on T1, then through the gates over WebSocket
 *       T1 → T2 → T3 → T2 → T1 (C2S.GATE, TRANSIT + 4106, the transit ticket into B, READY) and an extract on T1;
 *       W's tables say one session, five legs, four arrived hops, one exit, the gear in the stash, transit conserved
 *   tsx scripts/load/hex-live.mts phase-hop-browser   the same route with the real client in headless Chromium (PLAY
 *       from the lobby, F at each gate, Crossing…, switchRoom, READY), then the nightly invariants and integrity runs
 *
 * Env: LIVE_WEB (http://127.0.0.1:3101), LIVE_HOST_PORT (2701), LIVE_STATE (a JSON file), LIVE_DB (the
 * web's DATABASE_URL, phase-b sets the test player's credits), CRON_SECRET, GAME_SERVER_HMAC_SECRET and
 * WORLD_DEV_CLOCK_OFFSET_MS as the web has them.
 */

import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REPO, loadColyseus, loadShared, sleep } from "./lib.mjs";

const shared = await loadShared();
const { hexLayout, tilesAtLevel, tileCycleOf, TILE, PROTOCOL_V, S2C, EVAC, EVAC_FLARE_DEF, SERVER } = shared;
const WEB = process.env.LIVE_WEB ?? "http://127.0.0.1:3101";
const HOST_PORT = Number(process.env.LIVE_HOST_PORT ?? 2701);
const STATE = process.env.LIVE_STATE ?? path.join(REPO, ".live-state.json");
const L = hexLayout();
const L1 = tilesAtLevel(1, L) as string[];
const offset = () => Number(process.env.WORLD_DEV_CLOCK_OFFSET_MS ?? 0);
const wnow = () => Date.now() + offset();
const log = (m: string) => console.log(`[live ${new Date(wnow()).toISOString().slice(11, 19)}] ${m}`);
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "OK  " : "FAIL"} ${what}`);
  if (!ok) process.exitCode = 1;
};

// ---------------------------------------------------------------- HTTP as a browser would

interface Session {
  cookie: string;
  userId?: string;
  nickname?: string;
}

async function api(s: Session | null, method: string, p: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { origin: WEB, "sec-fetch-site": "same-origin", ...extra };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (s?.cookie) headers.cookie = s.cookie;
  const r = await fetch(`${WEB}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const set = r.headers.getSetCookie?.() ?? [];
  if (s && set.length) s.cookie = set.map((c) => c.split(";")[0]).join("; ");
  const text = await r.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: r.status, json };
}

async function guest(): Promise<Session> {
  const s: Session = { cookie: "" };
  const r = await api(s, "POST", "/api/auth/guest", {});
  if (r.status !== 200) throw new Error(`guest: ${r.status} ${JSON.stringify(r.json)}`);
  s.userId = r.json.user?.id;
  s.nickname = r.json.user?.nickname;
  return s;
}

async function cron(name: string): Promise<{ status: number; json: any }> {
  const r = await fetch(`${WEB}/api/cron/${name}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` } });
  return { status: r.status, json: await r.json().catch(() => null) };
}

// ---------------------------------------------------------------- the game client

const { Client } = (await loadColyseus()) as { Client: new (url: string) => any };

interface Joined {
  room: any;
  hello: any;
  outcome: Promise<any>;
  settled: Promise<any>;
}

async function connect(join: any): Promise<Joined> {
  const url = `ws://127.0.0.1:${HOST_PORT}${join.hex?.hostPath ?? ""}`;
  const client = new Client(url);
  const room = await client.joinById(join.roomId, { ticket: join.ticket, mapHash: join.hex.mapHash });
  for (const t of [S2C.EV, S2C.PARTY, S2C.PONG, "spectate", "inv_err"]) room.onMessage(t, () => {});
  let outcomeRes: (v: any) => void = () => {};
  let settledRes: (v: any) => void = () => {};
  const outcome = new Promise((r) => (outcomeRes = r));
  const settled = new Promise((r) => (settledRes = r));
  room.onMessage(S2C.OUTCOME, (m: any) => outcomeRes(m));
  room.onMessage(S2C.SETTLED, (m: any) => settledRes(m));
  const hello = await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("no JOINED")), 8_000);
    room.onMessage(S2C.JOINED, (m: any) => {
      clearTimeout(to);
      resolve(m);
    });
  });
  return { room, hello, outcome, settled };
}

const T1s = L1.filter((k) => L.byKey.get(k)!.tier === 1);
const T2s = L1.filter((k) => L.byKey.get(k)!.tier === 2);
const cycleAt = (k: string, at: number) => {
  const t = L.byKey.get(k)!;
  return tileCycleOf(t.phase, Math.floor((at - t.phase * TILE.PHASE_STEP_MS) / TILE.CYCLE_MS));
};

function saveState(s: unknown): void {
  writeFileSync(STATE, JSON.stringify(s, null, 1), { mode: 0o600 });
}
function loadState(): any {
  return JSON.parse(readFileSync(STATE, "utf8"));
}

// ---------------------------------------------------------------- commands

/** Offset for "now": past one tile cycle after the change, a wipe in ~2 min, a T1 lobby open ≥ 15 min. */
function pickOffset(changeAt: number): number {
  const real = Date.now();
  const lower = Math.max(real, changeAt + TILE.CYCLE_MS + TILE.PREWARM_MS + 60_000);
  for (let x = lower; x < lower + 2 * TILE.CYCLE_MS; x += 5_000) {
    const wipes = L1.map((k) => cycleAt(k, x).wipeAt - x).sort((a, b) => a - b);
    if (wipes[0]! < 100_000 || wipes[0]! > 160_000) continue;
    const t1 = T1s.find((k) => cycleAt(k, x).lobbyCloseAt - x >= 15 * 60_000 && x - cycleAt(k, x).startsAt >= 60_000);
    const t2 = T2s.find((k) => cycleAt(k, x).wipeAt - x >= 25 * 60_000 && x - cycleAt(k, x).startsAt >= 60_000);
    if (t1 && t2) return x - real;
  }
  throw new Error("no offset found");
}

async function phaseA(): Promise<void> {
  const cfg = await api(null, "GET", "/api/client-config");
  check(cfg.status === 200 && cfg.json?.features?.hex === true && cfg.json?.protocolV === PROTOCOL_V, `client-config: hex on, protocolV ${cfg.json?.protocolV}`);
  const servers = await api(null, "GET", "/api/world/servers");
  log(`servers: ${JSON.stringify(servers.json)}`);
  check(Array.isArray(servers.json) && servers.json.some((s: any) => s.id === "eu1" && s.status === "open"), "eu1 is open (it left `starting` with its first heartbeat)");
  const hex0 = await api(null, "GET", "/api/world/hex?server=eu1");
  const open = (hex0.json?.tiles ?? []).filter((t: any) => t.open).map((t: any) => t.k).sort();
  log(`world map: level L${hex0.json?.level}, ${hex0.json?.tiles?.length} tiles, open ${open.join(" ")}`);
  check(hex0.json?.level === 1 && hex0.json?.tiles?.length === L.tiles.length && JSON.stringify(open) === JSON.stringify([...L1].sort()), "world map DTO: L1, 27 tiles, the 9 of sector A open");
  for (const t of hex0.json?.tiles ?? []) {
    if (!t.open) continue;
    const tier = L.byKey.get(t.k)!.tier;
    log(`  ${t.k} T${tier} cycle ${t.cyc} wipe in ${Math.round((t.wipeAt - wnow()) / 1000)} s entry=${t.entry} load=${t.load}${t.evac ? ` evac ${t.evac.left}/${t.evac.max}` : ""}`);
  }
  check((hex0.json?.tiles ?? []).filter((t: any) => t.open && L.byKey.get(t.k)!.tier === 2).every((t: any) => t.evac?.max === EVAC.PAID_PER_CYCLE), "T2 tiles show their paid extracts");
  const levels = await api(null, "GET", "/api/world/levels?server=eu1");
  check(levels.status === 200 && levels.json?.level === 1 && levels.json?.changes?.some((c: any) => c.source === "override" && c.to === 1) && !JSON.stringify(levels.json).includes('"by"'), `public level changelog: L${levels.json?.level}, ${levels.json?.changes?.length} change(s), no account ids`);

  // Entries by tile.
  const tile = T1s.find((k) => cycleAt(k, wnow()).lobbyCloseAt - wnow() > 10 * 60_000)!;
  log(`entering ${tile} (T1) by tile, and one Auto`);
  const [a, b, c] = [await guest(), await guest(), await guest()];
  const ja = await api(a, "POST", "/api/world/join", { server: "eu1", tile, protocolV: PROTOCOL_V });
  check(ja.status === 200 && ja.json?.hex?.tileKey === tile, `PLAY on ${tile}: ${ja.status} ${ja.json?.error ?? ""}`);
  const jb = await api(b, "POST", "/api/world/join", { server: "eu1", tile: "auto", protocolV: PROTOCOL_V });
  check(jb.status === 200 && T1s.includes(jb.json?.hex?.tileKey), `PLAY Auto → ${jb.json?.hex?.tileKey} (${jb.status})`);
  const jc = await api(c, "POST", "/api/world/join", { server: "eu1", tile, protocolV: PROTOCOL_V });
  check(jc.status === 200, `a third PLAY on ${tile}: ${jc.status}`);
  const bad = await api(await guest(), "POST", "/api/world/join", { server: "eu1", tile: T2s[0], protocolV: PROTOCOL_V });
  check(bad.status === 400 && bad.json?.error === "bad_tile", `PLAY on a T2 is refused (${bad.json?.error})`);
  const old = await api(await guest(), "POST", "/api/world/join", { server: "eu1", tile, protocolV: PROTOCOL_V - 1 });
  check(old.status === 426, `an old client gets 426 update_required (${old.status})`);
  const stale = await api(await guest(), "POST", "/api/world/join", { server: "eu1", tile, protocolV: PROTOCOL_V, worldDigest: "deadbeef" });
  check(stale.status === 426, `a shell with another world digest gets 426 too (${stale.status})`);

  const ca = await connect(ja.json);
  const cb = await connect(jb.json);
  const cc = await connect(jc.json);
  check(ca.hello.matchId === ja.json.matchId && cc.hello.matchId === ja.json.matchId, "two raiders JOINED the same tile room over WebSocket");
  log("waiting for a heartbeat");
  await sleep(SERVER.HEARTBEAT_MS + 2_500);
  const hex1 = await api(null, "GET", "/api/world/hex?server=eu1");
  const tA = hex1.json.tiles.find((t: any) => t.k === tile);
  check(tA.load >= 1 && hex1.json.players >= 3, `the map counts them: ${tile} load ${tA.load}, players ${hex1.json.players}`);
  const me = await api(a, "GET", "/api/world/hex/me");
  check(me.json?.here?.k === tile, `hex/me: here ${me.json?.here?.k}`);
  const where = await api(a, "GET", "/api/party/where");
  check(where.status === 200 || where.status === 401, `party/where answers (${where.status})`);

  // An extract (dev hook teleport to an extract; a first raid needs no arming) and a death, both settled by W.
  const exA = ja.json.hex.mapId as string;
  const map = shared.generateMap(exA);
  const ext = map.extracts.find((e: any) => e.kind !== "paid") ?? map.extracts[0];
  ca.room.send("dev_hook", { op: "tp", x: ext.x, y: ext.y });
  cc.room.send("dev_hook", { op: "kill" });
  const outA = await Promise.race([ca.outcome, sleep(30_000).then(() => null)]);
  const outC = await Promise.race([cc.outcome, sleep(10_000).then(() => null)]);
  check(outA?.exit === "extract", `${a.nickname} extracted on ${tile} (${outA?.exit ?? "no outcome"})`);
  check(outC?.exit === "dead", `${c.nickname} died on ${tile} (${outC?.exit ?? "no outcome"})`);
  await sleep(3_000);
  const meA = await api(a, "GET", "/api/world/hex/me");
  check(!meA.json?.here, "after the extract the raider is in the lobby (no active session)");
  const again = await api(a, "POST", "/api/world/join", { server: "eu1", tile, protocolV: PROTOCOL_V });
  check(again.status === 200 && !again.json?.rejoin, `the extracted raider can PLAY again (${again.status})`);

  const minute = await cron("world-event-plan");
  check(minute.status === 200, `cron world-event-plan: ${JSON.stringify(minute.json)?.slice(0, 200)}`);
  const status = await api(null, "GET", "/api/world/status");
  check(status.json?.online === true && status.json?.hex?.servers?.[0]?.id === "eu1", `world/status (hex): online ${status.json?.online}, humans ${status.json?.humans}, rooms ${status.json?.shards}`);

  // B stays on the map for the crash test.
  saveState({ b: { cookie: b.cookie, userId: b.userId, nickname: b.nickname, tile: jb.json.hex.tileKey, matchId: jb.json.matchId, entryId: jb.json.ticket.entryId } });
  log(`${b.nickname} stays on ${jb.json.hex.tileKey} (match ${jb.json.matchId}) for the crash test`);
  for (const x of [ca, cc]) await x.room.leave().catch(() => {});
  // Keep B's socket open until killed by the operator (the host crash closes it).
  await Promise.race([new Promise((r) => cb.room.onLeave(r)), sleep(Number(process.env.LIVE_HOLD_MS ?? 5_000))]);
}

async function afterCrash(): Promise<void> {
  const st = loadState();
  const b: Session = { cookie: st.b.cookie };
  const me = await api(b, "GET", "/api/world/hex/me");
  check(!me.json?.here, `${st.b.nickname}'s session on ${st.b.tile} is gone (voided with the host's rooms)`);
  const mw = await api(b, "GET", "/api/me/world");
  check(mw.json?.restarted?.tileKey === st.b.tile, `me/world says the server restarted (restarted.tileKey ${mw.json?.restarted?.tileKey})`);
  const rj = await api(b, "POST", "/api/world/join", { protocolV: PROTOCOL_V, rejoinOnly: true });
  check(rj.status === 409 && rj.json?.message === shared.SERVER_RESTARTED_LABEL, `a rejoin hears "${rj.json?.message}"`);
  const j = await api(b, "POST", "/api/world/join", { server: "eu1", tile: st.b.tile, protocolV: PROTOCOL_V });
  check(j.status === 200 && j.json.matchId !== st.b.matchId, `a new PLAY on ${st.b.tile} lands in the reopened room (${j.status} ${j.json?.error ?? ""})`);
  if (j.status === 200) {
    const c = await connect(j.json);
    check(c.hello.matchId === j.json.matchId, "JOINED the reopened room");
    await sleep(SERVER.HEARTBEAT_MS + 2_000);
    const hex = await api(null, "GET", "/api/world/hex?server=eu1");
    const t = hex.json.tiles.find((x: any) => x.k === st.b.tile);
    check(t.reopenEmpty === true, `the map shows ${st.b.tile} Restarted · looted (reopenEmpty ${t.reopenEmpty})`);
    await c.room.leave().catch(() => {});
  }
}

async function phaseB(): Promise<void> {
  // The host, in process: apps/game-server index.ts itself (warm before listen, void-orphans, the tiles), as
  // scripts/load/server-probe.mts boots it; its TileDirectory is the process' admitter.
  await import("../../apps/game-server/src/index.js");
  const { activeAdmitter } = await import("../../apps/game-server/src/world/admission.js");
  const { enterRaid } = await import("../../apps/game-server/src/net/web-api.js");
  const { dropSpot } = await import("../../apps/game-server/src/sim/inventory.js");
  const dir = activeAdmitter() as unknown as { kind: string; allRooms(): any[]; heartbeat(): Promise<void>; stop(): void };
  check(dir.kind === "hex", "phase-b: index.ts runs a hex host in this process");
  const sleepUntil = async (cond: () => boolean, ms: number) => {
    const until = Date.now() + ms;
    while (!cond() && Date.now() < until) await sleep(200);
    return cond();
  };
  await sleepUntil(() => dir.allRooms().filter((e: any) => e.registered).length >= L1.length, 30_000);

  // A registered player with a flare (the trader), locked into a loadout by PLAY.
  const p: Session = { cookie: "" };
  const nick = `wp7live${randomUUID().slice(0, 6)}`;
  const reg = await api(p, "POST", "/api/auth/register", { email: `${nick}@example.test`, nickname: nick, password: randomUUID() });
  check(reg.status === 200, `a test player registered (${reg.status} ${reg.json?.error ?? ""})`);
  const pg = createRequire(path.join(REPO, "apps/web/package.json"))("pg");
  const pool = new pg.Pool({ connectionString: process.env.LIVE_DB, max: 1 });
  const uid = (await pool.query("select id from users where nickname = $1", [nick])).rows[0].id as string;
  await pool.query("update users set credits = 5000 where id = $1", [uid]);
  const buy = await api(p, "POST", "/api/trader/flare", { requestId: randomUUID() });
  check(buy.status === 200 && buy.json?.price === 800, `bought an evac flare for ${buy.json?.price} CR`);
  const quote = await api(p, "GET", "/api/trader/flare");
  check(quote.json?.price === 1200, `the next flare today costs ${quote.json?.price}`);
  const t1 = T1s.find((k) => cycleAt(k, wnow()).lobbyCloseAt - wnow() > 5 * 60_000)!;
  const join = await api(p, "POST", "/api/world/join", { server: "eu1", tile: t1, protocolV: PROTOCOL_V, entries: [{ key: "p0", def: EVAC_FLARE_DEF, qty: 1 }] });
  check(join.status === 200 && !!join.json?.ticket?.loadoutId, `PLAY locked the flare in a loadout (${join.status} ${join.json?.error ?? ""})`);

  // The arrival on T2 — simulated (WP-8 brings the gate and the hop): W's real raids/enter of the T2 room with
  // that loadout, then the runtime on the map next to the paid extract, armed.
  const e = dir.allRooms().find((x: any) => T2s.includes(x.key) && !x.wiped && x.registered && wnow() < x.tc.wipeAt - 5 * 60_000)!;
  const m = e.room.match;
  log(`T2 ${e.key} cycle ${e.tc.cycle}${e.reopenEmpty ? " (reopen, empty)" : ""}: paid extracts left ${m.paidEvacLeft}`);
  const leftBefore = m.paidEvacLeft;
  const entryId = randomUUID();
  const res = await enterRaid({ matchId: e.matchId, entryId, userId: uid, loadoutId: join.json.ticket.loadoutId, atMs: Math.max(0, wnow() - e.tc.startsAt), targets: 0, bossAlive: false });
  check(res?.status === "accepted" && res.snapshot?.entries?.some((x: any) => x.def === EVAC_FLARE_DEF), `W accepted the T2 entry with the flare (${res?.status} ${res?.reason ?? ""}, side ${res?.side})`);
  m.wake();
  const rt = m.addHuman({ entryId, userId: uid, nickname: nick, loadoutId: join.json.ticket.loadoutId, guest: false, level: res.level, snapshot: res.snapshot, ...(res.side ? { side: res.side } : {}) });
  const paid = m.map.extracts.find((x: any) => x.kind === "paid");
  const at = dropSpot(m, paid.x, paid.y, 0);
  rt.pub.x = rt.prevX = at.x;
  rt.pub.y = rt.prevY = at.y;
  rt.self.extractArmAt = m.clock;
  const extracted = await sleepUntil(() => !!rt.outcome, EVAC.PAID.CHANNEL_MS + 15_000);
  check(extracted && rt.outcome?.exit === "extract", `the paid channel ran and ${nick} extracted (${rt.outcome?.exit ?? "still on the map"})`);
  check(m.paidEvacLeft === leftBefore - 1, `the room's paid extracts: ${leftBefore} → ${m.paidEvacLeft}`);
  await sleep(4_000);
  const uses = (await pool.query("select use_id, entry_id from tile_evac_uses where match_id = $1", [e.matchId])).rows;
  check(uses.length === 1 && uses[0].entry_id === entryId && !!uses[0].use_id, `W counted one paid extract (tile_evac_uses: ${uses.length})`);
  const exit = (await pool.query("select exit from raid_exits where entry_id = $1", [entryId])).rows[0];
  check(exit?.exit === "extract", `W settled the exit (${exit?.exit})`);
  const stack = (await pool.query("select coalesce(sum(qty), 0)::int as n from stash_stacks where user_id = $1 and def_id = $2", [uid, EVAC_FLARE_DEF])).rows[0].n;
  check(stack === 0, `the flare burnt at the channel start is gone (stash flares ${stack})`);
  await dir.heartbeat();
  await sleep(1_500);
  const hex = await api(null, "GET", "/api/world/hex?server=eu1");
  const tt = hex.json.tiles.find((x: any) => x.k === e.key);
  check(tt.evac?.left === leftBefore - 1, `the world map shows ${e.key} evac ${tt.evac?.left}/${tt.evac?.max}`);
  await pool.end();
  dir.stop();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}

// ---------------------------------------------------------------- WP-8: the hop route (T1 → T2 → T3 → T2 → T1)

/** The route of phase-hop: tiles of L1, each a gate neighbour of the next. */
const HOP_ROUTE = ["1,0", "2,0", "3,-1", "2,-1", "1,0"];

/** Offset for "now": every tile of HOP_ROUTE 12+ min from its wipe, the first one's lobby open 6+ min. */
function hopOffset(minLeftMin = 12): number {
  const real = Date.now();
  for (let x = real + 60_000; x < real + 2 * TILE.CYCLE_MS; x += 5_000) {
    const ok = HOP_ROUTE.every((k) => cycleAt(k, x).wipeAt - x >= minLeftMin * 60_000 && x - cycleAt(k, x).startsAt >= 60_000);
    if (ok && cycleAt(HOP_ROUTE[0]!, x).lobbyCloseAt - x >= 6 * 60_000) return x - real;
  }
  throw new Error("no offset found");
}

async function phaseHop(): Promise<void> {
  const pg = createRequire(path.join(REPO, "apps/web/package.json"))("pg");
  const pool = new pg.Pool({ connectionString: process.env.LIVE_DB, max: 2 });
  // The server at L1 since two hours (a level change waits for each tile's wipe), before the host's first poll.
  await pool.query(`insert into world_servers (id, name, region, layout_id, status, hosts, sort) values ('eu1', 'EU-1', 'EU', $1, 'starting', 1, 0) on conflict (id) do nothing`, [TILE.LAYOUT_ID]);
  const levels = await pool.query("select count(*)::int as n from world_tile_open where world_id = 'eu1'");
  if (Number(levels.rows[0].n) === 0) {
    await pool.query(`insert into world_tile_open (world_id, at, level, prev_level, source, reason) values ('eu1', $1, 0, null, 'init', 'wp8 live'), ('eu1', $2, 1, 0, 'override', 'wp8 live')`, [new Date(wnow() - 3 * 3_600_000), new Date(wnow() - 2 * 3_600_000)]);
  }
  await import("../../apps/game-server/src/index.js");
  const { activeAdmitter } = await import("../../apps/game-server/src/world/admission.js");
  const dir = activeAdmitter() as unknown as { kind: string; allRooms(): any[]; stop(): void; poll(): Promise<void> };
  check(dir.kind === "hex", "phase-hop: index.ts runs a hex host in this process");
  const until = async (cond: () => boolean, ms: number) => {
    const t = Date.now() + ms;
    while (!cond() && Date.now() < t) await sleep(100);
    return cond();
  };
  const roomOf = (key: string) => dir.allRooms().find((e: any) => e.key === key && e.registered && !e.wiped && wnow() >= e.tc.startsAt && wnow() < e.tc.wipeAt);
  check(await until(() => HOP_ROUTE.every((k) => !!roomOf(k)), 60_000), `the route's rooms are open and registered: ${HOP_ROUTE.join(" → ")}`);
  await dir.poll();
  // The server leaves `starting` with its first heartbeat (until then PLAY answers server_closed).
  for (let i = 0; i < 40; i++) {
    const sv = await api(null, "GET", "/api/world/servers");
    if (Array.isArray(sv.json) && sv.json.some((x: any) => x.id === "eu1" && x.status === "open")) break;
    await sleep(500);
  }

  // A registered veteran (past the first raid, 10 counted raids) with T3 gear: a rare rifle, rare armor_3, backpack_2.
  const p: Session = { cookie: "" };
  const nick = `wp8hop${randomUUID().slice(0, 6)}`;
  const reg = await api(p, "POST", "/api/auth/register", { email: `${nick}@example.test`, nickname: nick, password: randomUUID() });
  check(reg.status === 200, `a test player registered (${reg.status} ${reg.json?.error ?? ""})`);
  const uid = (await pool.query("select id from users where nickname = $1", [nick])).rows[0].id as string;
  const gear: Array<{ key: string; def: string; rarity: number }> = [
    { key: "w1", def: "rifle", rarity: 2 },
    { key: "armor", def: "armor_3", rarity: 2 },
    { key: "bp", def: "backpack_2", rarity: 0 },
  ];
  const ids: string[] = [];
  for (const g of gear) {
    const r = await pool.query("insert into items (def_id, rarity, durability, state, owner_id, origin) values ($1, $2, 100, 'in_stash', $3, 'seed') returning id", [g.def, g.rarity, uid]);
    ids.push(r.rows[0].id);
  }
  await pool.query("insert into stash_stacks (user_id, def_id, qty) values ($1, 'ammo_light', 120) on conflict (user_id, def_id) do update set qty = 120", [uid]);
  for (let i = 0; i < 10; i++) {
    await pool.query(`insert into raid_exits (entry_id, match_id, user_id, exit, report, on_map_ms, at) values ($1, $2, $3, 'extract', '{"firstRaid": 4}'::jsonb, 600000, $4)`, [randomUUID(), randomUUID(), uid, new Date(wnow() - 86_400_000)]);
  }
  const entries = [...gear.map((g, i) => ({ key: g.key, itemId: ids[i], def: g.def, qty: 1 })), { key: "p0", def: "ammo_light", qty: 60 }];
  const join = await api(p, "POST", "/api/world/join", { server: "eu1", tile: HOP_ROUTE[0], protocolV: PROTOCOL_V, entries });
  check(join.status === 200 && join.json?.hex?.tileKey === HOP_ROUTE[0], `PLAY on ${HOP_ROUTE[0]} with the gear (${join.status} ${join.json?.error ?? ""})`);
  const entryId = join.json.ticket.entryId as string;
  let conn = await connect(join.json);
  check(conn.hello.matchId === join.json.matchId, `JOINED ${HOP_ROUTE[0]} over WebSocket`);

  for (let i = 0; i + 1 < HOP_ROUTE.length; i++) {
    const from = HOP_ROUTE[i]!;
    const to = HOP_ROUTE[i + 1]!;
    const a = roomOf(from);
    const m = a.room.match;
    const rt = m.currentOf(uid);
    check(!!rt && rt.pub.alive, `leg ${i}: on ${from} (T${L.byKey.get(from)!.tier})`);
    // The cooldown after an arrival (GATE.COOLDOWN_MS), then into the gate's half-circle (a test does not walk).
    await until(() => rt.self.gateReadyAt <= m.clock, 30_000);
    const v = m.gates.views.find((g: any) => g.to === to);
    const cx = m.map.shape.cx;
    const cy = m.map.shape.cy;
    const d = Math.hypot(cx - v.x, cy - v.y);
    rt.pub.x = rt.prevX = v.x + ((cx - v.x) / d) * 120;
    rt.pub.y = rt.prevY = v.y + ((cy - v.y) / d) * 120;
    let transit: any = null;
    conn.room.onMessage(S2C.TRANSIT, (msg: any) => (transit = msg));
    const closed = new Promise<number>((r) => conn.room.onLeave((code: number) => r(code)));
    conn.room.send("gate", { slot: v.slot, mapHash: v.mapHash });
    const code = await Promise.race([closed, sleep(30_000).then(() => -1)]);
    check(code === shared.CLOSE_CODES.TRANSIT && transit?.tileKey === to, `${from} → ${to}: TRANSIT and close ${code} (hop ${transit?.ticket?.hopId ?? "none"})`);
    if (!transit) break;
    const client = new Client(`ws://127.0.0.1:${HOST_PORT}${transit.hostPath ?? ""}`);
    const room = await client.joinById(transit.roomId, { ticket: transit.ticket, mapHash: v.mapHash });
    for (const t of [S2C.EV, S2C.PARTY, S2C.PONG, "spectate", "inv_err"]) room.onMessage(t, () => {});
    let outRes: (x: any) => void = () => {};
    const outcome = new Promise((r) => (outRes = r));
    room.onMessage(S2C.OUTCOME, (x: any) => outRes(x));
    const hello: any = await new Promise((resolve, reject) => {
      const to2 = setTimeout(() => reject(new Error("no JOINED")), 8_000);
      room.onMessage(S2C.JOINED, (x: any) => {
        clearTimeout(to2);
        resolve(x);
      });
    });
    room.send("ready", {});
    check(hello.matchId === transit.toMatch, `JOINED ${to} with the transit ticket (READY sent)`);
    conn = { room, hello, outcome, settled: new Promise(() => {}) };
  }

  // The extract on T1 (the session's extracts armed from its start: ARM_MS may not have passed — armed by hand).
  const last = roomOf(HOP_ROUTE[HOP_ROUTE.length - 1]!);
  const m = last.room.match;
  const rt = m.currentOf(uid);
  const ext = m.map.extracts.find((x: any) => x.kind !== "paid") ?? m.map.extracts[0];
  rt.self.extractArmAt = m.clock;
  rt.self.shieldUntil = 0;
  rt.pub.x = rt.prevX = ext.x;
  rt.pub.y = rt.prevY = ext.y;
  const out: any = await Promise.race([conn.outcome, sleep(30_000).then(() => null)]);
  check(out?.exit === "extract", `extracted on ${HOP_ROUTE[HOP_ROUTE.length - 1]} (${out?.exit ?? "no outcome"})`);
  await sleep(4_000);

  // W's account of the session.
  const hops = (await pool.query("select state, from_tile, to_tile from raid_hops where entry_id = $1 order by reserved_at", [entryId])).rows;
  check(hops.length === 4 && hops.every((h: any) => h.state === "arrived"), `raid_hops: ${hops.map((h: any) => `${h.from_tile}→${h.to_tile} ${h.state}`).join(", ")}`);
  const legs = (await pool.query("select leg_no, tile_key, left_at is not null as closed from raid_legs where entry_id = $1 order by leg_no", [entryId])).rows;
  check(legs.length === 5 && legs.every((l: any) => l.closed), `raid_legs: ${legs.map((l: any) => `${l.leg_no}:${l.tile_key}`).join(" ")}`);
  const ex = (await pool.query("select exit, on_map_ms from raid_exits where entry_id = $1", [entryId])).rows;
  check(ex.length === 1 && ex[0].exit === "extract", `one exit of the session: ${ex[0]?.exit}, on the map ${Math.round(Number(ex[0]?.on_map_ms ?? 0) / 1000)} s (Σ legs)`);
  const it = (await pool.query("select state, owner_id = $2 as mine, match_id from items where id = any($1::uuid[])", [ids, uid])).rows;
  check(it.length === 3 && it.every((x: any) => x.state === "in_stash" && x.mine && !x.match_id), `the gear is back in the stash (${it.map((x: any) => x.state).join(", ")})`);
  const ent = (await pool.query("select status, leg_no from raid_entries where entry_id = $1", [entryId])).rows[0];
  check(ent?.status === "exited" && Number(ent.leg_no) === 4, `the entry exited on leg ${ent?.leg_no}`);
  const moved = (await pool.query(`select count(*)::int as n from item_events where reason = 'hop' and ref_id in (select hop_id::text from raid_hops where entry_id = $1)`, [entryId])).rows[0].n;
  check(Number(moved) === 12, `transit conserved: 3 uniques moved by each of 4 hops (${moved} journal rows)`);
  await pool.end();
  dir.stop();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}

// ---------------------------------------------------------------- WP-8: the hop route in a real browser

/**
 * phase-hop-browser — WP-8 «Готово, когда» with the real client: the same seeded L1 world and in-process host as
 * phase-hop, but the player is a headless Chromium on the web's /play (playwright-core: PLAYWRIGHT_CORE = a directory
 * with node_modules/playwright-core, CHROMIUM = the browser binary; WebGL on SwiftShader). The lobby picks the first
 * tile of HOP_ROUTE on the World map (`Drop here`) and presses PLAY with the saved loadout draft; on every tile the
 * script stands the server's runtime inside the gate's half-circle (a test does not walk) and the browser presses F
 * (C2S.GATE from gates-system.ts). Checked per hop: the channel started from the client, the `Crossing…` card, the
 * TRANSIT + close 4106 path into B without a page reload (switchRoom, no fresh-renderer fallback), C2S.READY after
 * B's first frame (the shield shortened), no page error; then the extract on T1 and the outcome screen, W's rows as
 * phase-hop, and the nightly runs on these rows: /api/cron/invariants (transit_conservation, loadout_match) and
 * /api/cron/integrity (the A-13 detector `ok`, not waiting / loader_missing). Screenshots (JPEG) to LIVE_SHOTS.
 */
async function phaseHopBrowser(): Promise<void> {
  const shots = process.env.LIVE_SHOTS ?? path.join(REPO, "docs/screens/wp-8");
  mkdirSync(shots, { recursive: true });
  const pwDir = process.env.PLAYWRIGHT_CORE;
  if (!pwDir) throw new Error("PLAYWRIGHT_CORE: a directory with node_modules/playwright-core");
  const { chromium } = createRequire(path.join(pwDir, "package.json"))("playwright-core");
  const pg = createRequire(path.join(REPO, "apps/web/package.json"))("pg");
  const pool = new pg.Pool({ connectionString: process.env.LIVE_DB, max: 2 });
  await pool.query(`insert into world_servers (id, name, region, layout_id, status, hosts, sort) values ('eu1', 'EU-1', 'EU', $1, 'starting', 1, 0) on conflict (id) do nothing`, [TILE.LAYOUT_ID]);
  const levels = await pool.query("select count(*)::int as n from world_tile_open where world_id = 'eu1'");
  if (Number(levels.rows[0].n) === 0) {
    await pool.query(`insert into world_tile_open (world_id, at, level, prev_level, source, reason) values ('eu1', $1, 0, null, 'init', 'wp8 live'), ('eu1', $2, 1, 0, 'override', 'wp8 live')`, [new Date(wnow() - 3 * 3_600_000), new Date(wnow() - 2 * 3_600_000)]);
  }

  // A registered veteran with T3 gear in the saved loadout draft (PLAY locks the draft).
  const p: Session = { cookie: "" };
  const nick = `wp8b${randomUUID().slice(0, 6)}`;
  // The register limiter is per client address and in memory: each local run is its own address.
  const reg = await api(p, "POST", "/api/auth/register", { email: `${nick}@example.test`, nickname: nick, password: randomUUID() }, { "x-real-ip": `10.8.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}` });
  check(reg.status === 200, `a test player registered (${reg.status} ${reg.json?.error ?? ""})`);
  const uid = (await pool.query("select id from users where nickname = $1", [nick])).rows[0].id as string;
  const gear: Array<{ key: string; def: string; rarity: number }> = [
    { key: "w1", def: "rifle", rarity: 2 },
    { key: "armor", def: "armor_3", rarity: 2 },
    { key: "bp", def: "backpack_2", rarity: 0 },
  ];
  const ids: string[] = [];
  for (const g of gear) {
    const r = await pool.query("insert into items (def_id, rarity, durability, state, owner_id, origin) values ($1, $2, 100, 'in_stash', $3, 'seed') returning id", [g.def, g.rarity, uid]);
    ids.push(r.rows[0].id);
  }
  await pool.query("insert into stash_stacks (user_id, def_id, qty) values ($1, 'ammo_light', 120) on conflict (user_id, def_id) do update set qty = 120", [uid]);
  for (let i = 0; i < 10; i++) {
    await pool.query(`insert into raid_exits (entry_id, match_id, user_id, exit, report, on_map_ms, at) values ($1, $2, $3, 'extract', '{"firstRaid": 4}'::jsonb, 600000, $4)`, [randomUUID(), randomUUID(), uid, new Date(wnow() - 86_400_000)]);
  }
  const entries = [...gear.map((g, i) => ({ key: g.key, itemId: ids[i], def: g.def, qty: 1 })), { key: "p0", def: "ammo_light", qty: 60 }];
  const draft = await api(p, "PUT", "/api/loadout/draft", { entries });
  check(draft.status === 200, `the loadout draft saved (${draft.status})`);

  const browser = await chromium.launch({
    ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--autoplay-policy=no-user-gesture-required"],
  });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const host = new URL(WEB).hostname;
  await ctx.addCookies(p.cookie.split("; ").filter(Boolean).map((kv) => {
    const i = kv.indexOf("=");
    return { name: kv.slice(0, i), value: kv.slice(i + 1), domain: host, path: "/" };
  }));
  // A string, not a function: tsx would compile a function with its own helpers (__name) the page does not have.
  await ctx.addInitScript({
    content: `(() => {
      const add = () => { const st = document.createElement("style"); st.textContent = "nextjs-portal{display:none!important}"; document.head.appendChild(st); };
      if (document.head) add(); else document.addEventListener("DOMContentLoaded", add);
      try { localStorage.setItem("spoils.coachDone", "1"); } catch (e) {}
      // The Crossing… card may live for a frame or two: count every time it appears.
      window.__crossings = 0;
      let shown = false;
      new MutationObserver(() => {
        const now = [...document.querySelectorAll('[role="status"]')].some((e) => (e.textContent || "").includes("Crossing\u2026"));
        if (now && !shown) window.__crossings += 1;
        shown = now;
      }).observe(document, { childList: true, subtree: true, characterData: true });
    })();`,
  });
  const page = await ctx.newPage();
  try {
    await hopBrowserRoute(page, pool, uid, ids);
  } finally {
    await browser.close().catch(() => null);
    await pool.end().catch(() => null);
  }
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}

async function hopBrowserRoute(page: any, pool: any, uid: string, ids: string[]): Promise<void> {
  const shots = process.env.LIVE_SHOTS ?? path.join(REPO, "docs/screens/wp-8");
  const pageErrors: string[] = [];
  const consoleLines: string[] = [];
  page.on("pageerror", (e: Error) => pageErrors.push(String(e?.stack ?? e?.message ?? e).slice(0, 4000)));
  const consoleAll: string[] = [];
  page.on("console", (m: any) => {
    const t = m.text();
    if (/\[battle\]|\[hop\]|switchRoom|hop failed/.test(t)) consoleLines.push(`${m.type()}: ${t}`);
    if (m.type() === "error" || m.type() === "warning" || /\[battle\]|\[game\]/.test(t)) consoleAll.push(`${new Date(wnow()).toISOString().slice(11, 19)} ${m.type()}: ${t.slice(0, /Failed to load resource/.test(t) ? 200 : 6000)}`);
  });
  const shot = async (name: string) => {
    try {
      await page.screenshot({ path: path.join(shots, `${name}.jpg`), type: "jpeg", quality: 72 });
    } catch (e) {
      log(`screenshot ${name} failed: ${String(e)}`);
    }
  };
  // next dev compiles the page's client chunks in the web's process and that stalls every route, the host's calls
  // included: the lobby is loaded before the host starts.
  const t0 = Date.now();
  await page.goto(`${WEB}/play${process.env.LIVE_PERF === "1" ? "?perf=1" : ""}`, { waitUntil: "domcontentloaded", timeout: 240_000 });
  const card = page.locator('section[aria-label="World"]:visible');
  await card.waitFor({ timeout: 180_000 });
  await page.waitForLoadState("networkidle", { timeout: 60_000 }).catch(() => null);
  log(`/play up in ${Math.round((Date.now() - t0) / 1000)} s`);
  await import("../../apps/game-server/src/index.js");
  const { activeAdmitter } = await import("../../apps/game-server/src/world/admission.js");
  const dir = activeAdmitter() as unknown as { kind: string; allRooms(): any[]; stop(): void; poll(): Promise<void> };
  check(dir.kind === "hex", "phase-hop-browser: index.ts runs a hex host in this process");
  const until = async (cond: () => boolean, ms: number) => {
    const t = Date.now() + ms;
    while (!cond() && Date.now() < t) await sleep(50);
    return cond();
  };
  const roomOf = (key: string) => dir.allRooms().find((e: any) => e.key === key && e.registered && !e.wiped && wnow() >= e.tc.startsAt && wnow() < e.tc.wipeAt);
  check(await until(() => HOP_ROUTE.every((k) => !!roomOf(k)), 60_000), `the route's rooms are open and registered: ${HOP_ROUTE.join(" → ")}`);
  await dir.poll();
  for (let i = 0; i < 40; i++) {
    const sv = await api(null, "GET", "/api/world/servers");
    if (Array.isArray(sv.json) && sv.json.some((x: any) => x.id === "eu1" && x.status === "open")) break;
    await sleep(500);
  }
  await card.getByRole("button", { name: "Open map" }).click();
  const dialog = page.locator('[role="dialog"]');
  await dialog.locator('svg[aria-label="World map"]').waitFor({ state: "attached", timeout: 60_000 });
  const target = dialog.locator(`[data-hex="${HOP_ROUTE[0]}"][role="button"]`);
  await target.scrollIntoViewIfNeeded().catch(() => null);
  const box = await target.boundingBox();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(400);
  const drop = dialog.getByRole("button", { name: "Drop here" });
  if ((await drop.count()) === 1) await drop.click();
  else log(`World map: no Drop here on ${HOP_ROUTE[0]} (${(await dialog.locator("aside").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 160)})`);
  await page.waitForTimeout(300);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(3_500);
  await page.waitForFunction(() => [...document.querySelectorAll(".play-btn")].some((b) => b.getClientRects().length > 0 && !b.className.includes("opacity-70")), null, { timeout: 60_000 });
  const playText = await page.evaluate(() => [...document.querySelectorAll(".play-btn")].find((b) => b.getClientRects().length > 0)?.textContent ?? "");
  log(`PLAY reads: ${playText.replace(/\s+/g, " ").trim()}`);
  check(!/Auto/.test(playText) && /\(T1\)/.test(playText), `PLAY names the picked T1 tile, not Auto`);
  await shot("hop-0-lobby");
  await page.locator(".play-btn:visible").first().click();
  const first = roomOf(HOP_ROUTE[0]!);
  check(await until(() => {
    const rt = first?.room.match.currentOf(uid);
    return !!rt && rt.pub.alive && !String(rt.id).startsWith("pending");
  }, 120_000), `the browser joined ${HOP_ROUTE[0]} (PLAY from the lobby)`);
  await page.waitForSelector("canvas", { timeout: 60_000 });
  await page.waitForTimeout(4_000);
  // A page reload between the hops would lose this marker: every hop must stay in this document.
  await page.evaluate(() => ((window as unknown as { __wp8?: number }).__wp8 = 1));
  await shot("hop-1-on-t1");

  // What the client's F reached on the server: C2S.GATE (and its refusal) or C2S.INTERACT (another target in reach).
  const presses: string[] = [];
  for (const k of new Set(HOP_ROUTE)) {
    const mm = roomOf(k).room.match;
    const g = mm.gates;
    const start = g.start.bind(g);
    g.start = (r: any, slot: number, h: unknown) => {
      const out = start(r, slot, h);
      if (r.userId === uid) presses.push(`${k} GATE slot ${slot} → ${out ?? (r.gate ? "channel" : "ignored")}`);
      return out;
    };
    const interact = mm.interact.bind(mm);
    mm.interact = (id: string) => {
      const out = interact(id);
      if (mm.runtime(id)?.userId === uid) presses.push(`${k} INTERACT → ${out}`);
      return out;
    };
  }
  const timings: string[] = [];
  for (let i = 0; i + 1 < HOP_ROUTE.length; i++) {
    const from = HOP_ROUTE[i]!;
    const to = HOP_ROUTE[i + 1]!;
    const a = roomOf(from);
    const m = a.room.match;
    const rt = m.currentOf(uid);
    check(!!rt && rt.pub.alive, `leg ${i}: on ${from} (T${L.byKey.get(from)!.tier})`);
    await until(() => rt.self.gateReadyAt <= m.clock, 30_000);
    const v = m.gates.views.find((g: any) => g.to === to);
    const cx = m.map.shape.cx;
    const cy = m.map.shape.cy;
    const d = Math.hypot(cx - v.x, cy - v.y);
    rt.pub.x = rt.prevX = v.x + ((cx - v.x) / d) * 140;
    rt.pub.y = rt.prevY = v.y + ((cy - v.y) / d) * 140;
    // The gate must be open on fresh neighbour data (next dev can stall the host's assignment poll for seconds).
    const gateOpen = () => {
      const g = shared.parseGates(m.state.gates, m.state.clockMs);
      const e = g.gates.find((x: any) => x.slot === v.slot);
      return !g.stale && !!e && (e.st === shared.GATE_STATE.OPEN || e.st === shared.GATE_STATE.WARN);
    };
    if (!(await until(gateOpen, 60_000))) log(`${from} → ${to}: the gate is not open on fresh data: ${m.state.gates}`);
    await page.waitForTimeout(1_200);
    if (i === 0) await shot("hop-2-gate-decal");
    let started = false;
    // Spots across the half-circle (a container, a body or a lock in reach takes F before the gate does).
    const tx = -(cy - v.y) / d;
    const ty = (cx - v.x) / d;
    const spots = [[140, 0], [140, 150], [140, -150], [200, 60], [200, -60]];
    for (let k = 0; k < spots.length && !started; k++) {
      const [depth, side] = spots[k]!;
      rt.pub.x = rt.prevX = v.x + ((cx - v.x) / d) * depth + tx * side;
      rt.pub.y = rt.prevY = v.y + ((cy - v.y) / d) * depth + ty * side;
      if (k > 0) await page.waitForTimeout(1_000);
      await until(gateOpen, 20_000);
      if (k === 0 && i > 0) {
        await page.waitForTimeout(1_000);
        await shot(`hop-6-gate-leg${i}`);
        const dbg = await page.evaluate(() => {
          const r = (window as any).__wp8dbg;
          if (!r) return "no handle";
          const self = r.selfState?.();
          const me = r.me?.();
          return JSON.stringify({ clock: r.clockNow?.(performance.now()), stateClock: r.state?.clockMs, base: r.clockBase, baseAt: r.clockBaseAt, selfKey: r.selfKey?.(), canAct: r.canAct?.(), shield: self?.shieldUntil, ready: self?.gateReadyAt, ch: self?.gateChannelAt, render: r.selfRender ? [Math.round(r.selfRender.x), Math.round(r.selfRender.y)] : null, me: me ? [Math.round(me.x), Math.round(me.y), me.alive] : null, cam: [Math.round(r.camX), Math.round(r.camY)], focus: r.focus ? [Math.round(r.focus.x), Math.round(r.focus.y)] : null, systems: (r.systems ?? []).map((x: any) => x.id), ready2: r.systemsReady, gates: r.state?.gates, map: r.mapData?.tile?.key ?? r.mapData?.id, views: r.players?.size, statePlayers: r.state?.players?.size, pred: r.predictor ? [Math.round(r.predictor.x), Math.round(r.predictor.y), r.predictor.isInitialized, r.predictor.lastAck, r.predictor.seq, r.predictor.pendingCount] : null, lastSeq: self?.lastSeq, disposers: r.disposers?.length, sessionId: r.opts?.room?.sessionId, meKeys: r.state ? [...r.state.players.keys()].slice(0, 6) : null, tickAgeMs: Math.round(performance.now() - r.lastFrameAt), idx: !!r.idx, left: r.left, stopped: r.stopped, inputAcc: r.inputAcc, ticker: r.app?.ticker?.started, tickerCount: r.app?.ticker?.count, input: !!r.input, blocked: r.inputBlockedNow });
        });
        log(`${from}: client ${dbg}; server x=${Math.round(rt.pub.x)} y=${Math.round(rt.pub.y)} clock=${m.clock} shield=${rt.self.shieldUntil} ready=${rt.self.gateReadyAt}`);
      }
      presses.length = 0;
      await page.keyboard.press("KeyF");
      started = await until(() => !!rt.gate, 3_000);
      if (!started) log(`${from} → ${to}: F at spot ${k} did not start the channel (server saw: ${presses.join("; ") || "nothing"})`);
    }
    check(started, `${from} → ${to}: F in the browser started the channel (C2S.GATE)`);
    if (!started) break;
    const tGate = Date.now();
    if (i === 0) {
      await page.waitForTimeout(2_500);
      await shot("hop-3-channel");
    }
    const crossing = await page
      .waitForFunction((n: number) => ((window as unknown as { __crossings?: number }).__crossings ?? 0) > n, i, { timeout: 20_000 })
      .then(() => true)
      .catch(() => false);
    const tCross = Date.now();
    check(crossing, `${from} → ${to}: the Crossing… card`);
    if (i === 0) await shot("hop-4-crossing");
    const b = roomOf(to);
    const placed = await until(() => {
      const r2 = b.room.match.currentOf(uid);
      return !!r2 && r2.pub.alive && !String(r2.id).startsWith("pending") && r2.legNo === i + 1;
    }, 20_000);
    check(placed, `${from} → ${to}: the browser is on ${to} (leg ${i + 1})`);
    if (!placed) break;
    const rtB = b.room.match.currentOf(uid);
    const ready = await until(() => rtB?.readySeen === true, 10_000);
    const tReady = Date.now();
    check(ready && rtB.self.shieldUntil - b.room.match.clock <= shared.GATE.SHIELD_READY_MS, `${to}: C2S.READY after B's first frame (shield ≤ SHIELD_READY_MS left)`);
    const gone = await page.waitForFunction(() => ![...document.querySelectorAll('[role="status"]')].some((e) => (e.textContent ?? "").includes("Crossing…")), null, { timeout: 10_000 }).then(() => true).catch(() => false);
    check(gone, `${to}: the Crossing… card is gone once B is drawn`);
    const marker = await page.evaluate(() => (window as unknown as { __wp8?: number }).__wp8 ?? 0);
    check(marker === 1, `${from} → ${to}: no page reload`);
    timings.push(`${from}→${to}: channel→Crossing ${tCross - tGate} ms, Crossing→READY ${tReady - tCross} ms`);
    await page.waitForTimeout(1_500);
    await shot(`hop-5-arrived-${i + 1}-${to.replace(",", "_")}`);
    // What the page holds after the hop: its canvases (one, full size) and the dev overlay's issues.
    const dom = await page.evaluate(() => {
      const cs = [...document.querySelectorAll("canvas")].map((c) => {
        const r = c.getBoundingClientRect();
        return `${c.width}x${c.height}@${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}${c.isConnected ? "" : " detached"}`;
      });
      const perf = [...document.querySelectorAll("div")].find((d) => /fps/i.test(d.textContent ?? "") && (d.textContent ?? "").length < 200)?.textContent ?? "";
      cs.push(`perf: ${perf.replace(/\s+/g, " ").slice(0, 120)}`);
      const portal = document.querySelector("nextjs-portal") as (Element & { shadowRoot: ShadowRoot | null }) | null;
      const issues = portal?.shadowRoot?.textContent?.replace(/\s+/g, " ").slice(0, 300) ?? "";
      return { cs, issues };
    });
    log(`${to}: canvases [${dom.cs.join(" | ")}]${dom.issues ? `; dev overlay: ${dom.issues}` : ""}`);
    await page.waitForTimeout(3_000);
    await shot(`hop-5b-arrived-${i + 1}-later`);
  }
  for (const t of timings) log(t);
  for (const l of consoleAll) log(`[page] ${l}`);
  for (const e of pageErrors) log(`[pageerror] ${e}`);
  if (timings.length !== HOP_ROUTE.length - 1) {
    check(false, `the whole route in the browser (${timings.length} of ${HOP_ROUTE.length - 1} hops)`);
    return;
  }
  check(!consoleLines.some((l) => /switchRoom failed|hop failed/.test(l)), `switchRoom took every hop (no fresh-renderer fallback, no failed hop)${consoleLines.length ? `: ${consoleLines.join(" | ")}` : ""}`);

  // The extract on T1, armed by hand (ARM_MS may not have passed), the outcome screen in the browser.
  const last = roomOf(HOP_ROUTE[HOP_ROUTE.length - 1]!);
  const m = last.room.match;
  const rt = m.currentOf(uid);
  const ext = m.map.extracts.find((x: any) => x.kind !== "paid") ?? m.map.extracts[0];
  rt.self.extractArmAt = m.clock;
  rt.pub.x = rt.prevX = ext.x;
  rt.pub.y = rt.prevY = ext.y;
  check(await until(() => rt.exitReport?.exit === "extract", 30_000), `extracted on ${HOP_ROUTE[HOP_ROUTE.length - 1]}`);
  const outcome = await page.waitForFunction(() => /extract/i.test(document.body.innerText) && /lobby|play again/i.test(document.body.innerText), null, { timeout: 30_000 }).then(() => true).catch(() => false);
  check(outcome, "the outcome screen in the browser");
  await page.waitForTimeout(4_000);
  await shot("hop-6-outcome");
  check(pageErrors.length === 0, `no page errors${pageErrors.length ? `: ${pageErrors.slice(0, 3).join(" | ")}` : ""}`);
  check((await page.locator("form").count()) === 0, "no <form> on the page");

  const entryId = rt.entryId as string;
  const hops = (await pool.query("select state, from_tile, to_tile, arrived_by from raid_hops where entry_id = $1 order by reserved_at", [entryId])).rows;
  check(hops.length === 4 && hops.every((h: any) => h.state === "arrived" && h.arrived_by === "client"), `raid_hops: ${hops.map((h: any) => `${h.from_tile}→${h.to_tile} ${h.state} by ${h.arrived_by}`).join(", ")}`);
  const legs = (await pool.query("select leg_no, tile_key, left_at is not null as closed from raid_legs where entry_id = $1 order by leg_no", [entryId])).rows;
  check(legs.length === 5 && legs.every((l: any) => l.closed), `raid_legs: ${legs.map((l: any) => `${l.leg_no}:${l.tile_key}`).join(" ")}`);
  const ex = (await pool.query("select exit, on_map_ms from raid_exits where entry_id = $1", [entryId])).rows;
  check(ex.length === 1 && ex[0].exit === "extract", `one exit of the session: ${ex[0]?.exit}, on the map ${Math.round(Number(ex[0]?.on_map_ms ?? 0) / 1000)} s (Σ legs)`);
  const it = (await pool.query("select state, owner_id = $2 as mine, match_id from items where id = any($1::uuid[])", [ids, uid])).rows;
  check(it.length === 3 && it.every((x: any) => x.state === "in_stash" && x.mine && !x.match_id), `the gear is back in the stash (${it.map((x: any) => x.state).join(", ")})`);
  const moved = (await pool.query(`select count(*)::int as n from item_events where reason = 'hop' and ref_id in (select hop_id::text from raid_hops where entry_id = $1)`, [entryId])).rows[0].n;
  check(Number(moved) === 12, `transit conserved: 3 uniques moved by each of 4 hops (${moved} journal rows)`);

  // The nightly runs on these rows (the local cron routes, Bearer CRON_SECRET).
  const inv = await cron("invariants");
  const failed = (inv.json?.failed ?? []) as Array<{ key: string; status: string; count: number }>;
  log(`invariants: ok=${inv.json?.ok} failed=${JSON.stringify(failed)}`);
  check(inv.status === 200 && !failed.some((f) => f.key === "transit_conservation" || f.key === "loadout_match"), "nightly invariants: transit_conservation and loadout_match pass");
  const integ = await cron("integrity");
  const det = (integ.json?.detectors ?? []).find((x: any) => x.name === "transit_conservation");
  log(`integrity: ok=${integ.json?.ok} transit_conservation=${JSON.stringify(det)}`);
  check(integ.status === 200 && det?.status === "ok" && det.drafts === 0, `nightly integrity: transit_conservation ${det?.status ?? "missing"} (not waiting / loader_missing), ${det?.drafts ?? "?"} drafts`);

  dir.stop();
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "pick-offset") console.log(String(pickOffset(Number(arg))));
else if (cmd === "phase-a") await phaseA();
else if (cmd === "after-crash") await afterCrash();
else if (cmd === "phase-b") await phaseB();
else if (cmd === "hop-offset") console.log(String(hopOffset(arg ? Number(arg) : 12)));
else if (cmd === "phase-hop") await phaseHop();
else if (cmd === "phase-hop-browser") await phaseHopBrowser();
else {
  console.error("usage: hex-live.mts pick-offset <changeAtWorldMs> | phase-a | after-crash | phase-b | hop-offset | phase-hop | phase-hop-browser");
  process.exitCode = 2;
}
if (cmd !== "phase-b" && cmd !== "phase-hop" && cmd !== "phase-hop-browser") setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
