// WP-17 infrastructure: host map (compose ↔ nginx), the Colyseus endpoint with a host path through the
// nginx rewrite, bluegreen.sh / maintenance.sh against a fake docker and psql (no daemon, no database),
// and the maintenance window numbers against the rules book.
//
//   apps/game-server/node_modules/.bin/tsx --test deploy/scripts/deploy-scripts.test.mjs
import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkHosts, gameHosts, nginxUpstreams } from "./check-hosts.mjs";
import { MAINTENANCE_MIRROR, parseUtc, planWindow } from "./maintenance-plan.mjs";
import { MAINTENANCE } from "../../packages/shared/src/world-rules.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const nginx = readFileSync(path.join(root, "deploy/nginx/spoils.conf"), "utf8");

/** A compose model shaped like `docker compose --profile blue --profile green config --format json`. */
function model({ server = "eu1", hosts = 4, mutate } = {}) {
  const services = {
    postgres: { image: "postgres:16-alpine" },
    web: { image: "spoils-web:current", ports: [{ target: 3000, published: "3000", host_ip: "127.0.0.1" }] },
    web2: { image: "spoils-web:current", ports: [{ target: 3000, published: "3001", host_ip: "127.0.0.1" }] },
  };
  for (const colour of ["blue", "green"]) {
    for (let n = 1; n <= hosts; n++) {
      const seg = `h${n}${colour === "green" ? "b" : ""}`;
      services[`game-${seg}`] = {
        image: `spoils-game:${colour}`,
        profiles: [colour],
        environment: { GAME_SERVER_ID: `${server}-${seg}`, GAME_HOST_PATH: `/${seg}`, GAME_SERVER_PORT: "2567" },
        labels: { "spoils.game-server-id": `${server}-${seg}`, "spoils.host-path": `/${seg}`, "spoils.colour": colour },
        ports: [{ target: 2567, published: String((colour === "green" ? 2580 : 2570) + n), host_ip: "127.0.0.1" }],
      };
    }
  }
  const m = { name: "extract", services };
  mutate?.(m);
  return m;
}

