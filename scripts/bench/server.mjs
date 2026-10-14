// WP-6 bench server (docs/HEX_BENCH.md §7): the static pages, the hop prototype's stand-in network and the
// results inbox of a device run. run-browser.mjs starts it; server.test.mjs (pnpm test:infra) covers it.
//
// /bench/* → scripts/bench/* (dist/ bundles included), /* → apps/web/public (sprites).
// GET /mock/delay?ms=N answers after N ms; a WebSocket on /mock/ws?delay=N&bytes=B is accepted after N ms
// (TCP + TLS + upgrade of a new connection) and sends one B-byte JSON message (JOIN + state).
// POST /results?kind=K: a device run sends its JSON here (the pages' "Send to bench server"; a phone page on
// http://<lan-ip> is not a secure context, so it has no Clipboard API) → <outDir>/device-*.json, one new file
// per body (never an overwrite), up to `maxResultsBytes` per server; the out dir itself is never served.
// GET /iframe-host?src=<url>&sandbox=<tokens>: a page that frames `src`, as idosgames.com frames a game.
// A bad request (malformed %-escape, a path outside the roots) gets 400/404; nothing a client sends ends the
// server: a phone run must not die on one stray request.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");

/** @type {Record<string, string>} */
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".json": "application/json", ".css": "text/css", ".webp": "image/webp", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

/**
 * The file a request path names under `base`, or null: a malformed %-escape (decodeURIComponent throws
 * URIError), a path that leaves `base` (`..`, an encoded `%2e%2e%2f`), or nothing there. A directory means
 * its index.html.
 * @param {string} base absolute directory
 * @param {string} rel the request path below it, still %-encoded
 * @returns {string | null}
 */
export function resolveServePath(base, rel) {
  let decoded;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const p = resolve(base, `.${sep}${decoded}`);
  if (!p.startsWith(base + sep) && p !== base) return null;
  let f = p;
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, "index.html");
  return existsSync(f) && statSync(f).isFile() ? f : null;
}

/**
 * @param {import("node:http").ServerResponse} res
 * @param {string} f
 */
function sendFile(res, f) {
  // CORS for the iframe probe: a sandboxed frame without allow-same-origin has an opaque origin.
  res.writeHead(200, { "content-type": MIME[extname(f)] ?? "application/octet-stream", "cache-control": "no-store", "access-control-allow-origin": "*" });
  res.end(readFileSync(f));
}

/**
 * Minimal RFC 6455 server side: accept after `delayMs`, send one text frame, keep the socket until closed.
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:stream").Duplex} socket
 * @param {number} delayMs
 * @param {number} bytes
 */
function acceptWs(req, socket, delayMs, bytes) {
  const key = req.headers["sec-websocket-key"];
  if (!key) return socket.destroy();
  socket.on("error", () => {});
  setTimeout(() => {
    if (socket.destroyed) return;
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
    const pad = "x".repeat(Math.max(0, bytes - 40));
    const payload = Buffer.from(JSON.stringify({ t: "join", state: pad }));
    const len = payload.length;
    const head = len < 126 ? Buffer.from([0x81, len]) : len < 65536 ? Buffer.from([0x81, 126, len >> 8, len & 255]) : null;
    if (!head) return socket.destroy();
    socket.write(Buffer.concat([head, payload]));
    socket.on("data", (/** @type {Buffer} */ d) => {
      // A close frame (opcode 8) from the client: answer and end.
      if ((d[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0]));
    });
  }, delayMs);
}

/** One device result at most (bytes of the request body). */
export const RESULT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * The results inbox of one server. `--serve` listens on the LAN, so anybody in the Wi-Fi can POST: every
 * body gets its own file (never an overwrite: two sends in the same millisecond from the same browser are two
 * runs), and the inbox stops taking files past `maxTotalBytes` instead of filling the disk.
 * @param {string} outDir
 * @param {number} maxTotalBytes
 */
