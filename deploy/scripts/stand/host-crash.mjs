// Local stand of the hex world's hosts (HEX_WORLD_PLAN §1 WP-17 «Тесты», HW §5.4, §5.5, §7.6, §15): a real web
// (`next dev`, SPOILS_HEX=1) on its own database, two real blue game hosts of one world server (eu1-h1, eu1-h2:
// apps/game-server src/index.ts with WORLD_SERVER_ID / GAME_SERVER_ID / GAME_HOST_PATH, as compose runs them; the
// tiles laid out over both, WORLD_HOSTS_PER_SERVER=2) and one green host (the twin of the green tile's blue host,
// eu1-h1b on /h1b for the default layout) that takes that tile over at its wipe the way `bluegreen.sh move` does
// (world_tiles.next_host_id). Then:
//
//   1. the web restarts while the rooms run (the hosts lose it for a while): no room is voided, a guest stays in the
//      raid, the hosts' heartbeats come back;
//   2. a registered raider with gear hops through real gates over WebSocket (C2S.GATE, TRANSIT + 4106, the transit
//      ticket into B; the hosts run with GAME_TEST_HOOKS=1, so the raider steps into a gate's half-circle instead of
//      walking there):
//      a. T1 → T2 across hosts (eu1-h1 ↔ eu1-h2), the web killed between W's reserve and the commit and started at
//         once: the hop resolves exactly once (a quick restart: the commit lands — or A's abort) and the raider ends in
//         B with an `arrived` hop;
//      b. T2 → T1 back across hosts, the web killed between the commit (TRANSIT) and the arrival: B cannot reach W, the
//         raider rejoins after the restart (POST /api/world/join rejoinOnly) and lands in B; the hop is `arrived`;
//      c. T1 → T2 again, the web killed between reserve and commit and kept down past HOP.ABORT_AFTER_MS: A gives the
//         commit up for an abort, W (back) takes the abort — the raider is unfrozen at the gate in A with everything,
//         the gate takes it again and the second hop is `arrived`;
//      d. T2 → T1 back (no fault), e. T1 → the tile moved to green (blue → green, HW §15 «ворота между blue и green
//         работают»): the transit ticket's path is /h1b, B's room runs on eu1-h1b, the hop is `arrived`;
//      after each: the raider's entry on its room and leg, its uniques there (3 per arrived hop in the journal), no
//      `hop_dropped`; after all: nothing voided anywhere;
//   3. the blue host without the guest dies (kill -9) and boots again under the same id: only ITS rooms are voided
//      (void-orphans of its GAME_SERVER_ID) and only ITS tiles reopen, as reopen_empty; the other host's rooms,
//      tiles and the guest there are untouched (HW §5.5);
//   4. the blue host with the guest dies the same way: the same, and the guest's entry is voided (gear back in the
//      stash), the lobby says the server restarted, a rejoin hears it.
// Rooms whose cycle wipes inside a check are left out of it (a wipe ends a room — not a crash, not a restart).
//
// Everything is local: 127.0.0.1 ports, a database of this machine, secrets and the raider's password generated per
// run and never printed. The plan's stand on a copy of production is Vlad's step (never from here).
//
//   node deploy/scripts/stand/host-crash.mjs [--keep]       exit 0 = every check OK
//
// Env: STAND_DATABASE_URL (default postgresql://localhost:5432/extract_test_stand_hosts; the database is created if
// missing and its schema pushed with db:push --force — never point it at a shared one), STAND_WEB_PORT (3211),
// STAND_HOST_PORT (2711: blue hosts on 2711 and 2712, green on 2713). --keep leaves the processes running at the end
// (Ctrl-C stops them). Needs `pnpm install` and a shared build (pnpm shared:build). Takes ~12–15 min: the green tile
// moves at its own wipe (≤ 14 min after the start, the world clock is picked for it).
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadColyseus, loadShared, sleep } from "../../../scripts/load/lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");
const DB = process.env.STAND_DATABASE_URL ?? "postgresql://localhost:5432/extract_test_stand_hosts";
const WEB_PORT = Number(process.env.STAND_WEB_PORT ?? 3211);
const HOST_PORT = Number(process.env.STAND_HOST_PORT ?? 2711);
const WEB = `http://127.0.0.1:${WEB_PORT}`;
const WORLD = "eu1";
const HOSTS = [
  { id: `${WORLD}-h1`, path: "/h1", port: HOST_PORT },
  { id: `${WORLD}-h2`, path: "/h2", port: HOST_PORT + 1 },
];
/** The green twin of the green tile's blue host (bluegreen.sh pairs hN ↔ hNb), set once the layout is known. */
const GREEN = { id: "", path: "", port: HOST_PORT + 2 };
const ALL_HOSTS = [...HOSTS, GREEN];
const KEEP = process.argv.includes("--keep");
const secret = () => randomBytes(24).toString("hex");
const SECRETS = { SESSION_SECRET: secret(), GAME_SERVER_HMAC_SECRET: secret(), CRON_SECRET: secret() };
const crashDir = mkdtempSync(path.join(os.tmpdir(), "spoils-stand-crash-"));
const MIN = 60_000;