describe("host map: compose ↔ nginx", () => {
  test("the model of docker-compose.yml passes with deploy/nginx/spoils.conf", () => {
    assert.deepEqual(checkHosts(model(), nginx), []);
    assert.deepEqual(
      gameHosts(model()).filter((h) => h.colour === "blue").map((h) => `${h.id} ${h.path} ${h.port}`),
      ["eu1-h1 /h1 2571", "eu1-h2 /h2 2572", "eu1-h3 /h3 2573", "eu1-h4 /h4 2574"],
    );
  });

  test("a duplicate GAME_SERVER_ID is refused", () => {
    const m = model({
      mutate: (x) => {
        x.services["game-h3"].environment.GAME_SERVER_ID = "eu1-h2";
        x.services["game-h3"].labels["spoils.game-server-id"] = "eu1-h2";
      },
    });
    assert.ok(checkHosts(m, nginx).some((p) => /duplicate GAME_SERVER_ID eu1-h2: game-h2 and game-h3/.test(p)));
  });

  test("empty id, label mismatch, duplicate port, bad path, colour mismatch, missing twin", () => {
    const m = model({
      mutate: (x) => {
        x.services["game-h1"].environment.GAME_SERVER_ID = "";
        x.services["game-h2"].labels["spoils.game-server-id"] = "eu1-hX";
        x.services["game-h3"].ports[0].published = "2572";
        x.services["game-h4b"].environment.GAME_HOST_PATH = "/h4";
        delete x.services["game-h2b"];
      },
    });
    const problems = checkHosts(m, nginx).join("\n");
    assert.match(problems, /game-h1: GAME_SERVER_ID is empty/);
    assert.match(problems, /game-h2: label spoils.game-server-id "eu1-hX"/);
    assert.match(problems, /duplicate port 2572/);
    assert.match(problems, /game-h4b: path \/h4 does not match colour green/);
    assert.match(problems, /blue host \/h2 has no green twin \/h2b/);
  });

  test("nginx must route every host to its compose port, and list both web containers", () => {
    const moved = model({ mutate: (x) => (x.services["game-h2"].ports[0].published = "2592") });
    assert.ok(checkHosts(moved, nginx).some((p) => /upstream game_h2 is 127.0.0.1:2572, compose publishes 127.0.0.1:2592/.test(p)));
    const fiveHosts = model({ hosts: 5 });
    const p5 = checkHosts(fiveHosts, nginx).join("\n");
    assert.match(p5, /no upstream game_h5/);
    assert.match(p5, /does not route \/h5\//);
    const oneWeb = model({ mutate: (x) => delete x.services.web2 });
    assert.match(checkHosts(oneWeb, nginx).join("\n"), /expected two web containers/);
    assert.deepEqual(nginxUpstreams(nginx).spoils_web, ["127.0.0.1:3000", "127.0.0.1:3001"]);
  });

  const composeCli = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
  test(
    "the real docker-compose.yml resolves to the same host map (docker compose config)",
    { skip: composeCli.status === 0 ? false : "docker compose CLI not installed" },
    () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "spoils-compose-"));
      writeFileSync(path.join(dir, ".env"), "");
      const r = spawnSync(
        "docker",
        ["compose", "--project-directory", dir, "-f", path.join(root, "docker-compose.yml"), "--profile", "blue", "--profile", "green", "config", "--format", "json"],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const real = JSON.parse(r.stdout);
      assert.deepEqual(checkHosts(real, nginx), []);
      const ids = gameHosts(real).map((h) => h.id).sort();
      assert.deepEqual(ids, ["eu1-h1", "eu1-h1b", "eu1-h2", "eu1-h2b", "eu1-h3", "eu1-h3b", "eu1-h4", "eu1-h4b"]);
      // Game hosts are behind profiles: a plain `docker compose up` never touches them.
      for (const h of gameHosts(real)) assert.deepEqual(real.services[h.service].profiles, [h.colour]);
      // Both web containers: the direct DSN for LISTEN and the replay volume.
      for (const svc of ["web", "web2"]) {
        const env = real.services[svc].environment;
        assert.ok(env.DATABASE_DIRECT_URL, `${svc} DATABASE_DIRECT_URL`);
        assert.equal(env.REPLAY_DIR, "/data/replays");
        assert.ok(real.services[svc].volumes.some((v) => v.target === "/data/replays"), `${svc} replay volume`);
      }
      assert.ok(real.services.web2.networks.app.aliases.includes("web"));
      assert.equal(real.services.migrate.environment.MIGRATE_MODE, "additive");
    },
  );
});

