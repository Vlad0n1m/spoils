// Game host map check (HW §5.4, WP-17): every game host in docker-compose.yml has its own
// GAME_SERVER_ID, host port and path, and nginx (deploy/nginx/spoils.conf) routes /<path>/ to that
// port; the web upstream lists both web containers. A duplicate GAME_SERVER_ID is the dangerous one:
// the web voids every room of an id whose newer process boots, so a second process with a live id
// would void the first one's rooms.
// Contract with WP-7 (HEX_WORLD_PLAN §1 WP-7 «Контракт с WP-17»): one world server per compose file,
// ids `<WORLD_SERVER_ID>-h<N>` (blue) / `<WORLD_SERVER_ID>-h<N>b` (green), the id ends with the path
// segment (`eu1-h2b` ↔ `/h2b`); world_tiles.host_id / next_host_id hold exactly these ids.
// The web lays a new world server's tiles out over `<WORLD_SERVER_ID>-h1 … -h<N>` (lib/world/world-state.ts
// defaultTileHosts, N = env WORLD_HOSTS_PER_SERVER of the web, else SERVER.HOSTS = 4): the blue hosts must
// be exactly h1..hN, or tiles land on a host that never starts. Every host carries WORLD_SERVER_ID (without
// it the process runs the Steppe world directory, apps/game-server/src/world/host.ts) equal to its id's
// prefix, and the web's chat server id (SPOILS_WORLD_ID, lib/chat/channels.ts) is the same server.
// The Steppe server of the rollback (service label spoils.colour=steppe, profile steppe) is checked
// apart: its own id and port, nginx upstream game_steppe on that port.
//
//   docker compose --profile blue --profile green --profile steppe config --format json | node deploy/scripts/check-hosts.mjs --compose-json -
//   ... | node deploy/scripts/check-hosts.mjs --compose-json - --list blue     # "service id path port" lines
//   ... | node deploy/scripts/check-hosts.mjs --compose-json - --list steppe   # "service id - port"
//   ... | node deploy/scripts/check-hosts.mjs --compose-json - --list non-game # services without a game server
//
// Options: --compose-json <file|->  (required), --nginx <file> (default deploy/nginx/spoils.conf next
// to this script), --list <colour> (print the hosts of a colour after the check; `non-game`: the
// services that run no game server).
// Exit: 0 ok, 1 problems (listed on stderr), 3 bad input. Plain Node 20, no dependencies.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Host path segment: h<N> (blue) or h<N>b (green). */
const PATH_RE = /^\/h([1-9][0-9]*)(b?)$/;

/**
 * SERVER.HOSTS of packages/shared/src/world-rules.ts (game hosts per world server, HW §5.1), repeated for a
 * VPS without a shared build; deploy-scripts.test.mjs keeps the two equal.
 */
export const SERVER_HOSTS = 4;

/** Hosts per world server the web uses (lib/world/world-state.ts hostsPerServer): WORLD_HOSTS_PER_SERVER, else SERVER_HOSTS. */
export function hostsPerServer(env = {}) {
  const n = Number(env.WORLD_HOSTS_PER_SERVER);
  return Number.isInteger(n) && n >= 1 && n <= 16 ? n : SERVER_HOSTS;
}

/**
 * @typedef {{ service: string, id: string, labelId: string, path: string, labelPath: string,
 *   colour: string, port: number | null, image: string, worldId: string }} GameHost
 */

/**
 * Services that run a game server: the spoils.game-server-id label or a non-empty GAME_SERVER_ID in the
 * environment. An empty GAME_SERVER_ID is not one: `docker compose config` merges env_file into the
 * environment, so with a .env that has the line `GAME_SERVER_ID=` (.env.example) the web containers
 * carry the key too (docker-compose.yml blanks it for them).
 */
function isGameService(s) {
  return "spoils.game-server-id" in (s?.labels ?? {}) || String(s?.environment?.GAME_SERVER_ID ?? "").trim() !== "";
}
function gameServices(compose) {
  return Object.entries(compose?.services ?? {}).filter(([, s]) => isGameService(s));
}

/** Services of the model that run no game server (web, web2, cron, migrate, postgres). */
export function nonGameServices(compose) {
  return Object.entries(compose?.services ?? {})
    .filter(([, s]) => !isGameService(s))
    .map(([name]) => name)
    .sort();
}

/** Sort key of a host path: /h2 < /h2b < /h10 (numeric, so blue and green pair up by position). */
function pathOrder(a, b) {
  const pa = PATH_RE.exec(a.path);
  const pb = PATH_RE.exec(b.path);
  if (pa && pb) return Number(pa[1]) - Number(pb[1]) || pa[2].localeCompare(pb[2]) || a.service.localeCompare(b.service);
  if (pa || pb) return pa ? -1 : 1;
  return a.service.localeCompare(b.service);
}

