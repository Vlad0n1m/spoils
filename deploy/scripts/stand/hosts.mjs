// Local stand of the hex world's hosts in the compose layout (HEX_WORLD_PLAN §1 WP-17 «Тесты», HW §5.4, §5.5,
// §15; docs/OPERATIONS.md «Стенд хостов»). Real processes, production builds, one machine:
//   - two web containers as compose runs them: deploy/web-preflight.mjs, then the standalone server.js
//     (NODE_ENV=production): `web` on 127.0.0.1:<P>, `web2` on [::1]:<P>. The hosts reach "the web" at
//     http://localhost:<P>, a name with both addresses, like the compose alias `web` that resolves to both
//     containers (docker-compose.yml): one web down, the other answers;
//   - the real nginx (deploy/nginx/spoils.conf in nginx:1.28-alpine, TLS with a throw-away certificate) in front:
//     players reach the site through upstream spoils_web (both webs) and the hosts through /h1 … /h4b;
//   - eight game hosts of world server eu1 (apps/game-server dist, NODE_ENV=production): blue eu1-h1…h4 hold
//     the 27 tiles (WORLD_HOSTS_PER_SERVER = 4, the compose default), green eu1-h1b…h4b start empty.
//
// A. In a quiet window (no wipe of an open tile), with a player in a T1 room:
//   1. web, then web2 (the order of `bluegreen.sh web`), then web again, each killed (-9) and started again while
//      the rooms run: the hosts' heartbeats never go stale (they keep reaching the other web), nginx keeps
//      serving the player (GET and a POST rejoin), no room is voided, the player's socket stays;
//   2. a blue host without the player crashes (kill -9) and boots under the same id: only its rooms are voided,
//      only its tiles reopen empty, the other hosts and the player are untouched; then the player's host: the
//      same, the entry is voided (gear back), the lobby and a rejoin say the server restarted.
// B. Blue/green with the real deploy/scripts/bluegreen.sh (its docker calls answered by docker-shim.mjs, its
//    database real): `move blue green` schedules every tile to its green twin (world_tiles.next_host_id); at
//    the next T1 prewarm the twin opens the tile's next cycle and becomes its host, a player joins it through
//    nginx /hNb, the blue room of the old cycle plays out to its hard stop and settles (never voided), and
//    `down blue` refuses while blue still runs rooms.
//
// The world clock is real (production ignores WORLD_DEV_CLOCK_OFFSET_MS): after the boot the stand waits for a
// moment that fits A and is followed soon by a T1 prewarm for B (it prints when; at most about 45 minutes).
// Everything is local: the webs and nginx on 127.0.0.1 / [::1]; the hosts listen on their port like
// `pnpm dev` does (every interface); a database of this machine; secrets generated per run and never printed.
// The plan's stand on a copy of production is Vlad's step (never from here). macOS with OrbStack or Docker
// Desktop (host.docker.internal → the host's loopback).
//
//   node deploy/scripts/stand/hosts.mjs [--only crash|webs|bluegreen] [--no-build] [--keep]     exit 0 = every check OK
//   (--only webs: the web restarts alone, any time of the hour)
//
// Env: STAND_DATABASE_URL (default postgresql://localhost:5432/extract_test_wp_17_infra_final_stand; created if
// missing, its schema dropped and pushed with db:push --force each run — never point it at a shared database),
// STAND_WEB_PORT (3211; 3212 forwards 127.0.0.1 to web2 on [::1] for nginx: the docker VM reaches only the
// host's IPv4 loopback), STAND_HOST_PORT (2771: blue 2771–2774, green 2781–2784). --no-build reuses
// apps/web/.next/standalone and apps/game-server/dist; --keep leaves everything running at the end (Ctrl-C).
// Needs pnpm install, docker, openssl, psql.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import dns from "node:dns";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadColyseus, loadShared, sleep } from "../../../scripts/load/lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const ONLY = argv.includes("--only") ? argv[argv.indexOf("--only") + 1] : null;
if (ONLY && !["crash", "webs", "bluegreen"].includes(ONLY)) throw new Error("--only crash | webs | bluegreen");

// ---------------------------------------------------------------- the certificate (parent) → the run (child)
// The player's side trusts the throw-away certificate through NODE_EXTRA_CA_CERTS, which Node reads at start:
// the parent makes it and runs the stand as its child.
if (!process.env.STAND_CERTS) {
  const certs = mkdtempSync(path.join(os.tmpdir(), "spoils-stand-certs-"));
  const c = spawnSync(
    "openssl",
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=spoils.test",
      "-addext", "subjectAltName=DNS:spoils.test,DNS:game.spoils.test",
      "-keyout", path.join(certs, "privkey.pem"), "-out", path.join(certs, "fullchain.pem")],
    { encoding: "utf8" },
  );
  if (c.status !== 0) throw new Error(`openssl: ${c.stderr}`);
  process.on("SIGINT", () => {}); // the child cleans up; this one waits for it
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...argv], {
    stdio: "inherit",
    env: { ...process.env, STAND_CERTS: certs, NODE_EXTRA_CA_CERTS: path.join(certs, "fullchain.pem") },
  });
  rmSync(certs, { recursive: true, force: true });
  process.exit(r.status ?? 1);
}
const CERTS = process.env.STAND_CERTS;

