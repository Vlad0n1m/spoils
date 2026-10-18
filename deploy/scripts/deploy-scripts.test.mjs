// WP-17 infrastructure: host map (compose ↔ nginx), the Colyseus endpoint with a host path through the
// nginx rewrite, bluegreen.sh / maintenance.sh against a fake docker and psql (no daemon, no database),
// and the maintenance window numbers against the rules book.
//
//   apps/game-server/node_modules/.bin/tsx --test deploy/scripts/deploy-scripts.test.mjs
import { describe, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkHosts, gameHosts, hostsPerServer, legacyHosts, nginxUpstreams, nonGameServices, SERVER_HOSTS } from "./check-hosts.mjs";
import { MAINTENANCE_MIRROR, parseUtc, planWindow } from "./maintenance-plan.mjs";
import { MAINTENANCE, SERVER } from "../../packages/shared/src/world-rules.ts";
import { hostsPerServer as webHostsPerServer } from "../../apps/web/src/lib/world/world-state.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const nginx = readFileSync(path.join(root, "deploy/nginx/spoils.conf"), "utf8");

/** A compose model shaped like `docker compose --profile blue --profile green config --format json`. */
function model({ server = "eu1", hosts = 4, mutate } = {}) {
  const services = {
    postgres: { image: "postgres:16-alpine" },
    migrate: { image: "spoils-migrate:current", environment: { MIGRATE_MODE: "additive" } },
    web: { image: "spoils-web:current", ports: [{ target: 3000, published: "3000", host_ip: "127.0.0.1" }] },
    web2: { image: "spoils-web:current", ports: [{ target: 3000, published: "3001", host_ip: "127.0.0.1" }] },
    "game-server": {
      image: "spoils-game:steppe",
      profiles: ["steppe"],
      environment: { GAME_SERVER_ID: "world-1", GAME_SERVER_PORT: "2567" },
      labels: { "spoils.game-server-id": "world-1", "spoils.colour": "steppe" },
      ports: [{ target: 2567, published: "2567", host_ip: "127.0.0.1" }],
    },
  };
  for (const colour of ["blue", "green"]) {
    for (let n = 1; n <= hosts; n++) {
      const seg = `h${n}${colour === "green" ? "b" : ""}`;
      services[`game-${seg}`] = {
        image: `spoils-game:${colour}`,
        profiles: [colour],
        environment: { WORLD_SERVER_ID: server, GAME_SERVER_ID: `${server}-${seg}`, GAME_HOST_PATH: `/${seg}`, GAME_SERVER_PORT: "2567" },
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

  test("WP-7 contract: one world server, the id ends with the path segment", () => {
    const m = model({ mutate: (x) => (x.services["game-h2"].environment.GAME_SERVER_ID = x.services["game-h2"].labels["spoils.game-server-id"] = "eu1-x2") });
    assert.match(checkHosts(m, nginx).join("\n"), /game-h2: GAME_SERVER_ID eu1-x2 must be <WORLD_SERVER_ID>-h2/);
    const two = model({
      mutate: (x) => {
        x.services["game-h3b"].environment.GAME_SERVER_ID = x.services["game-h3b"].labels["spoils.game-server-id"] = "us1-h3b";
        x.services["game-h3b"].environment.WORLD_SERVER_ID = "us1";
      },
    });
    assert.match(checkHosts(two, nginx).join("\n"), /more than one world server in one compose model: eu1, us1/);
  });

  test("4 hosts per server by tiles: blue is exactly h1..hN, N = the web's WORLD_HOSTS_PER_SERVER, else SERVER.HOSTS", () => {
    assert.equal(SERVER_HOSTS, SERVER.HOSTS, "check-hosts.mjs SERVER_HOSTS mirrors world-rules.ts SERVER.HOSTS");
    for (const v of [undefined, "", "0", "1", "2", "4", "16", "17", "2.5", "x", " 3 "]) {
      const env = v === undefined ? {} : { WORLD_HOSTS_PER_SERVER: v };
      assert.equal(hostsPerServer(env), webHostsPerServer(env), `WORLD_HOSTS_PER_SERVER=${JSON.stringify(v)}`);
    }
    // Three hosts per colour while the web lays tiles out over four: tiles of eu1-h4 would never open.
    const three = checkHosts(model({ hosts: 3 }), nginx).join("\n");
    assert.match(three, /blue hosts are \/h1 \/h2 \/h3, the web lays tiles out over \/h1 \/h2 \/h3 \/h4/);
    // The web told to use two hosts while compose runs four: the same refusal the other way round.
    const webTwo = model({ mutate: (x) => (x.services.web.environment = x.services.web2.environment = { WORLD_HOSTS_PER_SERVER: "2" }) });
    assert.match(checkHosts(webTwo, nginx).join("\n"), /blue hosts are \/h1 \/h2 \/h3 \/h4, the web lays tiles out over \/h1 \/h2 \(/);
    const split = model({ mutate: (x) => (x.services.web2.environment = { WORLD_HOSTS_PER_SERVER: "2" }) });
    assert.match(checkHosts(split, nginx).join("\n"), /the web containers disagree on WORLD_HOSTS_PER_SERVER: 4, 2/);
    // A gap (h1 h2 h3 h5): tiles of eu1-h4 have no host.
    const gap = model({
      mutate: (x) => {
        for (const seg of ["h4", "h4b"]) {
          const svc = x.services[`game-${seg}`];
          const to = seg.replace("4", "5");
          svc.environment.GAME_SERVER_ID = svc.labels["spoils.game-server-id"] = `eu1-${to}`;
          svc.environment.GAME_HOST_PATH = svc.labels["spoils.host-path"] = `/${to}`;
        }
      },
    });
    assert.match(checkHosts(gap, nginx).join("\n"), /blue hosts are \/h1 \/h2 \/h3 \/h5/);
    assert.deepEqual(checkHosts(model({ mutate: (x) => (x.services.web.environment = x.services.web2.environment = { WORLD_HOSTS_PER_SERVER: "4" }) }), nginx), []);
  });

  test("every host is a hex host of its own server (WORLD_SERVER_ID), and the chat names the same server", () => {
    const none = model({ mutate: (x) => delete x.services["game-h2"].environment.WORLD_SERVER_ID });
    assert.match(checkHosts(none, nginx).join("\n"), /game-h2: WORLD_SERVER_ID is empty \(the process would run the Steppe world, not hex host eu1-h2\)/);
    const other = model({ mutate: (x) => (x.services["game-h3b"].environment.WORLD_SERVER_ID = "eu2") });
    assert.match(checkHosts(other, nginx).join("\n"), /game-h3b: WORLD_SERVER_ID eu2 ≠ the server of its id eu1-h3b \(eu1\)/);
    // SPOILS_WORLD_ID (WP-14 chat) unset → eu1: fine for eu1, a mismatch for eu2.
    assert.deepEqual(checkHosts(model({ mutate: (x) => (x.services.web.environment = { SPOILS_WORLD_ID: "EU1" }) }), nginx), []);
    const chat = model({ mutate: (x) => (x.services.web2.environment = { SPOILS_WORLD_ID: "eu2" }) });
    assert.match(checkHosts(chat, nginx).join("\n"), /web2: SPOILS_WORLD_ID eu2 ≠ the world server of the game hosts \(eu1\)/);
    const eu2 = model({ server: "eu2" });
    const p = checkHosts(eu2, nginx).join("\n");
    assert.match(p, /web: SPOILS_WORLD_ID eu1 ≠ the world server of the game hosts \(eu2\)/);
    assert.deepEqual(checkHosts(model({ server: "eu2", mutate: (x) => (x.services.web.environment = x.services.web2.environment = { SPOILS_WORLD_ID: "eu2" }) }), nginx), []);
  });

  test("the Steppe server of the rollback: its own id and port, nginx game_steppe on that port", () => {
    assert.deepEqual(legacyHosts(model()), [{ service: "game-server", id: "world-1", labelId: "world-1", port: 2567 }]);
    assert.equal(gameHosts(model()).some((h) => h.service === "game-server"), false);
    assert.deepEqual(nginxUpstreams(nginx).game_steppe, ["127.0.0.1:2567"]);
    const clash = model({ mutate: (x) => (x.services["game-server"].ports[0].published = "2571") });
    const p = checkHosts(clash, nginx).join("\n");
    assert.match(p, /duplicate port 2571: game-h1 and game-server/);
    assert.match(p, /upstream game_steppe is 127\.0\.0\.1:2567, compose publishes 127\.0\.0\.1:2571/);
    const dupId = model({ mutate: (x) => (x.services["game-server"].environment.GAME_SERVER_ID = x.services["game-server"].labels["spoils.game-server-id"] = "eu1-h1") });
    assert.match(checkHosts(dupId, nginx).join("\n"), /duplicate GAME_SERVER_ID eu1-h1: game-h1 and game-server/);
    const gone = model({ mutate: (x) => delete x.services["game-server"] });
    assert.match(checkHosts(gone, nginx).join("\n"), /upstream game_steppe but no Steppe server in compose/);
    // Old clients (no host path) and the old iDos game host reach the Steppe server, nothing else.
    const gameBlock = nginx.slice(nginx.indexOf("server_name game.SPOILS_DOMAIN;"));
    assert.match(gameBlock, /location \/matchmake\/ \{[^}]*proxy_pass http:\/\/game_steppe;/);
    assert.match(gameBlock, /location \/ \{[^}]*proxy_pass http:\/\/game_steppe;/);
    const idos = readFileSync(path.join(root, "deploy/nginx/spoils-idos-redirect.conf"), "utf8");
    assert.equal(idos.match(/proxy_pass http:\/\/game_steppe;/g)?.length, 2);
  });

  test("an empty GAME_SERVER_ID is no game server: env_file puts `GAME_SERVER_ID=` of .env on web and web2", () => {
    // `docker compose config` merges env_file into the environment: with the .env.example line the
    // web containers carry the key (docker-compose.yml blanks it for them).
    const m = model({
      mutate: (x) => {
        x.services.web.environment = { GAME_SERVER_ID: "" };
        x.services.web2.environment = { GAME_SERVER_ID: " " };
      },
    });
    assert.deepEqual(checkHosts(m, nginx), []);
    assert.deepEqual(nonGameServices(m), ["migrate", "postgres", "web", "web2"]);
    // A real id on a service without the label still counts (an unlabelled game server).
    const labelless = model({ mutate: (x) => (x.services.web2.environment = { GAME_SERVER_ID: "world-1" }) });
    assert.match(checkHosts(labelless, nginx).join("\n"), /web2: GAME_HOST_PATH "" is not/);
  });

  test("hosts sort by number, so blue and green pair up by position past h9 (h2 ↔ h2b, h10 ↔ h10b)", () => {
    const m = model({ hosts: 11 });
    const order = (colour) => gameHosts(m).filter((h) => h.colour === colour).map((h) => h.path);
    assert.deepEqual(order("blue"), Array.from({ length: 11 }, (_, i) => `/h${i + 1}`));
    assert.deepEqual(order("green"), Array.from({ length: 11 }, (_, i) => `/h${i + 1}b`));
  });

  const composeCli = spawnSync("docker", ["compose", "version"], { encoding: "utf8" });
  // CI (GitHub's ubuntu runner has the compose CLI) must run these; elsewhere they skip without it.
  const composeSkip = composeCli.status === 0 || process.env.CI === "true" ? false : "docker compose CLI not installed";
  test("scripts/ci.sh step \"host map\" passes on the real docker-compose.yml (the exact CI command line)", { skip: composeSkip }, () => {
    const r = spawnSync("bash", [path.join(root, "scripts/ci.sh"), "--only", "host map"], { encoding: "utf8", cwd: root, timeout: 60_000 });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    // Every profile the file declares, the Steppe server's included (its nginx upstream game_steppe
    // fails the check when the profile is left out).
    assert.match(r.stdout, /\[host-map\] profiles: blue green steppe\n/);
    assert.match(r.stdout, /\[check-hosts\] ok: 8 game hosts/);
    assert.match(r.stdout, /== CI step ok: host map/);
  });

  test("host-map.sh on the real docker-compose.yml with a production .env (.env.example, and a Steppe-era GAME_SERVER_ID=world-1)", { skip: composeSkip }, () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "spoils-env-"));
    const steppeEra = path.join(tmp, "env");
    writeFileSync(steppeEra, readFileSync(path.join(root, ".env.example"), "utf8").replace(/^GAME_SERVER_ID=.*$/m, "GAME_SERVER_ID=world-1"));
    // Another world server on this VPS: the chat's SPOILS_WORLD_ID follows WORLD_SERVER_ID by itself.
    const eu2 = path.join(tmp, "env-eu2");
    writeFileSync(eu2, readFileSync(path.join(root, ".env.example"), "utf8").replace(/^WORLD_SERVER_ID=.*$/m, "WORLD_SERVER_ID=eu2"));
    for (const envFile of [path.join(root, ".env.example"), steppeEra, eu2]) {
      const r = spawnSync("bash", [path.join(root, "deploy/scripts/host-map.sh")], {
        encoding: "utf8",
        cwd: root,
        env: { ...process.env, HOST_MAP_ENV_FILE: envFile },
        timeout: 60_000,
      });
      assert.equal(r.status, 0, `${envFile}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /\[check-hosts\] ok: 8 game hosts/);
    }
  });
  test("ci.sh: an unknown --only step is an error, not a green run", () => {
    const r = spawnSync("bash", [path.join(root, "scripts/ci.sh"), "--only", "host-map"], { encoding: "utf8", cwd: root });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /no step named "host-map"/);
  });
  test(
    "the real docker-compose.yml resolves to the same host map (docker compose config)",
    { skip: composeSkip },
    () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "spoils-compose-"));
      writeFileSync(path.join(dir, ".env"), "");
      const r = spawnSync(
        "docker",
        ["compose", "--project-directory", dir, "-f", path.join(root, "docker-compose.yml"), "--profile", "blue", "--profile", "green", "--profile", "steppe", "config", "--format", "json"],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const real = JSON.parse(r.stdout);
      assert.deepEqual(checkHosts(real, nginx), []);
      const ids = gameHosts(real).map((h) => h.id).sort();
      assert.deepEqual(ids, ["eu1-h1", "eu1-h1b", "eu1-h2", "eu1-h2b", "eu1-h3", "eu1-h3b", "eu1-h4", "eu1-h4b"]);
      // Game hosts are behind profiles: a plain `docker compose up` never touches them.
      for (const h of gameHosts(real)) assert.deepEqual(real.services[h.service].profiles, [h.colour]);
      // Both web containers: the direct DSN for LISTEN and the replay volume. Without
      // REPLAY_DISK_BUDGET_GB (this empty .env) REPLAY_DIR is empty: chunks stay in the database, no
      // disk without the emergency purge (WP-13). With the budget: below.
      for (const h of gameHosts(real)) assert.equal(h.worldId, "eu1", `${h.service} WORLD_SERVER_ID`);
      for (const svc of ["web", "web2"]) {
        const env = real.services[svc].environment;
        assert.ok(env.DATABASE_DIRECT_URL, `${svc} DATABASE_DIRECT_URL`);
        // The chat's server id follows the hosts' WORLD_SERVER_ID (WP-14 Global / feed channels).
        assert.equal(env.SPOILS_WORLD_ID, "eu1", `${svc} SPOILS_WORLD_ID`);
        assert.equal(env.REPLAY_DIR, "", `${svc} REPLAY_DIR without a budget`);
        assert.equal(env.REPLAY_DISK_BUDGET_GB, "", `${svc} REPLAY_DISK_BUDGET_GB passed explicitly`);
        assert.ok(real.services[svc].volumes.some((v) => v.target === "/data/replays"), `${svc} replay volume`);
      }
      // Every game host of both colours: CRASH_DIR on the one shared `crash` volume (A-10 reports survive
      // a recreated container); the Steppe image predates the crash reports.
      for (const h of gameHosts(real)) {
        const svc = real.services[h.service];
        assert.equal(svc.environment.CRASH_DIR, "/data/crash", `${h.service} CRASH_DIR`);
        assert.deepEqual(svc.volumes?.map((v) => `${v.type} ${v.source}:${v.target}`), ["volume crash:/data/crash"], `${h.service} crash volume`);
      }
      assert.ok(real.volumes.crash, "the crash volume is declared");
      assert.equal(real.services["game-server"].environment.CRASH_DIR, undefined);
      assert.ok(real.services.web2.networks.app.aliases.includes("web"));
      assert.equal(real.services.migrate.environment.MIGRATE_MODE, "additive");
      // The Steppe server of the rollback: the old service name (its running container is not an
      // orphan), never built, behind the profile steppe, the old id.
      const steppe = real.services["game-server"];
      assert.deepEqual(steppe.profiles, ["steppe"]);
      assert.equal(steppe.image, "spoils-game:steppe");
      assert.equal(steppe.build, undefined);
      assert.equal(steppe.environment.GAME_SERVER_ID, "world-1");
      assert.deepEqual(legacyHosts(real).map((l) => `${l.id} ${l.port}`), ["world-1 2567"]);
      for (const svc of ["web", "web2", "migrate"]) assert.match(real.services[svc].image, /^spoils-(web|migrate):current$/);
    },
  );
  test(
    "replays go to disk only with REPLAY_DISK_BUDGET_GB; REPLAY_VOLUME and CRASH_VOLUME take host paths",
    { skip: composeSkip },
    () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "spoils-compose-"));
      // .env as an operator writes it: the budget, a separate disk, and a stale REPLAY_DIR of WP-13's
      // example (compose's own value wins over env_file).
      writeFileSync(path.join(dir, ".env"), "REPLAY_DISK_BUDGET_GB=200\nREPLAY_VOLUME=/mnt/replays\nCRASH_VOLUME=/srv/spoils-crash\nREPLAY_DIR=/somewhere/else\n");
      const r = spawnSync(
        "docker",
        ["compose", "--project-directory", dir, "-f", path.join(root, "docker-compose.yml"), "--profile", "blue", "config", "--format", "json"],
        { encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const m = JSON.parse(r.stdout);
      for (const svc of ["web", "web2"]) {
        const env = m.services[svc].environment;
        assert.equal(env.REPLAY_DIR, "/data/replays", svc);
        assert.equal(env.REPLAY_DISK_BUDGET_GB, "200", svc);
        assert.deepEqual(m.services[svc].volumes.map((v) => `${v.type} ${v.source}:${v.target}`), ["bind /mnt/replays:/data/replays"], svc);
      }
      for (const svc of ["game-h1", "game-h4"]) {
        assert.deepEqual(m.services[svc].volumes.map((v) => `${v.type} ${v.source}:${v.target}`), ["bind /srv/spoils-crash:/data/crash"], svc);
      }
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
  test("the web upstream fails over on a failed connection only, never on an HTTP status (every nginx file)", () => {
    // The web answers some GETs with 503 on purpose (economy, idos_unavailable): counted as failures with
    // max_fails=1 they marked both containers down — 502 "no live upstreams" for the whole site
    // (e2e: nginx-colyseus.e2e.test.mjs). The iDos redirect file is not in the e2e, so it is checked here.
    const files = readdirSync(path.join(root, "deploy/nginx")).filter((f) => f.endsWith(".conf"));
    let seen = 0;
    for (const f of files) {
      const text = readFileSync(path.join(root, "deploy/nginx", f), "utf8");
      for (const m of text.matchAll(/^\s*proxy_next_upstream\s+([^;]*);/gm)) {
        seen++;
        assert.equal(m[1].trim(), "error timeout", `${f}: proxy_next_upstream ${m[1]}`);
      }
      if (/proxy_pass http:\/\/spoils_web;/.test(text)) assert.match(text, /proxy_next_upstream error timeout;/, `${f}: spoils_web without proxy_next_upstream`);
    }
    assert.ok(seen >= 2, "spoils.conf and spoils-idos-redirect.conf");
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

/** A stored window as `schedule` writes it, `hours` from now (negative: past; -1 = deploying). */
function windowIn(hours) {
  const at = Date.now() + hours * 3_600_000;
  return { at: new Date(at).toISOString(), bannerFrom: new Date(at - 86_400_000).toISOString(), lobbyCloseAt: new Date(at - 55 * 60_000).toISOString() };
}

let state;
let dir;
let runEnv = {}; // extra env of run() for one test; setup() resets it
const WEB_OLD = "sha256:web-old";
function setup(s) {
  runEnv = {};
  dir = mkdtempSync(path.join(os.tmpdir(), "spoils-fake-"));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  mkdirSync(path.join(dir, "proc"));
  const fake = path.join(here, "test-fixtures/fake-docker.mjs");
  for (const tool of ["docker", "psql"]) {
    writeFileSync(path.join(bin, tool), `#!/bin/sh\nFAKE_TOOL=${tool} exec node "${fake}" "$@"\n`);
    chmodSync(path.join(bin, tool), 0o755);
  }
  state = {
    compose: model(),
    containers: { web: { id: "c-web", running: true, health: "healthy", labels: {}, image: WEB_OLD } },
    images: {},
    rooms: {},
    ...s,
  };
  writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  writeFileSync(path.join(dir, "calls.log"), "");
}
const model0 = (mutate) => model({ mutate });
const readState = () => JSON.parse(readFileSync(path.join(dir, "state.json"), "utf8"));
/** A process of this machine (fake /proc) with GAME_SERVER_ID in its environment. */
function fakeProcess(pid, env, cmd) {
  mkdirSync(path.join(dir, "proc", String(pid)));
  writeFileSync(path.join(dir, "proc", String(pid), "environ"), `${Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\0")}\0`);
  writeFileSync(path.join(dir, "proc", String(pid), "cmdline"), `${cmd.split(" ").join("\0")}\0`);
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
      PROC_ROOT: path.join(dir, "proc"),
      MAINTENANCE_READER_URL: "-",
      ...runEnv,
    },
    timeout: 60_000,
  });
  const calls = readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  return { code: r.status, out: `${r.stdout}${r.stderr}`, calls };
}
const composeCalls = (calls, sub) =>
  calls.filter((c) => c.tool === "docker" && c.args[0] === "compose" && c.args.includes(sub)).map((c) => c.args[c.args.length - 1]);
const tags = (calls) => calls.filter((c) => c.args[0] === "image" && c.args[1] === "tag").map((c) => `${c.args[2]} → ${c.args[3]}`);
const running = (svcs, image) =>
  Object.fromEntries(svcs.map((s) => [s, { id: `c-${s}`, running: true, health: "healthy", labels: model().services[s].labels, image }]));
const BLUE = ["game-h1", "game-h2", "game-h3", "game-h4"];
const GREEN = ["game-h1b", "game-h2b", "game-h3b", "game-h4b"];
const WEB = { web: { id: "c-web", running: true, health: "healthy", labels: {}, image: WEB_OLD } };
/** The Steppe container of the old compose file: no spoils.* label, the id only in its environment. */
const STEPPE = { "game-server": { id: "c-game-server", running: true, health: "healthy", labels: {}, env: { GAME_SERVER_ID: "world-1" }, image: "sha256:steppe-game" } };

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

  test("the compose model has every profile `config --profiles` lists (host-map.sh and CI resolve the same set)", () => {
    const r = run("bluegreen.sh", "status");
    assert.equal(r.code, 0, r.out);
    const model = r.calls.filter((c) => c.tool === "docker" && c.args.includes("config") && c.args.includes("json"));
    assert.equal(model.length, 1);
    const profiles = model[0].args.flatMap((a, i, all) => (all[i - 1] === "--profile" ? [a] : []));
    assert.deepEqual(profiles, ["blue", "green", "steppe"]);
    // Without the Steppe service (WP-19) the profile disappears from the model on its own.
    setup({ compose: model0((m) => delete m.services["game-server"]) });
    const r2 = run("bluegreen.sh", "status");
    const m2 = r2.calls.find((c) => c.tool === "docker" && c.args.includes("config") && c.args.includes("json"));
    assert.deepEqual(m2.args.flatMap((a, i, all) => (all[i - 1] === "--profile" ? [a] : [])), ["blue", "green"]);
  });

  test("status lists both colours, the Steppe server, images, game containers and rooms per host", () => {
    const c = running(BLUE);
    c["game-h4"].health = "unhealthy";
    setup({ containers: { ...c, ...WEB, ...STEPPE }, rooms: { "eu1-h1": 3 }, images: { "spoils-web:previous": "sha256:abc" } });
    const r = run("bluegreen.sh", "status");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /game-h1\s+eu1-h1\s+\/h1\s+127\.0\.0\.1:2571\s+healthy/);
    assert.match(r.out, /game-h4\s+eu1-h4\s+\/h4\s+127\.0\.0\.1:2574\s+unhealthy/);
    assert.match(r.out, /game-h2b\s+eu1-h2b\s+\/h2b\s+127\.0\.0\.1:2582\s+stopped/);
    assert.match(r.out, /game-server\s+world-1\s+-\s+127\.0\.0\.1:2567\s+healthy/);
    assert.match(r.out, /web2\s+stopped/);
    assert.match(r.out, /spoils-web:previous\s+abc/);
    assert.match(r.out, /extract-game-server-1 extract game-server world-1/);
    assert.match(r.out, /eu1-h1 3/);
  });

  test("status: tiles per host of this world server (world_tiles, scheduled moves), tiles on unknown hosts, fresh heartbeats", () => {
    setup({
      containers: { ...running(BLUE), ...WEB },
      worldTiles: true,
      columns: { room_heartbeats: ["server_id", "at"] },
      tilesPerHost: ["eu1-h1 7 → eu1-h1b", "eu1-h2 7", "eu1-h3 6", "eu1-h4 7", "eu1-h5 1"],
      heartbeats: { "eu1-h1": 7, "eu1-h2": 7 },
      humans: { "eu1-h1": 12 },
    });
    const r = run("bluegreen.sh", "status");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /tiles per host of eu1 \(world_tiles host_id → next_host_id of a scheduled move\):\n  eu1-h1 7 → eu1-h1b\n  eu1-h2 7/);
    assert.match(r.out, /tiles on hosts outside the host map: eu1-h5 — they never open/);
    assert.doesNotMatch(r.out, /outside the host map:.*eu1-h1b/);
    assert.match(r.out, /hosts the web heard from in the last 30s \(room heartbeats: rooms, people\):\n  eu1-h1 7 12\n  eu1-h2 7 0/);
    // The query is per world server: another server on the same database is not this VPS's.
    const q = r.calls.find((c) => c.tool === "psql" && /from world_tiles where world_id/.test(c.sql ?? ""));
    assert.match(q.sql, /where world_id = 'eu1' group by host_id/);
    // Before 034: nothing about tiles.
    setup({ containers: { ...running(BLUE), ...WEB } });
    assert.doesNotMatch(run("bluegreen.sh", "status").out, /tiles per host/);
  });

  test("up refuses a colour whose host count differs from world_servers.hosts (the web's tile layout); nothing started", () => {
    setup({ columns: { world_servers: ["hosts"] }, worldHosts: { eu1: 3 } });
    const r = run("bluegreen.sh", "up", "green");
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /world server eu1 lays its tiles out over 3 host\(s\) \(world_servers.hosts\), green has 4 in docker-compose.yml/);
    assert.deepEqual(composeCalls(r.calls, "build"), []);
    assert.deepEqual(composeCalls(r.calls, "up"), []);
    // The same count, or no row yet (the first host poll creates it): up goes on.
    setup({ columns: { world_servers: ["hosts"] }, worldHosts: { eu1: 4 } });
    assert.equal(run("bluegreen.sh", "up", "green").code, 0);
    setup({ columns: { world_servers: ["hosts"] } });
    assert.equal(run("bluegreen.sh", "up", "blue").code, 0);
    setup({ columns: { world_servers: ["hosts"] }, psqlFail: "from world_servers" });
    const lost = run("bluegreen.sh", "up", "blue");
    assert.equal(lost.code, 1, lost.out);
    assert.match(lost.out, /database not reachable: cannot read world_servers/);
  });

  describe("up refuses a GAME_SERVER_ID that is alive (HW §5.4); nothing built or started", () => {
    const refused = (r, re) => {
      assert.equal(r.code, 2, r.out);
      assert.match(r.out, re);
      assert.deepEqual(composeCalls(r.calls, "build"), []);
      assert.deepEqual(composeCalls(r.calls, "up"), []);
    };
    test("a labelled container of another compose project (a stand)", () => {
      setup({ foreign: [{ name: "stand-game-h2-1", project: "stand", service: "game-h2", label: "eu1-h2" }] });
      refused(run("bluegreen.sh", "up", "blue"), /GAME_SERVER_ID eu1-h2 is already running in container\(s\) stand-game-h2-1/);
    });
    test("an unlabelled container with the id only in its environment (docker run, an old compose file)", () => {
      setup({ foreign: [{ name: "manual-host", env: { GAME_SERVER_ID: "eu1-h3", NODE_ENV: "production" } }] });
      refused(run("bluegreen.sh", "up", "blue"), /GAME_SERVER_ID eu1-h3 is already running in container\(s\) manual-host/);
    });
    test("a process outside docker with the id in its environment (/proc)", () => {
      setup({});
      fakeProcess(4242, { GAME_SERVER_ID: "eu1-h4", PATH: "/usr/bin" }, "node apps/game-server/dist/index.js");
      fakeProcess(4243, { GAME_SERVER_ID: "eu1-h4x" }, "node other");
      refused(run("bluegreen.sh", "up", "blue"), /GAME_SERVER_ID eu1-h4 is in the environment of a running process on this machine: 4242 node apps\/game-server/);
    });
    test("the web sees it alive: a fresh room heartbeat (another machine on this database)", () => {
      setup({ columns: { room_heartbeats: ["server_id", "at"] }, heartbeats: { "eu1-h1b": 2 } });
      const r = run("bluegreen.sh", "up", "green");
      refused(r, /GAME_SERVER_ID eu1-h1b is alive per the web: 2 room heartbeat\(s\) in the last 30s/);
      // Stale heartbeats with running rooms: a dead process; the boot voids its rooms.
      setup({ columns: { room_heartbeats: ["server_id", "at"] }, rooms: { "eu1-h1b": 4 } });
      assert.equal(run("bluegreen.sh", "up", "green").code, 0);
    });
    test("before WP-7 (no heartbeats): running rooms of the id refuse unless --takeover", () => {
      setup({ rooms: { "eu1-h2": 1 } });
      refused(run("bluegreen.sh", "up", "blue"), /eu1-h2 has 1 running room\(s\) and the database has no heartbeats \(WP-7\)[\s\S]*up --takeover/);
      const r = run("bluegreen.sh", "up", "blue", "--takeover");
      assert.equal(r.code, 0, r.out);
      assert.deepEqual(composeCalls(r.calls, "up"), BLUE);
    });
    test("the Steppe server of the old compose file still runs (unlabelled, same web)", () => {
      setup({ containers: { ...WEB, ...STEPPE } });
      refused(run("bluegreen.sh", "up", "blue"), /outside the host map still runs \(extract-game-server-1 game-server world-1[\s\S]*stop-legacy/);
    });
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

  test("up --previous runs the image down --last kept, without a build", () => {
    setup({ images: {} });
    assert.equal(run("bluegreen.sh", "up", "green", "--previous").code, 2);
    setup({ images: { "spoils-game:previous": "sha256:rel-1", "spoils-game:green": "sha256:rel-2-broken" } });
    const r = run("bluegreen.sh", "up", "green", "--previous");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(tags(r.calls), ["spoils-game:previous → spoils-game:green"]);
    assert.deepEqual(composeCalls(r.calls, "build"), []);
    assert.equal(readState().containers["game-h3b"].image, "sha256:rel-1");
  });

  test("down refuses to stop the last live colour", () => {
    setup({ containers: { ...WEB, ...running(BLUE) } });
    const r = run("bluegreen.sh", "down", "blue");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /last live colour/);
    assert.deepEqual(composeCalls(r.calls, "stop"), []);
  });

  test("down refuses while the colour still runs rooms, then stops it once drained", () => {
    setup({ containers: { ...WEB, ...running(BLUE), ...running(GREEN) }, rooms: { "eu1-h3": 2 } });
    const busy = run("bluegreen.sh", "down", "blue");
    assert.equal(busy.code, 2, busy.out);
    assert.match(busy.out, /still runs 2 room/);
    setup({ containers: { ...WEB, ...running(BLUE), ...running(GREEN) }, rooms: { "eu1-h3b": 5 } });
    const r = run("bluegreen.sh", "down", "blue");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), BLUE);
    assert.deepEqual(tags(r.calls), [], "a compatible release keeps the old release in the other colour's image");
  });

  test("down --last: only with an empty world (players and hops) and no room; tags spoils-game:previous", () => {
    const M = { maintenance: windowIn(-1) };
    setup({ containers: { ...WEB, ...running(BLUE, "sha256:rel-1") }, ...M, inRaid: 3 });
    const r1 = run("bluegreen.sh", "down", "blue", "--last");
    assert.equal(r1.code, 2, r1.out);
    assert.match(r1.out, /3 player\(s\) \/ hop\(s\) still in the world/);
    setup({ containers: { ...WEB, ...running(BLUE, "sha256:rel-1") }, ...M, columns: { raid_hops: ["state"] }, hops: 1 });
    assert.match(run("bluegreen.sh", "down", "blue", "--last").out, /1 player\(s\) \/ hop\(s\)/);
    setup({ containers: { ...WEB, ...running(BLUE, "sha256:rel-1") }, ...M, rooms: { "eu1-h2": 1 } });
    assert.equal(run("bluegreen.sh", "down", "blue", "--last").code, 2);
    setup({ containers: { ...WEB, ...running(BLUE, "sha256:rel-1") }, ...M });
    const r = run("bluegreen.sh", "down", "blue", "--last");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(tags(r.calls), ["sha256:rel-1 → spoils-game:previous"]);
    assert.deepEqual(composeCalls(r.calls, "stop"), BLUE);
  });

  test("move needs WP-7's world_tiles; with it, pairs h1→h1b … in one audited statement", () => {
    setup({ containers: { ...WEB, ...running(BLUE), ...running(GREEN) } });
    const no = run("bluegreen.sh", "move", "blue", "green");
    assert.equal(no.code, 4, no.out);
    assert.match(no.out, /needs WP-7/);
    setup({ containers: { ...WEB, ...running(BLUE), ...running(GREEN) }, worldTiles: true, tileHosts: ["eu1-h1", "eu1-h3"] });
    const r = run("bluegreen.sh", "move", "blue", "green");
    assert.equal(r.code, 0, r.out);
    const sql = r.calls.find((c) => c.tool === "psql" && c.stdin)?.stdin ?? "";
    assert.match(sql, /set local lock_timeout = '2s'/);
    assert.match(sql, /case host_id\s+when 'eu1-h1' then 'eu1-h1b' when 'eu1-h2' then 'eu1-h2b' when 'eu1-h3' then 'eu1-h3b' when 'eu1-h4' then 'eu1-h4b' end/);
    assert.match(sql, /where host_id in \('eu1-h1','eu1-h2','eu1-h3','eu1-h4'\)/);
    assert.match(sql, /'hosts\.move'/);
  });

  test("move refuses world_tiles host ids outside the host map (WP-7 contract), nothing written", () => {
    setup({ containers: { ...WEB, ...running(BLUE), ...running(GREEN) }, worldTiles: true, tileHosts: ["eu1-h1", "h2", "eu1-2"] });
    const r = run("bluegreen.sh", "move", "blue", "green");
    assert.equal(r.code, 3, r.out);
    assert.match(r.out, /hold ids the host map does not know: eu1-2 h2/);
    assert.equal(r.calls.filter((c) => c.tool === "psql" && c.stdin).length, 0);
  });

  test("release refuses before starting anything when the tile move is not available", () => {
    setup({ containers: { ...WEB, ...running(BLUE) } });
    const r = run("bluegreen.sh", "release", "green");
    assert.equal(r.code, 4, r.out);
    assert.deepEqual(composeCalls(r.calls, "up"), []);
  });

  test("restart-host only while every other host of its colour is healthy", () => {
    const c = running(BLUE);
    c["game-h3"].health = "unhealthy";
    setup({ containers: { ...WEB, ...c } });
    const r = run("bluegreen.sh", "restart-host", "game-h2");
    assert.equal(r.code, 2, r.out);
    assert.deepEqual(composeCalls(r.calls, "restart"), []);
    setup({ containers: { ...WEB, ...running(BLUE) } });
    const ok = run("bluegreen.sh", "restart-host", "game-h2");
    assert.equal(ok.code, 0, ok.out);
    assert.deepEqual(composeCalls(ok.calls, "restart"), ["game-h2"]);
  });
});

