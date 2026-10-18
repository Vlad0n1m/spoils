// The iDos shell's game server URL (deploy/idos-shell/game-server-url.ts, read by its vite.config.ts; HW §5.4,
// HEX_WORLD_PLAN §1 WP-17): a bare ws(s) origin, because the client adds the host path of the join answer
// itself (apps/web lib/colyseus.ts hostUrl). The same base + path joins what nginx routes (spoils.conf /hN/).
//
//   apps/game-server/node_modules/.bin/tsx --test deploy/scripts/idos-shell-url.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { shellGameServerUrl } from "../idos-shell/game-server-url.ts";
import { nginxHostLocations } from "./check-hosts.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

test("a bare origin passes (a trailing slash is dropped); the default is wss://game.spoils.gg", () => {
  assert.deepEqual(shellGameServerUrl("wss://game.spoils.gg", true), { url: "wss://game.spoils.gg" });
  assert.deepEqual(shellGameServerUrl(" wss://game.spoils.gg/ ", true), { url: "wss://game.spoils.gg" });
  assert.deepEqual(shellGameServerUrl("wss://game.spoils.gg:8443", true), { url: "wss://game.spoils.gg:8443" });
  // Local builds and dev against a local host.
  assert.deepEqual(shellGameServerUrl("ws://localhost:2567", true), { url: "ws://localhost:2567" });
  assert.deepEqual(shellGameServerUrl("ws://127.0.0.1:2571", true), { url: "ws://127.0.0.1:2571" });
  assert.deepEqual(shellGameServerUrl("ws://192.168.1.20:2567", false), { url: "ws://192.168.1.20:2567" });
  const vite = readFileSync(path.join(root, "deploy/idos-shell/vite.config.ts"), "utf8");
  assert.match(vite, /env\("VITE_SPOILS_GAME_SERVER_URL", "wss:\/\/game\.spoils\.gg"\)/);
  assert.match(vite, /shellGameServerUrl\(gameServerUrlRaw, command === "build"\)/);
});

test("a host path in the base is refused: it would double (/h1/h2) and reach no host", () => {
  for (const bad of ["wss://game.spoils.gg/h1", "wss://game.spoils.gg/h2b/", "wss://game.spoils.gg/game"]) {
    const r = shellGameServerUrl(bad, true);
    assert.ok("problem" in r, bad);
    assert.match(r.problem, /bare game server origin .* adds the host path/, bad);
  }
});

test("not ws(s), a query, credentials, and ws:// to a public host in an iDos build are refused", () => {
  assert.match(shellGameServerUrl("https://game.spoils.gg", true).problem, /must be a ws:\/\/ or wss:\/\/ URL/);
  assert.match(shellGameServerUrl("game.spoils.gg", true).problem, /is not a URL/);
  assert.match(shellGameServerUrl("wss://game.spoils.gg/?x=1", true).problem, /no query, fragment or credentials/);
  assert.match(shellGameServerUrl("wss://u:p@game.spoils.gg", true).problem, /no query, fragment or credentials/);
  assert.match(shellGameServerUrl("ws://game.spoils.gg", true).problem, /must be wss:\/\/ for an iDos build/);
  assert.deepEqual(shellGameServerUrl("ws://game.spoils.gg", false), { url: "ws://game.spoils.gg" }, "vite dev");
});

test("base + host path of every compose host is a URL nginx routes to that host", () => {
  const nginx = readFileSync(path.join(root, "deploy/nginx/spoils.conf"), "utf8");
  const locations = nginxHostLocations(nginx).map((re) => new RegExp(re));
  assert.ok(locations.length > 0);
  const base = shellGameServerUrl("wss://game.spoils.gg/", true).url;
  for (const p of ["/h1", "/h2", "/h3", "/h4", "/h1b", "/h2b", "/h3b", "/h4b"]) {
    // apps/web lib/colyseus.ts hostUrl: `${base without trailing slashes}${hostPath}`.
    const url = `${base.replace(/\/+$/, "")}${p}`;
    assert.equal(url, `wss://game.spoils.gg${p}`);
    const pathname = new URL(url).pathname;
    for (const re of locations) assert.ok(re.test(`${pathname}/matchmake/joinById/x`), `${re} routes ${pathname}/`);
  }
});
