#!/usr/bin/env node
// WP-6 browser benches (docs/HEX_BENCH.md): headless Chromium with CDP CPU throttling as a phone proxy.
// No real phone here: 4× and 6× throttling of an M-class Mac stand in for a mid Android / Seeker; real
// devices (Seeker, a mid Android in the TWA, an iPhone in the iDos iframe) are still owed — use --serve.
//
//   pnpm shared:build
//   node scripts/bench/run-browser.mjs                       # all suites, rates 1,4,6 → scripts/bench/out/
//   node scripts/bench/run-browser.mjs --suite tile --rates 4,6 --rounds 3
//   node scripts/bench/run-browser.mjs --suite hop --hops 24 --repeat 2 [--rows main]
//   node scripts/bench/run-browser.mjs --suite stability --hops 40
//   node scripts/bench/run-browser.mjs --suite iframe --rates 1,6     # the client in a cross-origin iframe, by sandbox
//   node scripts/bench/run-browser.mjs --suite order --rates 6 --hops 40 --repeat 3   # par vs par-yield, alternating
//   node scripts/bench/run-browser.mjs --suite crowd                  # K characters on screen: frame JS time
//   node scripts/bench/run-browser.mjs --suite safari --hops 24       # this Mac's Safari (WebKit/JSC), idle Mac only
//   node scripts/bench/run-browser.mjs --serve [--port 8787]  # no browser: serve the pages on the LAN
//   node scripts/bench/run-browser.mjs --suite tile --rates 1 --rounds 2 --ecores   # page AND worker on the E-cores
//   options: --gpu metal|swiftshader (default metal), --quiet <load1> (wait for a calm machine, default 8),
//            --log-requests (one line per request: which pages a phone or Safari really loaded),
//            --repeat R (hop/order: every configuration in R fresh pages; report.mjs pools the hops and
//            prints the spread between pages), --rows main (hop: only the switch/restart rows per rate)
//
// Server: /bench/* → scripts/bench/*, /* → apps/web/public (sprites), and the hop prototype's stand-in
// network: GET /mock/delay?ms=N answers after N ms; a WebSocket on /mock/ws?delay=N&bytes=B is accepted
// after N ms (TCP + TLS + upgrade of a new connection) and sends one B-byte JSON message (JOIN + state).
// POST /results?kind=K: a device run sends its JSON here (the pages' "Send to bench server"; a phone page
// on http://<lan-ip> is not a secure context, so it has no Clipboard API) → scripts/bench/out/device-*.json.
// Playwright: playwright-core from PLAYWRIGHT_CORE or marketing/video/devlog/01-competing/node_modules
// (main checkout); browser: CHROME_HEADLESS or the newest ~/Library/Caches/ms-playwright headless shell.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBench } from "./build.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : def;
};
const flag = (name) => args.includes(`--${name}`);

// ------------------------------------------------------------------ static server + stand-in network

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".json": "application/json", ".css": "text/css", ".webp": "image/webp", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

function serveFile(res, base, rel) {
  const p = resolve(base, `.${sep}${decodeURIComponent(rel)}`);
  if (!p.startsWith(base + sep) && p !== base) return false;
  let f = p;
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, "index.html");
  if (!existsSync(f)) return false;
  // CORS for the iframe probe: a sandboxed frame without allow-same-origin has an opaque origin.
  res.writeHead(200, { "content-type": MIME[extname(f)] ?? "application/octet-stream", "cache-control": "no-store", "access-control-allow-origin": "*" });
  res.end(readFileSync(f));
  return true;
}

/** Minimal RFC 6455 server side: accept after `delayMs`, send one text frame, keep the socket until closed. */
function acceptWs(req, socket, delayMs, bytes) {
  const key = req.headers["sec-websocket-key"];
  if (!key) return socket.destroy();
  setTimeout(() => {
    const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n"));
    const pad = "x".repeat(Math.max(0, bytes - 40));
    const payload = Buffer.from(JSON.stringify({ t: "join", state: pad }));
    const len = payload.length;
    const head = len < 126 ? Buffer.from([0x81, len]) : len < 65536 ? Buffer.from([0x81, 126, len >> 8, len & 255]) : null;
    if (!head) return socket.destroy();
    socket.write(Buffer.concat([head, payload]));
    socket.on("data", (d) => {
      // A close frame (opcode 8) from the client: answer and end.
      if ((d[0] & 0x0f) === 8) socket.end(Buffer.from([0x88, 0]));
    });
    socket.on("error", () => {});
  }, delayMs);
}