// *.spoils.test is the nginx container's published port on 127.0.0.1 (the player's fetch and WebSocket).
const realLookup = dns.lookup;
dns.lookup = function lookup(host, opts, cb) {
  if (typeof opts === "function") {
    cb = opts;
    opts = {};
  }
  if (/(^|\.)spoils\.test$/.test(host)) {
    if (opts && opts.all) return process.nextTick(cb, null, [{ address: "127.0.0.1", family: 4 }]);
    return process.nextTick(cb, null, "127.0.0.1", 4);
  }
  return realLookup.call(dns, host, opts, cb);
};

// ---------------------------------------------------------------- configuration

const DB = process.env.STAND_DATABASE_URL ?? "postgresql://localhost:5432/extract_test_wp_17_infra_final_stand";
const WEB_PORT = Number(process.env.STAND_WEB_PORT ?? 3211);
const WEB2_FORWARD = WEB_PORT + 1;
const HOST_PORT = Number(process.env.STAND_HOST_PORT ?? 2771);
const WORLD = "eu1";
const HOSTS = [1, 2, 3, 4].flatMap((n) => [
  { n, colour: "blue", svc: `game-h${n}`, id: `${WORLD}-h${n}`, path: `/h${n}`, port: HOST_PORT + n - 1, nginx: `127.0.0.1:${2570 + n}` },
  { n, colour: "green", svc: `game-h${n}b`, id: `${WORLD}-h${n}b`, path: `/h${n}b`, port: HOST_PORT + 10 + n - 1, nginx: `127.0.0.1:${2580 + n}` },
]);
const BLUE = HOSTS.filter((h) => h.colour === "blue");
const GREEN = HOSTS.filter((h) => h.colour === "green");
const twinOf = (id) => `${id}b`;
const WEBS = [
  { name: "web", host: "127.0.0.1", url: `http://127.0.0.1:${WEB_PORT}` },
  { name: "web2", host: "::1", url: `http://[::1]:${WEB_PORT}` },
];
const NGINX = `spoils-stand-nginx-${process.pid}`;
const KEEP = flag("--keep");
const secret = () => randomBytes(24).toString("hex");
const SECRETS = { SESSION_SECRET: secret(), GAME_SERVER_HMAC_SECRET: secret(), CRON_SECRET: secret() };
const crashDir = mkdtempSync(path.join(os.tmpdir(), "spoils-stand-crash-"));
const work = mkdtempSync(path.join(os.tmpdir(), "spoils-stand-"));

const shared = await loadShared();
const { PROTOCOL_V, S2C, SERVER, TILE, hexLayout, tileCycleNow, tileCycleOf, tilesAtLevel } = shared;
const L = hexLayout();
const L0 = tilesAtLevel(0, L);
const T1 = L0.filter((k) => L.byKey.get(k).tier === 1);
const { Client } = await loadColyseus();

