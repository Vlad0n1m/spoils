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
//   node scripts/bench/run-browser.mjs --suite webkit --rates 1,6     # WKWebView in an invisible window (any time)
//   node scripts/bench/run-browser.mjs --suite webkit --chain memory --hops 60   # WebContent + GPU process RSS per path
//   node scripts/bench/run-browser.mjs --suite tile --rates 4,6 --duty  # SIGSTOP/SIGCONT slices: worker slowed too
//   node scripts/bench/run-browser.mjs --serve [--port 8787]  # no browser: serve the pages on the LAN
//   node scripts/bench/run-browser.mjs --suite tile --rates 1 --rounds 2 --ecores   # page AND worker on the E-cores
//   options: --gpu metal|swiftshader (default metal), --quiet <load1> (wait for a calm machine, default 8),
//            --log-requests (one line per request: which pages a phone or Safari really loaded),
//            --repeat R (hop/order: every configuration in R fresh pages; report.mjs pools the hops and
//            prints the spread between pages), --rows main (hop: only the switch/restart rows per rate)
//
// Server (server.mjs): /bench/* → scripts/bench/*, /* → apps/web/public (sprites), the hop prototype's
// stand-in network (/mock/delay, /mock/ws), POST /results of a device run → <out>/device-*.json.
// Playwright: playwright-core from PLAYWRIGHT_CORE or marketing/video/devlog/01-competing/node_modules
// (main checkout); browser: CHROME_HEADLESS or the newest ~/Library/Caches/ms-playwright headless shell.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildBench } from "./build.mjs";
import { deviceResults, hostLine, isWebContent, uniqueStamp } from "./run-util.mjs";
import { startServer } from "./server.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : def;
};
const flag = (name) => args.includes(`--${name}`);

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
/** @param {number} pid */
function childPids(pid) {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}
/** The renderer processes of the browser this script launched. */
function rendererPids() {
  /** @type {number[]} */
  const out = [];
  for (const b of childPids(process.pid)) {
    for (const c of childPids(b)) {
      let cmd = "";
      try {
        cmd = execFileSync("ps", ["-o", "command=", "-p", String(c)], { encoding: "utf8" });
      } catch {
        continue;
      }
      if (cmd.includes("--type=renderer")) out.push(c);
    }
  }
  if (!out.length) throw new Error("no renderer process found");
  return out;
}
function clampRenderers() {
  const pids = rendererPids();
  for (const c of pids) execFileSync("/usr/sbin/taskpolicy", ["-b", "-p", String(c)]);
  return pids;
}

/**
 * --duty: the slowdown `rate`× by SIGSTOP / SIGCONT of whole processes (duty.c: ~1 ms running, then stopped
 * until the measured totals give `rate`) instead of CDP, which stays at 1×. It slows every thread of the page's renderer alike — the
 * worker included, which CDP cannot ("Operation is only supported for pages, not workers") — and the
 * WebContent process of the WebKit host (--suite webkit). The GPU process is not slowed (as with CDP).
 */
const DUTY = flag("duty");
const DUTY_QUANTUM_US = Math.max(200, Number(arg("duty-quantum", "1000")));

/**
 * Child processes to end if this script is interrupted (Ctrl+C, kill): a duty helper outliving its runner
 * keeps slicing, and a WebKit host keeps its window for an hour. The duty helper continues its pids on exit.
 * @type {Set<import("node:child_process").ChildProcess>}
 */
const children = new Set();
const endChildren = () => {
  for (const c of children) c.kill("SIGTERM");
};
for (const sig of /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"])) {
  process.on(sig, () => {
    endChildren();
    process.exit(130);
  });
}
// Any other way out too — an uncaught error (a failed compile of a helper inside the WebKit host's stdout
// handler) ends the process without a signal: the helpers must not outlive it.
process.on("exit", endChildren);
/**
 * @template {import("node:child_process").ChildProcess} C
 * @param {C} c
 * @returns {C}
 */
function track(c) {
  children.add(c);
  c.once("exit", () => children.delete(c));
  return c;
}

