// Test double of `docker` and `psql` for deploy/scripts/*.sh (deploy-scripts.test.mjs). Never touches
// a real daemon or database. State: $FAKE_STATE/state.json; every call is appended to
// $FAKE_STATE/calls.log as one JSON line ({tool, args, stdin?}).
//
// state.json:
//   compose     the resolved compose model (`docker compose config --format json`)
//   containers  { <service>: { id, running, health, labels } }   compose containers of this project
//   foreign     [{ name, gameServerId }]                         running containers of other projects
//   onUp        health a started container gets (default "healthy")
//   migrateCheckExit  exit code of `compose run ... migrate` (default 0)
//   rooms       { <server id>: running raids }   inRaid: active raid entries
//   images      local image refs (`docker image inspect` succeeds for them)
//   worldTiles  whether world_tiles.host_id / next_host_id exist   maintenance: stored window or null
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const tool = process.env.FAKE_TOOL || path.basename(process.argv[1] || "docker");
const dir = process.env.FAKE_STATE;
if (!dir) {
  console.error("FAKE_STATE not set");
  process.exit(90);
}
const file = path.join(dir, "state.json");
const state = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(state, null, 2));
const args = process.argv.slice(2);
const readStdin = () => {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
};

function log(extra = {}) {
  appendFileSync(path.join(dir, "calls.log"), `${JSON.stringify({ tool, args, ...extra })}\n`);
}

function serviceContainer(svc) {
  return state.containers?.[svc];
}

function dockerCompose(rest) {
  // Global flags before the subcommand.
  let i = 0;
  while (i < rest.length && rest[i].startsWith("-")) {
    if (["--project-directory", "-f", "--profile", "-p", "--env-file"].includes(rest[i])) i += 2;
    else i += 1;
  }
  const sub = rest[i];
  const tail = rest.slice(i + 1);
  const services = tail.filter((a, k) => !a.startsWith("-") && !(k > 0 && ["-e", "--format"].includes(tail[k - 1])));
  switch (sub) {
    case "config":
      log();
      process.stdout.write(JSON.stringify(state.compose));
      return 0;
    case "ps": {
      const all = tail.includes("-a");
      const c = serviceContainer(services[0]);
      if (c && (all || c.running)) process.stdout.write(`${c.id}\n`);
      return 0;
    }
    case "build":
      log();
      return state.buildExit ?? 0;
    case "up": {
      log({ webTag: process.env.WEB_TAG ?? null });
      for (const svc of services) {
        const labels = state.compose.services?.[svc]?.labels ?? {};
        state.containers ??= {};
        state.containers[svc] = { id: `c-${svc}`, running: true, health: state.onUp ?? "healthy", labels };
      }
      save();
      return 0;
    }
    case "stop":
      log();
      for (const svc of services) if (state.containers?.[svc]) state.containers[svc].running = false;
      save();
      return 0;
    case "rm":
      log();
      for (const svc of services) delete state.containers?.[svc];
      save();
      return 0;
    case "restart":
      log();
      return 0;
    case "run":
      log();
      return state.migrateCheckExit ?? 0;
    case "exec":
      log({ stdin: readStdin() });
      return 0;
    default:
      log();
      console.error(`fake docker compose: unsupported ${sub}`);
      return 91;
  }
}

function docker() {
  if (args[0] === "compose") return dockerCompose(args.slice(1));
  if (args[0] === "ps") {
    const f = args[args.indexOf("--filter") + 1] ?? "";
    const id = f.replace(/^label=spoils\.game-server-id=/, "");
    const names = [];
    for (const [svc, c] of Object.entries(state.containers ?? {})) {
      if (c.running && c.labels?.["spoils.game-server-id"] === id) names.push(`extract-${svc}-1`);
    }
    for (const x of state.foreign ?? []) if (x.gameServerId === id) names.push(x.name);
    if (names.length) process.stdout.write(`${names.join("\n")}\n`);
    return 0;
  }
  if (args[0] === "image" && args[1] === "inspect") {
    return (state.images ?? []).includes(args[2]) ? 0 : 1;
  }
  if (args[0] === "image" && args[1] === "tag") {
    log();
    state.images = [...new Set([...(state.images ?? []), args[3]])];
    save();
    return 0;
  }
  if (args[0] === "inspect") {
    const cid = args[args.length - 1];
    const c = Object.values(state.containers ?? {}).find((x) => x.id === cid);
    if (!c) return 1;
    process.stdout.write(`${c.running ? c.health : "exited"}\n`);
    return 0;
  }
  log();
  console.error(`fake docker: unsupported ${args[0]}`);
  return 92;
}

function psql() {
  const c = args.indexOf("-c");
  const sql = c >= 0 ? args[c + 1] : null;
  if (sql == null) {
    log({ stdin: readStdin() });
    return state.psqlFileExit ?? 0;
  }
  log({ sql });
  const out = (v) => process.stdout.write(`${v}\n`);
  if (/from raids where status = 'running' and server_id in \(([^)]*)\)/.test(sql)) {
    const ids = RegExp.$1.split(",").map((s) => s.trim().replace(/^'|'$/g, ""));
    out(ids.reduce((n, id) => n + (state.rooms?.[id] ?? 0), 0));
  } else if (/from raids where status = 'running' group by server_id/.test(sql)) {
    for (const [id, n] of Object.entries(state.rooms ?? {})) if (n > 0) out(`${id} ${n}`);
  } else if (/count\(\*\) from raids where status = 'running'/.test(sql)) {
    out(Object.values(state.rooms ?? {}).reduce((a, b) => a + b, 0));
  } else if (/from raid_entries where status = 'active'/.test(sql)) {
    out(state.inRaid ?? 0);
  } else if (/table_name = 'world_tiles'/.test(sql)) {
    out(state.worldTiles ? 2 : 0);
  } else if (/select 1 from economy_params where key = 'maintenance'/.test(sql)) {
    if (state.maintenance) out(1);
  } else if (/from economy_params where key = 'maintenance'/.test(sql)) {
    if (state.maintenance) out(JSON.stringify(state.maintenance));
  } else {
    console.error(`fake psql: unexpected query ${sql}`);
    return 93;
  }
  return 0;
}

process.exitCode = tool === "psql" ? psql() : docker();