/** Game hosts (blue / green) of a resolved compose model. The Steppe server is legacyHosts(). */
export function gameHosts(compose) {
  /** @type {GameHost[]} */
  const out = [];
  for (const [service, s] of gameServices(compose)) {
    const env = s.environment ?? {};
    const labels = s.labels ?? {};
    if (labels["spoils.colour"] === "steppe") continue;
    const published = (s.ports ?? []).filter((p) => Number(p.target) === Number(env.GAME_SERVER_PORT ?? 2567));
    out.push({
      service,
      id: String(env.GAME_SERVER_ID ?? "").trim(),
      labelId: String(labels["spoils.game-server-id"] ?? "").trim(),
      path: String(env.GAME_HOST_PATH ?? "").trim(),
      labelPath: String(labels["spoils.host-path"] ?? "").trim(),
      colour: String(labels["spoils.colour"] ?? "").trim(),
      port: published.length === 1 ? Number(published[0].published) : null,
      image: String(s.image ?? ""),
      worldId: String(env.WORLD_SERVER_ID ?? "").trim(),
    });
  }
  // By host number, never by service name: bluegreen.sh move pairs the n-th blue host with the n-th
  // green one, and a name sort puts game-h10 before game-h2 (and game-h10b before game-h1b).
  return out.sort(pathOrder);
}

/** The Steppe server(s) of the rollback (label spoils.colour=steppe): { service, id, labelId, port }. */
export function legacyHosts(compose) {
  const out = [];
  for (const [service, s] of gameServices(compose)) {
    const env = s.environment ?? {};
    const labels = s.labels ?? {};
    if (labels["spoils.colour"] !== "steppe") continue;
    const published = (s.ports ?? []).filter((p) => Number(p.target) === Number(env.GAME_SERVER_PORT ?? 2567));
    out.push({
      service,
      id: String(env.GAME_SERVER_ID ?? "").trim(),
      labelId: String(labels["spoils.game-server-id"] ?? "").trim(),
      port: published.length === 1 ? Number(published[0].published) : null,
    });
  }
  return out;
}

/** Published host ports of the web containers (services whose container port 3000 is published). */
export function webPorts(compose) {
  const ports = [];
  for (const [service, s] of Object.entries(compose?.services ?? {})) {
    if (!/^web\d*$/.test(service)) continue;
    for (const p of s.ports ?? []) if (Number(p.target) === 3000) ports.push(Number(p.published));
  }
  return ports.sort((a, b) => a - b);
}

/** nginx upstream blocks: name → ["host:port", ...]. */
export function nginxUpstreams(text) {
  const out = {};
  const clean = text.replace(/#[^\n]*/g, "");
  for (const m of clean.matchAll(/upstream\s+([A-Za-z0-9_]+)\s*\{([^}]*)\}/g)) {
    out[m[1]] = [...m[2].matchAll(/server\s+([^\s;]+)/g)].map((x) => x[1]);
  }
  return out;
}