/**
 * A native helper in scripts/bench/out/, (re)built when the source is newer.
 * @param {string} name
 * @param {(src: string, exe: string) => [string, string[]]} compile
 */
function nativeTool(name, src, compile) {
  const exe = join(here, "out", name);
  const from = join(here, src);
  if (!existsSync(exe) || statSync(exe).mtimeMs < statSync(from).mtimeMs) {
    mkdirSync(join(here, "out"), { recursive: true });
    const [cmd, argv] = compile(from, exe);
    execFileSync(cmd, argv, { stdio: "inherit" });
  }
  return exe;
}

/**
 * Starts the slices on `pids`; stop() resolves with what duty.c measured (the achieved rate).
 * @param {number[]} pids
 * @param {number} rate
 */
function startDuty(pids, rate) {
  const exe = nativeTool("duty", "duty.c", (src, out) => ["cc", ["-O2", "-o", out, src]]);
  const child = track(spawn(exe, [String(DUTY_QUANTUM_US), String(rate), ...pids.map(String)], { stdio: ["ignore", "pipe", "inherit"] }));
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const exited = new Promise((ok) => child.once("exit", ok));
  return {
    pids,
    /** @returns {Promise<{ nominal: number, achieved: number | null, line: string }>} */
    async stop() {
      child.kill("SIGTERM");
      await exited;
      // Whatever happened to the helper: never leave a process stopped.
      for (const p of pids) {
        try {
          process.kill(p, "SIGCONT");
        } catch {
          /* gone */
        }
      }
      const m = /rate ([\d.]+)/.exec(out);
      return { nominal: rate, achieved: m ? Number(m[1]) : null, line: out.trim() };
    },
  };
}

/**
 * A phone-sized page with the CPU throttled `rate`× (CDP Emulation.setCPUThrottlingRate) before load; with
 * --duty, CDP stays at 1× and the renderer gets duty slices once the page has loaded (`duty`, stop it
 * before closing the context).
 */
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
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: DUTY ? 1 : rate });
  await page.goto(`${origin}${path}`, { waitUntil: "load" });
  if (ECORES) clampRenderers();
  const duty = DUTY && rate > 1 ? startDuty(rendererPids(), rate) : null;
  return { context, page, log, load1, duty };
}

// ------------------------------------------------------------------ suites

async function tileSuite(browser, origin, rates, rounds, tiles) {
  const out = [];
  for (const rate of rates) {
    const { context, page, log, load1, duty } = await phonePage(browser, rate, origin, "/bench/tile-gen-phone.html");
    const t0 = Date.now();
    let r;
    let dutyDone = null;
    try {
      r = await page.evaluate((o) => window.hexBench.run(o), { rounds, tiles });
    } finally {
      if (duty) dutyDone = await duty.stop();
    }
    /** @type {{ kind: string, nominal: number, achieved?: number | null, line?: string }} */
    const throttle = dutyDone ? { kind: "duty", ...dutyDone } : { kind: DUTY ? "none" : "cdp", nominal: rate };
    out.push({ rate, throttle, load1, loadAfter: Math.round(os.loadavg()[0] * 10) / 10, wallS: Math.round((Date.now() - t0) / 1000), log: log.slice(0, 20), ...r });
    const m = r.main.find((x) => x.validate === "basic");
    const w = r.worker.find((x) => x.validate === "basic");
    console.log(`tile ${rate}× ${throttle.kind}${duty ? ` (achieved ${throttle.achieved}×)` : ""}: cold main ${r.cold.mainFirstMs} worker ${r.cold.workerFirstMs} | main basic p50 ${m?.total.p50} p95 ${m?.total.p95} max ${m?.total.max} | worker rt p95 ${w?.roundTrip.p95} gap ${w?.maxFrameGapMs}`);
    await context.close();
  }
  return out;
}

const NET = { rttMs: 100, commitMs: 50, arriveMs: 30, stateBytes: 5100 };

/**
 * Every finished hop page also lands in <out>/partial-<stamp>.json at once, so a run stopped halfway (15.10: the
 * Mac was needed) keeps the pages it measured. The suite's own file replaces it at the end.
 * @type {{ file: string | null, runs: object[] }}
 */