const shared = await loadShared();
const { C2S, GATE, HOP, PROTOCOL_V, S2C, SERVER, TILE, gateNeighbours, hexLayout, parseTileKey, slotBetween, tileCycleNow, tileCycleOf, tilesAtLevel, worldTileMeta } = shared;
const L = hexLayout();
const tierOf = (k) => L.byKey.get(k).tier;
const L0 = tilesAtLevel(0, L);

/**
 * A world clock offset (WORLD_DEV_CLOCK_OFFSET_MS, web and hosts alike, dev only) and the tile that moves to green.
 * At the stand's "now": every T1 of L0 takes lobby entries ≥ 10 more min and wipes ≥ 22 min away (the whole run); a
 * T2 of L0 next to a T1 — the green tile — wipes 8–14 min away (its next cycle opens on green: the setup has time to
 * schedule the move, the hops wait for it); that T1 has another T2 neighbour for the first hops that wipes ≥ 16 min
 * away; no other L0 tile wipes in the first 5 min (setup and the web restart while rooms run).
 */
function pickOffset() {
  const real = Date.now();
  const t1 = L0.filter((k) => tierOf(k) === 1);
  const t2 = L0.filter((k) => tierOf(k) === 2);
  for (let x = real; x < real + 2 * TILE.CYCLE_MS; x += 5_000) {
    const c = (k) => tileCycleNow(L.byKey.get(k).phase, x);
    if (!t1.every((k) => c(k).lobbyCloseAt - x >= 10 * MIN && c(k).wipeAt - x >= 22 * MIN && x - c(k).startsAt >= MIN)) continue;
    const green = t2.find((g) => {
      const left = c(g).wipeAt - x;
      if (left < 8 * MIN || left > 14 * MIN) return false;
      return t1.some((a) => gateNeighbours(L, a).includes(g) && gateNeighbours(L, a).some((b) => b !== g && t2.includes(b) && c(b).wipeAt - x >= 16 * MIN));
    });
    if (!green) continue;
    if (!L0.every((k) => k === green || c(k).wipeAt - x >= 5 * MIN)) continue;
    return { offset: x - real, green };
  }
  throw new Error("no world clock offset fits the stand (T1 lobbies open, a green tile wiping in 8–14 min)");
}
const { offset: OFFSET, green: GREEN_TILE } = pickOffset();
const wnow = () => Date.now() + OFFSET;
const { Client } = await loadColyseus();

let failed = 0;
const t0 = Date.now();
const log = (m) => console.log(`[stand +${String(Math.round((Date.now() - t0) / 1000)).padStart(3)}s] ${m}`);
function check(ok, what) {
  console.log(`${ok ? "OK  " : "FAIL"} ${what}`);
  if (!ok) failed++;
  return ok;
}

// ---------------------------------------------------------------- database (psql; writes only the raider's seed)

function psql(sql) {
  const r = spawnSync("psql", [DB, "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1", "-F", "|", "-c", sql], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`psql: ${r.stderr.trim()}`);
  return r.stdout.trim() ? r.stdout.trim().split("\n").map((l) => l.split("|")) : [];
}
const dbName = new URL(DB).pathname.replace(/^\//, "");
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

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
/** A room whose cycle does not wipe within `marginMs` of the world clock: a check over it is not disturbed by a wipe. */
const stable = (r, marginMs = 4 * MIN) => tileCycleOf(L.byKey.get(r.tile).phase, r.cycle).wipeAt - wnow() > marginMs;
const tileHosts = () => new Map(psql(`select tile_key, host_id from world_tiles where world_id = '${WORLD}'`).map(([k, h]) => [k, h]));
const entryStatus = (entryId) => psql(`select status from raid_entries where entry_id = '${entryId}'`)[0]?.[0] ?? null;
const entryRow = (entryId) => {
  const r = psql(`select status, match_id, leg_no, tile_key from raid_entries where entry_id = '${entryId}'`)[0];
  return r ? { status: r[0], matchId: r[1], legNo: Number(r[2]), tile: r[3] } : null;
};
const freshBeats = (host) => Number(psql(`select count(*) from room_heartbeats where server_id = '${host}' and at > now() - interval '15 seconds'`)[0][0]);
const runningRoom = (tile, host) => psql(`select match_id from raids where kind = 'tile' and world_id = '${WORLD}' and tile_key = '${tile}' and status = 'running' and server_id = '${host}' order by tile_cycle desc, reopen desc limit 1`)[0]?.[0] ?? null;
const roomHost = (matchId) => psql(`select coalesce(server_id, '-') from raids where match_id = '${matchId}'`)[0]?.[0] ?? null;
/** The raider's hops (W's tombstones of an abort before any reserve — to_match null — left out). */
const hopsOf = (entryId) =>
  psql(`select hop_id, state, from_tile, to_tile, coalesce(arrived_by, '-'), coalesce(reason, '-') from raid_hops where entry_id = '${entryId}' and to_match is not null order by reserved_at`).map(
    ([hopId, state, from, to, by, reason]) => ({ hopId, state, from, to, by, reason }),
  );
const voids = () => ({
  rooms: Number(psql("select count(*) from raids where status = 'voided'")[0][0]),
  entries: Number(psql("select count(*) from raid_entries where status = 'voided'")[0][0]),
});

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
    // The raider steps into a gate's half-circle (dev_hook tp, never registered in production).
    GAME_TEST_HOOKS: "1",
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
const webUp = () => until("the web (next dev)", () => ok200(`${WEB}/api/client-config`), 240_000, 2000);
/** After a web restart: both blue hosts heartbeat again and their gate data is fresh (a few assignment polls). */
async function hostsHearWeb() {
  await until("heartbeats of both hosts", () => HOSTS.every((h) => freshBeats(h.id) > 0), 180_000, 2000);
  await sleep(3 * SERVER.ASSIGNMENT_POLL_MS + 1000);
}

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

/** A connection to a tile room on its host's own port (no nginx here: the path is nginx's). */
async function connect(hostPath, roomId, opts) {
  const host = ALL_HOSTS.find((h) => h.path === hostPath);
  if (!host) throw new Error(`hostPath ${hostPath}`);
  const room = await Promise.race([
    new Client(`ws://127.0.0.1:${host.port}`).joinById(roomId, opts),
    sleep(20_000).then(() => {
      throw new Error("joinById timed out");
    }),
  ]);
  const conn = { room, host: host.id, transit: null, closeCode: null, denies: [] };
  for (const t of [S2C.PARTY, S2C.PONG, S2C.OUTCOME, S2C.SETTLED, "spectate", "inv_err"]) room.onMessage(t, () => {});
  room.onMessage(S2C.EV, (m) => {
    for (const g of m?.gate ?? []) conn.denies.push(g);
  });
  room.onMessage(S2C.TRANSIT, (m) => (conn.transit = m));
  room.onLeave((code) => (conn.closeCode = code));
  room.onError(() => {}); // a host's kill -9 drops the socket on purpose
  conn.hello = await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("no JOINED")), 15_000);
    room.onMessage(S2C.JOINED, (m) => {
      clearTimeout(to);
      resolve(m);
    });
  });
  return conn;
}

