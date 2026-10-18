// Test double of `docker` and `psql` for deploy/scripts/*.sh (deploy-scripts.test.mjs). Never touches
// a real daemon or database. State: $FAKE_STATE/state.json; every call is appended to
// $FAKE_STATE/calls.log as one JSON line ({tool, args, stdin?, webTag?, ref?, mode?}).
//
// state.json:
//   compose     the resolved compose model (`docker compose config --format json`)
//   containers  { <service>: { id, running, health, labels, image, env } }   containers of project extract
//   foreign     [{ name, project, service, label, env }]   other running containers (env: { GAME_SERVER_ID })
//   images      { <ref>: <image id> }   local tags; `compose build` gives a ref a new id, `image tag` copies
//   onUp        health a started container gets (default "healthy")
//   migrateExit { <MIGRATE_MODE>: exit }   exit of `compose run ... migrate` (default 0); buildExit
//   rooms       { <server id>: running raids }   inRaid: active raid entries   hops: open raid_hops
//   columns     { <table>: [columns] }   worldTiles: shorthand for world_tiles.host_id / next_host_id
//   heartbeats  { <server id>: fresh room heartbeats }   tileHosts: world_tiles host ids
//   maintenance stored window or null
//   tilesLeft   { <server id>: world_tiles rows on it without a move away }
//   tilesPerHost  ["<host> <n>[ → <next>]", ...]   bluegreen.sh status (world_tiles by host)
//   worldHosts  { <world server id>: world_servers.hosts }   humans: { <server id>: people in its rooms }
//   psqlFail    a regex source: a query matching it fails like a lost connection (exit 2, no output)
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
state.images ??= {};
if (Array.isArray(state.images)) state.images = Object.fromEntries(state.images.map((r) => [r, `sha256:${r}`]));

function log(extra = {}) {
  appendFileSync(path.join(dir, "calls.log"), `${JSON.stringify({ tool, args, ...extra })}\n`);
}

/** The image ref compose would use for a service (WEB_TAG / GAME_*_TAG like the real interpolation). */
function imageRef(svc) {
  const ref = state.compose.services?.[svc]?.image ?? `extract-${svc}`;
  const [repo, tag] = ref.split(":");
  if ((repo === "spoils-web" || repo === "spoils-migrate") && process.env.WEB_TAG) return `${repo}:${process.env.WEB_TAG}`;
  if (repo === "spoils-game" && tag === "blue" && process.env.GAME_BLUE_TAG) return `${repo}:${process.env.GAME_BLUE_TAG}`;
  if (repo === "spoils-game" && tag === "green" && process.env.GAME_GREEN_TAG) return `${repo}:${process.env.GAME_GREEN_TAG}`;
  return ref;
}