/** A device's results (POST /results): ≤ 4 MB of JSON, saved under a name the server makes up. */
function saveResults(req, res, outDir) {
  const cors = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type" };
  if (req.method === "OPTIONS") {
    res.writeHead(204, cors);
    return res.end();
  }
  if (req.method !== "POST") {
    res.writeHead(405, cors);
    return res.end();
  }
  const chunks = [];
  let size = 0;
  req.on("data", (c) => {
    size += c.length;
    if (size > 4 * 1024 * 1024) req.destroy();
    else chunks.push(c);
  });
  req.on("end", () => {
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      res.writeHead(400, { ...cors, "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "not JSON" }));
    }
    const url = new URL(req.url ?? "/", "http://x");
    const kind = (url.searchParams.get("kind") ?? "run").replace(/[^a-z0-9-]/gi, "").slice(0, 16) || "run";
    const ua = String(req.headers["user-agent"] ?? "").replace(/[^a-z0-9]+/gi, "-").slice(0, 60);
    const file = `device-${kind}-${new Date().toISOString().replace(/[:.]/g, "-")}-${ua}.json`;
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, file), JSON.stringify({ receivedAt: new Date().toISOString(), userAgent: req.headers["user-agent"] ?? null, from: req.socket.remoteAddress ?? null, kind, body }, null, 2));
    console.log(`results from ${req.socket.remoteAddress}: ${file}`);
    res.writeHead(201, { ...cors, "content-type": "application/json" });
    res.end(JSON.stringify({ file }));
  });
}

/** --log-requests: one line per request (which pages a device or Safari actually loaded). */
const LOG_REQUESTS = flag("log-requests");

function startServer(host, port, outDir) {
  const benchDir = here;
  const publicDir = resolve(root, "apps/web/public");
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (LOG_REQUESTS) console.log(`${new Date().toISOString().slice(11, 19)} ${req.method} ${url.pathname} ${String(req.headers["user-agent"] ?? "").slice(-40)}`);
    if (url.pathname === "/mock/delay") {
      const ms = Math.min(10_000, Math.max(0, Number(url.searchParams.get("ms")) || 0));
      setTimeout(() => {
        // CORS: the hop page also runs in a cross-origin and in an opaque-origin iframe (the iframe suite).
        res.writeHead(204, { "cache-control": "no-store", "access-control-allow-origin": "*" });
        res.end();
      }, ms);
      return;
    }
    if (url.pathname === "/results") return saveResults(req, res, outDir);
    if (url.pathname === "/iframe-host") {
      // The iDos layout: our page in a cross-origin iframe (here 127.0.0.1 hosts, localhost is framed).
      const raw = url.searchParams.get("src") ?? "";
      const src = /^https?:\/\/[^"<>\s]+$/.test(raw) ? raw : "about:blank";
      const sandbox = url.searchParams.get("sandbox");
      const attr = sandbox === null ? "" : ` sandbox="${sandbox.replace(/[^a-z -]/g, "")}"`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(`<!doctype html><meta charset="utf-8"><body style="margin:0"><iframe id="f" src="${src.replace(/&/g, "&amp;")}"${attr} allow="fullscreen" style="border:0;width:100vw;height:100vh"></iframe>`);
      return;
    }
    if (url.pathname === "/" || url.pathname === "/bench") {
      res.writeHead(302, { location: "/bench/tile-gen-phone.html" });
      return res.end();
    }
    if (url.pathname.startsWith("/bench/") && serveFile(res, benchDir, url.pathname.slice("/bench/".length))) return;
    if (serveFile(res, publicDir, url.pathname.slice(1))) return;
    res.writeHead(404);
    res.end("not found");
  });
  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== "/mock/ws") return socket.destroy();
    acceptWs(req, socket, Math.min(10_000, Number(url.searchParams.get("delay")) || 0), Math.min(60_000, Number(url.searchParams.get("bytes")) || 1000));
  });
  return new Promise((ok) => server.listen(port, host, () => ok(server)));
}