describe("bluegreen.sh web: candidate → current → previous", () => {
  const order = (r) =>
    r.calls
      .filter((c) => c.tool === "docker" && c.args[0] === "compose")
      .map((c) => `${c.args.slice(c.args.findIndex((a) => ["build", "run", "up"].includes(a))).join(" ")} [${c.webTag ?? "-"}]`);

  test("a failed check restarts nothing and never moves :current (a plain compose up keeps the old web)", () => {
    setup({ migrateExit: { check: 1 }, images: { "spoils-web:current": WEB_OLD, "spoils-migrate:current": "sha256:mig-old" } });
    const bad = run("bluegreen.sh", "web");
    assert.equal(bad.code, 2, bad.out);
    assert.deepEqual(order(bad), ["build migrate web [candidate]", "run --rm --no-deps -e MIGRATE_MODE=check migrate [candidate]"]);
    const s = readState();
    assert.equal(s.images["spoils-web:current"], WEB_OLD);
    assert.equal(s.images["spoils-migrate:current"], "sha256:mig-old");
    assert.equal(s.images["spoils-web:previous"], undefined);
    assert.match(s.images["spoils-web:candidate"], /^sha256:build/);
  });

  test("a deploy: check the candidate, the deployed current becomes previous, web then web2", () => {
    setup({
      images: { "spoils-web:current": WEB_OLD, "spoils-migrate:current": "sha256:mig-old" },
      containers: { ...WEB, web2: { id: "c-web2", running: true, health: "healthy", labels: {}, image: WEB_OLD } },
    });
    const r = run("bluegreen.sh", "web");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(order(r), [
      "build migrate web [candidate]",
      "run --rm --no-deps -e MIGRATE_MODE=check migrate [candidate]",
      "up -d --no-deps --no-build web [-]",
      "up -d --no-deps --no-build web2 [-]",
    ]);
    const s = readState();
    assert.equal(s.images["spoils-web:previous"], WEB_OLD);
    assert.equal(s.images["spoils-migrate:previous"], "sha256:mig-old");
    assert.equal(s.images["spoils-web:current"], s.images["spoils-web:candidate"]);
    assert.equal(s.containers.web2.image, s.images["spoils-web:candidate"]);
  });

  test("a re-run after a deploy that stopped half-way keeps the real previous", () => {
    // current = a build that reached web only; web2 still runs the release before.
    setup({
      images: { "spoils-web:current": "sha256:half", "spoils-web:previous": WEB_OLD, "spoils-migrate:current": "sha256:mig-half" },
      containers: { web: { id: "c-web", running: true, health: "healthy", labels: {}, image: "sha256:half" }, web2: { id: "c-web2", running: true, health: "healthy", labels: {}, image: WEB_OLD } },
    });
    const r = run("bluegreen.sh", "web");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /stopped half-way\): spoils-web:previous kept/);
    assert.equal(readState().images["spoils-web:previous"], WEB_OLD);
  });

  test("the first deploy with this compose file: the running Steppe web becomes :previous and :steppe", () => {
    setup({ images: {} });
    const r = run("bluegreen.sh", "web");
    assert.equal(r.code, 0, r.out);
    const s = readState();
    assert.equal(s.images["spoils-web:previous"], WEB_OLD);
    assert.equal(s.images["spoils-web:steppe"], WEB_OLD);
    // A second hex deploy moves :previous on, :steppe stays.
    s.containers.web2 = { ...s.containers.web, id: "c-web2" };
    writeFileSync(path.join(dir, "state.json"), JSON.stringify(s));
    assert.equal(run("bluegreen.sh", "web").code, 0);
    const s2 = readState();
    assert.equal(s2.images["spoils-web:steppe"], WEB_OLD);
    assert.equal(s2.images["spoils-web:previous"], s.images["spoils-web:current"]);
  });

  test("--rollback: schema check with the previous migrate, :current := :previous, web then web2", () => {
    setup({
      images: { "spoils-web:previous": WEB_OLD, "spoils-migrate:previous": "sha256:mig-old", "spoils-web:current": "sha256:broken", "spoils-migrate:current": "sha256:mig-new" },
    });
    const r = run("bluegreen.sh", "web", "--rollback");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(order(r), [
      "run --rm --no-deps -e MIGRATE_MODE=rollback migrate [previous]",
      "up -d --no-deps --no-build web [-]",
      "up -d --no-deps --no-build web2 [-]",
    ]);
    const s = readState();
    assert.equal(s.images["spoils-web:current"], WEB_OLD);
    assert.equal(s.images["spoils-migrate:current"], "sha256:mig-new", "the migrate image that matches the database stays");
    assert.equal(s.containers.web2.image, WEB_OLD);
    setup({ images: { "spoils-web:previous": WEB_OLD, "spoils-migrate:previous": "sha256:mig-old" }, migrateExit: { rollback: 2 } });
    const refused = run("bluegreen.sh", "web", "--rollback");
    assert.equal(refused.code, 2, refused.out);
    assert.deepEqual(composeCalls(refused.calls, "up"), []);
    setup({ images: {} });
    assert.equal(run("bluegreen.sh", "web", "--rollback").code, 2);
  });
});

