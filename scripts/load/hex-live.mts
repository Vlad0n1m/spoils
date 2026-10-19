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
 *   tsx scripts/load/hex-live.mts hop-offset  WP-8: the WORLD_DEV_CLOCK_OFFSET_MS that puts "now" where every tile of
 *       the hop route (HOP_ROUTE) has 12+ min to its wipe and the first one's lobby is open
 *   tsx scripts/load/hex-live.mts phase-hop   WP-8 «Готово, когда»: a fresh database seeded at L1 (two hours ago), the
 *       in-process host, a registered player with T3 gear: PLAY on T1, then through the gates over WebSocket
 *       T1 → T2 → T3 → T2 → T1 (C2S.GATE, TRANSIT + 4106, the transit ticket into B, READY) and an extract on T1;
 *       W's tables say one session, five legs, four arrived hops, one exit, the gear in the stash, transit conserved;
 *       with LIVE_BROWSER=1 then the same through the real web client in a headless browser (PLAY, F in a gate,
 *       `Crossing…`, switchRoom into B, READY, back, the extract: plan WP-8 «Готово, когда»), and at the end the nightly
 *       crons on this database: the integrity run's `transit_conservation` detector `ok`, the invariants' transit check
 *       clean
 *
 * Env: LIVE_WEB (http://127.0.0.1:3101), LIVE_HOST_PORT (2701), LIVE_STATE (a JSON file), LIVE_DB (the
 * web's DATABASE_URL, phase-b sets the test player's credits), CRON_SECRET, GAME_SERVER_HMAC_SECRET and
 * WORLD_DEV_CLOCK_OFFSET_MS as the web has them. The browser part: PLAYWRIGHT_CORE (a directory with
 * node_modules/playwright-core), CHROMIUM (the browser binary), LIVE_SHOTS (a directory for its screenshots, optional);
 * the web runs with NEXT_PUBLIC_GAME_SERVER_URL=ws://127.0.0.1:<LIVE_HOST_PORT>.
 */

import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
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

