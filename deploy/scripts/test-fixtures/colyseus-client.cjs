// The player side of nginx-colyseus.e2e.test.mjs: colyseus.js 0.16 of apps/web (the client the game
// uses) through nginx with deploy/nginx/spoils.conf over TLS. *.spoils.test resolves to 127.0.0.1 here
// (dns.lookup), the test's self-signed certificate comes in through NODE_EXTRA_CA_CERTS.
//
//   node colyseus-client.cjs '<json {port, rooms: {h1, h4b, steppe}}>'     prints one JSON result line
const path = require("node:path");
const dns = require("node:dns");
const { createRequire } = require("node:module");

const realLookup = dns.lookup;
dns.lookup = function lookup(host, opts, cb) {
  if (typeof opts === "function") {
    cb = opts;
    opts = {};
  }
  if (/(^|\.)spoils\.test$/.test(host)) {
    if (opts && opts.all) return process.nextTick(cb, null, [{ address: "127.0.0.1", family: 4 }]);
    return process.nextTick(cb, null, "127.0.0.1", 4);
  }
  return realLookup.call(dns, host, opts, cb);
};

const req = createRequire(path.resolve(__dirname, "../../../apps/web/package.json"));
const { Client } = req("colyseus.js");
const { port, rooms } = JSON.parse(process.argv[2]);
const game = `wss://game.spoils.test:${port}`;

const withTimeout = (p, ms, what) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${what}`)), ms))]);

/** One ping → pong round trip on a joined room. */
function ping(room, n) {
  return withTimeout(
    new Promise((resolve) => {
      const off = room.onMessage("pong", (m) => {
        if (m.n !== n) return;
        off?.();
        resolve(m);
      });
      room.send("ping", n);
    }),
    5_000,
    `pong ${n}`,
  );
}

/** joinById through the endpoint, a ping, an abnormal drop, reconnect with the token, a ping again. */
async function hostRun(endpoint, roomId) {
  const client = new Client(endpoint);
  const room = await withTimeout(client.joinById(roomId), 10_000, `joinById ${endpoint}`);
  const first = await ping(room, 1);
  const token = room.reconnectionToken;
  const left = new Promise((resolve) => room.onLeave((code) => resolve(code)));
  room.connection.close(); // not consented (no 4000): the server keeps the seat for a reconnection
  const leaveCode = await withTimeout(left, 5_000, "leave");
  const again = await withTimeout(new Client(endpoint).reconnect(token), 10_000, `reconnect ${endpoint}`);
  const second = await ping(again, 2);
  await again.leave(true);
  // What the host itself saw (the health route of this endpoint's host).
  const health = await fetch(`${endpoint.replace(/^wss:/, "https:")}/healthz`);
  const seen = (await health.json()).seen;
  return {
    endpoint,
    seen,
    host: first.host,
    sessionId: first.sessionId,
    leaveCode,
    reconnected: { host: second.host, sameSession: second.sessionId === first.sessionId, roomId: again.roomId },
  };
}

async function main() {
  const out = {};
  out.h1 = await hostRun(`${game}/h1`, rooms.h1);
  out.h4b = await hostRun(`${game}/h4b`, rooms.h4b);
  out.steppe = await hostRun(game, rooms.steppe);
  const health = await fetch(`https://game.spoils.test:${port}/h4b/healthz`);
  out.healthz = { status: health.status, body: await health.json() };
  const web = await fetch(`https://spoils.test:${port}/some/page?x=1`);
  out.web = { status: web.status, body: await web.text() };
  const gone = await fetch(`https://game.spoils.test:${port}/h2/matchmake/joinById/r1`, { method: "POST", body: "{}" });
  out.noHost = { status: gone.status };
  process.stdout.write(`${JSON.stringify(out)}\n`);
}
main().then(
  () => process.exit(0),
  (e) => {
    process.stdout.write(`${JSON.stringify({ error: String(e?.stack ?? e) })}\n`);
    process.exit(1);
  },
);