describe("the Steppe cut-over (first window) and its rollback", () => {
  const W = windowIn(-1); // deploying: past lobbyCloseAt and at

  test("stop-legacy keeps the Steppe image as spoils-game:steppe, only with an empty world", () => {
    setup({ containers: { ...WEB, ...STEPPE }, inRaid: 2 });
    assert.equal(run("bluegreen.sh", "stop-legacy").code, 2);
    setup({ containers: { ...WEB, ...STEPPE } });
    const r = run("bluegreen.sh", "stop-legacy");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(tags(r.calls), ["sha256:steppe-game → spoils-game:steppe"]);
    assert.deepEqual(composeCalls(r.calls, "stop"), ["game-server"]);
    assert.equal(readState().containers["game-server"], undefined);
  });

  test("rollback-steppe: hex hosts down (empty rooms abandoned), Steppe web and server back", () => {
    const base = { containers: { ...WEB, ...running(BLUE, "sha256:hex-1") }, rooms: { "eu1-h1": 2 }, maintenance: W };
    setup({ ...base, images: { "spoils-web:steppe": WEB_OLD } });
    assert.match(run("bluegreen.sh", "rollback-steppe").out, /no spoils-game:steppe/);
    setup({ ...base, maintenance: null, images: { "spoils-web:steppe": WEB_OLD, "spoils-game:steppe": "sha256:steppe-game" } });
    assert.match(run("bluegreen.sh", "rollback-steppe").out, /no maintenance window/);
    setup({ ...base, inRaid: 1, images: { "spoils-web:steppe": WEB_OLD, "spoils-game:steppe": "sha256:steppe-game" } });
    assert.equal(run("bluegreen.sh", "rollback-steppe").code, 2);
    setup({ ...base, images: { "spoils-web:steppe": WEB_OLD, "spoils-game:steppe": "sha256:steppe-game", "spoils-web:current": "sha256:hex-web" } });
    const r = run("bluegreen.sh", "rollback-steppe");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), BLUE);
    assert.deepEqual(composeCalls(r.calls, "up"), ["web", "web2", "game-server"]);
    const s = readState();
    assert.equal(s.images["spoils-web:current"], WEB_OLD);
    assert.equal(s.containers["game-server"].image, "sha256:steppe-game");
    assert.equal(s.images["spoils-game:previous"], "sha256:hex-1");
    assert.match(r.out, /maintenance\.sh cancel/);
  });
});