// ------------------------------------------------------------------ browser

function findPlaywright() {
  const cands = [process.env.PLAYWRIGHT_CORE, resolve(root, "marketing/video/devlog/01-competing/node_modules/playwright-core")];
  try {
    const common = execFileSync("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
    cands.push(resolve(dirname(common), "marketing/video/devlog/01-competing/node_modules/playwright-core"));
  } catch {
    /* not a git checkout */
  }
  const dir = cands.find((c) => c && existsSync(join(c, "package.json")));
  if (!dir) throw new Error("playwright-core not found: set PLAYWRIGHT_CORE");
  return { pw: createRequire(join(dir, "package.json"))(dir), version: JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version };
}

function findChrome() {
  if (process.env.CHROME_HEADLESS) return process.env.CHROME_HEADLESS;
  const cache = join(os.homedir(), "Library/Caches/ms-playwright");
  const dirs = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")) : [];
  dirs.sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const d of dirs) {
    for (const sub of readdirSync(join(cache, d))) {
      const exe = join(cache, d, sub, "chrome-headless-shell");
      if (existsSync(exe)) return exe;
    }
  }
  throw new Error("no chrome-headless-shell in ~/Library/Caches/ms-playwright: set CHROME_HEADLESS");
}

/**
 * CDP throttling slows the page by wall clock, so neighbours on the machine (other agents' test runs) skew
 * it. --quiet <load1> (default 8 of 12 cores): before each page, wait until the 1-minute load average is
 * below it (poll 10 s, give up after 15 min and record it).
 */
const QUIET = Number(arg("quiet", "8"));
let quietWaits = 0;
async function waitQuiet() {
  const t0 = Date.now();
  while (os.loadavg()[0] >= QUIET && Date.now() - t0 < 15 * 60_000) {
    if (quietWaits++ % 6 === 0) console.log(`  waiting for load < ${QUIET} (now ${os.loadavg()[0].toFixed(1)})`);
    await new Promise((r) => setTimeout(r, 10_000));
  }
  return Math.round(os.loadavg()[0] * 10) / 10;
}

/**
 * --ecores: the renderer processes of this browser go to the background band (`taskpolicy -b -p`,
 * PRIO_DARWIN_BG): on Apple Silicon they then run on the efficiency cores only — a real slow CPU for every
 * thread of the page, the worker included (CDP throttles the page's main thread only). Background priority
 * also yields to every other process, so this needs a calm machine (--quiet) and gives an upper bound.
 */