/** PLAY on `tile` (POST /api/world/join) and JOINED over WebSocket. */
async function enter(s, tile, entries) {
  const j = await api(s, "POST", "/api/world/join", { server: WORLD, tile, protocolV: PROTOCOL_V, ...(entries ? { entries } : {}) });
  if (j.status !== 200) return { error: `${j.status} ${j.json?.error ?? ""} ${j.json?.message ?? ""}` };
  const conn = await connect(j.json.hex?.hostPath, j.json.roomId, { ticket: j.json.ticket, mapHash: j.json.hex.mapHash });
  // The tile and host of the answer (a guest's first raid goes where the web puts it).
  return { s, tile: j.json.hex.tileKey, asked: tile, host: conn.host, matchId: j.json.matchId, entryId: j.json.ticket.entryId, room: conn.room, conn, hello: conn.hello };
}

/** room.leave() of a socket whose host may be gone: never waits more than a few seconds. */
const leave = (room) => Promise.race([room.leave().catch(() => {}), sleep(3000)]);

// ---------------------------------------------------------------- the raider of the hops (WP-8 over the deploy)

/**
 * A registered veteran (past the first raid, NEWBIE.RAIDS counted raids — the gates are open to it) with a rifle, armor
 * and a backpack in the stash and light ammo: its gear rides every hop (3 uniques in the journal per hop).
 */