/**
 * A web stand-in in its own process (run() blocks this one with spawnSync): GET /ok answers like the
 * maintenance reader, GET /old like a web build without it (404).
 */
async function fakeWeb() {
  const child = spawn(process.execPath, [
    "-e",
    `const s = require("node:http").createServer((q, r) => {
       if (q.url === "/ok") { r.writeHead(200, { "content-type": "application/json" }); r.end('{"phase":"announced","serverTime":1}'); }
       else { r.writeHead(404); r.end("not found"); }
     });
     s.listen(0, "127.0.0.1", () => console.log(s.address().port));`,
  ]);
  const port = await new Promise((resolve, reject) => {
    child.stdout.once("data", (d) => resolve(Number(String(d).trim())));
    child.once("error", reject);
  });
  return { base: `http://127.0.0.1:${port}`, stop: () => child.kill() };
}

describe("maintenance.sh", () => {
  beforeEach(() => setup({}));
  const W = windowIn(-1); // deploying: past lobbyCloseAt and at

  const storedWrites = (calls) => calls.filter((c) => c.tool === "psql" && c.args.includes("-f")).length;
  /** A window stored now + `hours` ahead, as schedule writes it (ISO strings). */
  const stored = (hours) => {
    const at = Date.now() + hours * 3_600_000;
    return { at: new Date(at).toISOString(), bannerFrom: new Date(at - 86_400_000).toISOString(), lobbyCloseAt: new Date(at - 55 * 60_000).toISOString() };
  };

  test("schedule refuses a web without the reader (404) or no web at all: nothing stored; --without-reader stores an announcement", async () => {
    const web = await fakeWeb();
    try {
      const at = new Date(Date.now() + 3 * 86_400_000);
      at.setUTCSeconds(0, 0);
      const iso = at.toISOString().replace(".000Z", "Z");
      for (const url of [`${web.base}/old`, "http://127.0.0.1:9/api/maintenance"]) {
        runEnv = { MAINTENANCE_READER_URL: url };
        const refused = run("maintenance.sh", "schedule", iso);
        assert.equal(refused.code, 2, refused.out);
        assert.match(refused.out, /web reader: (MISSING: .*answers 404|unreachable)/);
        assert.match(refused.out, /not scheduled: the running web does not read the window/);
        assert.equal(storedWrites(refused.calls), 0, "nothing written to economy_params");
      }
      runEnv = { MAINTENANCE_READER_URL: `${web.base}/old` };
      const anyway = run("maintenance.sh", "schedule", iso, "--without-reader");
      assert.equal(anyway.code, 0, anyway.out);
      assert.equal(storedWrites(anyway.calls), 1);
      assert.match(anyway.out, /--without-reader: storing the window anyway\. NO banner and NO lobby close/);
      assert.match(anyway.out, /an announcement only, nothing reads it/);
      runEnv = { MAINTENANCE_READER_URL: `${web.base}/ok` };
      const ok = run("maintenance.sh", "schedule", iso);
      assert.equal(ok.code, 0, ok.out);
      assert.equal(storedWrites(ok.calls), 1);
      assert.match(ok.out, /web reader: ok \(phase announced\)/);
      assert.doesNotMatch(ok.out, /WARNING/);
    } finally {
      web.stop();
    }
  });

  test("status: the phase of the stored window, the reader's phase next to it; a malformed window and a missing reader are loud", async () => {
    const web = await fakeWeb();
    try {
      setup({ maintenance: stored(3) }); // banner on, lobby still open: announced
      runEnv = { MAINTENANCE_READER_URL: `${web.base}/ok` };
      const ok = run("maintenance.sh", "status");
      assert.equal(ok.code, 0, ok.out);
      assert.match(ok.out, /phase by the stored window: announced/);
      assert.match(ok.out, /web reader: ok \(phase announced\)/);
      assert.doesNotMatch(ok.out, /WARNING/);
      setup({ maintenance: stored(0.5) }); // inside the last 55 min: closing — the reader says announced
      runEnv = { MAINTENANCE_READER_URL: `${web.base}/ok` };
      const differ = run("maintenance.sh", "status");
      assert.match(differ.out, /phase by the stored window: closing/);
      assert.match(differ.out, /WARNING: the web reader reports phase announced, the stored window says closing/);
      setup({ maintenance: { at: "2026-11-02T03:00:00.000Z" } });
      runEnv = { MAINTENANCE_READER_URL: "http://127.0.0.1:9/api/maintenance" };
      const bad = run("maintenance.sh", "status");
      assert.equal(bad.code, 0, bad.out);
      assert.match(bad.out, /WARNING: the stored window is malformed: the web reads it as no window/);
      assert.match(bad.out, /web reader: unreachable/);
      assert.match(bad.out, /WARNING: no banner and no lobby close/);
    } finally {
      web.stop();
    }
  });

  test("stop-hosts needs a scheduled window and an empty world", () => {
    setup({ containers: { ...WEB, ...running(BLUE) } });
    const none = run("maintenance.sh", "stop-hosts");
    assert.equal(none.code, 2, none.out);
    assert.match(none.out, /no maintenance window/);
    setup({ containers: { ...WEB, ...running(BLUE) }, maintenance: W, inRaid: 1 });
    const busy = run("maintenance.sh", "stop-hosts");
    assert.equal(busy.code, 2, busy.out);
    assert.match(busy.out, /not empty/);
  });

  test("stop-hosts (hex era): the live colour down with its image as :previous; the new build goes to the other colour", () => {
    setup({ containers: { ...WEB, ...running(GREEN, "sha256:rel-1") }, maintenance: W });
    const r = run("maintenance.sh", "stop-hosts");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), GREEN);
    assert.deepEqual(tags(r.calls), ["sha256:rel-1 → spoils-game:previous"]);
    assert.match(r.out, /Next: bluegreen\.sh web, then bluegreen\.sh up blue \(the release before stays in spoils-game:green and spoils-game:previous\)/);
  });

  test("stop-hosts (the first window): the Steppe server of the old compose file goes down too, its image kept", () => {
    setup({ containers: { ...WEB, ...STEPPE }, maintenance: W, rooms: { "world-1": 3 } });
    const r = run("maintenance.sh", "stop-hosts");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), ["game-server"]);
    assert.deepEqual(tags(r.calls), ["sha256:steppe-game → spoils-game:steppe"]);
    assert.match(r.out, /up blue/);
  });

  test("stop-hosts refuses while both colours have hosts (a release half-way)", () => {
    setup({ containers: { ...WEB, ...running(BLUE), ...running(GREEN) }, maintenance: W });
    const r = run("maintenance.sh", "stop-hosts");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /both colours/);
    assert.deepEqual(composeCalls(r.calls, "stop"), []);
  });

  test("wait-empty: players and hops count, and rooms of the hosts; the Steppe server's empty shards do not", () => {
    setup({ inRaid: 0, rooms: { "world-1": 4 } });
    const r = run("maintenance.sh", "wait-empty", "--timeout-min", "1");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /the world is empty/);
    setup({ rooms: { "eu1-h2": 1 } });
    const busy = run("maintenance.sh", "wait-empty", "--timeout-min", "0");
    assert.equal(busy.code, 1, busy.out);
    assert.match(busy.out, /0 player\(s\) \/ hop\(s\) in the world, 1 room\(s\) on the hosts/);
    setup({ columns: { raid_hops: ["state"] }, hops: 2 });
    assert.match(run("maintenance.sh", "wait-empty", "--timeout-min", "0").out, /2 player\(s\) \/ hop\(s\)/);
  });

  test("schedule refuses short notice without --short-notice and writes nothing", () => {
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString().replace(/\.\d+Z$/, "Z");
    const r = run("maintenance.sh", "schedule", soon);
    assert.equal(r.code, 1, r.out);
    assert.equal(r.calls.filter((c) => c.tool === "psql").length, 0);
  });
});

