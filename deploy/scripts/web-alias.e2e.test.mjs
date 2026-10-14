// End to end: the game hosts (and cron) reach the web through the compose name `web`, which resolves to
// BOTH web containers (web2 carries the network alias `web`, docker-compose.yml). WEB_API_BASE_URL is
// http://web:3000; this checks that one web container being down — stopped, or up with its port not
// yet listening (a restart in progress) — does not cut a host off the web.
//
// The networks and aliases come from the real docker-compose.yml (`docker compose config`): web, web2
// and a client with the networks and WEB_API_BASE_URL of game-h1. The containers are the game image's
// base (node:20-bookworm-slim) running stand-ins: each web answers its name on :3000; the client calls
// with global fetch like postSigned (apps/game-server/src/net/web-api.ts), one attempt, no retry.
// Needs a docker daemon (pulls node:20-bookworm-slim once); skipped without one locally, required in CI.
//
//   apps/game-server/node_modules/.bin/tsx --test deploy/scripts/web-alias.e2e.test.mjs
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const IMAGE = "node:20-bookworm-slim";
const PROJECT = `spoils-e2e-alias-${process.pid}`;

const daemon = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" });
const haveDocker = daemon.status === 0;
const skip = haveDocker || process.env.CI === "true" ? false : "no docker daemon";

let tmp;
let file;
const compose = (...args) => spawnSync("docker", ["compose", "-p", PROJECT, "-f", file, ...args], { encoding: "utf8", timeout: 240_000 });

// A web stand-in: answers its name; SIGUSR2 closes the listener while the process (and so the container
// and its DNS record) stays up — a container whose server is not listening yet.
const WEB_SERVER = `
const name = process.env.WEB_NAME;
const s = require("node:http").createServer((q, r) => { r.writeHead(200, { "content-type": "text/plain" }); r.end(name); });
s.listen(3000, "0.0.0.0", () => console.log("listening " + name));
process.on("SIGUSR2", () => s.close(() => console.log("closed " + name)));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1 << 30);
`;

/** n sequential calls from the client container, each one fetch like postSigned's single attempt. */
function callWeb(n) {
  const script = `
    (async () => {
      const out = [];
      for (let i = 0; i < ${n}; i++) {
        try {
          const res = await fetch(process.env.WEB_API_BASE_URL + "/api/x", { method: "POST", body: "{}", signal: AbortSignal.timeout(5000) });
          out.push(res.status + " " + (await res.text()));
        } catch (e) {
          out.push("error " + (e.cause?.code ?? e.name));
        }
      }
      console.log(JSON.stringify(out));
    })();`;
  const r = compose("exec", "-T", "client", "node", "-e", script);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

/** Waits until the container's log has `line`. */
function waitLog(svc, line) {
  for (let i = 0; i < 100; i++) {
    if (compose("logs", svc).stdout.includes(line)) return;
    spawnSync("sleep", ["0.2"]);
  }
  assert.fail(`${svc}: no "${line}" in its log`);
}

describe("game host → web through the compose alias `web` (both web containers)", { skip }, () => {
  before(() => {
    assert.ok(haveDocker, `docker daemon required in CI: ${daemon.stderr}`);
    tmp = mkdtempSync(path.join(os.tmpdir(), "spoils-alias-e2e-"));
    writeFileSync(path.join(tmp, ".env"), "");
    const cfg = spawnSync(
      "docker",
      ["compose", "--project-directory", tmp, "-f", path.join(root, "docker-compose.yml"), "--profile", "blue", "config", "--format", "json"],
      { encoding: "utf8" },
    );
    assert.equal(cfg.status, 0, cfg.stderr);
    const real = JSON.parse(cfg.stdout);
    const host = real.services["game-h1"];
    assert.equal(host.environment.WEB_API_BASE_URL, "http://web:3000", "the hosts call the web by its compose name");
    assert.equal(real.services.cron.environment.CRON_BASE_URL, "http://web:3000", "cron too");
    const web = (name, svc) => ({
      image: IMAGE,
      command: ["node", "-e", WEB_SERVER],
      environment: { WEB_NAME: name },
      networks: real.services[svc].networks,
      stop_grace_period: "1s",
    });
    // The same network keys, but this project's own networks: the resolved model names them
    // extract_app / extract_db, which would join a real stack running on this machine.
    const networks = Object.fromEntries(Object.keys(real.networks).map((k) => [k, {}]));
    assert.ok(networks.app && networks.db, "compose networks app and db");
    const model = {
      name: PROJECT,
      networks,
      services: {
        web: web("web", "web"),
        web2: web("web2", "web2"),
        client: {
          image: IMAGE,
          command: ["node", "-e", "setInterval(() => {}, 1 << 30); process.on('SIGTERM', () => process.exit(0));"],
          environment: { WEB_API_BASE_URL: host.environment.WEB_API_BASE_URL },
          networks: host.networks,
          stop_grace_period: "1s",
        },
      },
    };
    file = path.join(tmp, "compose.json"); // JSON is YAML
    writeFileSync(file, JSON.stringify(model, null, 2));
    const up = compose("up", "-d");
    assert.equal(up.status, 0, up.stderr);
    waitLog("web", "listening web");
    waitLog("web2", "listening web2");
  });

  after(() => {
    if (file) compose("down", "-v", "--remove-orphans", "-t", "1");
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  test("both web containers up: every call answered", () => {
    const out = callWeb(12);
    for (const l of out) assert.match(l, /^200 web2?$/, out.join(" | "));
  });

  test("one web container up but not listening (mid-restart): every call reaches the other one", () => {
    for (const [down, upName] of [["web", "web2"], ["web2", "web"]]) {
      const k = compose("kill", "-s", "SIGUSR2", down);
      assert.equal(k.status, 0, k.stderr);
      waitLog(down, `closed ${down}`);
      const out = callWeb(12);
      assert.deepEqual(out, Array(12).fill(`200 ${upName}`), `${down} not listening: ${out.join(" | ")}`);
      const r = compose("restart", "-t", "1", down);
      assert.equal(r.status, 0, r.stderr);
      waitLog(down, `listening ${down}`);
    }
  });

  test("one web container stopped: its name leaves the alias, every call reaches the other one", () => {
    for (const [down, upName] of [["web", "web2"], ["web2", "web"]]) {
      const st = compose("stop", "-t", "1", down);
      assert.equal(st.status, 0, st.stderr);
      const out = callWeb(12);
      assert.deepEqual(out, Array(12).fill(`200 ${upName}`), `${down} stopped: ${out.join(" | ")}`);
      const s = compose("start", down);
      assert.equal(s.status, 0, s.stderr);
      waitLog(down, `listening ${down}`);
    }
  });
});