describe("Colyseus endpoint with a host path through nginx (HW §5.4)", () => {
  const req = createRequire(path.join(root, "apps/web/package.json"));
  const { Client } = req("colyseus.js");
  // The two location regexes and their rewrite, as nginx applies them.
  const rewrite = /rewrite \^\/h\[1-4\]b\?\(\/\.\*\)\$ \$1 break;/;
  test("spoils.conf strips the host segment with one rewrite in both game locations", () => {
    assert.equal(nginx.match(new RegExp(rewrite.source, "g"))?.length, 2);
  });
  const strip = (p) => p.replace(/^\/h[1-4]b?(\/.*)$/, "$1");
  for (const seg of ["h1", "h4", "h2b"]) {
    test(`colyseus.js 0.16 keeps /${seg} for matchmaking and the room socket`, () => {
      const client = new Client(`wss://game.example.gg/${seg}`);
      const http = new URL(client.getHttpEndpoint("matchmake/joinById/r1"));
      assert.equal(http.origin, "https://game.example.gg");
      assert.equal(http.pathname, `/${seg}/matchmake/joinById/r1`);
      assert.match(http.pathname, /^\/(?<game_host>h[1-4]b?)\/matchmake\//);
      assert.equal(strip(http.pathname), "/matchmake/joinById/r1");
      const ws = new URL(client.buildEndpoint({ processId: "p1", roomId: "r1" }, { sessionId: "s1" }));
      assert.equal(ws.protocol, "wss:");
      assert.equal(ws.pathname, `/${seg}/p1/r1`);
      assert.equal(strip(ws.pathname), "/p1/r1");
      assert.equal(ws.searchParams.get("sessionId"), "s1");
    });
  }
});

describe("maintenance window (HW §15)", () => {
  test("the VPS-side numbers mirror MAINTENANCE of the rules book", () => {
    assert.equal(MAINTENANCE_MIRROR.BANNER_BEFORE_MS, MAINTENANCE.BANNER_BEFORE_MS);
    assert.equal(MAINTENANCE_MIRROR.LOBBY_CLOSE_BEFORE_MS, MAINTENANCE.LOBBY_CLOSE_BEFORE_MS);
  });
  test("timeline and refusals", () => {
    const now = parseUtc("2026-10-14T12:00:00Z");
    const ok = planWindow(parseUtc("2026-11-02T03:00:00Z"), now);
    assert.deepEqual(ok, {
      at: "2026-11-02T03:00:00.000Z",
      bannerFrom: "2026-11-01T03:00:00.000Z",
      lobbyCloseAt: "2026-11-02T02:05:00.000Z",
      problems: [],
      shortNotice: false,
    });
    assert.match(planWindow(parseUtc("2026-10-15T03:00:00Z"), now).problems[0], /less than 24 hours/);
    const short = planWindow(parseUtc("2026-10-15T03:00:00Z"), now, { shortNotice: true });
    assert.deepEqual(short.problems, []);
    assert.equal(short.bannerFrom, "2026-10-14T12:00:00.000Z");
    assert.match(planWindow(parseUtc("2026-10-14T12:30:00Z"), now, { shortNotice: true }).problems[0], /less than 55 minutes/);
    assert.match(planWindow(parseUtc("2026-10-14T11:00:00Z"), now).problems[0], /past/);
    assert.equal(parseUtc("2026-11-02 03:00"), null);
    assert.equal(parseUtc("2026-11-02T03:00:00+03:00"), null);
  });
});

// ---------------------------------------------------------------- scripts against fake docker / psql

let state;
let dir;
function setup(s) {
  dir = mkdtempSync(path.join(os.tmpdir(), "spoils-fake-"));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const fake = path.join(here, "test-fixtures/fake-docker.mjs");
  for (const tool of ["docker", "psql"]) {
    writeFileSync(path.join(bin, tool), `#!/bin/sh\nFAKE_TOOL=${tool} exec node "${fake}" "$@"\n`);
    chmodSync(path.join(bin, tool), 0o755);
  }
  state = { compose: model(), containers: { web: { id: "c-web", running: true, health: "healthy", labels: {} } }, rooms: {}, ...s };
  writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(path.join(dir, "calls.log"), "");
}
function run(script, ...args) {
  writeFileSync(path.join(dir, "calls.log"), ""); // the calls of this run only
  const r = spawnSync("bash", [path.join(here, script), ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
      FAKE_STATE: dir,
      DATABASE_URL: "postgresql://fake/extract",
      HEALTH_TIMEOUT_S: "4",
      POLL_S: "1",
    },
    timeout: 60_000,
  });
  const calls = readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { code: r.status, out: `${r.stdout}${r.stderr}`, calls };
}
const composeCalls = (calls, sub) =>
  calls.filter((c) => c.tool === "docker" && c.args[0] === "compose" && c.args.includes(sub)).map((c) => c.args[c.args.length - 1]);
const running = (svcs) => Object.fromEntries(svcs.map((s) => [s, { id: `c-${s}`, running: true, health: "healthy", labels: model().services[s].labels }]));
const BLUE = ["game-h1", "game-h2", "game-h3", "game-h4"];
const GREEN = ["game-h1b", "game-h2b", "game-h3b", "game-h4b"];

