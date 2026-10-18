// Local stand of the hex world's hosts (HEX_WORLD_PLAN §1 WP-17 «Тесты», HW §5.4, §5.5): a real web
// (`next dev`, SPOILS_HEX=1) on its own database and two real game hosts of one world server (eu1-h1, eu1-h2:
// apps/game-server src/index.ts with WORLD_SERVER_ID / GAME_SERVER_ID / GAME_HOST_PATH, as compose runs them),
// the tiles laid out over both (WORLD_HOSTS_PER_SERVER=2). Then, with a player in a room of one host:
//
//   1. the web restarts while the rooms run (the hosts lose it for a while): no room is voided, the player
//      stays in the raid, the hosts' heartbeats come back;
//   2. the host without the player dies (kill -9) and boots again under the same id: only ITS rooms are
//      voided (void-orphans of its GAME_SERVER_ID) and only ITS tiles reopen, as reopen_empty; the other
//      host's rooms, tiles and the player there are untouched (HW §5.5);
//   3. the host with the player dies the same way: the same, and the player's entry is voided (gear back
//      in the stash), the lobby says the server restarted, a rejoin hears it.
//
// Everything is local: 127.0.0.1 ports, a database of this machine, secrets generated per run and never
// printed. The plan's stand on a copy of production is Vlad's step (never from here).
//
//   node deploy/scripts/stand/host-crash.mjs [--keep]       exit 0 = every check OK
//
// Env: STAND_DATABASE_URL (default postgresql://localhost:5432/extract_test_wp_17_infra_final_stand; the
// database is created if missing and its schema pushed with db:push --force — never point it at a shared
// one), STAND_WEB_PORT (3211), STAND_HOST_PORT (2711: hosts on 2711 and 2712). --keep leaves the processes
// running at the end (Ctrl-C stops them). Needs `pnpm install` and a shared build (pnpm shared:build).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadColyseus, loadShared, sleep } from "../../../scripts/load/lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const DB = process.env.STAND_DATABASE_URL ?? "postgresql://localhost:5432/extract_test_wp_17_infra_final_stand";
const WEB_PORT = Number(process.env.STAND_WEB_PORT ?? 3211);
const HOST_PORT = Number(process.env.STAND_HOST_PORT ?? 2711);
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const WORLD = "eu1";
const HOSTS = [
  { id: `${WORLD}-h1`, path: "/h1", port: HOST_PORT },
  { id: `${WORLD}-h2`, path: "/h2", port: HOST_PORT + 1 },
];
const KEEP = process.argv.includes("--keep");
const secret = () => randomBytes(24).toString("hex");
const SECRETS = { SESSION_SECRET: secret(), GAME_SERVER_HMAC_SECRET: secret(), CRON_SECRET: secret() };
const crashDir = mkdtempSync(path.join(os.tmpdir(), "spoils-stand-crash-"));

const shared = await loadShared();
const { PROTOCOL_V, S2C, SERVER, TILE, hexLayout, tileCycleNow, tilesAtLevel } = shared;
const L = hexLayout();

/**
 * A world clock offset (WORLD_DEV_CLOCK_OFFSET_MS, web and hosts alike, dev only) that puts "now" where every
 * T1 of L0 takes lobby entries for ≥ 6 more minutes and no L0 tile wipes within 5 minutes: the run then
 * never meets a closed lobby or a wipe, whatever the time of day.
 */
function pickOffset() {
  const cycleAt = (k, at) => tileCycleNow(L.byKey.get(k).phase, at);
  const l0 = tilesAtLevel(0, L);
  const t1 = l0.filter((k) => L.byKey.get(k).tier === 1);
  const real = Date.now();
  for (let x = real; x < real + 2 * TILE.CYCLE_MS; x += 5_000) {
    if (!t1.every((k) => cycleAt(k, x).lobbyCloseAt - x >= 6 * 60_000 && x - cycleAt(k, x).startsAt >= 60_000)) continue;
    if (!l0.every((k) => cycleAt(k, x).wipeAt - x >= 5 * 60_000)) continue;
    return x - real;
  }
  throw new Error("no world clock offset with every T1 lobby open");
}
const OFFSET = pickOffset();
const { Client } = await loadColyseus();