async function veteran() {
  const s = { cookie: "" };
  const nick = `stand${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const reg = await api(s, "POST", "/api/auth/register", { email: `${nick}@example.test`, nickname: nick, password: randomBytes(18).toString("base64url") });
  if (reg.status !== 200) throw new Error(`register: ${reg.status} ${JSON.stringify(reg.json)}`);
  const uid = psql(`select id from users where nickname = ${q(nick)}`)[0][0];
  const gear = [
    { key: "w1", def: "rifle", rarity: 2 },
    { key: "armor", def: "armor_3", rarity: 2 },
    { key: "bp", def: "backpack_2", rarity: 0 },
  ];
  const ids = gear.map((g) => psql(`insert into items (def_id, rarity, durability, state, owner_id, origin) values (${q(g.def)}, ${g.rarity}, 100, 'in_stash', '${uid}', 'seed') returning id`)[0][0]);
  psql(`insert into stash_stacks (user_id, def_id, qty) values ('${uid}', 'ammo_light', 120) on conflict (user_id, def_id) do update set qty = 120`);
  for (let i = 0; i < 10; i++) {
    psql(`insert into raid_exits (entry_id, match_id, user_id, exit, report, on_map_ms, at) values ('${randomUUID()}', '${randomUUID()}', '${uid}', 'extract', '{"firstRaid": 4}'::jsonb, 600000, now() - interval '1 day')`);
  }
  s.userId = uid;
  return { s, uid, ids, entries: [...gear.map((g, i) => ({ key: g.key, itemId: ids[i], def: g.def, qty: 1 })), { key: "p0", def: "ammo_light", qty: 60 }] };
}

/** Into the half-circle of the gate from `from` toward `to` (120 px inside the edge's middle), then C2S.GATE. */
function gateTry(conn, from, to) {
  const slot = slotBetween(parseTileKey(from), parseTileKey(to));
  const e = TILE.EDGES[slot];
  const d = Math.hypot(TILE.HEX.CX - e.gateX, TILE.HEX.CY - e.gateY);
  conn.room.send("dev_hook", { op: "tp", x: e.gateX + ((TILE.HEX.CX - e.gateX) / d) * 120, y: e.gateY + ((TILE.HEX.CY - e.gateY) / d) * 120 });
  return slot;
}

/**
 * The raider starts a crossing from `from` to `to`: the channel's reserve reaches W (a new raid_hops row). Retries on
 * a refusal (cooldown, stale gate data after a web restart); the new hop row, or null.
 */
async function startCrossing(conn, entryId, from, to, tries = 8) {
  const known = new Set(hopsOf(entryId).map((h) => h.hopId));
  const mapHash = worldTileMeta(L.byKey.get(to).mapId).hash;
  for (let i = 0; i < tries; i++) {
    const slot = gateTry(conn, from, to);
    await sleep(500);
    const seen = conn.denies.length;
    conn.room.send(C2S.GATE, { slot, mapHash });
    const end = Date.now() + GATE.CHANNEL_MS + 6_000;
    let deny = null;
    while (Date.now() < end && !deny) {
      const h = hopsOf(entryId).find((x) => !known.has(x.hopId));
      if (h) return h;
      deny = conn.denies.slice(seen).at(-1) ?? null;
      if (!deny) await sleep(100);
    }
    log(`  gate ${from} → ${to}: ${deny ? `${deny.deny}${deny.waitMs ? ` (${Math.ceil(deny.waitMs / 1000)} s)` : ""}` : "no reserve yet"}, again`);
    await sleep(Math.min(35_000, (deny?.waitMs ?? 0) + 2_000));
  }
  return null;
}

/** JOINED in B with the TRANSIT of A (the transit ticket on B's own port), READY sent. */
async function joinTransit(t) {
  const conn = await connect(t.hostPath, t.roomId, { ticket: t.ticket, mapHash: t.mapHash });
  conn.room.send(C2S.READY, {});
  return conn;
}

/** The raider's account at a point of the run: entry, its uniques, the hop journal. */
function raiderState(v) {
  const e = entryRow(v.entryId);
  const items = psql(`select state, coalesce(match_id::text, '-') from items where id in (${v.ids.map(q).join(", ")})`);
  const arrived = hopsOf(v.entryId).filter((h) => h.state === "arrived").map((h) => h.hopId);
  const moved = arrived.length ? Number(psql(`select count(*) from item_events where reason = 'hop' and ref_id in (${arrived.map(q).join(", ")})`)[0][0]) : 0;
  const dropped = Number(psql(`select count(*) from item_events where reason = 'hop_dropped' and item_id in (${v.ids.map(q).join(", ")})`)[0][0]);
  return { e, items, arrived: arrived.length, moved, dropped };
}

/** Uniques on the entry's room, a hop journal of 3 per arrived hop, nothing dropped. */
function checkConserved(tag, v, legNo) {
  const st = raiderState(v);
  check(st.e?.status === "active" && st.e.legNo === legNo, `${tag}: the raider's entry is active on leg ${legNo} (${st.e?.status} leg ${st.e?.legNo} on ${st.e?.tile})`);
  check(st.items.length === 3 && st.items.every(([state, m]) => state === "in_raid" && m === st.e?.matchId), `${tag}: its 3 uniques are in_raid on the entry's room (${st.items.map(([s]) => s).join(", ")})`);
  check(st.moved === 3 * st.arrived && st.dropped === 0, `${tag}: uids conserved — ${st.moved} hop journal rows for ${st.arrived} arrived hop(s), ${st.dropped} hop_dropped`);
}

/**
 * 2a / 2c. A hop with the web killed between W's reserve and the commit, down for `holdMs` before it starts again.
 * Either the commit lands after the restart (TRANSIT at once) or A's abort does (W away longer than
 * HOP.ABORT_AFTER_MS): then the raider stands at the gate in A again with everything, and the gate takes it now.
 * `expect` — the state the interrupted hop must end in (null: either). Returns the connection in B.
 */
