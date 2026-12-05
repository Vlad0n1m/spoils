// `docker` of deploy/scripts/bluegreen.sh on the local stand (deploy/scripts/stand/hosts.mjs): the stand's game
// hosts are plain processes, not containers, so the few docker calls `bluegreen.sh move` and the refusal of
// `bluegreen.sh down` make are answered here; the database (psql) and every check of the script stay real.
//
//   docker compose … config …        the real `docker compose config` on the real docker-compose.yml, from
//                                    STAND_COMPOSE_DIR (a project directory whose .env is .env.example: the
//                                    repository has no .env, compose needs one for env_file);
//   docker compose … ps [-a] -q <s>  "stand-<s>" when the stand runs that host process, else nothing;
//   docker inspect -f <health> <id>  healthy / unhealthy from the host's own /healthz (127.0.0.1:<port>);
//   docker inspect -f {{.Image}} <id>  a fixed id;
//   docker ps -q                     nothing (no container of this machine carries a game server id).
// Anything else exits 97 and says so: no command the stand did not foresee can look done.
// Env: STAND_REAL_DOCKER (the real docker binary), STAND_COMPOSE_DIR, STAND_SHIM_HOSTS ({"game-h1": 2771, …}).
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const hosts = JSON.parse(process.env.STAND_SHIM_HOSTS || "{}");
const refuse = () => {
  console.error(`[stand docker shim] not supported on the stand: docker ${args.join(" ")}`);
  process.exit(97);
};

if (args[0] === "compose") {
  const out = [];
  let i = 1;
  for (; i < args.length && args[i].startsWith("-"); i++) {
    if (args[i] === "--project-directory") {
      out.push(args[i], process.env.STAND_COMPOSE_DIR);
      i++;
    } else if (["-f", "--file", "--profile", "-p", "--project-name", "--env-file"].includes(args[i])) {
      out.push(args[i], args[i + 1]);
      i++;
    } else out.push(args[i]);
  }
  const sub = args[i];
  if (sub === "config") {
    if (!process.env.STAND_COMPOSE_DIR || !process.env.STAND_REAL_DOCKER) refuse();
    const r = spawnSync(process.env.STAND_REAL_DOCKER, ["compose", ...out, ...args.slice(i)], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  }
  if (sub === "ps") {
    const svc = args[args.length - 1];
    if (hosts[svc]) console.log(`stand-${svc}`);
    process.exit(0);
  }
  refuse();
}

if (args[0] === "inspect") {
  const f = args.indexOf("-f");
  const fmt = f >= 0 ? args[f + 1] : "";
  const port = hosts[String(args[args.length - 1]).replace(/^stand-/, "")];
  if (!port) process.exit(1);
  if (/State\.Health/.test(fmt)) {
    const ok = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3000) })
      .then((r) => r.ok)
      .catch(() => false);
    console.log(ok ? "healthy" : "unhealthy");
    process.exit(0);
  }
  if (fmt === "{{.Image}}") {
    console.log("sha256:stand-game-host");
    process.exit(0);
  }
  refuse();
}

if (args[0] === "ps" && args.includes("-q")) process.exit(0);
refuse();