describe("bluegreen.sh", () => {
  beforeEach(() => setup({}));

  test("up blue: builds once from game-h1, then starts h1..h4 one by one without dependencies", () => {
    const r = run("bluegreen.sh", "up", "blue");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(composeCalls(r.calls, "build"), ["game-h1"]);
    assert.deepEqual(composeCalls(r.calls, "up"), BLUE);
    for (const c of r.calls.filter((x) => x.args.includes("up"))) {
      assert.ok(c.args.includes("--no-deps") && c.args.includes("--no-build"), c.args.join(" "));
    }
  });

  test("status lists both colours, their health and the running rooms per host", () => {
    const c = running(BLUE);
    c["game-h4"].health = "unhealthy";
    setup({ containers: { ...c, web: { id: "c-web", running: true, health: "healthy", labels: {} } }, rooms: { "eu1-h1": 3 } });
    const r = run("bluegreen.sh", "status");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /game-h1\s+eu1-h1\s+\/h1\s+127\.0\.0\.1:2571\s+healthy/);
    assert.match(r.out, /game-h4\s+eu1-h4\s+\/h4\s+127\.0\.0\.1:2574\s+unhealthy/);
    assert.match(r.out, /game-h2b\s+eu1-h2b\s+\/h2b\s+127\.0\.0\.1:2582\s+stopped/);
    assert.match(r.out, /web2\s+stopped/);
    assert.match(r.out, /eu1-h1 3/);
  });

  test("up refuses an id that is already running anywhere on the machine (nothing built or started)", () => {
    setup({ foreign: [{ name: "stand-game-h2-1", gameServerId: "eu1-h2" }] });
    const r = run("bluegreen.sh", "up", "blue");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /GAME_SERVER_ID eu1-h2 is already running \(stand-game-h2-1/);
    assert.deepEqual(composeCalls(r.calls, "build"), []);
    assert.deepEqual(composeCalls(r.calls, "up"), []);
  });

  test("up stops at the first host that does not turn healthy", () => {
    setup({ onUp: "starting" });
    const r = run("bluegreen.sh", "up", "green");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /game-h1b not healthy/);
    assert.deepEqual(composeCalls(r.calls, "up"), ["game-h1b"]);
  });

  test("up refuses a broken host map (duplicate id in compose)", () => {
    setup({
      compose: model({
        mutate: (x) => {
          x.services["game-h4"].environment.GAME_SERVER_ID = "eu1-h1";
          x.services["game-h4"].labels["spoils.game-server-id"] = "eu1-h1";
        },
      }),
    });
    const r = run("bluegreen.sh", "up", "blue");
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /duplicate GAME_SERVER_ID eu1-h1/);
    assert.deepEqual(composeCalls(r.calls, "up"), []);
  });

  test("down refuses to stop the last live colour", () => {
    setup({ containers: { ...running(BLUE) } });
    const r = run("bluegreen.sh", "down", "blue");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /last live colour/);
    assert.deepEqual(composeCalls(r.calls, "stop"), []);
  });

  test("down refuses while the colour still runs rooms, then stops it once drained", () => {
    setup({ containers: { ...running(BLUE), ...running(GREEN) }, rooms: { "eu1-h3": 2 } });
    const busy = run("bluegreen.sh", "down", "blue");
    assert.equal(busy.code, 2, busy.out);
    assert.match(busy.out, /still runs 2 room/);
    setup({ containers: { ...running(BLUE), ...running(GREEN) }, rooms: { "eu1-h3b": 5 } });
    const r = run("bluegreen.sh", "down", "blue");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), BLUE);
  });

  test("down --last only with an empty world", () => {
    setup({ containers: { ...running(BLUE) }, inRaid: 3 });
    const r = run("bluegreen.sh", "down", "blue", "--last");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /3 player\(s\) still in a raid/);
    setup({ containers: { ...running(BLUE) }, inRaid: 0 });
    assert.equal(run("bluegreen.sh", "down", "blue", "--last").code, 0);
  });

  test("move needs WP-7's world_tiles; with it, pairs h1→h1b … in one audited statement", () => {
    setup({ containers: { ...running(BLUE), ...running(GREEN) } });
    const no = run("bluegreen.sh", "move", "blue", "green");
    assert.equal(no.code, 4, no.out);
    assert.match(no.out, /needs WP-7/);
    setup({ containers: { ...running(BLUE), ...running(GREEN) }, worldTiles: true });
    const r = run("bluegreen.sh", "move", "blue", "green");
    assert.equal(r.code, 0, r.out);
    const sql = r.calls.find((c) => c.tool === "psql" && c.stdin)?.stdin ?? "";
    assert.match(sql, /set local lock_timeout = '2s'/);
    assert.match(sql, /case host_id\s+when 'eu1-h1' then 'eu1-h1b' when 'eu1-h2' then 'eu1-h2b' when 'eu1-h3' then 'eu1-h3b' when 'eu1-h4' then 'eu1-h4b' end/);
    assert.match(sql, /where host_id in \('eu1-h1','eu1-h2','eu1-h3','eu1-h4'\)/);
    assert.match(sql, /'hosts\.move'/);
  });

  test("release refuses before starting anything when the tile move is not available", () => {
    setup({ containers: { ...running(BLUE) } });
    const r = run("bluegreen.sh", "release", "green");
    assert.equal(r.code, 4, r.out);
    assert.deepEqual(composeCalls(r.calls, "up"), []);
  });

  test("restart-host only while every other host of its colour is healthy", () => {
    const c = running(BLUE);
    c["game-h3"].health = "unhealthy";
    setup({ containers: c });
    const r = run("bluegreen.sh", "restart-host", "game-h2");
    assert.equal(r.code, 2, r.out);
    assert.deepEqual(composeCalls(r.calls, "restart"), []);
    setup({ containers: running(BLUE) });
    const ok = run("bluegreen.sh", "restart-host", "game-h2");
    assert.equal(ok.code, 0, ok.out);
    assert.deepEqual(composeCalls(ok.calls, "restart"), ["game-h2"]);
  });

  test("web: migrate --check with the new image first; a drift restarts nothing", () => {
    setup({ migrateCheckExit: 1 });
    const bad = run("bluegreen.sh", "web");
    assert.equal(bad.code, 2, bad.out);
    assert.deepEqual(composeCalls(bad.calls, "up"), []);
    setup({ containers: { web: { id: "c-web", running: true, health: "healthy", labels: {} } } });
    const r = run("bluegreen.sh", "web");
    assert.equal(r.code, 0, r.out);
    const order = r.calls
      .filter((c) => c.tool === "docker" && c.args[0] === "compose")
      .map((c) => c.args.slice(c.args.findIndex((a) => ["build", "run", "up"].includes(a))).join(" "));
    assert.deepEqual(order, ["build migrate web", "run --rm --no-deps -e MIGRATE_MODE=check migrate", "up -d --no-deps --no-build web", "up -d --no-deps --no-build web2"]);
  });

  test("web keeps the running image as :previous; --rollback returns to it one container at a time, no build", () => {
    setup({ images: ["spoils-web:current"] });
    const r = run("bluegreen.sh", "web");
    assert.equal(r.code, 0, r.out);
    assert.ok(r.calls.some((c) => c.args.join(" ") === "image tag spoils-web:current spoils-web:previous"));
    const back = run("bluegreen.sh", "web", "--rollback");
    assert.equal(back.code, 0, back.out);
    const ups = back.calls.filter((c) => c.args.includes("up"));
    assert.deepEqual(ups.map((c) => [c.args[c.args.length - 1], c.webTag]), [["web", "previous"], ["web2", "previous"]]);
    assert.equal(back.calls.filter((c) => c.args.includes("build") || c.args.includes("run")).length, 0);
    setup({ images: [] });
    assert.equal(run("bluegreen.sh", "web", "--rollback").code, 2);
  });
});