async function hopWebDownBeforeCommit(step, v, conn, from, to, holdMs = 0, expect = null) {
  const tag = `hop ${from} → ${to} (web ${holdMs ? `down ${Math.round(holdMs / 1000)} s` : "restart"} between reserve and commit)`;
  log(`${step}. ${tag}: ${roomHost(v.matchId)} → ${tileHosts().get(to)}`);
  if (step !== "2a") await sleep(GATE.COOLDOWN_MS + 1_000); // the gate cooldown after the arrival
  const leg0 = entryRow(v.entryId)?.legNo;
  const h = await startCrossing(conn, v.entryId, from, to);
  if (!check(h?.state === "reserved", `${tag}: W reserved the hop (${h?.state ?? "no reserve"})`)) throw new Error(`${tag}: no reserve`);
  await sleep(300); // the reserve's answer back on A; the commit follows at the channel's end (HOP.RESERVE_AT_MS → CHANNEL_MS)
  kill("web");
  const downAt = Date.now();
  const afterKill = hopsOf(v.entryId).find((x) => x.hopId === h.hopId)?.state;
  check(afterKill === "reserved", `${tag}: the web went down before the commit reached W (hop ${afterKill})`);
  if (holdMs) await sleep(holdMs);
  startWeb();
  await webUp();
  log(`  web back after ${Math.round((Date.now() - downAt) / 1000)} s`);
  const first = await until(`${tag}: the hop resolved`, () => {
    const x = hopsOf(v.entryId).find((y) => y.hopId === h.hopId);
    return x && ["arrived", "committed", "aborted", "expired"].includes(x.state) ? x : null;
  }, 120_000, 500);
  log(`  the interrupted hop: ${first.state}${first.reason !== "-" ? ` (${first.reason})` : ""}`);
  check(expect ? first.state === expect || (expect === "committed" && first.state === "arrived") : ["committed", "arrived", "aborted", "expired"].includes(first.state), `${tag}: resolved exactly once — ${first.state}${expect ? ` (expected ${expect})` : ""} (W decides; no answer never unfreezes)`);
  let transit = null;
  if (first.state === "committed" || first.state === "arrived") {
    transit = await until(`${tag}: TRANSIT`, () => conn.transit, 30_000, 100);
  } else {
    // A's abort won: the raider is back at the gate in A (still connected), nothing moved.
    await sleep(2_000);
    const e = entryRow(v.entryId);
    const items = psql(`select coalesce(match_id::text, '-') from items where id in (${v.ids.map(q).join(", ")})`).map(([m]) => m);
    check(conn.closeCode === null && e?.matchId === v.matchId && e.legNo === leg0 && items.every((m) => m === v.matchId), `${tag}: ${first.state} — the raider is still in A with its gear (leg ${e?.legNo}, socket ${conn.closeCode === null ? "open" : `closed ${conn.closeCode}`})`);
    await hostsHearWeb();
    const again = await startCrossing(conn, v.entryId, from, to);
    check(Boolean(again), `${tag}: the gate takes the raider again after the restart (${again?.state ?? "no reserve"})`);
    transit = await until(`${tag}: TRANSIT of the second try`, () => conn.transit, 40_000, 100);
  }
  await until(`${tag}: close 4106`, () => conn.closeCode !== null, 10_000, 100);
  check(conn.closeCode === shared.CLOSE_CODES.TRANSIT && transit.tileKey === to, `${tag}: TRANSIT and close ${conn.closeCode} into ${transit.tileKey} (${transit.hostPath})`);
  const b = await joinTransit(transit);
  check(b.hello.matchId === transit.toMatch, `${tag}: JOINED ${to} on ${b.host} with the transit ticket`);
  await until(`${tag}: arrived`, () => hopsOf(v.entryId).at(-1)?.state === "arrived", 20_000, 500);
  const last = hopsOf(v.entryId).at(-1);
  check(last.state === "arrived" && last.to === to, `${tag}: the hop that crossed is arrived (by ${last.by})`);
  check(roomHost(v.matchId) !== roomHost(transit.toMatch), `${tag}: across hosts — ${roomHost(v.matchId)} → ${roomHost(transit.toMatch)}`);
  v.matchId = transit.toMatch;
  return b;
}

/**
 * 2b. T2 → T1 across hosts with the web killed right after the commit (A sent TRANSIT): B cannot reach W's arrive, the
 * join with the transit ticket fails; after the restart the raider rejoins (rejoinOnly) and lands in B — by its
 * own arrival or B's claim after HOP.ARRIVE_GRACE_MS (a body until the client is back).
 */
async function hopWebDownBeforeArrive(v, conn, from, to) {
  const tag = `hop ${from} → ${to} (web restart between commit and arrive)`;
  log(`2b. ${tag}: ${roomHost(v.matchId)} → ${tileHosts().get(to)}`);
  await sleep(GATE.COOLDOWN_MS + 1_000); // the gate cooldown after the arrival
  const h = await startCrossing(conn, v.entryId, from, to);
  if (!check(Boolean(h), `${tag}: W reserved the hop`)) throw new Error(`${tag}: no reserve`);
  const transit = await until(`${tag}: TRANSIT`, () => conn.transit, 30_000, 50);
  kill("web");
  const downAt = Date.now();
  const st = hopsOf(v.entryId).find((x) => x.hopId === transit.ticket.hopId)?.state;
  check(st === "committed", `${tag}: committed when the web went down (${st}), the raider not yet in B`);
  let early = null;
  try {
    early = await joinTransit(transit);
  } catch (e) {
    log(`  the transit join while W is down: refused (${String(e?.message ?? e).slice(0, 80)})`);
  }
  check(early === null, `${tag}: B does not place the raider without W's arrive`);
  startWeb();
  await webUp();
  log(`  web back after ${Math.round((Date.now() - downAt) / 1000)} s`);
  await hostsHearWeb();
  // The client asks W where it lands (HW §7.6 step 10): committed → a fresh transit ticket into B; arrived (B claimed
  // it) → a rejoin of B's runtime.
  const rj = await until(`${tag}: the rejoin ticket`, async () => {
    const r = await api(v.s, "POST", "/api/world/join", { protocolV: PROTOCOL_V, rejoinOnly: true });
    return r.status === 200 ? r : null;
  }, 60_000, 2000);
  check(rj.json.matchId === transit.toMatch, `${tag}: the rejoin points into B (${rj.json.hex?.tileKey}, ${rj.json.ticket?.hopId ? "transit ticket" : "rejoin ticket"})`);
  const b = await connect(rj.json.hex.hostPath, rj.json.roomId, { ticket: rj.json.ticket, mapHash: rj.json.hex.mapHash });
  b.room.send(C2S.READY, {});
  check(b.hello.matchId === transit.toMatch, `${tag}: JOINED ${to} on ${b.host}`);
  await until(`${tag}: arrived`, () => hopsOf(v.entryId).find((x) => x.hopId === transit.ticket.hopId)?.state === "arrived", 30_000, 500);
  const last = hopsOf(v.entryId).find((x) => x.hopId === transit.ticket.hopId);
  check(last.state === "arrived", `${tag}: the hop is arrived (by ${last.by})`);
  check(roomHost(v.matchId) !== roomHost(transit.toMatch), `${tag}: across hosts — ${roomHost(v.matchId)} → ${roomHost(transit.toMatch)}`);
  v.matchId = transit.toMatch;
  return b;
}