function allRunning() {
  const out = [];
  for (const [svc, c] of Object.entries(state.containers ?? {})) {
    if (!c.running) continue;
    out.push({ id: c.id, name: `extract-${svc}-1`, project: "extract", service: svc, labels: c.labels ?? {}, env: c.env ?? {}, c });
  }
  for (const f of state.foreign ?? []) {
    out.push({
      id: `f-${f.name}`,
      name: f.name,
      project: f.project ?? "",
      service: f.service ?? "",
      labels: f.label ? { "spoils.game-server-id": f.label } : {},
      env: f.env ?? {},
      c: { health: "healthy", running: true },
    });
  }
  return out;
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
  const webTag = process.env.WEB_TAG ?? null;
  switch (sub) {
    case "config":
      log();
      // `config --profiles`: every profile the file declares, whatever --profile selected.
      if (tail.includes("--profiles")) {
        const all = new Set(Object.values(state.compose.services ?? {}).flatMap((x) => x.profiles ?? []));
        if (all.size) process.stdout.write(`${[...all].sort().join("\n")}\n`);
        return 0;
      }
      process.stdout.write(JSON.stringify(state.compose));
      return 0;
    case "ps": {
      const all = tail.includes("-a");
      const c = state.containers?.[services[0]];
      if (c && (all || c.running)) process.stdout.write(`${c.id}\n`);
      return 0;
    }
    case "build":
      log({ webTag });
      if ((state.buildExit ?? 0) !== 0) return state.buildExit;
      state.builds = (state.builds ?? 0) + 1;
      for (const svc of services) state.images[imageRef(svc)] = `sha256:build${state.builds}-${svc}`;
      save();
      return 0;
    case "up": {
      for (const svc of services) {
        const ref = imageRef(svc);
        log({ webTag, ref, svc });
        const labels = state.compose.services?.[svc]?.labels ?? {};
        state.containers ??= {};
        state.containers[svc] = { id: `c-${svc}`, running: true, health: state.onUp ?? "healthy", labels, image: state.images[ref] ?? `missing:${ref}` };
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
    case "run": {
      const e = tail.indexOf("-e");
      const mode = e >= 0 ? tail[e + 1].replace(/^MIGRATE_MODE=/, "") : null;
      log({ webTag, mode, ref: imageRef("migrate") });
      return state.migrateExit?.[mode] ?? 0;
    }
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
  if (args[0] === "ps" && args.includes("-q")) {
    const ids = allRunning().map((x) => x.id);
    if (ids.length) process.stdout.write(`${ids.join("\n")}\n`);
    return 0;
  }
  if (args[0] === "image" && args[1] === "inspect") {
    const ref = args[args.length - 1];
    const id = state.images[ref];
    if (!id) return 1;
    if (args.includes("-f")) process.stdout.write(`${id}\n`);
    return 0;
  }
  if (args[0] === "image" && args[1] === "tag") {
    log();
    const [src, dst] = [args[2], args[3]];
    const id = state.images[src] ?? (src.startsWith("sha256:") ? src : null);
    if (!id) return 1;
    state.images[dst] = id;
    save();
    return 0;
  }
  if (args[0] === "inspect") {
    const fi = args.findIndex((a) => a === "-f" || a === "--format");
    const fmt = fi >= 0 ? args[fi + 1] : "";
    const ids = args.slice(fi >= 0 ? fi + 2 : 1);
    const running = allRunning();
    let failed = false;
    for (const id of ids) {
      if (fmt.includes("spoils.game-server-id")) {
        const x = running.find((r) => r.id === id);
        if (!x) continue;
        const env = Object.entries(x.env).map(([k, v]) => `${k}=${v}\t`).join("");
        process.stdout.write(`/${x.name}|${x.project}|${x.service}|${x.labels["spoils.game-server-id"] ?? ""}|${env}\n`);
        continue;
      }
      const c = Object.values(state.containers ?? {}).find((x) => x.id === id);
      if (!c) {
        failed = true;
        continue;
      }
      if (fmt === "{{.Image}}") process.stdout.write(`${c.image ?? ""}\n`);
      else process.stdout.write(`${c.running ? c.health : "exited"}\n`);
    }
    return failed ? 1 : 0;
  }
  log();
  console.error(`fake docker: unsupported ${args.join(" ")}`);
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
  if (state.psqlFail && new RegExp(state.psqlFail).test(sql)) {
    console.error("psql: error: connection to server failed (fake)");
    return 2;
  }
  const out = (v) => process.stdout.write(`${v}\n`);
  const columns = { ...(state.worldTiles ? { world_tiles: ["host_id", "next_host_id"] } : {}), ...(state.columns ?? {}) };
  const ids = (list) => list.split(",").map((s) => s.trim().replace(/^'|'$/g, ""));
  let m;
  if ((m = /table_name = '([a-z_]+)' and column_name in \(([^)]*)\)/.exec(sql))) {
    const have = columns[m[1]] ?? [];
    out(ids(m[2]).filter((x) => have.includes(x)).length);
  } else if ((m = /string_agg\(distinct h[\s\S]*h not in \(([^)]*)\)/.exec(sql))) {
    const known = ids(m[1]);
    const unknown = [...new Set((state.tileHosts ?? []).filter((h) => !known.includes(h)))].sort();
    out(unknown.join(" "));
  } else if ((m = /from world_tiles where host_id in \(([^)]*)\) and \(next_host_id is null or next_host_id in/.exec(sql))) {
    out(ids(m[1]).reduce((n, id) => n + (state.tilesLeft?.[id] ?? 0), 0));
  } else if ((m = /from raids where status = 'running' and server_id in \(([^)]*)\)/.exec(sql))) {
    out(ids(m[1]).reduce((n, id) => n + (state.rooms?.[id] ?? 0), 0));
  } else if ((m = /from raids where status = 'running' and server_id = '([^']*)'/.exec(sql))) {
    out(state.rooms?.[m[1]] ?? 0);
  } else if ((m = /from room_heartbeats where server_id = '([^']*)' and at > now\(\) - interval '(\d+) seconds'/.exec(sql))) {
    out(state.heartbeats?.[m[1]] ?? 0);
  } else if ((m = /select hosts from world_servers where id = '([^']*)'/.exec(sql))) {
    if (state.worldHosts?.[m[1]] != null) out(state.worldHosts[m[1]]);
  } else if (/from world_tiles where world_id = '[^']*' group by host_id/.test(sql)) {
    for (const line of state.tilesPerHost ?? []) out(line);
  } else if (/from room_heartbeats where at > now\(\) - interval '\d+ seconds' group by server_id/.test(sql)) {
    for (const [id, n] of Object.entries(state.heartbeats ?? {})) if (n > 0) out(`${id} ${n} ${state.humans?.[id] ?? 0}`);
  } else if (/from raid_hops where state in \('reserved', 'committed'\)/.test(sql)) {
    out(state.hops ?? 0);
  } else if (/from raids where status = 'running' group by server_id/.test(sql)) {
    for (const [id, n] of Object.entries(state.rooms ?? {})) if (n > 0) out(`${id} ${n}`);
  } else if (/from raid_entries where status = 'active'/.test(sql)) {
    out(state.inRaid ?? 0);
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
