// The hop prototype's stand-in network (apps/web/src/lib/dev/hop-net.ts) against the bench server: a join
// that never gets its state is an error of that hop, never a run that waits forever (a device run is left
// alone for half an hour; before 15.10 a socket closed without a message hung the page).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { MockNet } from "../../apps/web/src/lib/dev/hop-net.ts";
import { startServer } from "./server.mjs";

const tmp = mkdtempSync(join(os.tmpdir(), "bench-hop-net-"));
const NET = { rttMs: 10, commitMs: 5, arriveMs: 5, stateBytes: 5100 };

/** @type {import("node:http").Server} */
let bench;
let benchBase = "";
/**
 * A server whose WebSocket on /mock/ws does `mode`: "close" (handshake, then a close frame, no message),
 * "silent" (handshake, then nothing), "garbage" (handshake, then a text frame that is not JSON).
 * @type {import("node:http").Server}
 */
let odd;
let oddBase = "";
/** @type {Set<import("node:stream").Duplex>} */
const sockets = new Set();

before(async () => {
  bench = await startServer({ host: "127.0.0.1", port: 0, outDir: join(tmp, "out"), benchDir: tmp, publicDir: tmp, log: () => {} });
  benchBase = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (bench.address()).port}`;
  odd = createServer((req, res) => {
    res.writeHead(204, { "access-control-allow-origin": "*" });
    res.end();
  });
  odd.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    const mode = new URL(req.url ?? "/", "http://x").searchParams.get("mode");
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
    if (mode === "close") socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8])); // close 1000, no message before it
    if (mode === "garbage") socket.write(Buffer.concat([Buffer.from([0x81, 5]), Buffer.from("{oops")]));
  });
  await new Promise((ok) => odd.listen(0, "127.0.0.1", () => ok(undefined)));
  oddBase = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (odd.address()).port}`;
});
after(() => {
  for (const s of sockets) s.destroy();
  bench.close();
  odd.close();
  rmSync(tmp, { recursive: true, force: true });
});

/**
 * MockNet whose WebSocket goes to `oddBase` with `?mode=` (the delay fetch goes there too and gets a 204).
 * @param {string} mode
 * @param {number} timeoutMs
 */
function oddNet(mode, timeoutMs) {
  const n = new MockNet(oddBase, NET, timeoutMs);
  const ws = globalThis.WebSocket;
  // Point the join's socket at the odd server's mode (MockNet builds /mock/ws?delay=…&bytes=…).
  globalThis.WebSocket = /** @type {typeof WebSocket} */ (
    /** @type {unknown} */ (
      function (/** @type {string} */ url) {
        return new ws(`${url}&mode=${mode}`);
      }
    )
  );
  return { n, restore: () => (globalThis.WebSocket = ws) };
}

test("join gets the state from the bench server; no base is instant", async () => {
  const bytes = await new MockNet(benchBase, NET).join();
  assert.ok(bytes >= NET.stateBytes - 40 && bytes <= NET.stateBytes + 40, String(bytes));
  assert.equal(await new MockNet(null, NET).join(), 0);
  await new MockNet(benchBase, NET).transit();
});

test("a socket closed before the state is an error, not a hang", async () => {
  const { n, restore } = oddNet("close", 60_000);
  try {
    await assert.rejects(n.join(), /closed before the state/);
  } finally {
    restore();
  }
});

test("a silent socket times out; a state that is not JSON is an error", async () => {
  const silent = oddNet("silent", 300);
  try {
    const t0 = performance.now();
    await assert.rejects(silent.n.join(), /no state in 300 ms/);
    assert.ok(performance.now() - t0 < 5_000);
  } finally {
    silent.restore();
  }
  const garbage = oddNet("garbage", 60_000);
  try {
    await assert.rejects(garbage.n.join(), /not JSON/);
  } finally {
    garbage.restore();
  }
});

test("a server that is not there is an error", async () => {
  await assert.rejects(new MockNet("http://127.0.0.1:9", NET, 2_000).join());
});