/** 2d. A hop without a fault (back to the T1 next to the green tile). */
async function plainHop(v, conn, from, to) {
  const tag = `hop ${from} → ${to}`;
  log(`2d. ${tag}: ${roomHost(v.matchId)} → ${tileHosts().get(to)}`);
  await sleep(GATE.COOLDOWN_MS + 1_000);
  const h = await startCrossing(conn, v.entryId, from, to);
  if (!check(Boolean(h), `${tag}: W reserved the hop`)) throw new Error(`${tag}: no reserve`);
  const transit = await until(`${tag}: TRANSIT`, () => conn.transit, 30_000, 100);
  const b = await joinTransit(transit);
  await until(`${tag}: arrived`, () => hopsOf(v.entryId).find((x) => x.hopId === transit.ticket.hopId)?.state === "arrived", 20_000, 500);
  check(b.hello.matchId === transit.toMatch && hopsOf(v.entryId).find((x) => x.hopId === transit.ticket.hopId)?.state === "arrived", `${tag}: JOINED on ${b.host}, the hop is arrived`);
  v.matchId = transit.toMatch;
  return b;
}

/** 2e. T1 → the green tile: the move took it at its wipe, the gate leads from blue to green. */
async function hopToGreen(v, conn, from, to) {
  const tag = `hop ${from} → ${to} (blue → green)`;
  const room = await until(`${to}'s room on ${GREEN.id} (its wipe at ${new Date(tileCycleNow(L.byKey.get(to).phase, wnow()).wipeAt - OFFSET).toISOString().slice(11, 19)} real)`, () => runningRoom(to, GREEN.id), 16 * MIN, 3000);
  log(`2e. ${tag}: ${to} runs on ${GREEN.id} (match ${room.slice(0, 8)})`);
  check(tileHosts().get(to) === GREEN.id, `${tag}: world_tiles moved ${to} to ${GREEN.id} at its wipe`);
  // The room opens at its prewarm (TILE.PREWARM_MS); until the old cycle's wipe the gate leads to the old room (too late).
  const startsAt = tileCycleNow(L.byKey.get(to).phase, wnow() + TILE.PREWARM_MS).startsAt;
  await until(`${to}'s new cycle to start`, () => wnow() >= startsAt + 1000, 2 * MIN, 500);
  await sleep(3 * SERVER.ASSIGNMENT_POLL_MS + SERVER.HEARTBEAT_MS); // A's neighbour data names the new room
  const h = await startCrossing(conn, v.entryId, from, to);
  if (!check(Boolean(h), `${tag}: W reserved the hop`)) throw new Error(`${tag}: no reserve`);
  const transit = await until(`${tag}: TRANSIT`, () => conn.transit, 30_000, 100);
  check(transit.hostPath === GREEN.path && transit.toMatch === room, `${tag}: the transit ticket leads to ${transit.hostPath} (the green room)`);
  const b = await joinTransit(transit);
  check(b.hello.matchId === room && b.host === GREEN.id, `${tag}: JOINED ${to} on ${b.host}`);
  await until(`${tag}: arrived`, () => hopsOf(v.entryId).find((x) => x.hopId === transit.ticket.hopId)?.state === "arrived", 20_000, 500);
  check(hopsOf(v.entryId).find((x) => x.hopId === transit.ticket.hopId)?.state === "arrived", `${tag}: the hop is arrived`);
  check(roomHost(v.matchId) !== GREEN.id && roomHost(room) === GREEN.id, `${tag}: from ${roomHost(v.matchId)} (blue) to ${roomHost(room)} (green)`);
  v.matchId = room;
  return b;
}

// ---------------------------------------------------------------- host crashes

let crashes = 0;
/**
 * kill -9 of `victim`, then its boot under the same GAME_SERVER_ID (HW §5.5): its running rooms are voided
 * (void-orphans of its id), each of its tiles reopens on the current cycle as reopen_empty on it; the other
 * host's rooms, tiles and players are untouched; the world map says Restarted · looted on its tiles only.
 */