async function api(s: Session | null, method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { origin: WEB, "sec-fetch-site": "same-origin" };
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
function hopOffset(): number {
  const real = Date.now();
  for (let x = real + 60_000; x < real + 2 * TILE.CYCLE_MS; x += 5_000) {
    const ok = HOP_ROUTE.every((k) => cycleAt(k, x).wipeAt - x >= 12 * 60_000 && x - cycleAt(k, x).startsAt >= 60_000);
    if (ok && cycleAt(HOP_ROUTE[0]!, x).lobbyCloseAt - x >= 6 * 60_000) return x - real;
  }
  throw new Error("no offset found");
}

/**
 * `next dev` compiles a route on its first call (and drops it again after a minute unused) and serves nothing else
 * meanwhile: a reserve in flight while any route compiles (19.10: the host's first `admin/replays/ingest`, 4.2 s) times
 * out — the channel then gives up, as it must without W. Every route the host calls is compiled first and again before
 * every gate (unsigned calls: 401, nothing happens).
 */
async function warm(): Promise<void> {
  for (const r of ["raids/hop/reserve", "raids/hop/commit", "raids/hop/abort", "raids/hop/arrive", "raids/hop/corrupt", "raids/enter", "raids/exit", "raids/end", "raids/open", "world/heartbeat", "admin/replays/ingest"]) {
    await fetch(`${WEB}/api/${r}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
  }
  await fetch(`${WEB}/api/world/assignment`).catch(() => null);
}

/**
 * Every C2S.GATE of `uid` the rooms get and every refusal they send (ev {t:"gate"}), with what a silent no-op checks
 * (the raider in the gate's half-circle, sheltered, the neighbour data fresh): the log says why a channel did not start.
 */
function traceGates(dir: { allRooms(): any[] }, uid: string): void {
  for (const e of dir.allRooms()) {
    const gs = e.room.match.gates as any;
    gs.__traced ??= new Set<string>();
    if (gs.__traced.has(uid)) continue;
    gs.__traced.add(uid);
    const deny = gs.denyEv.bind(gs);
    gs.denyEv = (r: any, slot: number, d: string, extra: unknown) => {
      if (r.userId === uid) log(`gate refusal in ${e.key}: slot ${slot} ${d} ${JSON.stringify(extra ?? {})}`);
      deny(r, slot, d, extra);
    };
    const start = gs.start.bind(gs);
    gs.start = (r: any, slot: number, mapHash: unknown) => {
      const out = start(r, slot, mapHash);
      if (r.userId === uid) {
        const m = e.room.match;
        const at = gs.gateAt(r.pub.x, r.pub.y);
        log(`C2S.GATE in ${e.key}: slot ${slot} → ${out ?? (r.gate ? "channel" : "no-op")}; in half-circle of ${at?.slot ?? "none"}, sheltered ${m.isSheltered(r)}, fresh ${gs.fresh(m.now())}, cooldown ${Math.max(0, r.self.gateReadyAt - m.clock)} ms, transit ${!!r.transit}`);
      }
      return out;
    };
  }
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
  traceGates(dir, uid);
  let conn = await connect(join.json);
  check(conn.hello.matchId === join.json.matchId, `JOINED ${HOP_ROUTE[0]} over WebSocket`);

  for (let i = 0; i + 1 < HOP_ROUTE.length; i++) {
    const from = HOP_ROUTE[i]!;
    const to = HOP_ROUTE[i + 1]!;
    const a = roomOf(from);
    const m = a.room.match;
    const rt = m.currentOf(uid);
    check(!!rt && rt.pub.alive, `leg ${i}: on ${from} (T${L.byKey.get(from)!.tier})`);
    const v = m.gates.views.find((g: any) => g.to === to);
    let transit: any = null;
    conn.room.onMessage(S2C.TRANSIT, (msg: any) => (transit = msg));
    const closed = new Promise<number>((r) => conn.room.onLeave((code: number) => r(code)));
    // Two tries: on this stand `next dev` under a loaded Mac sometimes leaves a reserve unanswered past the host's 4 s
    // (the channel then gives up and aborts — nothing may move, checked), and the raider presses the gate again.
    let code = -1;
    let tries = 0;
    for (;;) {
      tries++;
      // The cooldown after an arrival (GATE.COOLDOWN_MS), then into the gate's half-circle (a test does not walk).
      await until(() => rt.self.gateReadyAt <= m.clock, 30_000);
      await warm();
      const cx = m.map.shape.cx;
      const cy = m.map.shape.cy;
      const d = Math.hypot(cx - v.x, cy - v.y);
      rt.pub.x = rt.prevX = v.x + ((cx - v.x) / d) * 120;
      rt.pub.y = rt.prevY = v.y + ((cy - v.y) / d) * 120;
      conn.room.send("gate", { slot: v.slot, mapHash: v.mapHash });
      const gaveUp = (async () => {
        await until(() => !!rt.gate || !!rt.transit || !!rt.hopped, 3_000);
        await until(() => !rt.gate && !rt.transit && !rt.hopped, 30_000);
        return -2;
      })();
      code = await Promise.race([closed, gaveUp, sleep(35_000).then(() => -1)]);
      if (code !== -2 || tries >= 2) break;
      const hs = (await pool.query("select state, reason from raid_hops where entry_id = $1 order by reserved_at", [entryId])).rows;
      const it = (await pool.query("select state, match_id from items where id = any($1::uuid[])", [ids])).rows;
      const en = (await pool.query("select match_id, leg_no from raid_entries where entry_id = $1", [entryId])).rows[0];
      check(
        it.length === 3 && it.every((x: any) => x.state === "in_raid" && x.match_id === a.matchId) && en?.match_id === a.matchId && Number(en.leg_no) === i,
        `${from} → ${to}: the channel gave up (try ${tries}, last hop ${hs[hs.length - 1]?.state ?? "none"}/${hs[hs.length - 1]?.reason ?? ""}) — the gear and the session stayed in ${from}`,
      );
    }
    check(code === shared.CLOSE_CODES.TRANSIT && transit?.tileKey === to, `${from} → ${to}: TRANSIT and close ${code} (hop ${transit?.ticket?.hopId ?? "none"}${tries > 1 ? ", second try" : ""})`);
    if (!transit) {
      const hs = (await pool.query("select state, reason, from_tile, to_tile from raid_hops where entry_id = $1 order by reserved_at", [entryId])).rows;
      log(`${from} → ${to} did not go: gate ${JSON.stringify(rt.gate ? { reserve: rt.gate.reserve, slot: rt.gate.slot, startedAt: rt.gate.startedAt } : null)}, clock ${m.clock}, transit ${!!rt.transit}, hops ${JSON.stringify(hs)}`);
      break;
    }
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

  // The extract on T1 (the session's extracts armed from its start: ARM_MS may not have passed — armed by hand); after a
  // failed hop, where the raider is.
  const last = dir.allRooms().find((e: any) => !e.wiped && e.room.match.currentOf(uid)?.pub.alive && !e.room.match.currentOf(uid)?.hopped) ?? roomOf(HOP_ROUTE[HOP_ROUTE.length - 1]!);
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
  if (process.env.LIVE_BROWSER === "1") await browserHop(pool, dir, until);
  await nightlyChecks();
  await pool.end();
  dir.stop();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}

// ---------------------------------------------------------------- WP-8: the hop in the real web client (headless browser)

/**
 * A registered veteran with T3 gear (its saved loadout draft) PLAYs from the lobby in a headless browser (the real client:
 * battle-screen.tsx, gates-system.ts), the host puts its raider in a gate's half-circle (a test does not walk), and the
 * browser presses F (Interact): C2S.GATE with the client's own map hash, the channel, TRANSIT + 4106, the `Crossing…`
 * card, the join of B on its host path with the transit ticket (switchRoom), READY after B's first frame — the whole
 * route of plan WP-8 «Готово, когда» from the T1 the lobby gave: T1 → T2 → T3 → T2 → T1, then the extract on T1.
 */
async function browserHop(pool: any, dir: any, until: (cond: () => boolean, ms: number) => Promise<boolean>): Promise<void> {
  const pwDir = process.env.PLAYWRIGHT_CORE;
  if (!pwDir || !process.env.CHROMIUM) {
    check(false, "browser: PLAYWRIGHT_CORE and CHROMIUM must be set");
    return;
  }
  const { chromium } = createRequire(path.join(pwDir, "package.json"))("playwright-core");
  await warm();
  const shots = process.env.LIVE_SHOTS ?? "";
  const p: Session = { cookie: "" };
  const nick = `wp8web${randomUUID().slice(0, 6)}`;
  const reg = await api(p, "POST", "/api/auth/register", { email: `${nick}@example.test`, nickname: nick, password: randomUUID() });
  check(reg.status === 200, `browser: a test player registered (${reg.status} ${reg.json?.error ?? ""})`);
  const uid = (await pool.query("select id from users where nickname = $1", [nick])).rows[0].id as string;
  for (let i = 0; i < 10; i++) {
    await pool.query(`insert into raid_exits (entry_id, match_id, user_id, exit, report, on_map_ms, at) values ($1, $2, $3, 'extract', '{"firstRaid": 4}'::jsonb, 600000, $4)`, [randomUUID(), randomUUID(), uid, new Date(wnow() - 86_400_000)]);
  }
  // T3 gear (a T3 gate wants GATE.KIT_CENTS[3] on the raider) in the saved draft: PLAY locks the draft.
  const kit: Array<{ key: string; def: string; rarity: number }> = [
    { key: "w1", def: "rifle", rarity: 2 },
    { key: "armor", def: "armor_3", rarity: 2 },
    { key: "bp", def: "backpack_2", rarity: 0 },
  ];
  const kitIds: string[] = [];
  for (const g of kit) {
    const r = await pool.query("insert into items (def_id, rarity, durability, state, owner_id, origin) values ($1, $2, 100, 'in_stash', $3, 'seed') returning id", [g.def, g.rarity, uid]);
    kitIds.push(r.rows[0].id);
  }
  await pool.query("insert into stash_stacks (user_id, def_id, qty) values ($1, 'ammo_light', 120) on conflict (user_id, def_id) do update set qty = 120", [uid]);
  const draft = [...kit.map((g, i) => ({ key: g.key, itemId: kitIds[i], def: g.def, qty: 1 })), { key: "p0", def: "ammo_light", qty: 60 }];
  await pool.query("insert into loadout_drafts (user_id, entries) values ($1, $2::jsonb) on conflict (user_id) do update set entries = excluded.entries", [uid, JSON.stringify(draft)]);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await ctx.addInitScript(() => {
    try {
      localStorage.setItem("spoils.coachDone", "1");
    } catch {
      /* no storage */
    }
  });
  const host = new URL(WEB).hostname;
  await ctx.addCookies(p.cookie.split("; ").filter(Boolean).map((kv) => {
    const i = kv.indexOf("=");
    return { name: kv.slice(0, i), value: kv.slice(i + 1), domain: host, path: "/" };
  }));
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e: Error) => {
    errors.push(String(e.message ?? e));
    log(`browser page error: ${String(e.stack ?? e.message ?? e).slice(0, 1500)}`);
  });
  page.on("console", (m: any) => {
    if (m.type() === "error" || m.type() === "warning") {
      log(`browser console ${m.type()}: ${m.text().slice(0, m.text().startsWith("DBG") ? 1200 : 300)}`);
      // An Error argument's stack (console.error("…", err)).
      for (const a of m.args().slice(1)) void a.evaluate((x: unknown) => (x instanceof Error ? x.stack : null)).then((st: string | null) => st && log(`  stack: ${st.slice(0, 1500)}`)).catch(() => null);
    }
  });
  const shot = async (name: string) => {
    if (shots) await page.screenshot({ path: path.join(shots, `${name}.jpg`), type: "jpeg", quality: 80 }).catch(() => null);
  };
  const text = (): Promise<string> => page.evaluate(() => document.body.innerText).catch(() => "");
  try {
    await page.goto(`${WEB}/play`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => [...document.querySelectorAll(".play-btn")].some((b) => b.getClientRects().length > 0 && !b.className.includes("opacity-70")), null, { timeout: 240_000 });
    await shot("1-lobby");
    await page.locator(".play-btn:visible").first().click();
    // The raider on a T1 map, its socket attached (the browser's join).
    const mine = () => dir.allRooms().find((e: any) => !e.wiped && e.room.match.currentOf(uid)?.pub.alive);
    const landed = await until(() => !!mine() && mine().room.match.currentOf(uid).connected, 180_000);
    check(landed, `browser: PLAY → JOINED a T1 room over the client's own socket (${mine()?.key ?? "none"})`);
    if (!landed) return;
    const a = mine();
    const entry = (await pool.query("select entry_id from raid_entries where user_id = $1 and status = 'active'", [uid])).rows[0]?.entry_id as string;
    await sleep(3_000);
    await shot("2-in-raid-a");
    // The route from this T1: a gate toward an open T2 room of this host, from there one toward an open T3, and back.
    const open = (key: string) => dir.allRooms().find((e: any) => e.key === key && e.registered && !e.wiped && wnow() < e.tc.wipeAt - 6 * 60_000);
    let route: string[] | null = null;
    for (const g2 of a.room.match.gates.views.filter((g: any) => g.tier === 2 && open(g.to))) {
      const g3 = open(g2.to).room.match.gates.views.find((g: any) => g.tier === 3 && open(g.to));
      if (g3) {
        route = [a.key, g2.to, g3.to, g2.to, a.key];
        break;
      }
    }
    check(!!route, `browser: a route T1 → T2 → T3 → T2 → T1 from ${a.key} over open rooms (${route?.join(" → ") ?? "none"})`);
    if (!route) return;
    traceGates(dir, uid);
    const cross = async (from: any, to: string, label: string): Promise<any> => {
      const m = from.room.match;
      const rt = m.currentOf(uid);
      const g = m.gates.views.find((x: any) => x.to === to);
      let sawCard = false;
      const dest = () => dir.allRooms().find((e: any) => e.key === to && !e.wiped && e.room.match.currentOf(uid)?.pub.alive);
      const there = () => !!dest() && dest().room.match.currentOf(uid).connected && dest().room.match.currentOf(uid).readySeen;
      // Two tries, as in phase-hop: a reserve `next dev` leaves unanswered past the host's 4 s makes the channel give up
      // (nothing may move, checked) and the player presses F again.
      for (let tries = 1; ; tries++) {
        await until(() => rt.self.gateReadyAt <= m.clock, 30_000);
        const cx = m.map.shape.cx;
        const cy = m.map.shape.cy;
        const d = Math.hypot(cx - g.x, cy - g.y);
        rt.pub.x = rt.prevX = g.x + ((cx - g.x) / d) * 120;
        rt.pub.y = rt.prevY = g.y + ((cy - g.y) / d) * 120;
        // The client sees itself in the gate's half-circle, then F (Interact): C2S.GATE with its own map hash.
        await warm();
        // As a player does: F once the HUD offers the gate (`F — cross to …`: the client's own gate view says usable —
        // its clock past the cooldown, the gates string fresh, the raider in the half-circle). 19.10, load average 13–16:
        // two of five runs pressed F 1.5 s after the room's cooldown ended and the client sent nothing (T2 → T3; the
        // server saw no C2S.GATE) — the client's view trailing the room's is the likely cause; the log below says more.
        const hintOf = async () => ((await text()).match(/cross to[^\n]*/i) ?? [""])[0];
        const t0 = Date.now();
        while (Date.now() - t0 < 15_000 && !(await hintOf())) await sleep(200);
        const hint = await hintOf();
        await shot(`3a-gate-${label}${tries > 1 ? "-retry" : ""}`);
        check(!!hint, `browser ${label}: the HUD offers the gate (F ${hint || "— nothing"})`);
        if (!hint) {
          const lines = (await text()).split("\n").map((l) => l.trim()).filter((l) => l && l.length < 60);
          log(`${label}: no gate hint after ${Date.now() - t0} ms; the page shows: ${lines.slice(0, 40).join(" | ")}`);
        }
        await page.keyboard.press("f");
        const started = await until(() => !!rt.gate || !!rt.transit || !!rt.hopped, 3_000);
        if (!started) {
          // What the client decides on (gates-system.ts gateViews / gatePress) as the server has it: the gates string
          // and its stamp, the raider's cooldown and flags, the half-circle.
          const gs = shared.parseGates(m.state.gates, m.clock);
          const e = gs.gates.find((x: any) => x.slot === g.slot);
          log(`${label}: F sent nothing the server took — HUD hint "${hint}", gates stamp ${gs.stampS}s at clock ${Math.round(m.clock / 1000)}s (stale ${gs.stale}), slot ${g.slot} st ${e?.st ?? "none"} destWipe ${e?.destWipeS ?? "?"}s, cooldown ${Math.max(0, rt.self.gateReadyAt - m.clock)} ms, flags ${rt.self.gateFlags}, server half-circle ${m.gates.gateAt(rt.pub.x, rt.pub.y)?.slot ?? "none"}, connected ${rt.connected}`);
        }
        check(started, `browser ${label}: F in the gate toward ${to} started the channel (C2S.GATE from the client${tries > 1 ? ", second try" : ""})`);
        let gaveUp = false;
        const deadline = Date.now() + 40_000;
        while (Date.now() < deadline && !there()) {
          if (!sawCard && (await text()).includes("Crossing")) {
            sawCard = true;
            await shot(`3-crossing-${label}`);
          }
          if (!rt.gate && !rt.transit && !rt.hopped) {
            gaveUp = true;
            break;
          }
          await sleep(100);
        }
        if (!gaveUp || tries >= 2) break;
        const hs = (await pool.query("select state, reason from raid_hops where user_id = $1 order by reserved_at", [uid])).rows;
        const it = (await pool.query("select state, match_id from items where id = any($1::uuid[])", [kitIds])).rows;
        check(
          it.length === 3 && it.every((x: any) => x.state === "in_raid" && x.match_id === from.matchId),
          `browser ${label}: the channel gave up (try ${tries}, last hop ${hs[hs.length - 1]?.state ?? "none"}/${hs[hs.length - 1]?.reason ?? ""}) — the gear stayed in ${from.key}`,
        );
        await shot(`x-gave-up-${label}`);
      }
      const b = dest();
      const inB = b?.room.match.currentOf(uid);
      if (!inB) {
        const hs = (await pool.query("select state, reason, from_tile, to_tile from raid_hops where user_id = $1 order by reserved_at", [uid])).rows;
        log(`${label} did not arrive: gate ${JSON.stringify(rt.gate ? { reserve: rt.gate.reserve, slot: rt.gate.slot } : null)}, transit ${!!rt.transit}, hopped ${!!rt.hopped}, hops ${JSON.stringify(hs)}`);
        await shot(`x-failed-${label}`);
      }
      check(rt.hopped === true, `browser ${label}: TRANSIT — the runtime left ${from.key} (its index parked)`);
      check(sawCard, `browser ${label}: the Crossing… card showed between the rooms`);
      check(!!inB && inB.connected, `browser ${label}: the client joined ${to} with the transit ticket (switchRoom)`);
      check(!!inB && inB.readySeen === true, `browser ${label}: READY after B's first frame (the arrival shield counts from it)`);
      await sleep(1_500);
      check(!(await text()).includes("Crossing"), `browser ${label}: the Crossing… card is gone in ${to}`);
      // B's world goes on in the client: its HUD clock moves (the room clock of B, not a frozen frame of A).
      const hud0 = await page.evaluate(() => document.body.innerText.match(/WIPE\s+(\d+:\d+)/i)?.[1] ?? "").catch(() => "");
      await sleep(2_500);
      const hud1 = await page.evaluate(() => document.body.innerText.match(/WIPE\s+(\d+:\d+)/i)?.[1] ?? "").catch(() => "");
      check(!!hud0 && hud0 !== hud1, `browser ${label}: the HUD's wipe timer runs in ${to} (${hud0} → ${hud1})`);
      await shot(`4-arrived-${label}`);
      return b;
    };
    let back = a;
    for (let i = 0; i + 1 < route.length; i++) {
      const next = await cross(back, route[i + 1]!, `hop${i + 1}-T${L.byKey.get(route[i]!)!.tier}-T${L.byKey.get(route[i + 1]!)!.tier}`);
      if (!next) return;
      back = next;
    }
    const kitRows = (await pool.query("select state, match_id from items where id = any($1::uuid[])", [kitIds])).rows;
    check(kitRows.length === 3 && kitRows.every((x: any) => x.state === "in_raid" && x.match_id === back.matchId), `browser: the T3 gear rode every hop and is in ${back.key}'s room`);
    // The extract on T1 (armed by hand: the session may be younger than EVAC.ARM_MS).
    const m = back.room.match;
    const rt = m.currentOf(uid);
    const ext = m.map.extracts.find((x: any) => x.kind !== "paid") ?? m.map.extracts[0];
    rt.self.extractArmAt = m.clock;
    rt.self.shieldUntil = 0;
    rt.pub.x = rt.prevX = ext.x;
    rt.pub.y = rt.prevY = ext.y;
    const out = await until(() => !!rt.outcome, 30_000);
    check(out && rt.outcome?.exit === "extract", `browser: extracted on ${back.key} (${rt.outcome?.exit ?? "still on the map"})`);
    await sleep(4_000);
    await shot("5-extracted");
    const hops = (await pool.query("select state, from_tile, to_tile from raid_hops where entry_id = $1 and to_match is not null order by reserved_at", [entry])).rows;
    check(hops.length === route.length - 1 && hops.every((h: any) => h.state === "arrived"), `browser: raid_hops ${hops.map((h: any) => `${h.from_tile}→${h.to_tile} ${h.state}`).join(", ")}`);
    const legs = (await pool.query("select count(*)::int as n from raid_legs where entry_id = $1", [entry])).rows[0].n;
    check(Number(legs) === route.length, `browser: ${route.length} legs (${legs})`);
    const kitBack = (await pool.query("select state, owner_id = $2 as mine, match_id from items where id = any($1::uuid[])", [kitIds, uid])).rows;
    check(kitBack.length === 3 && kitBack.every((x: any) => x.state === "in_stash" && x.mine && !x.match_id), `browser: the gear is back in the stash (${kitBack.map((x: any) => x.state).join(", ")})`);
    const moved = (await pool.query(`select count(*)::int as n from item_events where reason = 'hop' and ref_id in (select hop_id::text from raid_hops where entry_id = $1)`, [entry])).rows[0].n;
    check(Number(moved) === 3 * (route.length - 1), `browser: transit conserved: 3 uniques moved by each of ${route.length - 1} hops (${moved} journal rows)`);
    const ex = (await pool.query("select exit from raid_exits where entry_id = $1", [entry])).rows;
    check(ex.length === 1 && ex[0].exit === "extract", `browser: one exit of the session (${ex.map((x: any) => x.exit).join(", ")})`);
    check(errors.length === 0, `browser: no page errors (${errors.slice(0, 3).join(" | ")})`);
  } finally {
    await browser.close();
  }
}

/** The nightly crons on this database (plan WP-8 «Готово, когда»): integrity A-13 `transit_conservation` ok, invariants clean. */
async function nightlyChecks(): Promise<void> {
  const inv = await cron("invariants");
  const failed: Array<{ key: string; status: string }> = inv.json?.failed ?? [];
  log(`invariants: ok=${inv.json?.ok} failed=${JSON.stringify(failed)}`);
  check(inv.status === 200 && !failed.some((f) => f.key === "transit_conservation" || f.key === "loadout_match"), `nightly invariants: transit_conservation and loadout_match clean (${inv.status})`);
  const run = await cron("integrity");
  const det = (run.json?.detectors ?? []).find((d: any) => d.name === "transit_conservation");
  log(`integrity: ok=${run.json?.ok} transit_conservation=${JSON.stringify(det)}`);
  check(run.status === 200 && det?.status === "ok" && det?.drafts === 0, `nightly integrity: A-13 transit_conservation status ${det?.status ?? "missing"}, ${det?.drafts ?? "?"} flag(s) (not waiting / loader_missing)`);
}

/** The browser part alone (a fresh in-process host on the stand phase-hop left; its rooms reopen empty). */
async function phaseBrowser(): Promise<void> {
  const pg = createRequire(path.join(REPO, "apps/web/package.json"))("pg");
  const pool = new pg.Pool({ connectionString: process.env.LIVE_DB, max: 2 });
  await import("../../apps/game-server/src/index.js");
  const { activeAdmitter } = await import("../../apps/game-server/src/world/admission.js");
  const dir = activeAdmitter() as unknown as { kind: string; allRooms(): any[]; stop(): void; poll(): Promise<void> };
  const until = async (cond: () => boolean, ms: number) => {
    const t = Date.now() + ms;
    while (!cond() && Date.now() < t) await sleep(100);
    return cond();
  };
  check(await until(() => dir.allRooms().some((e: any) => e.registered && L.byKey.get(e.key)!.tier === 1) && dir.allRooms().some((e: any) => e.registered && L.byKey.get(e.key)!.tier === 2), 90_000), "phase-browser: T1 and T2 rooms open and registered");
  await dir.poll();
  await sleep(SERVER.HEARTBEAT_MS + 1_000);
  await browserHop(pool, dir, until);
  await nightlyChecks();
  await pool.end();
  dir.stop();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "pick-offset") console.log(String(pickOffset(Number(arg))));
else if (cmd === "phase-a") await phaseA();
else if (cmd === "after-crash") await afterCrash();
else if (cmd === "phase-b") await phaseB();
else if (cmd === "hop-offset") console.log(String(hopOffset()));
else if (cmd === "phase-hop") await phaseHop();
else if (cmd === "phase-browser") await phaseBrowser();
else {
  console.error("usage: hex-live.mts pick-offset <changeAtWorldMs> | phase-a | after-crash | phase-b | hop-offset | phase-hop | phase-browser");
  process.exitCode = 2;
}
if (cmd !== "phase-b" && cmd !== "phase-hop" && cmd !== "phase-browser") setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
