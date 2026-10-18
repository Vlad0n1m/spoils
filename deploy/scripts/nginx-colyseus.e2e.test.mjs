// End to end through the real nginx (HW §5.4, WP-17): deploy/nginx/spoils.conf in nginx:1.28-alpine over
// TLS, real Colyseus 0.16 game hosts (the game server's own @colyseus/core + ws-transport,
// test-fixtures/colyseus-host.cjs) and the web's colyseus.js 0.16 (test-fixtures/colyseus-client.cjs).
// A player joins by id through /h1 and /h4b (nginx strips the host segment for /matchmake and for the
// room socket), drops abnormally, reconnects with the token (POST /hN/matchmake/reconnect, then the
// socket with ?sessionId&reconnectionToken); a client without a host path reaches the Steppe server;
// /hN/healthz; a host with nothing behind it answers 502; the web behind the two-container upstream:
// the web's deliberate GET 503s (economy, idos_unavailable) reach the client as they are and never take a
// container out of the upstream (no "no live upstreams"), and one web container gone stays invisible
// (proxy_next_upstream error timeout).
//
// The config is the committed file with only the domain placeholder, the certificate (self-signed,
// generated here) and the addresses of the upstreams under test replaced; each replacement must match
// exactly once, so a changed spoils.conf fails here instead of testing something else.
// nginx 1.28 is the VPS's version (docs/IDOS_EDITION.md §9.0.1; `nginx -t` of every committed file on it:
// nginx-conf.e2e.test.mjs); NGINX_E2E_IMAGE overrides the image.
// Needs a docker daemon (pulls the image once); skipped without one locally, required in CI.
//
//   apps/game-server/node_modules/.bin/tsx --test deploy/scripts/nginx-colyseus.e2e.test.mjs
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const IMAGE = process.env.NGINX_E2E_IMAGE || "nginx:1.28-alpine";
const NAME = `spoils-e2e-nginx-${process.pid}`;

const daemon = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" });
const haveDocker = daemon.status === 0;
const skip = haveDocker || process.env.CI === "true" ? false : "no docker daemon";
// Linux reaches the host through the bridge gateway (host-gateway): the hosts listen on every
// interface there. Docker Desktop / OrbStack forward host.docker.internal to the host's loopback.
const BIND = process.platform === "linux" ? "0.0.0.0" : "127.0.0.1";
const UPSTREAM_HOST = "host.docker.internal";

const children = [];
let tmp;
let port;
let rooms;
let processIds;
const webHits = { web1: [], web2: [] };
const worldHexHits = [];
const webs = {};

/** A game host stand-in; resolves with {port, roomId, processId}. */
function startHost(id) {
  const child = spawn(process.execPath, [path.join(here, "test-fixtures/colyseus-host.cjs"), id, BIND], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  return new Promise((resolve, reject) => {
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    child.stdout.once("data", (d) => resolve(JSON.parse(String(d).trim().split("\n")[0])));
    child.once("exit", (code) => reject(new Error(`host ${id} exited ${code}: ${err}`)));
  });
}

/** GET routes the web answers with 503 on purpose (economy stats without data, iDos down). */
const DELIBERATE_503 = ["/api/economy/stats", "/api/economy/changes", "/api/idos/balance"];

/**
 * A web container stand-in: records path, Host and X-Forwarded-Proto, answers its name — and 503 with
 * the web's JSON on the routes of DELIBERATE_503, like the real routes do.
 */
function startWeb(name) {
  const server = createServer((q, r) => {
    webHits[name].push({ url: q.url, host: q.headers.host, proto: q.headers["x-forwarded-proto"] });
    // The world map (HW §12.1): public, s-maxage=5 like the real route; it reports what credentials reached it
    // and tries to set a cookie, which nginx must neither cache nor pass on.
    if (q.url.startsWith("/api/world/hex")) {
      worldHexHits.push({ url: q.url, cookie: q.headers.cookie ?? null, auth: q.headers.authorization ?? null });
      const known = q.url.endsWith("server=eu1") || q.url.endsWith("server=eu2");
      r.writeHead(known ? 200 : 404, { "content-type": "application/json", "cache-control": "public, s-maxage=5", "set-cookie": "sid=leak; Path=/" });
      r.end(JSON.stringify(known ? { serverId: q.url.split("=").pop(), n: worldHexHits.length, from: name } : { error: "no_server" }));
      return;
    }
    if (DELIBERATE_503.some((p) => q.url.startsWith(p))) {
      r.writeHead(503, { "content-type": "application/json" });
      r.end(JSON.stringify({ error: q.url.startsWith("/api/idos/") ? "idos_unavailable" : "unavailable", from: name }));
      return;
    }
    r.writeHead(200, { "content-type": "text/plain" });
    r.end(name);
  });
  webs[name] = server;
  return new Promise((resolve) => server.listen(0, BIND, () => resolve(server.address().port)));
}

function replaceOnce(text, from, to) {
  const n = text.split(from).length - 1;
  assert.equal(n, 1, `spoils.conf: expected "${from}" exactly once, found ${n}`);
  return text.replace(from, to);
}

const docker = (...args) => spawnSync("docker", args, { encoding: "utf8", timeout: 180_000 });

/** The player's side in its own process (resolves *.spoils.test, trusts the test certificate). */
function runClient(payload) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [path.join(here, "test-fixtures/colyseus-client.cjs"), JSON.stringify(payload)],
      { env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(tmp, "certs/fullchain.pem") }, timeout: 60_000 },
      (error, stdout, stderr) => resolve({ error, out: JSON.parse(stdout.trim().split("\n").pop() || "{}"), stderr }),
    );
  });
}