async function crash(victim, survivor, layout, victimPlayer, survivorPlayer) {
  crashes++;
  const all = tileRooms().filter((r) => r.status === "running");
  const before = all.filter((r) => stable(r));
  const skipped = all.filter((r) => !stable(r) && (r.host === victim.id || r.host === survivor.id)).map((r) => r.tile);
  const victimRooms = before.filter((r) => r.host === victim.id);
  const survivorRooms = before.filter((r) => r.host === survivor.id);
  const reopensBefore = new Set(tileRooms().filter((r) => r.reopen > 0).map((r) => r.matchId));
  log(`${crashes + 2}. ${victim.id} crashes (kill -9) and boots again under the same GAME_SERVER_ID — ${victimRooms.length} room(s)${victimPlayer ? ", the guest's among them" : ", no guest"}${skipped.length ? ` (left out, wiping soon: ${skipped.join(" ")})` : ""}`);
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
    check(entryStatus(victimPlayer.entryId) === "voided", `${tag}: the guest's entry is voided (gear back in the stash)`);
    const mw = await api(victimPlayer.s, "GET", "/api/me/world");
    check(mw.json?.restarted?.tileKey === victimPlayer.tile, `${tag}: the guest's lobby says the server restarted (restarted.tileKey ${mw.json?.restarted?.tileKey ?? "none"})`);
    const rj = await api(victimPlayer.s, "POST", "/api/world/join", { protocolV: PROTOCOL_V, rejoinOnly: true });
    check(rj.status === 409 && rj.json?.message === shared.SERVER_RESTARTED_LABEL, `${tag}: a rejoin hears "${rj.json?.message}"`);
  }
  if (survivorPlayer) check(entryStatus(survivorPlayer.entryId) === "active", `${tag}: the guest on ${survivor.id} is still in the raid`);
  await sleep(SERVER.HEARTBEAT_MS + 2000);
  const hex = await api(null, "GET", `/api/world/hex?server=${WORLD}`);
  const plates = new Map((hex.json?.tiles ?? []).map((t) => [t.k, t.reopenEmpty === true]));
  check(victimRooms.every((b) => plates.get(b.tile) === true), `${tag}: the world map shows Restarted · looted on its tiles`);
  if (crashes === 1) check(survivorRooms.every((b) => plates.get(b.tile) !== true), `${tag}: and not on ${survivor.id}'s`);
}

// ---------------------------------------------------------------- the run