function resultsInbox(outDir, maxTotalBytes) {
  let seq = 0;
  let total = 0;
  return {
    /** @param {number} bytes */
    full: (bytes) => total + bytes > maxTotalBytes,
    /**
     * @param {string} kind
     * @param {string} ua
     * @param {string} text
     * @returns {string} the file name
     */
    save(kind, ua, text) {
      mkdirSync(outDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      for (;;) {
        const file = `device-${kind}-${stamp}-${String(++seq).padStart(4, "0")}-${ua}.json`;
        try {
          // `wx`: a name that exists (another server on the same out dir) is a retry with the next number.
          writeFileSync(join(outDir, file), text, { flag: "wx" });
          total += Buffer.byteLength(text);
          return file;
        } catch (err) {
          if (/** @type {NodeJS.ErrnoException} */ (err).code !== "EEXIST") throw err;
        }
      }
    },
  };
}

/**
 * A device's results (POST /results): ≤ 4 MB of JSON, saved under a name the server makes up.
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 * @param {ReturnType<typeof resultsInbox>} inbox
 * @param {(line: string) => void} log
 */
function saveResults(req, res, inbox, log) {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type" };
  /** @param {number} status @param {string} error */
  const fail = (status, error) => {
    res.writeHead(status, { ...cors, "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ error }));
  };
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    return res.end();
  }
  if (req.method !== "POST") {
    res.writeHead(405, cors);
    return res.end();
  }
  // A declared length over the limit is refused before a byte is read.
  const declared = Number(req.headers["content-length"] ?? NaN);
  if (declared > RESULT_MAX_BYTES) {
    req.resume();
    return fail(413, "over 4 MB");
  }
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  let tooBig = false;
  req.on("data", (/** @type {Buffer} */ c) => {
    size += c.length;
    if (size > RESULT_MAX_BYTES) tooBig = true;
    else chunks.push(c);
  });
  req.on("error", () => {});
  req.on("end", () => {
    if (tooBig) return fail(413, "over 4 MB");
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return fail(400, "not JSON");
    }
    const url = new URL(req.url ?? "/", "http://x");
    const kind = (url.searchParams.get("kind") ?? "run").replace(/[^a-z0-9-]/gi, "").slice(0, 16) || "run";
    const ua = String(req.headers["user-agent"] ?? "").replace(/[^a-z0-9]+/gi, "-").slice(0, 60);
    const text = JSON.stringify({ receivedAt: new Date().toISOString(), userAgent: req.headers["user-agent"] ?? null, from: req.socket.remoteAddress ?? null, kind, body }, null, 2);
    if (inbox.full(Buffer.byteLength(text))) {
      log(`results from ${req.socket.remoteAddress} refused: the inbox of this server is full`);
      return fail(507, "results inbox full: restart the bench server");
    }
    const file = inbox.save(kind, ua, text);
    log(`results from ${req.socket.remoteAddress}: ${file}`);
    res.writeHead(201, { ...cors, "content-type": "application/json" });
    res.end(JSON.stringify({ file }));
  });
}

/**
 * The host page of the iframe suites: `src` (http(s) only) in an iframe, with `sandbox` if given (tokens
 * of letters and dashes only).
 * @param {URL} url
 */
export function iframeHostHtml(url) {
  const raw = url.searchParams.get("src") ?? "";
  const src = /^https?:\/\/[^"<>\s]+$/.test(raw) ? raw : "about:blank";
  const sandbox = url.searchParams.get("sandbox");
  const attr = sandbox === null ? "" : ` sandbox="${sandbox.replace(/[^a-z -]/g, "")}"`;
  return `<!doctype html><meta charset="utf-8"><body style="margin:0"><iframe id="f" src="${src.replace(/&/g, "&amp;")}"${attr} allow="fullscreen" style="border:0;width:100vw;height:100vh"></iframe>`;
}

/**
 * `maxResultsBytes`: what POST /results may write over the server's life (default 256 MB).
 * @param {{ host: string, port: number, outDir: string, logRequests?: boolean, benchDir?: string, publicDir?: string, log?: (line: string) => void, maxResultsBytes?: number }} o
 * @returns {Promise<import("node:http").Server>}
 */
export function startServer({ host, port, outDir, logRequests = false, benchDir = here, publicDir = resolve(root, "apps/web/public"), log = console.log, maxResultsBytes = 256 * 1024 * 1024 }) {
  const inbox = resultsInbox(outDir, maxResultsBytes);
  // The results (device-*.json: LAN addresses and user agents of the phones, the runs) are not pages: the
  // default out dir is scripts/bench/out, inside the /bench/ root a LAN client can read.
  const outAbs = resolve(outDir);
  /** @param {string} f */
  const servable = (f) => f !== outAbs && !f.startsWith(outAbs + sep);
  /**
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   */
  const handle = (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (logRequests) log(`${new Date().toISOString().slice(11, 19)} ${req.method} ${url.pathname} ${String(req.headers["user-agent"] ?? "").slice(-40)}`);
    if (url.pathname === "/mock/delay") {
      const ms = Math.min(10_000, Math.max(0, Number(url.searchParams.get("ms")) || 0));
      setTimeout(() => {
        // CORS: the hop page also runs in a cross-origin and in an opaque-origin iframe (the iframe suite).
        res.writeHead(204, { "cache-control": "no-store", "access-control-allow-origin": "*" });
        res.end();
      }, ms);
      return;
    }
    if (url.pathname === "/results") return saveResults(req, res, inbox, log);
    if (url.pathname === "/iframe-host") {
      // The iDos layout: our page in a cross-origin iframe (here 127.0.0.1 hosts, localhost is framed).
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(iframeHostHtml(url));
      return;
    }
    if (url.pathname === "/" || url.pathname === "/bench") {
      res.writeHead(302, { location: "/bench/tile-gen-phone.html" });
      return res.end();
    }
    // The raw path (URL keeps it %-encoded): resolveServePath decodes it once and refuses a malformed one.
    const f = url.pathname.startsWith("/bench/") ? resolveServePath(benchDir, url.pathname.slice("/bench/".length)) : null;
    const g = f ?? resolveServePath(publicDir, url.pathname.slice(1));
    if (g && servable(g)) return sendFile(res, g);
    const bad = hasBadEscape(url.pathname);
    res.writeHead(bad ? 400 : 404);
    res.end(bad ? "bad request" : "not found");
  };
  const server = createServer((req, res) => {
    try {
      handle(req, res);
    } catch (err) {
      log(`request ${req.method} ${String(req.url).slice(0, 80)} failed: ${String(err).slice(0, 200)}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.on("clientError", (_err, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    else socket.destroy();
  });
  server.on("upgrade", (req, socket) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname !== "/mock/ws") return socket.destroy();
      acceptWs(req, socket, Math.min(10_000, Number(url.searchParams.get("delay")) || 0), Math.min(60_000, Number(url.searchParams.get("bytes")) || 1000));
    } catch {
      socket.destroy();
    }
  });
  return new Promise((ok) => server.listen(port, host, () => ok(server)));
}

/** @param {string} p */
function hasBadEscape(p) {
  try {
    decodeURIComponent(p);
    return false;
  } catch {
    return true;
  }
}