const ECORES = flag("ecores");
function childPids(pid) {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
function clampRenderers() {
  const done = [];
  for (const b of childPids(process.pid)) {
    for (const c of childPids(b)) {
      let cmd = "";
      try {
        cmd = execFileSync("ps", ["-o", "command=", "-p", String(c)], { encoding: "utf8" });
      } catch {
        continue;
      }
      if (!cmd.includes("--type=renderer")) continue;
      execFileSync("/usr/sbin/taskpolicy", ["-b", "-p", String(c)]);
      done.push(c);
    }
  }
  if (!done.length) throw new Error("--ecores: no renderer process found");
  return done;
}

/** A phone-sized page with the CPU throttled `rate`× (CDP Emulation.setCPUThrottlingRate) before load. */
async function phonePage(browser, rate, origin, path) {
  const load1 = await waitQuiet();
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const log = [];
  page.on("console", (m) => {
    if (m.type() === "warning" || m.type() === "error") log.push(`${m.type()}: ${m.text()}`.slice(0, 300));
  });
  page.on("pageerror", (e) => log.push(`pageerror: ${String(e).slice(0, 300)}`));
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
  await page.goto(`${origin}${path}`, { waitUntil: "load" });
  if (ECORES) clampRenderers();
  return { context, page, log, load1 };
}

// ------------------------------------------------------------------ suites

async function tileSuite(browser, origin, rates, rounds, tiles) {
  const out = [];
  for (const rate of rates) {
    const { context, page, log, load1 } = await phonePage(browser, rate, origin, "/bench/tile-gen-phone.html");
    const t0 = Date.now();
    const r = await page.evaluate((o) => window.hexBench.run(o), { rounds, tiles });
    out.push({ rate, load1, loadAfter: Math.round(os.loadavg()[0] * 10) / 10, wallS: Math.round((Date.now() - t0) / 1000), log: log.slice(0, 20), ...r });
    const m = r.main.find((x) => x.validate === "basic");
    const w = r.worker.find((x) => x.validate === "basic");
    console.log(`tile ${rate}×: cold main ${r.cold.mainFirstMs} worker ${r.cold.workerFirstMs} | main basic p50 ${m?.total.p50} p95 ${m?.total.p95} max ${m?.total.max} | worker rt p95 ${w?.roundTrip.p95} gap ${w?.maxFrameGapMs}`);
    await context.close();
  }
  return out;
}

const NET = { rttMs: 100, commitMs: 50, arriveMs: 30, stateBytes: 5100 };

async function hopRun(browser, origin, rate, cfg) {
  const { context, page, log, load1 } = await phonePage(browser, rate, origin, "/bench/hop-proto/index.html");
  try {
    const r = await page.evaluate((o) => window.hopProto.run(o), cfg);
    const env = await page.evaluate(() => window.hopProto.env());
    console.log(`hop ${rate}× ${cfg.mode}/${cfg.order} rtt ${cfg.net?.rttMs ?? NET.rttMs}: hop p50 ${r.hop.p50} p95 ${r.hop.p95} max ${r.hop.max} | local p50 ${r.local.p50} | frame ${r.firstFrame.p50} | wait ${r.joinWait.p50} | chan gap p95 ${r.channelGap.p95} | lost ${r.contextLost} (retired ${r.retiredLost}) | heap ${r.heapFirstMb}→${r.heapLastMb}${r.byOrder ? ` | ${Object.entries(r.byOrder).map(([k, v]) => `${k} p50 ${v.p50} p95 ${v.p95} (n ${v.n})`).join(", ")}` : ""}${r.error ? ` | ERROR ${r.error}` : ""}`);
    const heap = r.samples.map((x) => x.heapMb);
    return { rate, ...cfg, heapSeries: heap, load1, loadAfter: Math.round(os.loadavg()[0] * 10) / 10, webgl: env.webgl, log: log.slice(0, 30), warnings: log.filter((l) => /WebGL|context/i.test(l)).length, result: r };
  } finally {
    await context.close();
  }
}

/**
 * One configuration in `REPEAT` fresh pages (each entry carries its `repeat` index). n hops per page; a
 * p95 needs n ≥ 20 to differ from the max (nearest rank) — report.mjs pools the pages and prints the spread.
 */
const REPEAT = Math.max(1, Number(arg("repeat", "1")));
async function hopRuns(browser, origin, rate, cfg) {
  const out = [];
  for (let k = 0; k < REPEAT; k++) out.push({ ...(await hopRun(browser, origin, rate, cfg)), repeat: k });
  return out;
}

async function hopSuite(browser, origin, rates, hops) {
  const out = [];
  for (const rate of rates) {
    for (const mode of ["switch", "restart"]) out.push(...(await hopRuns(browser, origin, rate, { mode, order: "par", hops, channelMs: 1500, net: NET })));
  }
  if (arg("rows", "all") === "main") return out;
  // Order and network at the slowest rate.
  const slow = Math.max(...rates);
  out.push(...(await hopRuns(browser, origin, slow, { mode: "switch", order: "seq", hops, channelMs: 1500, net: NET })));
  out.push(...(await hopRuns(browser, origin, slow, { mode: "switch", order: "par-yield", hops, channelMs: 1500, net: NET })));
  for (const rttMs of [50, 200, 300]) out.push(...(await hopRuns(browser, origin, slow, { mode: "switch", order: "par", hops, channelMs: 1500, net: { ...NET, rttMs } })));
  return out;
}

/**
 * Join order at the slowest rate: par (build in one block) against par-yield (build gives the loop back),
 * alternating hop by hop in the same page, so both see the same machine load (separate pages on a shared
 * machine differed by as much as the effect).
 */
async function orderSuite(browser, origin, rates, hops) {
  const slow = Math.max(...rates);
  const out = [];
  for (const rttMs of [100, 200]) out.push(...(await hopRuns(browser, origin, slow, { mode: "switch", order: "par", orders: ["par", "par-yield"], hops, channelMs: 1500, net: { ...NET, rttMs } })));
  return out;
}

/** Crowd frames (HEX_BENCH §4): K characters on the T4 scene, frame JS time per K, at every rate. */
async function crowdSuite(browser, origin, rates, frames) {
  const out = [];
  for (const rate of rates) {
    const { context, page, log, load1 } = await phonePage(browser, rate, origin, "/bench/hop-proto/index.html");
    try {
      const r = await page.evaluate((o) => window.hopProto.crowd(o), { frames });
      const env = await page.evaluate(() => window.hopProto.env());
      console.log(`crowd ${rate}×: ${r.samples.map((x) => `K ${x.k}: JS p50 ${x.js.p50} p95 ${x.js.p95} (chars ${x.chars.p50})`).join(" | ")} | +${r.perCharP50Ms} ms/char p50, +${r.perCharP95Ms} p95${r.error ? ` | ERROR ${r.error}` : ""}`);
      out.push({ rate, load1, loadAfter: Math.round(os.loadavg()[0] * 10) / 10, webgl: env.webgl, log: log.slice(0, 30), result: r });
    } finally {
      await context.close();
    }
  }
  return out;
}

/**
 * The client in a cross-origin iframe, as the game on <title>.idos.games inside idosgames.com (HW §6.9,
 * HEX_BENCH §5): the host page on 127.0.0.1 frames localhost. Per sandbox variant:
 *   probe     — the frame's origin and storage, URL / Blob worker, a game sprite into WebGL (plain, CORS);
 *   switch-40 / restart-40 — stability hops in the frame (as --suite stability: short network, 1×);
 *   crowd     — crowd frames in the frame (1×);
 *   switch / restart at the slowest rate — timed hops (RTT 100), the frame throttled through its own CDP
 *               session when it runs out of process (else the page's throttling covers it).
 * `img` is the hop page's sprite mode: "plain" is how the game loads sprites today (no crossOrigin), "cors"
 * every new Image() with crossOrigin (the WP-9 option for an opaque origin); null — the page's default.
 */
const IFRAME_VARIANTS = [
  { sandbox: null, img: null },
  { sandbox: "allow-scripts allow-same-origin", img: null },
  { sandbox: "allow-scripts", img: "plain" },
  { sandbox: "allow-scripts", img: "cors" },
];

async function framedPage(browser, origin, childPath, sandbox, rate) {
  const load1 = await waitQuiet();
  const context = await browser.newContext({ viewport: { width: 412, height: 915 }, deviceScaleFactor: 2.625, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  const log = [];
  page.on("console", (m) => {
    if (m.type() === "warning" || m.type() === "error") log.push(`${m.type()}: ${m.text()}`.slice(0, 300));
  });
  page.on("pageerror", (e) => log.push(`pageerror: ${String(e).slice(0, 300)}`));
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
  const child = `http://localhost:${new URL(origin).port}${childPath}`;
  const q = new URLSearchParams({ src: child, ...(sandbox === null ? {} : { sandbox }) });
  await page.goto(`${origin}/iframe-host?${q}`, { waitUntil: "load" });
  const frame = page.frames().find((f) => f.url().startsWith("http://localhost"));
  if (!frame) throw new Error(`no frame for ${child}`);
  let frameThrottle = "page session (frame in process)";
  if (rate !== 1) {
    try {
      const fc = await context.newCDPSession(frame);
      await fc.send("Emulation.setCPUThrottlingRate", { rate });
      frameThrottle = "own session (out-of-process frame)";
    } catch {
      /* the frame shares the page's renderer: the page's throttling applies */
    }
  }
  return { context, page, frame, log, load1, frameThrottle };
}

async function iframeJob(browser, origin, v, rate, job, fn) {
  const childPath = job === "probe" ? "/bench/tile-gen-phone.html" : `/bench/hop-proto/index.html${v.img ? `?img=${v.img}` : ""}`;
  const { context, frame, log, load1, frameThrottle } = await framedPage(browser, origin, childPath, v.sandbox, rate);
  try {
    const ready = job === "probe" ? () => Boolean(window.hexBench) : () => Boolean(window.hopProto);
    await frame.waitForFunction(ready, null, { timeout: 30_000 });
    let result;
    try {
      result = await fn(frame);
    } catch (err) {
      result = { error: String(err).slice(0, 300) };
    }
    const env = job === "probe" ? null : await frame.evaluate(() => window.hopProto.env()).catch(() => null);
    return { job, rate, frameThrottle, load1, loadAfter: Math.round(os.loadavg()[0] * 10) / 10, webgl: env?.webgl ?? null, env, log: log.slice(0, 30), warnings: log.filter((l) => /WebGL|context/i.test(l)).length, result };
  } finally {
    await context.close();
  }
}

async function iframeSuite(browser, origin, rates, hops) {
  const slow = Math.max(...rates);
  const short = { ...NET, rttMs: 20, commitMs: 5, arriveMs: 5 };
  const out = [];
  // --variants 2,3: only these rows of IFRAME_VARIANTS (0-based).
  const pick = arg("variants", "");
  const variants = pick ? pick.split(",").map((i) => IFRAME_VARIANTS[Number(i)]).filter(Boolean) : IFRAME_VARIANTS;
  for (const v of variants) {
    const jobs = [];
    const say = (j) => {
      const r = j.result ?? {};
      const what = j.job === "probe" ? JSON.stringify(r) : j.job === "crowd" ? `+${r.perCharP50Ms} ms/char p50` : `hops ${r.hops} p50 ${r.hop?.p50} p95 ${r.hop?.p95} lost ${r.contextLost} (retired ${r.retiredLost}) heap ${r.heapFirstMb}→${r.heapLastMb}`;
      console.log(`iframe sandbox=${v.sandbox ?? "none"} img=${v.img ?? "default"} ${j.job} ${j.rate}× [${j.frameThrottle}]: ${what}${r.error ? ` | ERROR ${r.error}` : ""}`);
      jobs.push(j);
      return j;
    };
    // The probe does not depend on the hop page's sprite mode: once per sandbox.
    if (v.img !== "cors") say(await iframeJob(browser, origin, v, 1, "probe", (f) => f.evaluate(() => window.hexBench.probe())));
    const sw = say(await iframeJob(browser, origin, v, 1, "switch-40", (f) => f.evaluate((o) => window.hopProto.run(o), { mode: "switch", order: "par", hops: 40, channelMs: 200, forceGc: true, net: short })));
    say(await iframeJob(browser, origin, v, 1, "restart-40", (f) => f.evaluate((o) => window.hopProto.run(o), { mode: "restart", order: "par", hops: 40, channelMs: 200, forceGc: false, net: short })));
    say(await iframeJob(browser, origin, v, 1, "crowd", (f) => f.evaluate((o) => window.hopProto.crowd(o), { frames: 120, counts: [0, 16, 32] })));
    // Timed hops only where the client runs at all.
    if (!sw.result?.error && hops > 0) {
      for (const mode of ["switch", "restart"]) {
        say(await iframeJob(browser, origin, v, slow, mode, (f) => f.evaluate((o) => window.hopProto.run(o), { mode, order: "par", hops, channelMs: 1500, net: NET })));
      }
    }
    out.push({ sandbox: v.sandbox, img: v.img, jobs });
  }
  return out;
}

async function stabilitySuite(browser, origin, hops) {
  const out = [];
  // Switch variants with a forced GC before each heap reading (a leak shows as a steady climb); restart
  // variants without (leaked contexts pile up until the browser's own GC, as on a phone).
  for (const mode of ["switch", "switch-nopool", "restart", "restart-leak"]) {
    const forceGc = mode.startsWith("switch");
    out.push(await hopRun(browser, origin, 1, { mode, order: "par", hops, channelMs: 200, forceGc, net: { ...NET, rttMs: 20, commitMs: 5, arriveMs: 5 } }));
  }
  return out;
}

// ------------------------------------------------------------------ Safari (WebKit + JSC) on this Mac

/**
 * --suite safari: the pages in the Mac's own Safari — WebKit and JSC, the engine of the iPhone (not iOS
 * itself: other GPU, memory limits, no CPU throttling). No WebDriver: `open -a Safari <url>` with `?auto=…`
 * chains (`next=`), each page sends its JSON to this server (device-*.json). Tab 1: tile bench, timed hops +
 * crowd, stability hops, then an opaque-origin frame (sandbox="allow-scripts": probe, stability hops, timed
 * hops). Tab 2: the same frame with allow-same-origin. Safari must stay visible (rAF), so run it on an idle
 * Mac. Waits for the files (9 in all), then writes safari-<stamp>.json with them.
 */
async function safariSuite(origin, hops) {
  const port = new URL(origin).port;
  const fr = `http://localhost:${port}`;
  const q = (base, params) => `${base}?${new URLSearchParams(params)}`;
  const hop = (o, params) => q(`${o}/bench/hop-proto/index.html`, params);
  const frameChain = (sandbox) =>
    q(`${origin}/iframe-host`, {
      src: q(`${fr}/bench/tile-gen-phone.html`, {
        auto: "probe",
        send: "1",
        next: hop(fr, { auto: "switch,restart,restart-leak", hops: "40", net: "short", send: "1", next: hop(fr, { auto: "switch,restart,crowd", hops: String(hops), send: "1" }) }),
      }),
      sandbox,
    });
  const tab1 = q(`${origin}/bench/tile-gen-phone.html`, {
    auto: "all",
    send: "1",
    next: hop(origin, { auto: "switch,restart,crowd", hops: String(hops), send: "1", next: hop(origin, { auto: "switch,restart,restart-leak", hops: "40", net: "short", send: "1", next: frameChain("allow-scripts") }) }),
  });
  const tab2 = frameChain("allow-scripts allow-same-origin");
  const fromSafari = () =>
    (existsSync(outDir) ? readdirSync(outDir) : [])
      .filter((f) => f.startsWith("device-") && f.endsWith(".json"))
      .map((f) => ({ f, d: JSON.parse(readFileSync(join(outDir, f), "utf8")) }))
      .filter(({ d }) => /Version\/[\d.]+.*Safari/.test(String(d.userAgent ?? "")) && !/Chrome|HeadlessChrome/.test(String(d.userAgent ?? "")));
  const before = new Set(fromSafari().map((x) => x.f));
  const waitFor = async (n, label) => {
    const t0 = Date.now();
    let got = [];
    while (Date.now() - t0 < 20 * 60_000) {
      got = fromSafari().filter((x) => !before.has(x.f));
      if (got.length >= n) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    console.log(`${label}: ${got.length} of ${n} results`);
    return got;
  };
  console.log(`Safari tab 1: ${tab1.length} chars`);
  execFileSync("open", ["-a", "Safari", tab1]);
  await waitFor(6, "tab 1");
  execFileSync("open", ["-a", "Safari", tab2]);
  const all = await waitFor(9, "tab 2");
  return all.map(({ f, d }) => ({ file: f, ...d }));
}

// ------------------------------------------------------------------ main

// --serve listens on the LAN (a phone in the same Wi-Fi); --host 127.0.0.1 keeps it on this Mac (Safari here, adb reverse).
const host = arg("host", flag("serve") ? "0.0.0.0" : "127.0.0.1");
const port = Number(arg("port", flag("serve") ? "8787" : "0"));
const outDir = resolve(arg("out", join(here, "out")));
if (!flag("no-build")) {
  const sizes = await buildBench();
  console.log(`bundles: ${Object.entries(sizes).map(([f, b]) => `${f} ${(b / 1024).toFixed(0)} KB`).join(", ")}`);
}
const server = await startServer(host, port, outDir);
const origin = `http://127.0.0.1:${server.address().port}`;

if (arg("suite", "") === "safari") {
  try {
    const r = await safariSuite(origin, Number(arg("hops", "24")));
    mkdirSync(outDir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    writeFileSync(join(outDir, `safari-${stamp}.json`), JSON.stringify({ meta: { at: new Date().toISOString(), cpu: os.cpus()[0]?.model, loadavg: os.loadavg().map((l) => Math.round(l * 10) / 10) }, runs: r }, null, 2));
    console.log(`results → ${outDir}`);
  } finally {
    server.close();
  }
} else if (flag("serve")) {
  const lan = host === "0.0.0.0" ? Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal).map((i) => i.address) : [];
  for (const ip of lan.length ? lan : ["127.0.0.1"]) {
    console.log(`tile bench:    http://${ip}:${server.address().port}/bench/tile-gen-phone.html`);
    console.log(`hop prototype: http://${ip}:${server.address().port}/bench/hop-proto/`);
  }
  console.log(`Android over USB: adb reverse tcp:${server.address().port} tcp:${server.address().port}, then http://localhost:${server.address().port}/bench/ (a secure context).`);
  console.log(`"Send to bench server" on a page saves its JSON in ${outDir}. Ctrl+C to stop.`);
} else {
  const suite = arg("suite", "all");
  const rates = arg("rates", "1,4,6").split(",").map(Number);
  mkdirSync(outDir, { recursive: true });
  // metal: the Mac's GPU through ANGLE (faster than any phone GPU); swiftshader: software GL on the CPU
  // (the headless default; slower than a phone GPU for fill, not throttled by CDP). Two brackets.
  const gpu = arg("gpu", "metal");
  const GPU_ARGS = { metal: ["--use-angle=metal", "--enable-gpu"], swiftshader: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] };
  if (!GPU_ARGS[gpu]) throw new Error(`--gpu metal|swiftshader, not ${gpu}`);
  const { pw, version } = findPlaywright();
  const exe = findChrome();
  const browser = await pw.chromium.launch({
    executablePath: exe,
    headless: true,
    args: ["--enable-precise-memory-info", "--js-flags=--expose-gc", "--ignore-gpu-blocklist", ...GPU_ARGS[gpu]],
  });
  // CDP CPU throttling applies to pages only ("Operation is only supported for pages, not workers"): worker
  // times here are unthrottled and are NOT a phone number. docs/HEX_BENCH.md §1.1 takes worker generation at
  // 4×/6× from the main thread at the same throttle (the same code); from the worker it uses only what lands
  // on the main thread (clone, finish, frame gaps). Worker generation under throttling is not measured.
  const meta = { at: new Date().toISOString(), gpu, workerThrottled: false, ecores: ECORES, playwright: version, chrome: browser.version(), exe, cpu: os.cpus()[0]?.model, cores: os.cpus().length, loadavg: os.loadavg().map((l) => Math.round(l * 10) / 10) };
  console.log(`chrome ${meta.chrome} (playwright-core ${version}), gpu ${gpu}; load ${meta.loadavg.join(" ")}`);
  try {
    const stamp = `${meta.at.slice(0, 16).replace(/[:T]/g, "-")}-${gpu}${ECORES ? "-ecores" : ""}`;
    if (suite === "tile" || suite === "all") {
      const r = await tileSuite(browser, origin, rates, Number(arg("rounds", "1")), Number(arg("tiles", "27")));
      writeFileSync(join(outDir, `tile-${stamp}.json`), JSON.stringify({ meta, runs: r }, null, 2));
    }
    if (suite === "hop" || suite === "all") {
      const r = await hopSuite(browser, origin, rates, Number(arg("hops", "24")));
      writeFileSync(join(outDir, `hop-${stamp}.json`), JSON.stringify({ meta: { ...meta, repeat: REPEAT }, runs: r }, null, 2));
    }
    if (suite === "order") {
      const r = await orderSuite(browser, origin, rates, Number(arg("hops", "40")));
      writeFileSync(join(outDir, `order-${stamp}.json`), JSON.stringify({ meta: { ...meta, repeat: REPEAT }, runs: r }, null, 2));
    }
    if (suite === "crowd" || suite === "all") {
      const r = await crowdSuite(browser, origin, rates, Number(arg("frames", "240")));
      writeFileSync(join(outDir, `crowd-${stamp}.json`), JSON.stringify({ meta, runs: r }, null, 2));
    }
    if (suite === "iframe" || suite === "all") {
      const r = await iframeSuite(browser, origin, rates, Number(arg("hops", "24")));
      writeFileSync(join(outDir, `iframe-${stamp}.json`), JSON.stringify({ meta, runs: r }, null, 2));
    }
    if (suite === "stability" || suite === "all") {
      const r = await stabilitySuite(browser, origin, Number(arg("stability-hops", arg("hops", "40"))));
      writeFileSync(join(outDir, `stability-${stamp}.json`), JSON.stringify({ meta, runs: r }, null, 2));
    }
    console.log(`results → ${outDir}`);
  } finally {
    await browser.close();
    server.close();
  }
}
