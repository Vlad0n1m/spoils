// The stand's docker for bluegreen.sh (deploy/scripts/stand/docker-shim.mjs): it answers only the calls
// `bluegreen.sh move` and the refusal of `down` make, from the stand's host processes, and fails loudly on
// anything else, so a command the stand did not foresee can never look done.
//
//   apps/game-server/node_modules/.bin/tsx --test deploy/scripts/stand-docker-shim.test.mjs
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const shim = path.join(here, "stand/docker-shim.mjs");
let server;
let port;
before(async () => {
  server = createServer((q, r) => r.writeHead(q.url === "/healthz" ? 200 : 404).end("{}"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
});
after(() => server.close());

// Asynchronous: the shim's health check calls the /healthz server of this process.
const run = (args, hosts = {}) =>
  new Promise((resolve) => {
    execFile(process.execPath, [shim, ...args], { encoding: "utf8", env: { ...process.env, STAND_SHIM_HOSTS: JSON.stringify(hosts) } }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, out: stdout.trim(), err: stderr.trim() }),
    );
  });
const COMPOSE = ["compose", "--project-directory", "/repo", "-f", "/repo/docker-compose.yml", "--profile", "blue", "--profile", "green", "--profile", "steppe"];

test("compose ps -q names a running stand host, nothing for one the stand does not run", async () => {
  assert.deepEqual(await run([...COMPOSE, "ps", "-a", "-q", "game-h1b"], { "game-h1b": port }), { code: 0, out: "stand-game-h1b", err: "" });
  assert.deepEqual(await run([...COMPOSE, "ps", "-q", "game-h2b"], { "game-h1b": port }), { code: 0, out: "", err: "" });
});

test("inspect: health from the host's /healthz, a fixed image id; an unknown container fails", async () => {
  const fmt = "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}";
  assert.equal((await run(["inspect", "-f", fmt, "stand-game-h1b"], { "game-h1b": port })).out, "healthy");
  assert.equal((await run(["inspect", "-f", fmt, "stand-game-h2b"], { "game-h2b": 1 })).out, "unhealthy");
  assert.equal((await run(["inspect", "-f", "{{.Image}}", "stand-game-h1b"], { "game-h1b": port })).out, "sha256:stand-game-host");
  assert.equal((await run(["inspect", "-f", fmt, "stand-game-h3b"], {})).code, 1);
});

test("docker ps -q: no container carries a game server id", async () => {
  assert.deepEqual(await run(["ps", "-q"]), { code: 0, out: "", err: "" });
});

test("anything else exits 97 and says so (compose stop / up / exec, image tag, run)", async () => {
  for (const args of [
    [...COMPOSE, "stop", "game-h1"],
    [...COMPOSE, "up", "-d", "game-h1b"],
    [...COMPOSE, "exec", "-T", "postgres", "psql"],
    ["image", "tag", "a", "b"],
    ["run", "--rm", "node:20"],
    ["inspect", "-f", "{{.Config.Env}}", "stand-game-h1"],
  ]) {
    const r = await run(args, { "game-h1": port, "game-h1b": port });
    assert.equal(r.code, 97, args.join(" "));
    assert.match(r.err, /not supported on the stand/);
  }
});

test("compose config without the stand's project directory refuses instead of reading the repository's .env", () => {
  const r = spawnSync(process.execPath, [shim, ...COMPOSE, "config", "--format", "json"], { encoding: "utf8", env: { ...process.env, STAND_COMPOSE_DIR: "", STAND_REAL_DOCKER: "" } });
  assert.equal(r.status, 97);
});