async function main() {
  log(`database ${dbName} (fresh schema), web :${WEB_PORT}, blue hosts ${HOSTS.map((h) => `${h.id} :${h.port} ${h.path}`).join(", ")}, green :${GREEN.port}, world clock +${Math.round(OFFSET / 1000)} s, green tile ${GREEN_TILE}`);
  prepareDb();
  startWeb();
  await webUp();
  log("web up");
  for (const h of HOSTS) startHost(h);
  for (const h of HOSTS) await until(`${h.id} /healthz`, () => ok200(`http://127.0.0.1:${h.port}/healthz`), 240_000, 2000);
  log("blue hosts up (warm before listen)");

  // The layout: every tile on one of the two blue hosts.
  const layout = await until("world_tiles of eu1", () => (tileHosts().size === L.tiles.length ? tileHosts() : null), 120_000);
  const byHost = (id) => [...layout].filter(([, h]) => h === id).map(([k]) => k);
  check(HOSTS.every((h) => byHost(h.id).length > 0) && [...layout.values()].every((h) => HOSTS.some((x) => x.id === h)), `the ${layout.size} tiles laid out over ${HOSTS.map((h) => `${h.id} (${byHost(h.id).length})`).join(" and ")} (WORLD_HOSTS_PER_SERVER=${HOSTS.length})`);
  // The move of one tile to green, as bluegreen.sh move writes it (next_host_id = the twin): it takes the tile at its wipe.
  const blue = HOSTS.find((h) => h.id === layout.get(GREEN_TILE));
  Object.assign(GREEN, { id: `${blue.id}b`, path: `${blue.path}b` });
  const gCycle = tileCycleNow(L.byKey.get(GREEN_TILE).phase, wnow());
  check(gCycle.wipeAt - TILE.PREWARM_MS - wnow() > 30_000, `the move ${GREEN_TILE} ${blue.id} → ${GREEN.id} is scheduled before the tile's next prewarm (${Math.round((gCycle.wipeAt - wnow()) / 1000)} s to its wipe)`);
  psql(`update world_tiles set next_host_id = '${GREEN.id}' where world_id = '${WORLD}' and tile_key = '${GREEN_TILE}'`);
  startHost(GREEN);
  await until(`${GREEN.id} /healthz`, () => ok200(`http://127.0.0.1:${GREEN.port}/healthz`), 240_000, 2000);
  log(`${GREEN.id} up; ${GREEN_TILE} moves to it at its wipe`);

  const running = (host) => tileRooms().filter((r) => r.status === "running" && r.host === host && r.reopen === 0);
  await until("a running room on both blue hosts", () => HOSTS.every((h) => running(h.id).length > 0), 180_000, 2000);
  await sleep(SERVER.HEARTBEAT_MS + 2000);
  const before = tileRooms().filter((r) => r.status === "running");
  for (const h of HOSTS) log(`${h.id}: rooms ${before.filter((r) => r.host === h.id).map((r) => `${r.tile}#${r.cycle}`).join(" ")}`);
  check(before.every((r) => layout.get(r.tile) === r.host), "every room runs on its tile's host (world_tiles.host_id = raids.server_id)");
  check(HOSTS.every((h) => freshBeats(h.id) > 0), "the web hears both hosts (fresh room_heartbeats per GAME_SERVER_ID)");

  // A guest (a first raid: the web puts it on the busiest T1 with time left, HW §8.5, whatever tile it asks for). Its
  // host crashes second: the first crash hits the other host, the one without the guest.
  const t1 = (id) => byHost(id).filter((k) => tierOf(k) === 1);
  const p = await enter(await guest(), t1(HOSTS[0].id)[0] ?? t1(HOSTS[1].id)[0]);
  if (p.error) throw new Error(`PLAY: ${p.error}`);
  const withGuest = HOSTS.find((h) => h.id === p.host);
  const noGuest = HOSTS.find((h) => h !== withGuest);
  log(`guest JOINED ${p.tile} on ${p.host} over WebSocket (match ${p.matchId.slice(0, 8)}, entry ${entryStatus(p.entryId)})`);
  check(entryStatus(p.entryId) === "active", "the guest's entry is active");

  // 1. The web restarts while the rooms run.
  log("1. web restart while the rooms run (kill -9, start again)");
  const steady = tileRooms().filter((r) => r.status === "running" && stable(r));
  kill("web");
  await sleep(SERVER.HEARTBEAT_MS * 2);
  startWeb();
  await webUp();
  await until("heartbeats of both hosts after the web's restart", () => HOSTS.every((h) => freshBeats(h.id) > 0), 120_000, 2000);
  const afterWeb = tileRooms();
  check(steady.every((b) => afterWeb.find((r) => r.matchId === b.matchId)?.status === "running"), `web restart: every room still running (${steady.length}; a host that lost the web for a while voids nothing)`);
  check(entryStatus(p.entryId) === "active", "web restart: the guest is still in the raid");
  check(HOSTS.every((h) => freshBeats(h.id) > 0), "web restart: both hosts heartbeat again");
  await hostsHearWeb();

  // 2. Hops through the gates. The route: a T1 next to the green tile, one of its other T2s on the other blue host.
  const a0 = L0.find((k) => tierOf(k) === 1 && gateNeighbours(L, k).includes(GREEN_TILE) && gateNeighbours(L, k).some((b) => b !== GREEN_TILE && L0.includes(b) && tierOf(b) === 2 && layout.get(b) !== layout.get(k)));
  const b1 = a0 && gateNeighbours(L, a0).find((b) => b !== GREEN_TILE && L0.includes(b) && tierOf(b) === 2 && layout.get(b) !== layout.get(a0));
  if (!check(Boolean(a0 && b1), `the hop route: ${a0} (${layout.get(a0)}) → ${b1} (${layout.get(b1)}) → ${a0} → ${b1} → ${a0} → ${GREEN_TILE} (green)`)) throw new Error("no hop route across the blue hosts");
  const v = await veteran();
  const entered = await enter(v.s, a0, v.entries);
  if (entered.error) throw new Error(`PLAY of the raider: ${entered.error}`);
  check(entered.tile === a0, `the raider PLAYs on ${a0} with its gear (on ${entered.host})`);
  Object.assign(v, { entryId: entered.entryId, matchId: entered.matchId });
  let conn = entered.conn;
  const v0 = voids();
  conn = await hopWebDownBeforeCommit("2a", v, conn, a0, b1);
  checkConserved("after hop a", v, 1);
  conn = await hopWebDownBeforeArrive(v, conn, b1, a0);
  checkConserved("after hop b", v, 2);
  // The freeze comes ~2 s after the kill; A gives the commit up HOP.ABORT_AFTER_MS later: W must be away past both.
  conn = await hopWebDownBeforeCommit("2c", v, conn, a0, b1, GATE.CHANNEL_MS + HOP.ABORT_AFTER_MS, "aborted");
  checkConserved("after hop c", v, 3);
  conn = await plainHop(v, conn, b1, a0);
  checkConserved("after hop d", v, 4);
  await sleep(GATE.COOLDOWN_MS + 1_000);
  conn = await hopToGreen(v, conn, a0, GREEN_TILE);
  checkConserved("after hop e", v, 5);
  const v1 = voids();
  check(v1.rooms === v0.rooms && v1.entries === v0.entries && v1.rooms === 0, `hops: nothing voided (rooms ${v1.rooms}, entries ${v1.entries})`);
  log(`  raid_hops of the raider: ${hopsOf(v.entryId).map((h) => `${h.from}→${h.to} ${h.state}${h.by !== "-" ? `/${h.by}` : ""}`).join(", ")}`);

  // 3. A blue host without the guest crashes; 4. the blue host with the guest crashes.
  await crash(noGuest, withGuest, layout, null, p);
  await crash(withGuest, noGuest, layout, p, null);
  check(entryStatus(v.entryId) === "active", `the raider on ${GREEN.id} is untouched by both blue crashes`);

  await leave(p.room);
  await leave(conn.room);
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