let failed = 0;
const t0 = Date.now();
const log = (m) => console.log(`[stand +${String(Math.round((Date.now() - t0) / 1000)).padStart(3)}s] ${m}`);
function check(ok, what) {
  console.log(`${ok ? "OK  " : "FAIL"} ${what}`);
  if (!ok) failed++;
  return ok;
}

// ---------------------------------------------------------------- database (psql, read-only checks)

function psql(sql) {
  const r = spawnSync("psql", [DB, "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-F", "|", "-c", sql], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr.trim()}`);
  return r.stdout.trim() ? r.stdout.trim().split("\n").map((l) => l.split("|")) : [];
}
const dbName = new URL(DB).pathname.replace(/^\//, "");

function prepareDb() {
  if (!/test/.test(dbName) || /^(extract|extract_test)$/.test(dbName)) throw new Error(`refusing ${dbName}: the stand pushes its schema with --force; use a database of its own with "test" in the name`);
  const list = spawnSync("psql", [DB.replace(/\/[^/]*$/, "/postgres"), "-XAtq", "-c", `select 1 from pg_database where datname = '${dbName.replace(/'/g, "")}'`], { encoding: "utf8" });
  if (list.stdout.trim() !== "1") {
    const c = spawnSync("createdb", ["-h", new URL(DB).hostname || "localhost", "-p", new URL(DB).port || "5432", dbName], { encoding: "utf8" });
    if (c.status !== 0) throw new Error(`createdb ${dbName}: ${c.stderr}`);
  }
  // A fresh world each run: the rows of the previous one would mix into the checks.
  psql("drop schema public cascade; create schema public;");
  const push = spawnSync("pnpm", ["--filter", "web", "db:push", "--force"], { cwd: root, encoding: "utf8", env: { ...process.env, DATABASE_URL: DB } });
  if (push.status !== 0) throw new Error(`db:push: ${push.stdout.slice(-400)}${push.stderr.slice(-400)}`);
}

/** Tile rooms per host: { matchId, host, tile, cycle, reopen, empty, status }. */
function tileRooms() {
  return psql(`select match_id, coalesce(server_id, '-'), tile_key, tile_cycle, reopen, reopen_empty, status from raids where kind = 'tile' and world_id = '${WORLD}' order by tile_key, tile_cycle, reopen`).map(
    ([matchId, host, tile, cycle, reopen, empty, status]) => ({ matchId, host, tile, cycle: Number(cycle), reopen: Number(reopen), empty: empty === "t", status }),
  );
}
const tileHosts = () => new Map(psql(`select tile_key, host_id from world_tiles where world_id = '${WORLD}'`).map(([k, h]) => [k, h]));
const entryStatus = (entryId) => psql(`select status from raid_entries where entry_id = '${entryId}'`)[0]?.[0] ?? null;
const freshBeats = (host) => Number(psql(`select count(*) from room_heartbeats where server_id = '${host}' and at > now() - interval '15 seconds'`)[0][0]);

// ---------------------------------------------------------------- processes