/**
 * GETs https://spoils.test:<port><path> for each path in order, in a child process (spoils.test → the
 * nginx container, the test certificate trusted); resolves with "<status> <body>" per request.
 */
function fetchSite(paths) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        "-e",
        `const dns = require("node:dns"); const l = dns.lookup;
         dns.lookup = (h, o, cb) => { if (typeof o === "function") { cb = o; o = {}; }
           if (h === "spoils.test") return o && o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4);
           return l(h, o, cb); };
         (async () => { const out = [];
           for (const p of ${JSON.stringify(paths)}) { const res = await fetch("https://spoils.test:${port}" + p); out.push(res.status + " " + (await res.text())); }
           console.log(JSON.stringify(out)); })();`,
      ],
      { env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(tmp, "certs/fullchain.pem") }, timeout: 30_000 },
      (error, stdout, stderr) => resolve({ error, out: error ? null : JSON.parse(stdout.trim().split("\n").pop()), stderr }),
    );
  });
}

/**
 * Like fetchSite, with request headers per request: resolves with {status, body, cache, setCookie} per request
 * (cache = the X-Cache header nginx adds on the world map).
 */
function fetchSiteWith(reqs) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [
        "-e",
        `const dns = require("node:dns"); const l = dns.lookup;
         dns.lookup = (h, o, cb) => { if (typeof o === "function") { cb = o; o = {}; }
           if (h === "spoils.test") return o && o.all ? cb(null, [{ address: "127.0.0.1", family: 4 }]) : cb(null, "127.0.0.1", 4);
           return l(h, o, cb); };
         (async () => { const out = [];
           for (const q of ${JSON.stringify(reqs)}) {
             const res = await fetch("https://spoils.test:${port}" + q.path, { headers: q.headers || {} });
             out.push({ status: res.status, body: await res.text(), cache: res.headers.get("x-cache"), setCookie: res.headers.get("set-cookie") });
           }
           console.log(JSON.stringify(out)); })();`,
      ],
      { env: { ...process.env, NODE_EXTRA_CA_CERTS: path.join(tmp, "certs/fullchain.pem") }, timeout: 30_000 },
      (error, stdout, stderr) => resolve({ error, out: error ? null : JSON.parse(stdout.trim().split("\n").pop()), stderr }),
    );
  });
}