describe("migrate.sh", () => {
  test("the compose-mode check builds and runs the candidate migrate image, never :current", () => {
    setup({ images: { "spoils-migrate:current": "sha256:mig-live" } });
    const r = spawnSync("bash", [path.join(here, "migrate.sh"), "--check-only"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, FAKE_STATE: dir, DATABASE_URL: "" },
      timeout: 60_000,
    });
    assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
    const calls = readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const compose = calls.filter((c) => c.args[0] === "compose");
    assert.deepEqual(compose.map((c) => [c.args.find((a) => ["build", "run"].includes(a)), c.webTag]), [["build", "candidate"], ["run", "candidate"]]);
    assert.equal(compose[1].mode, "check");
    assert.equal(readState().images["spoils-migrate:current"], "sha256:mig-live");
  });
});

describe("bluegreen.sh down --abandon-empty-rooms", () => {
  test("only with --last; then empty rooms of a release being rolled back do not block", () => {
    setup({ containers: { ...WEB, ...running(GREEN, "sha256:rel-2") }, rooms: { "eu1-h2b": 3 }, maintenance: windowIn(-1) });
    assert.equal(run("bluegreen.sh", "down", "green", "--abandon-empty-rooms").code, 3);
    assert.equal(run("bluegreen.sh", "down", "green", "--last").code, 2);
    const r = run("bluegreen.sh", "down", "green", "--last", "--abandon-empty-rooms");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), GREEN);
  });
});