const procs = new Map();
function start(name, cmd, args, cwd, env) {
  const child = spawn(cmd, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, USER: process.env.USER, LOGNAME: process.env.LOGNAME, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const tail = [];
  const keep = (d) => {
    for (const line of String(d).split("\n")) if (line.trim()) tail.push(line.slice(0, 300));
    while (tail.length > 40) tail.shift();
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  procs.set(name, { child, tail });
  return child;
}
/** The whole process group (tsx / next spawn children): kill -9 is a crash, nothing runs a shutdown hook. */
function kill(name, signal = "SIGKILL") {
  const p = procs.get(name);
  if (!p) return;
  try {
    process.kill(-p.child.pid, signal);
  } catch {
    /* already gone */
  }
  procs.delete(name);
}
function stopAll() {
  for (const name of [...procs.keys()]) kill(name, "SIGTERM");
}
process.on("exit", stopAll);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

function startWeb() {
  return start("web", path.join(root, "apps/web/node_modules/.bin/next"), ["dev", "--port", String(WEB_PORT), "--hostname", "127.0.0.1"], path.join(root, "apps/web"), {
    NODE_ENV: "development",
    NEXT_TELEMETRY_DISABLED: "1",
    DATABASE_URL: DB,
    ...SECRETS,
    SPOILS_HEX: "1",
    WORLD_HOSTS_PER_SERVER: String(HOSTS.length),
    WORLD_DEV_CLOCK_OFFSET_MS: String(OFFSET),
    GUEST_PLAY_ENABLED: "true",
    NEXT_PUBLIC_GUEST_PLAY: "1",
  });
}
function startHost(h) {
  return start(h.id, process.execPath, ["--import", "tsx", "src/index.ts"], path.join(root, "apps/game-server"), {
    NODE_ENV: "development",
    WORLD_SERVER_ID: WORLD,
    GAME_SERVER_ID: h.id,
    GAME_HOST_PATH: h.path,
    GAME_SERVER_PORT: String(h.port),
    WEB_API_BASE_URL: WEB,
    GAME_SERVER_HMAC_SECRET: SECRETS.GAME_SERVER_HMAC_SECRET,
    REPLAY_RECORD: "0",
    CRASH_DIR: crashDir,
    WORLD_DEV_CLOCK_OFFSET_MS: String(OFFSET),
  });
}
async function until(what, cond, ms, every = 1000) {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try {
      v = await cond();
    } catch {
      v = false;
    }
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(every);
  }
}
const ok200 = async (url) => (await fetch(url, { signal: AbortSignal.timeout(60_000) })).status === 200;

// ---------------------------------------------------------------- players (as the client does, WP-9)

async function api(s, method, p, body) {
  const headers = { origin: WEB, "sec-fetch-site": "same-origin" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (s?.cookie) headers.cookie = s.cookie;
  const r = await fetch(`${WEB}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
  const set = r.headers.getSetCookie?.() ?? [];
  if (s && set.length) s.cookie = set.map((c) => c.split(";")[0]).join("; ");
  const text = await r.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: r.status, json };
}
async function guest() {
  const s = { cookie: "" };
  const r = await api(s, "POST", "/api/auth/guest", {});
  if (r.status !== 200) throw new Error(`guest: ${r.status} ${JSON.stringify(r.json)}`);
  s.userId = r.json.user?.id;
  return s;
}
/** PLAY on `tile` and JOINED over WebSocket on the host's own port (no nginx here: the path is nginx's). */
async function enter(tile) {
  const s = await guest();
  const j = await api(s, "POST", "/api/world/join", { server: WORLD, tile, protocolV: PROTOCOL_V });
  if (j.status !== 200) return { error: `${j.status} ${j.json?.error ?? ""} ${j.json?.message ?? ""}` };
  const host = HOSTS.find((h) => h.path === j.json.hex?.hostPath);
  if (!host) return { error: `hostPath ${j.json.hex?.hostPath}` };
  const room = await Promise.race([
    new Client(`ws://127.0.0.1:${host.port}`).joinById(j.json.roomId, { ticket: j.json.ticket, mapHash: j.json.hex.mapHash }),
    sleep(20_000).then(() => {
      throw new Error("joinById timed out");
    }),
  ]);
  for (const t of [S2C.EV, S2C.PARTY, S2C.PONG, S2C.OUTCOME, S2C.SETTLED, "spectate", "inv_err"]) room.onMessage(t, () => {});
  room.onError(() => {}); // the host's kill -9 drops the socket on purpose
  const hello = await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("no JOINED")), 15_000);
    room.onMessage(S2C.JOINED, (m) => {
      clearTimeout(to);
      resolve(m);
    });
  });
  // The tile and host of the answer (a closed lobby sends the player to another T1).
  return { s, tile: j.json.hex.tileKey, asked: tile, host: host.id, matchId: j.json.matchId, entryId: j.json.ticket.entryId, room, hello };
}

/** room.leave() of a socket whose host may be gone: never waits more than a few seconds. */
const leave = (room) => Promise.race([room.leave().catch(() => {}), sleep(3000)]);

let crashes = 0;
/**
 * kill -9 of `victim`, then its boot under the same GAME_SERVER_ID (HW §5.5): its running rooms are voided
 * (void-orphans of its id), each of its tiles reopens on the current cycle as reopen_empty on it; the other
 * host's rooms, tiles and players are untouched; the world map says Restarted · looted on its tiles only.
 */
