// A game host stand-in for nginx-colyseus.e2e.test.mjs: the game server's own Colyseus stack (the
// @colyseus/core and @colyseus/ws-transport of apps/game-server, express /healthz, the transport on the
// HTTP server, as apps/game-server/src/index.ts) with one room created at boot that clients join by id
// (WORLD v6: joinById only). The room answers "ping" with this host's id and allows a reconnection.
// /healthz also lists every request path this host saw (HTTP and socket upgrades), so the test sees
// whether nginx stripped the host segment: Colyseus 0.16 itself would tolerate the prefix (matchmake
// finds "/matchmake" anywhere in the URL, the socket reads the last two segments), express does not.
//
//   node colyseus-host.cjs <host id> <bind address>      prints {"port","roomId","processId"} once ready
const path = require("node:path");
const { createRequire } = require("node:module");
const { createServer } = require("node:http");

const [hostId, bind = "127.0.0.1"] = process.argv.slice(2);
const req = createRequire(path.resolve(__dirname, "../../../apps/game-server/package.json"));
const { Server, Room, matchMaker } = req("@colyseus/core");
const { WebSocketTransport } = req("@colyseus/ws-transport");
const express = req("express");

class TileRoom extends Room {
  onCreate() {
    this.autoDispose = false;
    this.onMessage("ping", (client, n) => client.send("pong", { host: hostId, n, sessionId: client.sessionId }));
  }
  async onLeave(client, consented) {
    if (consented) return;
    try {
      await this.allowReconnection(client, 20);
    } catch {
      // not back in time
    }
  }
}

async function main() {
  const seen = [];
  const app = express();
  app.get("/healthz", (_q, r) => r.json({ ok: true, host: hostId, seen }));
  const httpServer = createServer(app);
  const gameServer = new Server({ transport: new WebSocketTransport({ server: httpServer }), greet: false });
  httpServer.prependListener("request", (q) => seen.push(`${q.method} ${q.url}`));
  httpServer.prependListener("upgrade", (q) => seen.push(`WS ${q.url}`));
  gameServer.define("tile", TileRoom);
  await gameServer.listen(0, bind);
  const port = httpServer.address().port;
  const room = await matchMaker.createRoom("tile", {});
  process.stdout.write(`${JSON.stringify({ port, roomId: room.roomId, processId: room.processId })}\n`);
}
process.on("SIGTERM", () => process.exit(0));
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