// ---------------------------------------------------------------- adversarial review (WP-17 prep)

describe("review: a database that does not answer is never an empty world", () => {
  const FAIL_WORLD = "raid_entries";
  test("stop-legacy keeps the Steppe server running", () => {
    setup({ containers: { ...WEB, ...STEPPE }, psqlFail: FAIL_WORLD });
    const r = run("bluegreen.sh", "stop-legacy");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /database not reachable/);
    assert.deepEqual(composeCalls(r.calls, "stop"), []);
    assert.deepEqual(tags(r.calls), []);
  });
  test("down --last --abandon-empty-rooms (the rollback path) stops nothing", () => {
    setup({ containers: { ...WEB, ...running(GREEN, "sha256:rel-2") }, rooms: { "eu1-h2b": 3 }, maintenance: windowIn(-1), psqlFail: FAIL_WORLD });
    const r = run("bluegreen.sh", "down", "green", "--last", "--abandon-empty-rooms");
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), []);
  });
  test("the hop count failing is not 'no hops' (raid_hops exists, its query fails)", () => {
    setup({ containers: { ...WEB, ...STEPPE }, columns: { raid_hops: ["state"] }, psqlFail: "raid_hops where state" });
    const r = run("bluegreen.sh", "stop-legacy");
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), []);
    setup({ containers: { ...WEB, ...STEPPE }, psqlFail: "information_schema" });
    assert.equal(run("bluegreen.sh", "stop-legacy").code, 1, "a failed table lookup is not 'before WP-8'");
  });
  test("rollback-steppe stops no hex host", () => {
    setup({
      containers: { ...WEB, ...running(BLUE, "sha256:hex-1") },
      maintenance: windowIn(-1),
      images: { "spoils-web:steppe": WEB_OLD, "spoils-game:steppe": "sha256:steppe-game" },
      psqlFail: FAIL_WORLD,
    });
    const r = run("bluegreen.sh", "rollback-steppe");
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), []);
    assert.deepEqual(composeCalls(r.calls, "up"), []);
  });
  test("maintenance.sh stop-hosts and wait-empty stop instead of reading 0; status says it does not know", () => {
    setup({ containers: { ...WEB, ...running(BLUE, "sha256:rel-1") }, maintenance: windowIn(-1), psqlFail: FAIL_WORLD });
    const stop = run("maintenance.sh", "stop-hosts");
    assert.equal(stop.code, 1, stop.out);
    assert.deepEqual(composeCalls(stop.calls, "stop"), []);
    const wait = run("maintenance.sh", "wait-empty", "--timeout-min", "5");
    assert.equal(wait.code, 1, wait.out);
    assert.match(wait.out, /database not reachable/);
    setup({ psqlFail: FAIL_WORLD });
    assert.match(run("maintenance.sh", "status").out, /hops in flight: \? \(database not reachable\)/);
  });
  test("up: a failed heartbeat-table lookup refuses instead of falling back to the room count", () => {
    setup({ psqlFail: "information_schema" });
    const r = run("bluegreen.sh", "up", "blue");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /cannot check GAME_SERVER_ID eu1-h1/);
    assert.deepEqual(composeCalls(r.calls, "up"), []);
  });
  test("down (compatible release): a failed room count refuses", () => {
    setup({ containers: { ...WEB, ...running(BLUE), ...running(GREEN) }, psqlFail: "from raids where status" });
    const r = run("bluegreen.sh", "down", "blue");
    assert.equal(r.code, 1, r.out);
    assert.deepEqual(composeCalls(r.calls, "stop"), []);
  });
});

