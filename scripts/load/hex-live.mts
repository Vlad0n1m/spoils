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
 *
 * Env: LIVE_WEB (http://127.0.0.1:3101), LIVE_HOST_PORT (2701), LIVE_STATE (a JSON file), LIVE_DB (the
 * web's DATABASE_URL, phase-b sets the test player's credits), CRON_SECRET, GAME_SERVER_HMAC_SECRET and
 * WORLD_DEV_CLOCK_OFFSET_MS as the web has them.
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

const [cmd, arg] = process.argv.slice(2);
if (cmd === "pick-offset") console.log(String(pickOffset(Number(arg))));
else if (cmd === "phase-a") await phaseA();
else if (cmd === "after-crash") await afterCrash();
else if (cmd === "phase-b") await phaseB();
else {
  console.error("usage: hex-live.mts pick-offset <changeAtWorldMs> | phase-a | after-crash | phase-b");
  process.exitCode = 2;
}
if (cmd !== "phase-b") setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