async function crash(victim, survivor, layout, victimPlayer, survivorPlayer) {
  crashes++;
  const before = tileRooms().filter((r) => r.status === "running");
  const victimRooms = before.filter((r) => r.host === victim.id);
  const survivorRooms = before.filter((r) => r.host === survivor.id);
  const reopensBefore = new Set(tileRooms().filter((r) => r.reopen > 0).map((r) => r.matchId));
  log(`${crashes + 1}. ${victim.id} crashes (kill -9) and boots again under the same GAME_SERVER_ID — ${victimRooms.length} room(s)${victimPlayer ? ", the player's among them" : ", no player"}`);
  const crashAt = Date.now();
  kill(victim.id);
  await sleep(3000);
  startHost(victim);
  await until(`${victim.id} /healthz after the crash`, () => ok200(`http://127.0.0.1:${victim.port}/healthz`), 240_000, 2000);
  const reopened = await until(
    `${victim.id}'s tiles to reopen`,
    () => {
      const now = tileRooms();
      const re = victimRooms.map((b) => now.find((r) => r.tile === b.tile && r.cycle === b.cycle && r.reopen > b.reopen && r.status === "running"));
      return re.every(Boolean) ? { now, re } : null;
    },
    180_000,
    2000,
  ).catch(() => null);
  const took = Math.round((Date.now() - crashAt) / 1000);
  const now = reopened?.now ?? tileRooms();
  const fresh = now.filter((r) => r.reopen > 0 && !reopensBefore.has(r.matchId));
  const tag = `crash of ${victim.id}`;
  check(victimRooms.every((b) => now.find((r) => r.matchId === b.matchId)?.status === "voided"), `${tag}: every room it ran is voided (void-orphans of its id)`);
  check(Boolean(reopened) && reopened.re.every((r) => r.empty && r.host === victim.id), `${tag}: each of its tiles reopened on the current cycle as reopen_empty, on ${victim.id} (${victimRooms.map((b) => b.tile).join(" ")}; ${reopened ? `${took} s` : "never"})`);
  check(survivorRooms.every((b) => now.find((r) => r.matchId === b.matchId)?.status === "running"), `${tag}: every room of ${survivor.id} still running (${survivorRooms.length})`);
  check(fresh.every((r) => r.host === victim.id && layout.get(r.tile) === victim.id), `${tag}: only ${victim.id}'s tiles reopened (${fresh.length} new reopen row(s))`);
  if (victimPlayer) {
    check(entryStatus(victimPlayer.entryId) === "voided", `${tag}: the player's entry is voided (gear back in the stash)`);
    const mw = await api(victimPlayer.s, "GET", "/api/me/world");
    check(mw.json?.restarted?.tileKey === victimPlayer.tile, `${tag}: the player's lobby says the server restarted (restarted.tileKey ${mw.json?.restarted?.tileKey ?? "none"})`);
    const rj = await api(victimPlayer.s, "POST", "/api/world/join", { protocolV: PROTOCOL_V, rejoinOnly: true });
    check(rj.status === 409 && rj.json?.message === shared.SERVER_RESTARTED_LABEL, `${tag}: a rejoin hears "${rj.json?.message}"`);
  }
  if (survivorPlayer) check(entryStatus(survivorPlayer.entryId) === "active", `${tag}: the player on ${survivor.id} is still in the raid`);
  await sleep(SERVER.HEARTBEAT_MS + 2000);
  const hex = await api(null, "GET", `/api/world/hex?server=${WORLD}`);
  const plates = new Map((hex.json?.tiles ?? []).map((t) => [t.k, t.reopenEmpty === true]));
  check(victimRooms.every((b) => plates.get(b.tile) === true), `${tag}: the world map shows Restarted · looted on its tiles`);
  if (crashes === 1) check(survivorRooms.every((b) => plates.get(b.tile) !== true), `${tag}: and not on ${survivor.id}'s`);
}

// ---------------------------------------------------------------- the run