describe("review: the web containers are no game servers, whatever .env carries", () => {
  test("a running web of this project with GAME_SERVER_ID=world-1 from env_file (Steppe-era .env) is not stray", () => {
    const steppeWeb = { web: { ...WEB.web, env: { GAME_SERVER_ID: "world-1", NODE_ENV: "production" } } };
    setup({ containers: { ...steppeWeb } });
    const r = run("bluegreen.sh", "up", "blue");
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(composeCalls(r.calls, "up"), BLUE);
    // stop-legacy (first window): the old web is not "still running outside the host map".
    setup({ containers: { ...steppeWeb, ...STEPPE } });
    const s = run("bluegreen.sh", "stop-legacy");
    assert.equal(s.code, 0, s.out);
    assert.doesNotMatch(run("bluegreen.sh", "status").out, /extract-web-1/);
  });
  test("an unlabelled game server of another project with the same env still refuses", () => {
    setup({ foreign: [{ name: "stand-web-1", project: "stand", service: "web", env: { GAME_SERVER_ID: "eu1-h1" } }] });
    assert.equal(run("bluegreen.sh", "up", "blue").code, 2);
  });
  test("docker-compose.yml blanks GAME_SERVER_ID for the web containers (environment wins over env_file)", () => {
    const text = readFileSync(path.join(root, "docker-compose.yml"), "utf8");
    const web = text.slice(text.indexOf("x-web: &web"), text.indexOf("x-game-host:"));
    assert.match(web, /environment: &web-env[\s\S]*\n    GAME_SERVER_ID: ""\n/);
  });
});