const partial = { file: null, runs: [] };

async function hopRun(browser, origin, rate, cfg) {
  const entry = await hopPage(browser, origin, rate, cfg);
  partial.runs.push(entry);
  if (partial.file) writeFileSync(partial.file, JSON.stringify({ partial: true, runs: partial.runs }, null, 2));
  return entry;
}

async function hopPage(browser, origin, rate, cfg) {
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

// ------------------------------------------------------------------ WebKit + JSC on this Mac: Safari, WKWebView

/**
 * The page chain of a WebKit run, without WebDriver: `?auto=…` pages that chain by `next=` and send their
 * JSON to this server (device-*.json). Tab 1: tile bench, timed hops + crowd, stability hops, then an
 * opaque-origin frame (sandbox="allow-scripts": probe, stability hops, timed hops). Tab 2: the same frame
 * with allow-same-origin. `short`: tile bench, timed hops and crowd only (one tab, 2 results) — a slowed run.
 * `memory`: one fresh tab per path (switch, restart, restart-leak), `hops` hops on the short network each — the
 * memory of the WebContent and GPU processes over the hops (WebKit has no performance.memory).
 * @param {string} origin
 * @param {number} hops
 * @param {"full" | "short" | "memory"} [kind]
 * @returns {{ url: string, expect: number }[]}
 */
function webkitChain(origin, hops, kind = "full") {
  const port = new URL(origin).port;
  const fr = `http://localhost:${port}`;
  /** @param {string} base @param {Record<string, string>} params */
  const q = (base, params) => `${base}?${new URLSearchParams(params)}`;
  /** @param {string} o @param {Record<string, string>} params */
  const hop = (o, params) => q(`${o}/bench/hop-proto/index.html`, params);
  if (kind === "short") return [{ url: q(`${origin}/bench/tile-gen-phone.html`, { auto: "all", send: "1", next: hop(origin, { auto: "switch,restart,crowd", hops: String(hops), send: "1" }) }), expect: 2 }];
  if (kind === "memory") return ["switch", "restart", "restart-leak"].map((m) => ({ url: hop(origin, { auto: m, hops: String(hops), net: "short", send: "1" }), expect: 1 }));
  /** @param {string} sandbox */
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
  return [
    { url: tab1, expect: 6 },
    { url: frameChain("allow-scripts allow-same-origin"), expect: 3 },
  ];
}

/**
 * New device-*.json files in the out dir whose user agent passes `ua`, waited for until there are `n` of
 * them (or `minutes` pass).
 * @param {(ua: string) => boolean} ua
 */
function resultWatcher(ua) {
  const list = () => deviceResults(outDir).filter(({ d }) => ua(String(d.userAgent ?? "")));
  const seen = new Set(list().map((x) => x.f));
  /** @param {number} n @param {string} label @param {number} [minutes] */
  return async (n, label, minutes = 20) => {
    const t0 = Date.now();
    let got = /** @type {{ f: string, d: any }[]} */ ([]);
    while (Date.now() - t0 < minutes * 60_000) {
      got = list().filter((x) => !seen.has(x.f));
      if (got.length >= n) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    for (const x of got) seen.add(x.f);
    console.log(`${label}: ${got.length} of ${n} results`);
    return got;
  };
}

/**
 * --suite safari: the chain in the Mac's own Safari (`open -a Safari`) — WebKit and JSC, the engine of the
 * iPhone (not iOS itself: other GPU, memory limits, no CPU throttling). Safari stops rAF in a hidden tab, so
 * this needs a Mac nobody works at (15.10 a run stalled when the Mac was in use); --suite webkit does not.
 * @param {string} origin
 * @param {number} hops
 */
async function safariSuite(origin, hops) {
  const wait = resultWatcher((ua) => /Version\/[\d.]+.*Safari/.test(ua) && !/Chrome|HeadlessChrome/.test(ua));
  const out = [];
  for (const [i, tab] of webkitChain(origin, hops).entries()) {
    console.log(`Safari tab ${i + 1}: ${tab.url.length} chars`);
    execFileSync("open", ["-a", "Safari", tab.url]);
    out.push(...(await wait(tab.expect, `tab ${i + 1}`)));
  }
  return out.map(({ f, d }) => ({ file: f, ...d }));
}

/**
 * --suite webkit [--rates 1,6]: the same chain in WKWebView (webkit-host.swift): WebKit + JSC + WebGL on
 * ANGLE/Metal, in an invisible window behind all others, so it runs while the Mac is in use. At a rate > 1
 * the WebContent process gets duty slices (as --duty) and the chain is the short one (tile bench + timed
 * hops; `--chain memory`: webkitChain's memory tabs). One host process per tab; every result carries the rate.
 * @param {string} origin
 * @param {number[]} rates
 * @param {number} hops
 */
async function webkitSuite(origin, rates, hops) {
  const exe = nativeTool("webkit-host", "webkit-host.swift", (src, out) => ["swiftc", ["-O", "-o", out, src]]);
  const wait = resultWatcher((ua) => ua.includes("SpoilsBenchWebKit/"));
  const runs = [];
  for (const rate of rates) {
    const kind = arg("chain", "") === "memory" ? "memory" : rate > 1 ? "short" : "full";
    for (const [i, tab] of webkitChain(origin, hops, kind).entries()) {
      await waitQuiet();
      const load1 = Math.round(os.loadavg()[0] * 10) / 10;
      const host = track(spawn(exe, [tab.url, "--seconds", "3600"], { stdio: ["ignore", "pipe", "inherit"] }));
      /** @type {string[]} */
      const log = [];
      /** @type {ReturnType<typeof startDuty> | null} */
      let duty = null;
      /** @type {{ nominal: number, achieved: number | null, line: string }[]} */
      const slices = [];
      let buf = "";
      // The WebContent process's resident memory every 2 s ([ms since start, MB]): WebKit has no
      // performance.memory, so a leak per hop shows only from outside (WebGL buffers live in the GPU process).
      /** @type {number | null} */
      let webPid = null;
      /** @type {number | null} */
      let gpuPid = null;
      /** [ms since start, WebContent MB, GPU process MB or null] */
      /** @type {[number, number, number | null][]} */
      const rss = [];
      const t0 = Date.now();
      /** @param {number | null} pid */
      const rssMb = (pid) => {
        if (!pid) return null;
        try {
          const kb = Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim());
          return kb > 0 ? Math.round(kb / 1024) : null;
        } catch {
          return null;
        }
      };
      const sampler = setInterval(() => {
        const web = rssMb(webPid);
        if (web !== null) rss.push([Date.now() - t0, web, rssMb(gpuPid)]);
      }, kind === "memory" ? 1000 : 2000);
      host.stdout.on("data", async (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const h = hostLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (h.kind === "log") {
            if (log.length < 60) log.push(h.text.slice(0, 300));
            continue;
          }
          if (h.kind === "gpupid") {
            gpuPid = h.pid;
            continue;
          }
          // A pid is SIGSTOPped below: only a WebKit WebContent process, never whatever a line names.
          if (!isWebContent(h.pid)) {
            if (log.length < 60) log.push(`pid ${h.pid} is not a WebContent process: ignored`);
            continue;
          }
          webPid = h.pid;
          if (rate <= 1 || (duty && duty.pids[0] === h.pid)) continue;
          const prev = duty;
          duty = startDuty([h.pid], rate);
          if (prev) slices.push(await prev.stop());
        }
      });
      const hostExit = new Promise((ok) => host.once("exit", ok));
      let got;
      try {
        got = await wait(tab.expect, `webkit ${rate}× tab ${i + 1}`, 40);
      } finally {
        clearInterval(sampler);
        if (duty) slices.push(await /** @type {ReturnType<typeof startDuty>} */ (duty).stop());
        host.kill("SIGTERM");
        await hostExit;
      }
      runs.push({ rate, chain: kind, tab: i + 1, url: tab.url, startedAt: new Date(t0).toISOString(), load1, loadAfter: Math.round(os.loadavg()[0] * 10) / 10, throttle: rate > 1 ? { kind: "duty", slices } : { kind: "none" }, rssMb: { columns: ["msSinceStart", "webContent", "gpuProcess"], gpuPid, samples: rss }, log, results: got.map(({ f, d }) => ({ file: f, ...d })) });
    }
  }
  return runs;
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
// --log-requests: one line per request (which pages a device or Safari actually loaded).
const server = await startServer({ host, port, outDir, logRequests: flag("log-requests") });
const serverPort = /** @type {import("node:net").AddressInfo} */ (server.address()).port;
const origin = `http://127.0.0.1:${serverPort}`;

if (arg("suite", "") === "safari" || arg("suite", "") === "webkit") {
  const kind = arg("suite", "");
  try {
    const at = new Date().toISOString();
    const rates = arg("rates", "1").split(",").map(Number);
    const r = kind === "safari" ? await safariSuite(origin, Number(arg("hops", "24"))) : await webkitSuite(origin, rates, Number(arg("hops", "24")));
    mkdirSync(outDir, { recursive: true });
    const stamp = uniqueStamp(outDir, at.slice(0, 16).replace(/[:T]/g, "-"));
    const meta = { at, engine: kind === "safari" ? "Safari" : "WKWebView (webkit-host.swift)", macos: os.release(), cpu: os.cpus()[0]?.model, dutyQuantumUs: DUTY_QUANTUM_US, loadavg: os.loadavg().map((l) => Math.round(l * 10) / 10) };
    writeFileSync(join(outDir, `${kind}-${stamp}.json`), JSON.stringify({ meta, runs: r }, null, 2));
    console.log(`results → ${outDir}`);
  } finally {
    server.close();
  }
} else if (flag("serve")) {
  const lan = host === "0.0.0.0" ? Object.values(os.networkInterfaces()).flat().flatMap((i) => (i && i.family === "IPv4" && !i.internal ? [i.address] : [])) : [];
  for (const ip of lan.length ? lan : ["127.0.0.1"]) {
    console.log(`tile bench:    http://${ip}:${serverPort}/bench/tile-gen-phone.html`);
    console.log(`hop prototype: http://${ip}:${serverPort}/bench/hop-proto/`);
  }
  console.log(`Android over USB: adb reverse tcp:${serverPort} tcp:${serverPort}, then http://localhost:${serverPort}/bench/ (a secure context).`);
  console.log(`"Send to bench server" on a page saves its JSON in ${outDir}. Ctrl+C to stop.`);
} else {
  const suite = arg("suite", "all");
  if (DUTY && suite !== "tile") throw new Error("--duty: only --suite tile (and --suite webkit, which slices at --rates > 1)");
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
  // CDP CPU throttling applies to pages only ("Operation is only supported for pages, not workers"): with
  // CDP, worker times are unthrottled and are NOT a phone number (docs/HEX_BENCH.md §1.1 uses only what lands
  // on the main thread: clone, finish, frame gaps). --duty slows the worker too (§1.2.2), --ecores as well.
  const meta = { at: new Date().toISOString(), gpu, workerThrottled: DUTY || ECORES, throttle: DUTY ? { kind: "duty", quantumUs: DUTY_QUANTUM_US } : { kind: "cdp" }, ecores: ECORES, playwright: version, chrome: browser.version(), exe, cpu: os.cpus()[0]?.model, cores: os.cpus().length, loadavg: os.loadavg().map((l) => Math.round(l * 10) / 10) };
  console.log(`chrome ${meta.chrome} (playwright-core ${version}), gpu ${gpu}; load ${meta.loadavg.join(" ")}`);
  try {
    // Never the name of an earlier run's file: a second run in the same minute gets "-r2" (report.mjs orders it after the first).
    const stamp = uniqueStamp(outDir, `${meta.at.slice(0, 16).replace(/[:T]/g, "-")}-${gpu}${ECORES ? "-ecores" : ""}${DUTY ? "-duty" : ""}`);
    partial.file = join(outDir, `partial-${suite}-${stamp}.json`);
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
    if (existsSync(partial.file)) rmSync(partial.file);
    console.log(`results → ${outDir}`);
  } finally {
    await browser.close();
    server.close();
  }
}