/** The host-path regexes of the game server's `location ~ ^/(?<game_host>...)/` blocks. */
export function nginxHostLocations(text) {
  const clean = text.replace(/#[^\n]*/g, "");
  return [...clean.matchAll(/location\s+~\s+(\^\/\(\?<game_host>[^)]*\)\/[^\s{]*)\s*\{/g)].map((m) => m[1]);
}

/** @returns {string[]} problems (empty = ok) */
export function checkHosts(compose, nginxText) {
  const problems = [];
  const hosts = gameHosts(compose);
  if (hosts.length === 0) problems.push("no game host in the compose model (enable the blue and green profiles)");
  const seen = { id: new Map(), path: new Map(), port: new Map() };
  for (const h of hosts) {
    if (!h.id) problems.push(`${h.service}: GAME_SERVER_ID is empty`);
    if (h.labelId !== h.id) problems.push(`${h.service}: label spoils.game-server-id "${h.labelId}" ≠ GAME_SERVER_ID "${h.id}"`);
    if (!PATH_RE.test(h.path)) problems.push(`${h.service}: GAME_HOST_PATH "${h.path}" is not /h<N> or /h<N>b`);
    if (h.labelPath !== h.path) problems.push(`${h.service}: label spoils.host-path "${h.labelPath}" ≠ GAME_HOST_PATH "${h.path}"`);
    if (h.colour !== "blue" && h.colour !== "green") problems.push(`${h.service}: label spoils.colour must be blue or green`);
    else if (PATH_RE.test(h.path) && (PATH_RE.exec(h.path)[2] === "b") !== (h.colour === "green")) {
      problems.push(`${h.service}: path ${h.path} does not match colour ${h.colour} (green paths end in b)`);
    }
    if (h.port == null) problems.push(`${h.service}: needs exactly one published port for the game port`);
    for (const [key, value] of [["id", h.id], ["path", h.path], ["port", h.port]]) {
      if (value == null || value === "") continue;
      const prev = seen[key].get(value);
      if (prev) problems.push(`duplicate ${key === "id" ? "GAME_SERVER_ID" : key} ${value}: ${prev} and ${h.service}`);
      else seen[key].set(value, h.service);
    }
  }
  // WP-7 contract: one world server, id = <server>-<path segment> (world_tiles.host_id holds these).
  const servers = new Set();
  for (const h of hosts) {
    const seg = h.path.replace(/^\//, "");
    if (!h.id || !PATH_RE.test(h.path)) continue;
    if (!h.id.endsWith(`-${seg}`) || h.id.length <= seg.length + 1) {
      problems.push(`${h.service}: GAME_SERVER_ID ${h.id} must be <WORLD_SERVER_ID>-${seg} (WP-7 contract: id ends with the path segment)`);
    } else {
      servers.add(h.id.slice(0, -(seg.length + 1)));
    }
  }
  if (servers.size > 1) problems.push(`game hosts of more than one world server in one compose model: ${[...servers].sort().join(", ")}`);
  // WP-7: WORLD_SERVER_ID makes the process a hex host; it must name the server of its id.
  for (const h of hosts) {
    if (!h.id || !PATH_RE.test(h.path) || !h.id.endsWith(`-${h.path.slice(1)}`)) continue;
    const server = h.id.slice(0, -(h.path.length));
    if (!h.worldId) problems.push(`${h.service}: WORLD_SERVER_ID is empty (the process would run the Steppe world, not hex host ${h.id})`);
    else if (h.worldId !== server) problems.push(`${h.service}: WORLD_SERVER_ID ${h.worldId} ≠ the server of its id ${h.id} (${server})`);
  }
  // 4 hosts per server by tiles (HW §5.1, §5.4): the web assigns tiles to <server>-h1..h<N>.
  const webEnvs = Object.entries(compose?.services ?? {}).filter(([name]) => /^web\d*$/.test(name));
  const perServer = new Set(webEnvs.map(([, w]) => hostsPerServer(w.environment ?? {})));
  if (perServer.size > 1) problems.push(`the web containers disagree on WORLD_HOSTS_PER_SERVER: ${[...perServer].join(", ")}`);
  const want = perServer.size === 1 ? [...perServer][0] : SERVER_HOSTS;
  const bluePaths = hosts.filter((h) => h.colour === "blue").map((h) => h.path);
  const expected = Array.from({ length: want }, (_, i) => `/h${i + 1}`);
  if (hosts.length > 0 && bluePaths.join(" ") !== expected.join(" ")) {
    problems.push(
      `blue hosts are ${bluePaths.join(" ") || "none"}, the web lays tiles out over ${expected.join(" ")} ` +
        `(WORLD_HOSTS_PER_SERVER of the web, else SERVER.HOSTS = ${SERVER_HOSTS}): every tile needs a host that runs`,
    );
  }
  // The chat's server id (WP-14 Global `g:<id>` and the feed `sys:<id>`; unset → eu1) is the hosts' server.
  if (servers.size === 1) {
    const server = [...servers][0];
    for (const [name, w] of webEnvs) {
      // lib/chat/channels.ts chatWorld: lower-cased, [a-z0-9-]{1,16}, else eu1.
      const raw = String(w.environment?.SPOILS_WORLD_ID ?? "").trim().toLowerCase();
      const chat = /^[a-z0-9-]{1,16}$/.test(raw) ? raw : "eu1";
      if (chat !== server) problems.push(`${name}: SPOILS_WORLD_ID ${chat} ≠ the world server of the game hosts (${server}): Global chat and the world feed would name another server`);
    }
  }
  // Each blue host has its green twin (same tiles move between them on a release).
  const blue = hosts.filter((h) => h.colour === "blue").map((h) => h.path);
  const green = hosts.filter((h) => h.colour === "green").map((h) => h.path);
  for (const p of blue) if (!green.includes(`${p}b`)) problems.push(`blue host ${p} has no green twin ${p}b`);
  for (const p of green) if (!blue.includes(p.slice(0, -1))) problems.push(`green host ${p} has no blue twin ${p.slice(0, -1)}`);
  for (const [colour, list] of [["blue", hosts.filter((h) => h.colour === "blue")], ["green", hosts.filter((h) => h.colour === "green")]]) {
    const images = new Set(list.map((h) => h.image));
    if (images.size > 1) problems.push(`${colour} hosts run different images: ${[...images].join(", ")}`);
  }

  const legacy = legacyHosts(compose);
  if (legacy.length > 1) problems.push(`more than one Steppe server: ${legacy.map((l) => l.service).join(", ")}`);
  for (const l of legacy) {
    if (!l.id) problems.push(`${l.service}: GAME_SERVER_ID is empty`);
    if (l.labelId !== l.id) problems.push(`${l.service}: label spoils.game-server-id "${l.labelId}" ≠ GAME_SERVER_ID "${l.id}"`);
    if (l.port == null) problems.push(`${l.service}: needs exactly one published port for the game port`);
    const clashId = hosts.find((h) => h.id === l.id);
    if (clashId) problems.push(`duplicate GAME_SERVER_ID ${l.id}: ${clashId.service} and ${l.service}`);
    const clashPort = hosts.find((h) => h.port === l.port);
    if (clashPort) problems.push(`duplicate port ${l.port}: ${clashPort.service} and ${l.service}`);
  }

  if (nginxText != null) {
    const ups = nginxUpstreams(nginxText);
    const locations = nginxHostLocations(nginxText);
    if (locations.length === 0) problems.push("nginx: no `location ~ ^/(?<game_host>...)/` block for the game hosts");
    for (const h of hosts) {
      const seg = h.path.slice(1);
      const want = `127.0.0.1:${h.port}`;
      const got = ups[`game_${seg}`];
      if (!got) problems.push(`nginx: no upstream game_${seg} for ${h.service}`);
      else if (got.length !== 1 || got[0] !== want) problems.push(`nginx: upstream game_${seg} is ${got.join(" ")}, compose publishes ${want}`);
      for (const re of locations) {
        if (!new RegExp(re).test(`${h.path}/matchmake/joinById/x`)) problems.push(`nginx: location ${re} does not route ${h.path}/`);
      }
    }
    const hostSegs = new Set(hosts.map((h) => `game_${h.path.slice(1)}`));
    for (const name of Object.keys(ups)) {
      if (name === "game_steppe") continue;
      if (name.startsWith("game_") && !hostSegs.has(name)) problems.push(`nginx: upstream ${name} has no game host in compose`);
    }
    // The Steppe server: upstream game_steppe ↔ the compose service, both or neither.
    const steppe = ups.game_steppe;
    if (legacy.length === 1 && legacy[0].port != null) {
      const want = `127.0.0.1:${legacy[0].port}`;
      if (!steppe) problems.push(`nginx: no upstream game_steppe for ${legacy[0].service}`);
      else if (steppe.length !== 1 || steppe[0] !== want) problems.push(`nginx: upstream game_steppe is ${steppe.join(" ")}, compose publishes ${want}`);
    } else if (legacy.length === 0 && steppe) {
      problems.push("nginx: upstream game_steppe but no Steppe server in compose (remove both after the shell switch)");
    }
    const web = webPorts(compose).map((p) => `127.0.0.1:${p}`);
    const webUp = (ups.spoils_web ?? []).slice().sort();
    if (web.length < 2) problems.push(`compose: expected two web containers, found ${web.length}`);
    if (webUp.join(" ") !== web.slice().sort().join(" ")) {
      problems.push(`nginx: upstream spoils_web is [${webUp.join(" ")}], compose publishes [${web.join(" ")}]`);
    }
  }
  return problems;
}

function main(argv) {
  let composePath = null;
  let nginxPath = path.resolve(here, "../nginx/spoils.conf");
  let list = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--compose-json") composePath = argv[++i];
    else if (a === "--nginx") nginxPath = argv[++i];
    else if (a === "--list") list = argv[++i];
    else {
      console.error(`[check-hosts] unknown argument ${a}`);
      return 3;
    }
  }
  if (!composePath) {
    console.error("[check-hosts] --compose-json <file|-> is required");
    return 3;
  }
  let compose;
  try {
    compose = JSON.parse(readFileSync(composePath === "-" ? 0 : composePath, "utf8"));
  } catch (e) {
    console.error(`[check-hosts] cannot read the compose model: ${e.message}`);
    return 3;
  }
  const problems = checkHosts(compose, readFileSync(nginxPath, "utf8"));
  if (problems.length > 0) {
    for (const p of problems) console.error(`[check-hosts] ${p}`);
    return 1;
  }
  if (list === "non-game") {
    for (const name of nonGameServices(compose)) console.log(name);
  } else if (list === "steppe") {
    for (const l of legacyHosts(compose)) console.log(`${l.service} ${l.id} - ${l.port}`);
  } else if (list) {
    for (const h of gameHosts(compose).filter((x) => x.colour === list)) console.log(`${h.service} ${h.id} ${h.path} ${h.port}`);
  } else {
    console.log(`[check-hosts] ok: ${gameHosts(compose).length} game hosts, unique ids, ports and paths; nginx matches`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