describe("maintenance.sh", () => {
  beforeEach(() => setup({}));

  test("stop-hosts needs a scheduled window and an empty world", () => {
    setup({ containers: running(BLUE) });
    const none = run("maintenance.sh", "stop-hosts");
    assert.equal(none.code, 2, none.out);
    assert.match(none.out, /no maintenance window/);
    setup({ containers: running(BLUE), maintenance: { at: "2026-11-02T03:00:00.000Z" }, inRaid: 1 });
    const busy = run("maintenance.sh", "stop-hosts");
    assert.equal(busy.code, 2, busy.out);
    assert.match(busy.out, /not empty/);
    setup({ containers: running(BLUE), maintenance: { at: "2026-11-02T03:00:00.000Z" } });
    const r = run("maintenance.sh", "stop-hosts");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), BLUE);
  });

  test("wait-empty returns once nobody is in a raid and no room runs", () => {
    setup({ inRaid: 0, rooms: {} });
    const r = run("maintenance.sh", "wait-empty", "--timeout-min", "1");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /the world is empty/);
  });

  test("schedule refuses short notice without --short-notice and writes nothing", () => {
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString().replace(/\.\d+Z$/, "Z");
    const r = run("maintenance.sh", "schedule", soon);
    assert.equal(r.code, 1, r.out);
    assert.equal(r.calls.filter((c) => c.tool === "psql").length, 0);
  });
});