describe("nginx + Colyseus 0.16 with a host path, end to end (spoils.conf, HW §5.4)", { skip }, () => {
  before(async () => {
    assert.ok(haveDocker, `docker daemon required in CI: ${daemon.stderr}`);
    tmp = mkdtempSync(path.join(os.tmpdir(), "spoils-nginx-e2e-"));
    mkdirSync(path.join(tmp, "certs"));
    const cert = spawnSync(
      "openssl",
      ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=spoils.test",
        "-addext", "subjectAltName=DNS:spoils.test,DNS:game.spoils.test",
        "-keyout", path.join(tmp, "certs/privkey.pem"), "-out", path.join(tmp, "certs/fullchain.pem")],
      { encoding: "utf8" },
    );
    assert.equal(cert.status, 0, cert.stderr);

    const [h1, h4b, steppe, web1, web2] = await Promise.all([
      startHost("eu1-h1"),
      startHost("eu1-h4b"),
      startHost("world-1"),
      startWeb("web1"),
      startWeb("web2"),
    ]);
    rooms = { h1: h1.roomId, h4b: h4b.roomId, steppe: steppe.roomId };
    processIds = { h1: h1.processId, h4b: h4b.processId, steppe: steppe.processId };

    let conf = readFileSync(path.join(root, "deploy/nginx/spoils.conf"), "utf8").replaceAll("SPOILS_DOMAIN", "spoils.test");
    conf = replaceOnce(conf, "server 127.0.0.1:2571;", `server ${UPSTREAM_HOST}:${h1.port};`);
    conf = replaceOnce(conf, "server 127.0.0.1:2584;", `server ${UPSTREAM_HOST}:${h4b.port};`);
    conf = replaceOnce(conf, "server 127.0.0.1:2567;", `server ${UPSTREAM_HOST}:${steppe.port};`);
    conf = replaceOnce(conf, "server 127.0.0.1:3000 ", `server ${UPSTREAM_HOST}:${web1} `);
    conf = replaceOnce(conf, "server 127.0.0.1:3001 ", `server ${UPSTREAM_HOST}:${web2} `);
    writeFileSync(path.join(tmp, "spoils.conf"), conf);

    const mounts = [
      "--add-host", `${UPSTREAM_HOST}:host-gateway`,
      "-v", `${path.join(tmp, "spoils.conf")}:/etc/nginx/conf.d/default.conf:ro`,
      "-v", `${path.join(tmp, "certs")}:/etc/letsencrypt/live/spoils.test:ro`,
    ];
    const check = docker("run", "--rm", ...mounts, IMAGE, "nginx", "-t");
    assert.equal(check.status, 0, `nginx -t: ${check.stderr}`);
    assert.match(check.stderr, /test is successful/);
    const run = docker("run", "-d", "--rm", "--name", NAME, ...mounts, "-p", "127.0.0.1::443", IMAGE);
    assert.equal(run.status, 0, run.stderr);
    const mapped = docker("port", NAME, "443/tcp").stdout.trim().split("\n")[0];
    port = Number(mapped.split(":").pop());
    assert.ok(port > 0, `docker port: ${mapped}`);
    // Ready when the TLS listener answers.
    for (let i = 0; i < 50; i++) {
      const up = await new Promise((resolve) => {
        const s = net.connect(port, "127.0.0.1", () => {
          s.end();
          resolve(true);
        });
        s.on("error", () => resolve(false));
      });
      if (up) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  });

  after(() => {
    if (haveDocker) docker("rm", "-f", NAME);
    for (const c of children) c.kill();
    for (const s of Object.values(webs)) s.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  test("join by id, abnormal drop and reconnect through /h1, /h4b and without a path; healthz, 502, the web pair", async () => {
    const r = await runClient({ port, rooms });
    assert.equal(r.error, null, `${r.stderr}\n${JSON.stringify(r.out)}`);
    const o = r.out;
    for (const [key, host] of [["h1", "eu1-h1"], ["h4b", "eu1-h4b"], ["steppe", "world-1"]]) {
      assert.equal(o[key].host, host, `${key}: the room of the right host`);
      assert.notEqual(o[key].leaveCode, 4000, `${key}: the drop was not a consented leave`);
      assert.deepEqual(o[key].reconnected, { host, sameSession: true, roomId: rooms[key] }, `${key}: reconnected to its seat`);
    }
    // nginx stripped the host segment: each host saw /matchmake/joinById, the room socket
    // /<processId>/<roomId>?sessionId, /matchmake/reconnect and the socket again with the
    // reconnectionToken — never /h1/... or /h4b/....
    for (const key of ["h1", "h4b", "steppe"]) {
      const [room, pid] = [rooms[key], processIds[key]];
      const seen = o[key].seen.filter((l) => l !== "GET /healthz");
      const why = `${key}: ${o[key].seen.join(" | ")}`;
      assert.equal(seen.length, 4, why);
      assert.equal(seen[0], `POST /matchmake/joinById/${room}`, why);
      assert.match(seen[1], new RegExp(`^WS /${pid}/${room}\\?sessionId=[^&]+$`), why);
      assert.equal(seen[2], `POST /matchmake/reconnect/${room}`, why);
      assert.match(seen[3], new RegExp(`^WS /${pid}/${room}\\?sessionId=[^&]+&reconnectionToken=[^&]+$`), why);
    }
    assert.equal(o.h1.endpoint.endsWith("/h1"), true);
    assert.equal(o.steppe.endpoint.endsWith(":" + port), true);
    assert.deepEqual({ status: o.healthz.status, ok: o.healthz.body.ok, host: o.healthz.body.host }, { status: 200, ok: true, host: "eu1-h4b" });
    assert.equal(o.noHost.status, 502, "a host path with nothing behind it");
    assert.equal(o.web.status, 200);
    const hit = [...webHits.web1, ...webHits.web2].find((h) => h.url === "/some/page?x=1");
    assert.deepEqual(hit, { url: "/some/page?x=1", host: "spoils.test", proto: "https" });
  });

  test("the web's deliberate GET 503s reach the client as they are and never take a web container out", async () => {
    const hits = () => webHits.web1.length + webHits.web2.length;
    const before = hits();
    // Six deliberate 503s in a row, well inside fail_timeout (5 s): with http_503 in proxy_next_upstream
    // each one counted as a failure (max_fails=1), both containers were marked down and the whole site
    // answered 502 "no live upstreams" for 5 s.
    const bad = DELIBERATE_503.flatMap((p) => [p, p]);
    const r = await fetchSite([...bad, ...Array.from({ length: 8 }, (_, i) => `/ok${i}`)]);
    assert.equal(r.error, null, r.stderr);
    const statuses = r.out.map((l) => Number(l.split(" ")[0]));
    assert.deepEqual(statuses.slice(0, bad.length), Array(bad.length).fill(503), r.out.join(" | "));
    for (const l of r.out.slice(0, bad.length)) assert.match(l, /^503 \{"error":"(idos_unavailable|unavailable)","from":"web[12]"\}$/, "the web's own 503 body, not nginx's");
    assert.deepEqual(statuses.slice(bad.length), Array(8).fill(200), `every page right after: ${r.out.join(" | ")}`);
    const served = new Set(r.out.slice(bad.length).map((l) => l.split(" ")[1]));
    assert.deepEqual([...served].sort(), ["web1", "web2"], "both containers stay in the upstream");
    // One upstream request per client request: a 503 is never replayed on the other container.
    assert.equal(hits() - before, r.out.length);
    const log = docker("logs", NAME);
    assert.doesNotMatch(`${log.stdout}${log.stderr}`, /no live upstreams/);
  });

  test("the world map comes from the nginx cache (HW §12.1): one upstream request per server, no credentials up, no cookie down", async () => {
    const before = worldHexHits.length;
    const hex = (server, headers) => ({ path: `/api/world/hex?server=${server}`, headers });
    const r = await fetchSiteWith([
      hex("eu1", { cookie: "spoils_session=alice" }),
      hex("eu1", { cookie: "spoils_session=bob", authorization: "Bearer bob" }),
      hex("eu1", {}),
      hex("eu2", { cookie: "spoils_session=alice" }),
      hex("zz9", {}),
      hex("zz9", { cookie: "spoils_session=carol" }),
    ]);
    assert.equal(r.error, null, r.stderr);
    const o = r.out;
    assert.deepEqual(o.map((x) => x.status), [200, 200, 200, 200, 404, 404]);
    assert.deepEqual(o.map((x) => x.cache), ["MISS", "HIT", "HIT", "MISS", "MISS", "HIT"]);
    assert.equal(o[1].body, o[0].body, "every player gets the same cached map");
    assert.equal(o[2].body, o[0].body);
    for (const x of o) assert.equal(x.setCookie, null, "a Set-Cookie never reaches a player");
    const hits = worldHexHits.slice(before);
    assert.deepEqual(hits.map((h) => h.url), ["/api/world/hex?server=eu1", "/api/world/hex?server=eu2", "/api/world/hex?server=zz9"]);
    for (const h of hits) assert.deepEqual([h.cookie, h.auth], [null, null], "no cookie or Authorization goes up");
  });

  test("one web container gone: every request still answered by the other one", async () => {
    await new Promise((resolve) => webs.web1.close(resolve));
    webs.web1.closeAllConnections?.();
    const before2 = webHits.web2.length;
    const r = await fetchSite(Array.from({ length: 6 }, (_, i) => `/p${i}`));
    assert.equal(r.error, null, r.stderr);
    assert.deepEqual(r.out, Array(6).fill("200 web2"));
    assert.equal(webHits.web2.length - before2, 6);
  });
});