describe("review: a compatible release never stops a colour that still holds tiles", () => {
  test("down refuses while world_tiles keeps a tile on the colour without a move away", () => {
    setup({ containers: { ...WEB, ...running(BLUE), ...running(GREEN) }, worldTiles: true, tilesLeft: { "eu1-h3": 1 } });
    const r = run("bluegreen.sh", "down", "blue");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /1 tile\(s\) of world_tiles stay on blue/);
    assert.deepEqual(composeCalls(r.calls, "stop"), []);
    // Before WP-7 (no world_tiles) and with every tile moved, down goes on.
    setup({ containers: { ...WEB, ...running(BLUE), ...running(GREEN) }, worldTiles: true });
    assert.equal(run("bluegreen.sh", "down", "blue").code, 0);
  });
  test("wait-drained waits for those tiles too and says to move again", () => {
    setup({ containers: { ...WEB, ...running(BLUE), ...running(GREEN) }, worldTiles: true, tilesLeft: { "eu1-h2": 2 } });
    const r = run("bluegreen.sh", "wait-drained", "blue", "--timeout-min", "0");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /2 tile\(s\) stay on it/);
    assert.match(r.out, /move blue green again/);
  });
  test("rollback-steppe refuses while the Steppe id is alive in another container", () => {
    setup({
      containers: { ...WEB },
      foreign: [{ name: "stand-steppe", project: "stand", service: "game-server", env: { GAME_SERVER_ID: "world-1" } }],
      maintenance: windowIn(-1),
      images: { "spoils-web:steppe": WEB_OLD, "spoils-game:steppe": "sha256:steppe-game" },
    });
    const r = run("bluegreen.sh", "rollback-steppe");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /GAME_SERVER_ID world-1 is already running in container\(s\) stand-steppe/);
    assert.deepEqual(composeCalls(r.calls, "up"), []);
  });
});

describe("review: migrate.sh lint catches destructive SQL in every Postgres spelling", () => {
  const lintRun = (sql) => {
    const d = mkdtempSync(path.join(os.tmpdir(), "spoils-lint-"));
    const f = path.join(d, "960_probe.sql");
    writeFileSync(f, sql);
    const r = spawnSync("bash", [path.join(here, "migrate.sh"), "--dry-run", f], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: "postgresql://never-used/x" },
      timeout: 30_000,
    });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };
  for (const [sql, line] of [
    ["alter table users drop nickname;\n", /line 1: alter table users drop nickname/], // COLUMN is optional
    ["alter table users drop if exists nickname;\n", /line 1: alter table users drop if exists nickname/],
    ["ALTER TABLE users\n  DROP COLUMN nickname;\n", /line 1: alter table users drop column nickname/], // over two lines
    ["alter table users rename nickname to nick;\n", /rename nickname to nick/],
    ["alter table raids alter reopen type bigint;\n", /alter reopen type bigint/],
    ["alter table raids alter column reopen set data type bigint;\n", /set data type bigint/],
    ["create table a (id int);\nDROP\n  TABLE users;\n", /line 2: drop table users/],
    ["truncate raids;\n", /truncate raids/],
    ["delete from raids where true;\n", /delete from raids/],
  ]) {
    test(`refused: ${sql.trim().replace(/\s+/g, " ")}`, () => {
      const r = lintRun(sql);
      assert.equal(r.code, 2, r.out);
      assert.match(r.out, line);
      assert.match(r.out, /refused: nothing applied/);
    });
  }
  test("the forms existing migrations use stay allowed (CHECK rewrite, defaults, enum values, comments)", () => {
    const r = lintRun(
      [
        "set lock_timeout = '2s';",
        "alter table pass_unlocks drop constraint if exists pass_unlocks_source;",
        "alter table pass_unlocks add constraint pass_unlocks_source check (source in ('a', 'b'));",
        "alter table raids alter column reopen drop default;",
        "alter table raids alter reopen drop not null;",
        "alter type raid_status add value if not exists 'paused';",
        "create table if not exists t (id int, renamed_at timestamptz); -- drop table t later",
        "update raids set reopen = 0 where reopen is null;",
      ].join("\n"),
    );
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /would apply 960_probe\.sql/);
  });
});

describe("review: web --rollback never puts the Steppe web in front of hex hosts", () => {
  test("right after the first cut-over (:previous = :steppe) it refuses and points to rollback-steppe", () => {
    setup({ images: {} });
    assert.equal(run("bluegreen.sh", "web").code, 0, "the first hex deploy: :previous = :steppe = the Steppe web");
    const r = run("bluegreen.sh", "web", "--rollback");
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /rollback-steppe/);
    assert.deepEqual(composeCalls(r.calls, "up"), []);
    assert.deepEqual(tags(r.calls), []);
    // After a second hex deploy :previous is the first hex web: a web-only rollback is fine again.
    const s = readState();
    s.containers.web2 = { ...s.containers.web, id: "c-web2" };
    writeFileSync(path.join(dir, "state.json"), JSON.stringify(s));
    assert.equal(run("bluegreen.sh", "web").code, 0);
    assert.equal(run("bluegreen.sh", "web", "--rollback").code, 0);
  });
});

describe("review: the last hosts stop only past lobbyCloseAt; a running deploy keeps its window", () => {
  test("stop-hosts, down --last and rollback-steppe refuse while the lobby is open (announced) or the window is malformed", () => {
    for (const [maintenance, re] of [
      [windowIn(5), /window is announced, the lobby is still open/],
      [{ at: "2026-11-02T03:00:00.000Z" }, /malformed/],
    ]) {
      setup({ containers: { ...WEB, ...running(BLUE, "sha256:rel-1") }, maintenance });
      const stop = run("maintenance.sh", "stop-hosts");
      assert.equal(stop.code, 2, stop.out);
      assert.match(stop.out, re);
      assert.deepEqual(composeCalls(stop.calls, "stop"), []);
      const down = run("bluegreen.sh", "down", "blue", "--last");
      assert.equal(down.code, 2, down.out);
      assert.match(down.out, re);
      assert.deepEqual(composeCalls(down.calls, "stop"), []);
      setup({
        containers: { ...WEB, ...running(BLUE, "sha256:hex-1") },
        maintenance,
        images: { "spoils-web:steppe": WEB_OLD, "spoils-game:steppe": "sha256:steppe-game" },
      });
      const back = run("bluegreen.sh", "rollback-steppe");
      assert.equal(back.code, 2, back.out);
      assert.deepEqual(composeCalls(back.calls, "stop"), []);
    }
    setup({ containers: { ...WEB, ...running(BLUE, "sha256:rel-1") } });
    assert.match(run("bluegreen.sh", "down", "blue", "--last").out, /no maintenance window scheduled/);
    // Closing (inside the last 55 min) is enough: the lobby is closed.
    setup({ containers: { ...WEB, ...running(BLUE, "sha256:rel-1") }, maintenance: windowIn(0.5) });
    assert.equal(run("maintenance.sh", "stop-hosts").code, 0);
  });

  test("schedule does not replace a window past lobbyCloseAt without --replace (it would reopen the lobby)", () => {
    const at = new Date(Date.now() + 3 * 86_400_000);
    at.setUTCSeconds(0, 0);
    const iso = at.toISOString().replace(".000Z", "Z");
    for (const hours of [-1, 0.5]) {
      setup({ maintenance: windowIn(hours) });
      const r = run("maintenance.sh", "schedule", iso);
      assert.equal(r.code, 2, r.out);
      assert.match(r.out, /already in phase (deploying|closing)/);
      assert.equal(r.calls.filter((c) => c.tool === "psql" && c.args.includes("-f")).length, 0, "nothing stored");
      const forced = run("maintenance.sh", "schedule", iso, "--replace");
      assert.equal(forced.code, 0, forced.out);
    }
    setup({ maintenance: windowIn(10) }); // announced: banner on, lobby open
    const moved = run("maintenance.sh", "schedule", iso);
    assert.equal(moved.code, 0, moved.out);
    assert.match(moved.out, /already announced is replaced/);
  });
});