async function main() {
  log(`database ${dbName} (fresh schema), web :${WEB_PORT}, hosts ${HOSTS.map((h) => `${h.id} :${h.port} ${h.path}`).join(", ")}, world clock +${Math.round(OFFSET / 1000)} s`);
  prepareDb();
  startWeb();
  await until("the web (next dev)", () => ok200(`${WEB}/api/client-config`), 240_000, 2000);
  log("web up");
  for (const h of HOSTS) startHost(h);
  for (const h of HOSTS) await until(`${h.id} /healthz`, () => ok200(`http://127.0.0.1:${h.port}/healthz`), 240_000, 2000);
  log("hosts up (warm before listen)");

  // The layout: every L0 tile on one of the two hosts, each with its running room.
  const layout = await until("world_tiles of eu1", () => (tileHosts().size === L.tiles.length ? tileHosts() : null), 120_000);
  const byHost = (id) => [...layout].filter(([, h]) => h === id).map(([k]) => k);
  check(HOSTS.every((h) => byHost(h.id).length > 0) && [...layout.values()].every((h) => HOSTS.some((x) => x.id === h)), `the ${layout.size} tiles laid out over ${HOSTS.map((h) => `${h.id} (${byHost(h.id).length})`).join(" and ")} (WORLD_HOSTS_PER_SERVER=${HOSTS.length})`);
  const running = (host) => tileRooms().filter((r) => r.status === "running" && r.host === host && r.reopen === 0);
  await until("a running room on both hosts", () => HOSTS.every((h) => running(h.id).length > 0), 180_000, 2000);
  await sleep(SERVER.HEARTBEAT_MS + 2000);
  const before = tileRooms().filter((r) => r.status === "running");
  for (const h of HOSTS) log(`${h.id}: rooms ${before.filter((r) => r.host === h.id).map((r) => `${r.tile}#${r.cycle}`).join(" ")}`);
  check(before.every((r) => layout.get(r.tile) === r.host), "every room runs on its tile's host (world_tiles.host_id = raids.server_id)");
  check(HOSTS.every((h) => freshBeats(h.id) > 0), "the web hears both hosts (fresh room_heartbeats per GAME_SERVER_ID)");

  // One player (a guest's first raid: the web puts it on the busiest T1 with time left, HW §8.5, whatever tile
  // it asks for). Its host crashes second: the first crash hits the other host, the one without a player.
  const t1 = (id) => byHost(id).filter((k) => L.byKey.get(k).tier === 1);
  const p = await enter(t1(HOSTS[0].id)[0] ?? t1(HOSTS[1].id)[0]);
  if (p.error) throw new Error(`PLAY: ${p.error}`);
  const withPlayer = HOSTS.find((h) => h.id === p.host);
  const empty = HOSTS.find((h) => h !== withPlayer);
  log(`player JOINED ${p.tile} on ${p.host} over WebSocket (match ${p.matchId.slice(0, 8)}, entry ${entryStatus(p.entryId)})`);
  check(entryStatus(p.entryId) === "active", "the player's entry is active");

  // 1. The web restarts while the rooms run.
  log("1. web restart while the rooms run (kill -9, start again)");
  kill("web");
  await sleep(SERVER.HEARTBEAT_MS * 2);
  startWeb();
  await until("the web after its restart", () => ok200(`${WEB}/api/client-config`), 240_000, 2000);
  await until("heartbeats of both hosts after the web's restart", () => HOSTS.every((h) => freshBeats(h.id) > 0), 120_000, 2000);
  const afterWeb = tileRooms();
  check(before.every((b) => afterWeb.find((r) => r.matchId === b.matchId)?.status === "running"), "web restart: every room still running (a host that lost the web for a while voids nothing)");
  check(entryStatus(p.entryId) === "active", "web restart: the player is still in the raid");
  check(HOSTS.every((h) => freshBeats(h.id) > 0), "web restart: both hosts heartbeat again");

  // 2. A host without players crashes; 3. the host with the player crashes.
  await crash(empty, withPlayer, layout, null, p);
  await crash(withPlayer, empty, layout, p, null);

  await leave(p.room);
  if (KEEP) {
    log("--keep: processes left running (Ctrl-C stops them)");
    await new Promise(() => {});
  }
}

try {
  await main();
} catch (e) {
  failed++;
  console.log(`FAIL ${e.message}`);
  for (const [name, p] of procs) console.log(`--- ${name} (last lines)\n${p.tail.slice(-15).join("\n")}`);
} finally {
  stopAll();
  rmSync(crashDir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks OK");
process.exit(failed ? 1 : 0);