let failed = 0;
const t0 = Date.now();
const clock = (t) => new Date(t).toISOString().slice(11, 19);
const log = (m) => console.log(`[stand +${String(Math.round((Date.now() - t0) / 1000)).padStart(4)}s ${clock(Date.now())}] ${m}`);
function check(ok, what) {
  console.log(`${ok ? "OK  " : "FAIL"} ${what}`);
  if (!ok) failed++;
  return ok;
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
const ok200 = async (url) => (await fetch(url, { signal: AbortSignal.timeout(10_000) })).status === 200;

// ---------------------------------------------------------------- database (psql)

function psql(q) {
  const r = spawnSync("psql", [DB, "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-F", "|", "-c", q], { encoding: "utf8" });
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
  // The operator's switch of the cut-over (OPERATIONS «Мир из гексов»): production ignores SPOILS_HEX.
  psql(`insert into economy_params (key, value) values ('world_hex', '1'::jsonb)`);
}

/** Tile rooms: { matchId, host, tile, cycle, reopen, empty, status, hostPath }. */
function tileRooms() {
  return psql(`select match_id, coalesce(server_id, '-'), tile_key, tile_cycle, reopen, reopen_empty, status, coalesce(host_path, '-') from raids where kind = 'tile' and world_id = '${WORLD}' order by tile_key, tile_cycle, reopen`).map(
    ([matchId, host, tile, cycle, reopen, empty, status, hostPath]) => ({ matchId, host, tile, cycle: Number(cycle), reopen: Number(reopen), empty: empty === "t", status, hostPath }),
  );
}
const tileRows = () => new Map(psql(`select tile_key, host_id, coalesce(next_host_id, '') from world_tiles where world_id = '${WORLD}'`).map(([k, h, n]) => [k, { host: h, next: n || null }]));
const entryStatus = (entryId) => psql(`select status from raid_entries where entry_id = '${entryId}'`)[0]?.[0] ?? null;
const freshBeats = (host) => Number(psql(`select count(*) from room_heartbeats where server_id = '${host}' and at > now() - interval '15 seconds'`)[0][0]);
/** Seconds since each host's newest room heartbeat. */
const beatAges = () => new Map(psql(`select server_id, extract(epoch from now() - max(at)) from room_heartbeats group by server_id`).map(([h, s]) => [h, Number(s)]));

// ---------------------------------------------------------------- processes

const procs = new Map();
function start(name, cmd, args, cwd, env) {
  const child = spawn(cmd, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, USER: process.env.USER, LOGNAME: process.env.LOGNAME, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const tail = [];
  // The host's failed web calls ([web-api] … failed), with the time: what a web restart cost it.
  const webErrors = [];
  const keep = (d) => {
    for (const line of String(d).split("\n")) {
      if (!line.trim()) continue;
      tail.push(line.slice(0, 300));
      if (/\[web-api\].*failed/.test(line)) webErrors.push({ at: Date.now(), line: line.slice(0, 200) });
    }
    while (tail.length > 60) tail.shift();
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  procs.set(name, { child, tail, webErrors });
  return child;
}
/** The whole process group: kill -9 is a crash, nothing runs a shutdown hook. */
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
  closeForward();
  spawnSync("docker", ["rm", "-f", NGINX], { encoding: "utf8" });
}
process.on("exit", stopAll);
process.on("SIGINT", () => process.exit(130));
process.on("SIGTERM", () => process.exit(143));

/** A web container: the image's command (preflight, then the standalone server.js) on its own address. */
function startWeb(w) {
  return start(w.name, "sh", ["-c", "node deploy/web-preflight.mjs && exec node apps/web/.next/standalone/apps/web/server.js"], root, {
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    PORT: String(WEB_PORT),
    HOSTNAME: w.host,
    DATABASE_URL: DB,
    DATABASE_DIRECT_URL: DB,
    ...SECRETS,
    SPOILS_WORLD_ID: WORLD,
    GUEST_PLAY_ENABLED: "true",
  });
}
const webUp = (w) => ok200(`${w.url}/api/client-config`);

/** A game host as compose runs it (x-game-host), on its own port instead of the container's 2567. */
function startHost(h) {
  return start(h.id, process.execPath, ["dist/index.js"], path.join(root, "apps/game-server"), {
    NODE_ENV: "production",
    WORLD_SERVER_ID: WORLD,
    GAME_SERVER_ID: h.id,
    GAME_HOST_PATH: h.path,
    GAME_SERVER_PORT: String(h.port),
    WEB_API_BASE_URL: `http://localhost:${WEB_PORT}`,
    GAME_SERVER_HMAC_SECRET: SECRETS.GAME_SERVER_HMAC_SECRET,
    REPLAY_RECORD: "0",
    CRASH_DIR: crashDir,
  });
}
const hostUp = (h) => ok200(`http://127.0.0.1:${h.port}/healthz`);

// web2 for nginx: a plain TCP forward 127.0.0.1:WEB2_FORWARD → [::1]:WEB_PORT, closed while web2 is down (a
// stopped container's published port refuses, so nginx moves on to the other web at once).
let forward = null;
const forwardSockets = new Set();
function openForward() {
  forward = net.createServer((c) => {
    const u = net.connect(WEB_PORT, "::1");
    for (const s of [c, u]) forwardSockets.add(s);
    const end = () => {
      c.destroy();
      u.destroy();
      forwardSockets.delete(c);
      forwardSockets.delete(u);
    };
    c.on("error", end).on("close", end);
    u.on("error", end).on("close", end);
    c.pipe(u);
    u.pipe(c);
  });
  return new Promise((resolve, reject) => forward.once("error", reject).listen(WEB2_FORWARD, "127.0.0.1", resolve));
}
function closeForward() {
  forward?.close();
  forward = null;
  for (const s of forwardSockets) s.destroy();
  forwardSockets.clear();
}

function portFree(port, host) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

// ---------------------------------------------------------------- nginx (the committed spoils.conf)

let nginxPort = 0;
function replaceOnce(text, from, to) {
  const n = text.split(from).length - 1;
  if (n !== 1) throw new Error(`spoils.conf: expected "${from}" exactly once, found ${n}`);
  return text.replace(from, to);
}
async function startNginx() {
  const UP = "host.docker.internal";
  let conf = readFileSync(path.join(root, "deploy/nginx/spoils.conf"), "utf8").replaceAll("SPOILS_DOMAIN", "spoils.test");
  conf = replaceOnce(conf, "server 127.0.0.1:3000 ", `server ${UP}:${WEB_PORT} `);
  conf = replaceOnce(conf, "server 127.0.0.1:3001 ", `server ${UP}:${WEB2_FORWARD} `);
  for (const h of HOSTS) conf = replaceOnce(conf, `server ${h.nginx};`, `server ${UP}:${h.port};`);
  writeFileSync(path.join(work, "spoils.conf"), conf);
  const mounts = ["--add-host", `${UP}:host-gateway`, "-v", `${path.join(work, "spoils.conf")}:/etc/nginx/conf.d/default.conf:ro`, "-v", `${CERTS}:/etc/letsencrypt/live/spoils.test:ro`];
  const image = process.env.NGINX_E2E_IMAGE || "nginx:1.28-alpine";
  const t = spawnSync("docker", ["run", "--rm", ...mounts, image, "nginx", "-t"], { encoding: "utf8", timeout: 180_000 });
  if (t.status !== 0) throw new Error(`nginx -t: ${t.stderr}`);
  const r = spawnSync("docker", ["run", "-d", "--rm", "--name", NGINX, ...mounts, "-p", "127.0.0.1::443", image], { encoding: "utf8", timeout: 180_000 });
  if (r.status !== 0) throw new Error(`nginx: ${r.stderr}`);
  nginxPort = Number(spawnSync("docker", ["port", NGINX, "443/tcp"], { encoding: "utf8" }).stdout.trim().split("\n")[0].split(":").pop());
  if (!(nginxPort > 0)) throw new Error("nginx: no published port");
  await until("nginx", () => ok200(`https://spoils.test:${nginxPort}/api/client-config`), 60_000, 500);
}
const SITE = () => `https://spoils.test:${nginxPort}`;
const GAME = () => `wss://game.spoils.test:${nginxPort}`;

// ---------------------------------------------------------------- bluegreen.sh with the stand's docker

const realDocker = spawnSync("sh", ["-c", "command -v docker"], { encoding: "utf8" }).stdout.trim();
function bluegreen(...args) {
  const bin = path.join(work, "bin");
  if (!existsSync(bin)) {
    mkdirSync(bin);
    writeFileSync(path.join(bin, "docker"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, "docker-shim.mjs")}" "$@"\n`, { mode: 0o755 });
    const composeDir = path.join(work, "compose");
    mkdirSync(composeDir);
    writeFileSync(path.join(composeDir, ".env"), readFileSync(path.join(root, ".env.example"), "utf8"));
  }
  const running = Object.fromEntries(HOSTS.filter((h) => procs.has(h.id)).map((h) => [h.svc, h.port]));
  const r = spawnSync("bash", [path.join(root, "deploy/scripts/bluegreen.sh"), ...args], {
    encoding: "utf8",
    timeout: 120_000,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      DATABASE_URL: DB,
      WORLD_SERVER_ID: WORLD,
      STAND_REAL_DOCKER: realDocker,
      STAND_COMPOSE_DIR: path.join(work, "compose"),
      STAND_SHIM_HOSTS: JSON.stringify(running),
    },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() };
}

// ---------------------------------------------------------------- players (as the client does, WP-9), through nginx

async function api(s, method, p, body) {
  const headers = { "sec-fetch-site": "same-origin" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (s?.cookie) headers.cookie = s.cookie;
  const r = await fetch(`${SITE()}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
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
  // Past the first raid (an extraction of the chain on record), so PLAY goes to the tile asked for, not to the
  // busiest T1 (HW §8.5).
  psql(`insert into raid_exits (match_id, user_id, exit, report, guest) values (gen_random_uuid(), '${s.userId}', 'extract', '{"firstRaid": 1}'::jsonb, true)`);
  return s;
}
/** PLAY on `tile`, then JOINED over the WebSocket of the answer's host path, through nginx. */
async function enter(tile) {
  const s = await guest();
  const j = await api(s, "POST", "/api/world/join", { server: WORLD, tile, protocolV: PROTOCOL_V });
  if (j.status !== 200) return { error: `${j.status} ${j.json?.error ?? ""} ${j.json?.message ?? ""}` };
  const host = HOSTS.find((h) => h.path === j.json.hex?.hostPath);
  if (!host) return { error: `hostPath ${j.json.hex?.hostPath}` };
  const room = await Promise.race([
    new Client(`${GAME()}${host.path}`).joinById(j.json.roomId, { ticket: j.json.ticket, mapHash: j.json.hex.mapHash }),
    sleep(20_000).then(() => {
      throw new Error("joinById timed out");
    }),
  ]);
  for (const t of [S2C.EV, S2C.PARTY, S2C.PONG, S2C.OUTCOME, S2C.SETTLED, "spectate", "inv_err"]) room.onMessage(t, () => {});
  const p = { s, tile: j.json.hex.tileKey, host: host.id, hostPath: host.path, matchId: j.json.matchId, entryId: j.json.ticket.entryId, room, left: null };
  room.onError(() => {}); // a host's kill -9 drops the socket on purpose
  room.onLeave((code) => (p.left = code));
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("no JOINED")), 15_000);
    room.onMessage(S2C.JOINED, () => {
      clearTimeout(to);
      resolve();
    });
  });
  return p;
}
const leave = (room) => Promise.race([room.leave().catch(() => {}), sleep(3000)]);

// ---------------------------------------------------------------- the world clock (real)

/** Moments of every open (L0) tile when rooms come and go: a prewarm, a wipe, a hard stop (± 15 s). */
function busyAt(t, d) {
  for (const k of L0) {
    const ph = L.byKey.get(k).phase;
    const c = tileCycleNow(ph, t).cycle;
    for (let i = -1; i <= 2; i++) {
      const cc = tileCycleOf(ph, c + i);
      if (cc.wipeAt - TILE.PREWARM_MS - 15_000 < t + d && cc.wipeAt + TILE.HARD_STOP_MS + 15_000 > t) return k;
    }
  }
  return null;
}
/** A T1 whose lobby takes entries for all of [t, t + d], else null. */
const t1Open = (t, d) => T1.find((k) => tileCycleNow(L.byKey.get(k).phase, t).lobbyCloseAt > t + d + 60_000) ?? null;
/** The next prewarm of any T1 after t: { tile, at, cycle } (the cycle it opens). */
function nextT1Prewarm(t) {
  let best = null;
  for (const k of T1) {
    const ph = L.byKey.get(k).phase;
    for (let i = 0; i <= 2; i++) {
      const cc = tileCycleOf(ph, tileCycleNow(ph, t).cycle + i);
      if (cc.prewarmAt > t && (!best || cc.prewarmAt < best.at)) best = { tile: k, at: cc.prewarmAt, cycle: cc.cycle };
    }
  }
  return best;
}
const A_MS = 4.5 * 60_000; // scenario A: two web restarts and two host crashes (~2.5 min), with margin
const B_LEAD_MS = 60_000; // the move lands at least this long before the T1 prewarm

/** When A starts and which T1 prewarm B waits for: the earliest end of both within the next hour. */
function plan(from) {
  if (ONLY === "bluegreen") return { a: null, b: nextT1Prewarm(from + B_LEAD_MS) };
  // The web restarts alone need no quiet window (a room that ends at its wipe meanwhile is settled, not voided).
  if (ONLY === "webs") return { a: from, b: null };
  let best = null;
  for (let q = from; q < from + 60 * 60_000; q += 15_000) {
    if (busyAt(q, A_MS) || !t1Open(q, A_MS)) continue;
    const b = ONLY === "crash" ? null : nextT1Prewarm(q + A_MS + B_LEAD_MS);
    const end = b ? b.at : q + A_MS;
    if (!best || end < best.end) best = { a: q, b, end };
    if (ONLY === "crash") break;
  }
  if (!best) throw new Error("no quiet window in the next hour");
  return best;
}

// ---------------------------------------------------------------- A: web restarts and host crashes

/** One web container killed and started again while the rooms run; the other web carries everything. */
async function restartWeb(w, p, roomsBefore) {
  log(`A.1 ${w.name} killed (-9) and started again while the rooms run`);
  const worst = new Map();
  const timeline = new Map(); // host → "t+s:age" samples
  let site = 0;
  let siteOk = 0;
  let sampling = true;
  const killAt = Date.now() + 50;
  const sampler = (async () => {
    while (sampling) {
      try {
        for (const [h, age] of beatAges()) {
          if (!BLUE.some((b) => b.id === h)) continue;
          worst.set(h, Math.max(worst.get(h) ?? 0, age));
          timeline.set(h, [...(timeline.get(h) ?? []), `${Math.round((Date.now() - killAt) / 1000)}:${age.toFixed(0)}`]);
        }
      } catch {
        /* a sample lost, the next one counts */
      }
      try {
        site++;
        if ((await api(p.s, "GET", "/api/me/world")).status === 200) siteOk++;
      } catch {
        /* counted as a failure */
      }
      await sleep(1000);
    }
  })();
  kill(w.name);
  if (w.name === "web2") closeForward();
  await sleep(SERVER.HEARTBEAT_MS * 3);
  log(`${w.name} down for ${SERVER.HEARTBEAT_MS * 3 / 1000} s; starting it again`);
  const rejoin = await api(p.s, "POST", "/api/world/join", { protocolV: PROTOCOL_V, rejoinOnly: true });
  startWeb(w);
  await until(`${w.name} after its restart`, () => webUp(w), 120_000, 1000);
  if (w.name === "web2") await openForward();
  await sleep(SERVER.HEARTBEAT_MS * 2);
  sampling = false;
  await sampler;
  const after = tileRooms();
  const tag = `${w.name} restart`;
  check(roomsBefore.every((b) => after.find((r) => r.matchId === b.matchId)?.status !== "voided"), `${tag}: no room voided (${roomsBefore.length})`);
  const worstAge = Math.max(...BLUE.map((h) => worst.get(h.id) ?? Infinity));
  for (const h of BLUE) {
    const errs = (procs.get(h.id)?.webErrors ?? []).filter((e) => e.at >= killAt - 1000);
    log(`  ${h.id}: worst heartbeat age ${(worst.get(h.id) ?? NaN).toFixed(1)} s; ${errs.length} failed web call(s)${errs.length ? ` (+${Math.round((errs[0].at - killAt) / 1000)} s: ${errs[0].line})` : ""}`);
    if ((worst.get(h.id) ?? Infinity) >= SERVER.OFFLINE_AFTER_MS / 1000) log(`  ${h.id} heartbeat age by second since the kill: ${(timeline.get(h.id) ?? []).join(" ")}`);
  }
  check(BLUE.every((h) => (worst.get(h.id) ?? Infinity) < SERVER.OFFLINE_AFTER_MS / 1000), `${tag}: no blue host went offline for the web (worst heartbeat age ${worstAge.toFixed(1)} s < ${SERVER.OFFLINE_AFTER_MS / 1000} s): they reached the other web at http://localhost:${WEB_PORT}`);
  check(site > 0 && siteOk === site, `${tag}: nginx served the player throughout (GET /api/me/world ${siteOk}/${site})`);
  check(rejoin.status === 200 && rejoin.json?.rejoin === true, `${tag}: a POST through nginx while ${w.name} is down — the rejoin answers 200 (${rejoin.status})`);
  check(entryStatus(p.entryId) === "active" && p.left === null, `${tag}: the player is still in the raid, the socket still open`);
}

let crashes = 0;
/** kill -9 of `victim` and its boot under the same GAME_SERVER_ID (HW §5.5). */
async function crash(victim, layout, victimPlayer, otherPlayer) {
  crashes++;
  const before = tileRooms().filter((r) => r.status === "running");
  const mine = before.filter((r) => r.host === victim.id);
  const others = before.filter((r) => r.host !== victim.id);
  const reopensBefore = new Set(tileRooms().filter((r) => r.reopen > 0).map((r) => r.matchId));
  log(`A.2 ${victim.id} crashes (kill -9) and boots again under the same GAME_SERVER_ID — ${mine.length} room(s)${victimPlayer ? ", the player's among them" : ", no player"}`);
  const crashAt = Date.now();
  kill(victim.id);
  await sleep(3000);
  startHost(victim);
  await until(`${victim.id} /healthz after the crash`, () => hostUp(victim), 120_000, 1000);
  const reopened = await until(
    `${victim.id}'s tiles to reopen`,
    () => {
      const now = tileRooms();
      const re = mine.map((b) => now.find((r) => r.tile === b.tile && r.cycle === b.cycle && r.reopen > b.reopen && r.status === "running"));
      return re.every(Boolean) ? { now, re } : null;
    },
    120_000,
    1000,
  ).catch(() => null);
  const took = Math.round((Date.now() - crashAt) / 1000);
  const now = reopened?.now ?? tileRooms();
  const fresh = now.filter((r) => r.reopen > 0 && !reopensBefore.has(r.matchId));
  const tag = `crash of ${victim.id}`;
  check(mine.every((b) => now.find((r) => r.matchId === b.matchId)?.status === "voided"), `${tag}: every room it ran is voided (void-orphans of its id)`);
  check(Boolean(reopened) && reopened.re.every((r) => r.empty && r.host === victim.id && r.hostPath === victim.path), `${tag}: each of its tiles reopened on the current cycle as reopen_empty, on ${victim.id} ${victim.path} (${mine.map((b) => b.tile).join(" ")}; ${reopened ? `${took} s` : "never"})`);
  check(others.every((b) => now.find((r) => r.matchId === b.matchId)?.status === "running"), `${tag}: every room of the other hosts still running (${others.length})`);
  check(fresh.every((r) => r.host === victim.id && layout.get(r.tile)?.host === victim.id), `${tag}: only ${victim.id}'s tiles reopened (${fresh.length} new reopen row(s))`);
  if (victimPlayer) {
    check(entryStatus(victimPlayer.entryId) === "voided", `${tag}: the player's entry is voided (gear back in the stash)`);
    const mw = await api(victimPlayer.s, "GET", "/api/me/world");
    check(mw.json?.restarted?.tileKey === victimPlayer.tile, `${tag}: the player's lobby says the server restarted (restarted.tileKey ${mw.json?.restarted?.tileKey ?? "none"})`);
    const rj = await api(victimPlayer.s, "POST", "/api/world/join", { protocolV: PROTOCOL_V, rejoinOnly: true });
    check(rj.status === 409 && rj.json?.message === shared.SERVER_RESTARTED_LABEL, `${tag}: a rejoin hears "${rj.json?.message}"`);
  }
  if (otherPlayer) check(entryStatus(otherPlayer.entryId) === "active" && otherPlayer.left === null, `${tag}: the player on ${otherPlayer.host} is still in the raid, its socket open`);
  // The world map through nginx (its cache keeps an answer 5 s).
  await sleep(SERVER.HEARTBEAT_MS + 2000);
  const hex = await api(null, "GET", `/api/world/hex?server=${WORLD}`);
  const plates = new Map((hex.json?.tiles ?? []).map((t) => [t.k, t.reopenEmpty === true]));
  check(mine.every((b) => plates.get(b.tile) === true), `${tag}: the world map shows Restarted · looted on its tiles`);
  if (crashes === 1) check(others.every((b) => plates.get(b.tile) !== true), `${tag}: and not on the other hosts' tiles`);
}

async function scenarioA(layout) {
  log("A. web restarts and host crashes");
  const hostOfTile = (k) => layout.get(k)?.host;
  const tile = t1Open(Date.now(), A_MS);
  const p = await enter(tile);
  if (p.error) throw new Error(`PLAY ${tile}: ${p.error}`);
  log(`player JOINED ${p.tile} on ${p.host} through nginx ${p.hostPath} (match ${p.matchId.slice(0, 8)})`);
  check(p.host === hostOfTile(p.tile) && entryStatus(p.entryId) === "active", "the player's room is on its tile's host, the entry active");
  await sleep(SERVER.HEARTBEAT_MS + 2000);
  const rooms = tileRooms().filter((r) => r.status === "running");
  check(BLUE.every((h) => freshBeats(h.id) > 0), "the web hears every blue host (fresh room_heartbeats per GAME_SERVER_ID)");
  // The order of `bluegreen.sh web` (restart_web: web, then web2 once web is healthy), then web2 → web again.
  for (const w of [WEBS[0], WEBS[1], WEBS[0]]) await restartWeb(w, p, rooms);
  if (ONLY === "webs") return leave(p.room);
  const withPlayer = BLUE.find((h) => h.id === p.host);
  const empty = BLUE.find((h) => h !== withPlayer && tileRooms().some((r) => r.status === "running" && r.host === h.id));
  await crash(empty, layout, null, p);
  await crash(withPlayer, layout, p, null);
  await leave(p.room);
}

// ---------------------------------------------------------------- B: blue/green, a tile moves on its wipe

async function scenarioB(target) {
  log(`B. blue/green: bluegreen.sh move blue green, then ${target.tile} moves at its prewarm ${clock(target.at)}`);
  const before = tileRows();
  check(GREEN.every((h) => procs.has(h.id)) && [...before.values()].every((t) => BLUE.some((b) => b.id === t.host)), "green hosts up, every tile still on blue");
  check(!tileRooms().some((r) => GREEN.some((g) => g.id === r.host)), "green holds no room before the move");
  const down0 = bluegreen("down", "blue");
  const mv = bluegreen("move", "blue", "green");
  check(mv.code === 0 && /move to green on their own wipes/.test(mv.out), `bluegreen.sh move blue green: exit ${mv.code} (${mv.out.split("\n").pop()})`);
  const moved = tileRows();
  check([...moved.values()].every((t) => t.next === twinOf(t.host)), `every tile scheduled to its green twin (world_tiles.next_host_id; ${moved.size} rows)`);
  const audit = psql(`select count(*) from admin_audit where action = 'hosts.move' and target = 'blue>green'`)[0][0];
  check(audit === "1", "the move is journaled (admin_audit hosts.move)");
  check(down0.code !== 0, `bluegreen.sh down blue before the move refused (exit ${down0.code})`);

  const from = before.get(target.tile).host;
  const to = twinOf(from);
  const fromHost = HOSTS.find((h) => h.id === from);
  const toHost = HOSTS.find((h) => h.id === to);
  const old = tileRooms().find((r) => r.tile === target.tile && r.cycle === target.cycle - 1 && r.status === "running");
  log(`waiting for ${target.tile}'s prewarm (${Math.round((target.at - Date.now()) / 1000)} s): ${from} → ${to}`);
  const opened = await until(
    `${to} to open ${target.tile}#${target.cycle}`,
    () => tileRooms().find((r) => r.tile === target.tile && r.cycle === target.cycle && r.status === "running") ?? null,
    target.at - Date.now() + 60_000,
    1000,
  );
  const flipped = tileRows().get(target.tile);
  check(opened.host === to && opened.hostPath === toHost.path && !opened.empty, `${target.tile}#${target.cycle} opened at its prewarm on ${opened.host} ${opened.hostPath}`);
  check(flipped.host === to && flipped.next === null, `world_tiles: ${target.tile} now on ${flipped.host}, no move left (next_host_id ${flipped.next ?? "null"})`);
  check(!tileRooms().some((r) => r.tile === target.tile && r.cycle === target.cycle && r.host === from), `${from} did not open ${target.tile}#${target.cycle}`);
  check(Boolean(old) && tileRooms().find((r) => r.matchId === old.matchId)?.status === "running", `the old cycle's room on ${from} still runs to its wipe`);

  // The new cycle starts at the old one's wipe; PLAY on the tile goes to the green twin.
  const startsAt = tileCycleOf(L.byKey.get(target.tile).phase, target.cycle).startsAt;
  await sleep(Math.max(0, startsAt - Date.now()) + 5000);
  const p = await enter(target.tile);
  check(!p.error && p.host === to && p.hostPath === toHost.path, `a player JOINED ${target.tile} on ${p.host ?? "-"} through nginx ${p.hostPath ?? p.error}`);
  if (!p.error) check(entryStatus(p.entryId) === "active", "its entry is active");

  // The blue room of the old cycle plays out: hard stop, then settled — never voided.
  const hardStop = tileCycleOf(L.byKey.get(target.tile).phase, target.cycle - 1).hardStopAt;
  const end = old
    ? await until(`the old room on ${from} to end`, () => {
        const r = tileRooms().find((x) => x.matchId === old.matchId);
        return r && r.status !== "running" ? r : null;
      }, Math.max(0, hardStop - Date.now()) + 120_000, 2000).catch(() => null)
    : null;
  check(end?.status === "settled", `the old cycle's room on ${from} settled after its hard stop (${end?.status ?? "still running"}), never voided`);
  check(fromHost && procs.has(fromHost.id) && (await hostUp(fromHost)), `${from} stays up (the other tiles still run on blue)`);

  const rows = tileRows();
  const onGreen = [...rows].filter(([, t]) => GREEN.some((g) => g.id === t.host));
  check(onGreen.every(([k, t]) => t.next === null && before.get(k) && twinOf(before.get(k).host) === t.host), `every tile on green came from its blue twin (${onGreen.map(([k, t]) => `${k}→${t.host}`).join(" ")})`);
  const stillBlue = [...rows].filter(([, t]) => BLUE.some((b) => b.id === t.host));
  check(stillBlue.every(([, t]) => t.next === twinOf(t.host)), `the rest wait for their own wipe (${stillBlue.length} tile(s) on blue → green)`);
  const down = bluegreen("down", "blue");
  check(down.code === 2 && /still runs \d+ room\(s\)/.test(down.out), `bluegreen.sh down blue refused while blue runs rooms (exit ${down.code}: ${down.out.split("\n").pop()})`);
  if (!p.error) await leave(p.room);
}

// ---------------------------------------------------------------- the run

async function main() {
  for (const [port, host] of [[WEB_PORT, "127.0.0.1"], [WEB_PORT, "::1"], [WEB2_FORWARD, "127.0.0.1"], ...HOSTS.map((h) => [h.port, "127.0.0.1"])]) {
    if (!(await portFree(port, host))) throw new Error(`port ${host} ${port} is in use (STAND_WEB_PORT / STAND_HOST_PORT move them)`);
  }
  if (!flag("--no-build") || !existsSync(path.join(root, "apps/web/.next/standalone/apps/web/server.js")) || !existsSync(path.join(root, "apps/game-server/dist/index.js"))) {
    log("building: shared, game-server (tsc), web (next build, standalone) — --no-build reuses them");
    for (const [what, args, env] of [
      ["shared", ["shared:build"], {}],
      ["game-server", ["--filter", "game-server", "build"], {}],
      ["web", ["--filter", "web", "build"], { DATABASE_URL: "postgres://postgres:postgres@localhost:5432/extract_build_placeholder", NEXT_TELEMETRY_DISABLED: "1" }],
    ]) {
      const b = spawnSync("pnpm", args, { cwd: root, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
      if (b.status !== 0) throw new Error(`build ${what}: ${b.stdout.slice(-1500)}${b.stderr.slice(-1500)}`);
    }
  }
  log(`database ${dbName} (fresh schema), web 127.0.0.1:${WEB_PORT} and web2 [::1]:${WEB_PORT} (nginx reaches it at 127.0.0.1:${WEB2_FORWARD}), hosts ${BLUE.map((h) => `${h.id} :${h.port}`).join(", ")}; ${GREEN.map((h) => `${h.id} :${h.port}`).join(", ")}`);
  prepareDb();
  for (const w of WEBS) {
    startWeb(w);
    await until(`${w.name} (preflight, server.js)`, () => webUp(w), 120_000, 1000);
  }
  await openForward();
  await startNginx();
  log(`webs up; nginx (${process.env.NGINX_E2E_IMAGE || "nginx:1.28-alpine"}) on 127.0.0.1:${nginxPort}`);
  // Blue first: the first poll lays the server's tiles out over eu1-h1..h4. Green comes up like `bluegreen.sh up green`.
  for (const h of BLUE) startHost(h);
  for (const h of BLUE) await until(`${h.id} /healthz`, () => hostUp(h), 120_000, 1000);
  for (const h of GREEN) startHost(h);
  for (const h of GREEN) await until(`${h.id} /healthz`, () => hostUp(h), 120_000, 1000);
  log("hosts up (tile runtimes built before listen)");

  const layout = await until("world_tiles of eu1", () => (tileRows().size === L.tiles.length ? tileRows() : null), 60_000);
  const byHost = (id) => [...layout].filter(([, t]) => t.host === id).map(([k]) => k);
  check(BLUE.every((h) => byHost(h.id).length > 0) && GREEN.every((h) => byHost(h.id).length === 0), `the ${layout.size} tiles laid out over the four blue hosts (${BLUE.map((h) => `${h.id} ${byHost(h.id).length}`).join(", ")}), none on green`);
  await until("a running room on every open tile", () => L0.every((k) => tileRooms().some((r) => r.tile === k && r.status === "running")), 120_000, 1000);
  const rooms = tileRooms().filter((r) => r.status === "running");
  check(rooms.every((r) => layout.get(r.tile)?.host === r.host && r.hostPath === HOSTS.find((h) => h.id === r.host)?.path), `every room runs on its tile's host and reports its path (${rooms.map((r) => `${r.tile}@${r.host}`).join(" ")})`);
  // The server takes raiders once a room heartbeat arrived (world_servers starting → open).
  await until("world server eu1 open (first heartbeats)", () => psql(`select status from world_servers where id = '${WORLD}'`)[0]?.[0] === "open" && BLUE.every((h) => freshBeats(h.id) > 0), 60_000, 1000);

  const pl = plan(Date.now());
  if (pl.a) log(`plan: A from ${clock(pl.a)} (no prewarm or wipe of an open tile for ${A_MS / 60_000} min)${pl.b ? `, B on ${pl.b.tile}'s prewarm ${clock(pl.b.at)}` : ""}`);
  else log(`plan: B on ${pl.b.tile}'s prewarm ${clock(pl.b.at)}`);
  if (pl.a) {
    if (pl.a > Date.now()) log(`waiting ${Math.round((pl.a - Date.now()) / 1000)} s for the quiet window`);
    await sleep(Math.max(0, pl.a - Date.now()));
    await scenarioA(layout);
    if (Date.now() > pl.a + A_MS) log(`note: A ran past its window (${Math.round((Date.now() - pl.a) / 1000)} s): a check above may have met a wipe`);
  }
  if (pl.b) {
    const moveAt = pl.b.at - B_LEAD_MS;
    if (moveAt > Date.now()) log(`waiting ${Math.round((moveAt - Date.now()) / 1000)} s for the move`);
    await sleep(Math.max(0, moveAt - Date.now()));
    await scenarioB(pl.b);
  }
  if (KEEP) {
    log(`--keep: running (site https://spoils.test:${nginxPort}, Ctrl-C stops everything)`);
    await new Promise(() => {});
  }
}

try {
  await main();
} catch (e) {
  failed++;
  console.log(`FAIL ${e.message}`);
  for (const [name, p] of procs) console.log(`--- ${name} (last lines)\n${p.tail.slice(-15).join("\n")}`);
  const ng = spawnSync("docker", ["logs", "--tail", "20", NGINX], { encoding: "utf8" });
  if (ng.status === 0) console.log(`--- nginx (last lines)\n${ng.stdout}${ng.stderr}`);
} finally {
  stopAll();
  rmSync(crashDir, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks OK");
process.exit(failed ? 1 : 0);
