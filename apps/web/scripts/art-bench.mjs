#!/usr/bin/env node
/**
 * ART-finish measurements (docs/HEX_WORLD_PLAN.md, ART-finish), in headless Chromium:
 *   --perf  frame times of the full world map with its SVG plates on a phone held sideways (844×390 at 3× —
 *           2.96 Mpx, about a Seeker's 2400×1080), CPU slowed 1× and 6× (CDP Emulation.setCPUThrottlingRate, the
 *           WP-6 proxy of an average Android): the lobby's World panel (guest, mock world) and the raid's World tab
 *           over the live Pixi canvas (/dev/hex-raid?scene=world), each as shipped (`plates`), with the plates
 *           switched off by a CSS rule (`flat`: what the map cost before the art), and as shipped under
 *           prefers-reduced-motion (`still`: no pulsing ≤ 5 min frame), plus the raid with its World tab closed
 *           (`tile`: Pixi alone) and the lobby with no map open (`closed`). Per run: frames a second, frame p50 /
 *           p95 / p99 / max, frames over 50 ms, and the renderer main thread's busy share (CDP Performance
 *           TaskDuration over the window). The raid's frame rate is the software GL's (swiftshader), not a phone's:
 *           read its main-thread share and the differences between variants;
 *   --yard  screenshots of /dev/yard-art (the oil yard's ground at the raid's zoom: gen, art, stretch, sand) for the
 *           phone (at 1.5×, the renderer's resolution: the canvas's own pixels; at the pump and at the fence) and the
 *           desktop (1×), into --out.
 * Nothing is checked: it prints a table (and --json <file> writes it). Run it alone on the machine: other load
 * skews the numbers (the plan records the load average with them).
 *
 * Usage (from apps/web):
 *   node scripts/art-bench.mjs --serve --perf --yard [--out ../../docs/screens/art-wire] [--seconds 8] [--json f]
 *     [--trace] [--rates 1,6] [--cases lobby:plates,lobby:still,raid:plates,raid:still]
 *   node scripts/art-bench.mjs http://localhost:3001 --perf
 * PLAYWRIGHT_CORE=<dir with node_modules/playwright-core> (not a web dependency; CI pins 1.58.2), CHROMIUM=<binary>;
 * --serve starts `next dev` with the mock world and needs DATABASE_URL (a local test database, schema pushed).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { loadavg } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const opt = (k, d = null) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const serve = args.includes("--serve");
const doPerf = args.includes("--perf");
const doYard = args.includes("--yard");
const out = opt("--out");
const seconds = Number(opt("--seconds", "8"));
const jsonOut = opt("--json");
/** --trace: a Chrome trace over the window — main-thread Paint and the raster work a second (load hardly moves them). */
const doTrace = args.includes("--trace");
/** --cases lobby:plates,raid:still … and --rates 1,6 narrow the perf runs. */
const onlyCases = opt("--cases")?.split(",") ?? null;
const rates = (opt("--rates") ?? "1,6").split(",").map(Number);
const webDir = join(dirname(fileURLToPath(import.meta.url)), "..");
if (out) mkdirSync(out, { recursive: true });

function loadPlaywright() {
  for (const from of [process.env.PLAYWRIGHT_CORE, process.cwd(), webDir].filter(Boolean)) {
    try {
      return createRequire(join(from, "package.json"))("playwright-core");
    } catch {
      /* next */
    }
  }
  console.error("playwright-core not found: set PLAYWRIGHT_CORE to a directory with node_modules/playwright-core");
  process.exit(2);
}

/** A port free on `::` too (`next dev` listens there; e2e-art-wire.mjs). */
function freePort() {
  const probe = (host) =>
    new Promise((resolve, reject) => {
      const s = createServer();
      s.once("error", reject);
      s.listen(0, host, () => {
        const { port } = s.address();
        s.close(() => resolve(port));
      });
    });
  return probe("::").catch(() => probe("0.0.0.0"));
}

async function startServer() {
  if (!process.env.DATABASE_URL) {
    console.error("--serve needs DATABASE_URL (a local test database with the web schema pushed)");
    process.exit(2);
  }
  const env = {
    ...process.env,
    NEXT_PUBLIC_WORLD_API: "mock",
    SESSION_SECRET: process.env.SESSION_SECRET ?? randomBytes(32).toString("hex"),
    GAME_SERVER_HMAC_SECRET: process.env.GAME_SERVER_HMAC_SECRET ?? randomBytes(24).toString("hex"),
    NEXT_TELEMETRY_DISABLED: "1",
  };
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const child = spawn(join(webDir, "node_modules/.bin/next"), ["dev", "--port", String(port)], { cwd: webDir, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const stop = () => {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        /* gone */
      }
    };
    process.on("exit", stop);
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 240_000;
    for (;;) {
      if (child.exitCode !== null) {
        if (/EADDRINUSE/.test(log) && attempt < 3) break;
        throw new Error(`next dev exited (${child.exitCode}):\n${log.slice(-2000)}`);
      }
      try {
        const r = await fetch(`${base}/play`, { redirect: "manual" });
        if (r.status < 500) return { base, stop };
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`next dev did not answer /play in time:\n${log.slice(-2000)}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
    process.off("exit", stop);
  }
}

for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => process.exit(130));

const server = serve ? await startServer() : null;
const base = server?.base ?? args.find((a) => /^https?:\/\//.test(a)) ?? "http://localhost:3001";
const { chromium } = loadPlaywright();
const browser = await chromium.launch({ ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}), args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });

const PHONE = { name: "phone-844x390@3", viewport: { width: 844, height: 390 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const DESKTOP = { name: "desktop-1440x900", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
/** `flat`: the plate polygons paint nothing (CSS beats the fill attribute), the flat tier fill and scrim stay. */
const FLAT_CSS = 'svg[aria-label="World map"] polygon[fill^="url(#hex-plate"]{fill:none!important}';

async function newPage(view, { reducedMotion = "no-preference" } = {}) {
  const ctx = await browser.newContext({ viewport: view.viewport, deviceScaleFactor: view.deviceScaleFactor, isMobile: view.isMobile, hasTouch: view.hasTouch, reducedMotion });
  await ctx.addInitScript(() => {
    const add = () => {
      const st = document.createElement("style");
      st.textContent = "nextjs-portal{display:none!important}";
      document.head.appendChild(st);
    };
    if (document.head) add();
    else document.addEventListener("DOMContentLoaded", add);
    try {
      localStorage.setItem("spoils.coachDone", "1");
    } catch {
      /* no storage */
    }
  });
  await ctx.route("**/api/world/status", async (r) => {
    try {
      const res = await r.fetch();
      const body = await res.json().catch(() => null);
      await r.fulfill({ response: res, json: body && typeof body === "object" ? { ...body, online: true } : body });
    } catch {
      /* closed */
    }
  });
  const page = await ctx.newPage();
  return { ctx, page };
}

/** The lobby on the mock world (a guest: the map is public); `map` opens the World panel's full map. */
async function openLobby(page, map) {
  await page.goto(`${base}/play?world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await page.waitForSelector('svg[aria-label="World map preview"]', { state: "attached", timeout: 120_000 });
  if (!map) return;
  await page.locator('section[aria-label="World"]:visible').getByRole("button", { name: /Open map|World map/ }).first().click();
  await page.locator('[role="dialog"] svg[aria-label="World map"]').waitFor({ state: "attached", timeout: 30_000 });
}

/** The raid bench (Pixi tile, HUD); `world` opens the M overlay's World tab over the canvas. */
async function openRaid(page, world) {
  await page.goto(`${base}/dev/hex-raid?scene=world&world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await page.waitForSelector("[data-bench-canvas][data-ready='1']", { state: "attached", timeout: 120_000 });
  if (world) {
    await page.getByRole("tab", { name: "World" }).click();
    await page.locator('svg[aria-label="World map"]').waitFor({ state: "attached", timeout: 30_000 });
  }
}

/** Every picture of the map has loaded (the measurement starts on a warm map). */
async function mapPicturesLoaded(page) {
  await page
    .waitForFunction(
      () => {
        const svg = document.querySelector('svg[aria-label="World map"]');
        if (!svg) return false;
        const hrefs = [...svg.querySelectorAll("image")].map((i) => i.getAttribute("href"));
        return hrefs.length > 0 && hrefs.every((h) => performance.getEntriesByName(new URL(h, location.href).href).length > 0);
      },
      null,
      { timeout: 30_000 },
    )
    .catch(() => null);
}

const q = (xs, p) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};

/** Frame deltas (rAF) and the main thread's busy time over `seconds`, CPU slowed `rate`×. */
async function measure(page, rate) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
  await cdp.send("Performance.enable");
  await page.waitForTimeout(2000);
  const metric = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]));
  const m0 = await metric();
  if (doTrace) await browser.startTracing(page, { categories: ["devtools.timeline", "disabled-by-default-devtools.timeline"] });
  const t0 = Date.now();
  const deltas = await page.evaluate(
    (ms) =>
      new Promise((resolve) => {
        const d = [];
        let last = performance.now();
        const end = last + ms;
        const f = (t) => {
          d.push(t - last);
          last = t;
          if (t < end) requestAnimationFrame(f);
          else resolve(d);
        };
        requestAnimationFrame(f);
      }),
    seconds * 1000,
  );
  const wall = (Date.now() - t0) / 1000;
  const trace = doTrace ? traceStats(JSON.parse((await browser.stopTracing()).toString("utf8")), wall) : {};
  const m1 = await metric();
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const busy = (k) => (m1[k] ?? 0) - (m0[k] ?? 0);
  return {
    fps: +(deltas.length / seconds).toFixed(1),
    p50: +q(deltas, 0.5).toFixed(1),
    p95: +q(deltas, 0.95).toFixed(1),
    p99: +q(deltas, 0.99).toFixed(1),
    max: +Math.max(...deltas).toFixed(1),
    over50: deltas.filter((x) => x > 50).length,
    // CDP durations are wall time of the throttled thread: its share of the window.
    busyPct: Math.round((busy("TaskDuration") / wall) * 100),
    scriptPct: Math.round((busy("ScriptDuration") / wall) * 100),
    stylePct: Math.round(((busy("RecalcStyleDuration") + busy("LayoutDuration")) / wall) * 100),
    ...trace,
  };
}

/**
 * From a trace: main-thread Paint events a second and their ms a second (the renderer re-recording the page),
 * and the raster work a second (RasterTask on the raster threads, or the GPU process's raster decoder with
 * out-of-process raster) — a repaint of the map's SVG with its plates shows up in both.
 */
function traceStats(trace, wall) {
  const ev = trace.traceEvents ?? trace;
  const sum = (pred) => ev.filter((e) => e.ph === "X" && pred(e)).reduce((a, e) => a + (e.dur ?? 0), 0) / 1000;
  const paints = ev.filter((e) => e.name === "Paint" && e.ph === "X");
  return {
    paintsPerS: +(paints.length / wall).toFixed(1),
    paintMsPerS: +(sum((e) => e.name === "Paint") / wall).toFixed(1),
    rasterMsPerS: +(sum((e) => e.name === "RasterTask" || e.name === "RasterDecoderImpl::DoEndRasterCHROMIUM") / wall).toFixed(1),
  };
}

const rows = [];
if (doPerf) {
  const cases = [
    { scene: "lobby", variant: "closed" },
    { scene: "lobby", variant: "plates" },
    { scene: "lobby", variant: "flat" },
    { scene: "lobby", variant: "still" },
    { scene: "raid", variant: "tile" },
    { scene: "raid", variant: "plates" },
    { scene: "raid", variant: "flat" },
    { scene: "raid", variant: "still" },
  ];
  for (const rate of rates) {
    for (const c of cases.filter((x) => !onlyCases || onlyCases.includes(`${x.scene}:${x.variant}`))) {
      const { ctx, page } = await newPage(PHONE, { reducedMotion: c.variant === "still" ? "reduce" : "no-preference" });
      try {
        if (c.scene === "lobby") await openLobby(page, c.variant !== "closed");
        else await openRaid(page, c.variant !== "tile");
        if (c.variant === "flat") await page.addStyleTag({ content: FLAT_CSS });
        if (c.variant !== "tile" && c.variant !== "closed") await mapPicturesLoaded(page);
        // Wipe-soon frames on the map now (each pulses unless `still`).
        const pulsing = await page.evaluate(() => {
          const layer = document.querySelector("[data-wipe-soon]");
          return layer ? Number(layer.getAttribute("data-wipe-soon")) : document.querySelectorAll('svg[aria-label="World map"] .motion-safe\\:animate-pulse').length;
        });
        const r = await measure(page, rate);
        const row = { view: PHONE.name, cpu: `${rate}x`, scene: c.scene, variant: c.variant, wipeSoonFrames: pulsing, ...r };
        rows.push(row);
        console.log(JSON.stringify(row));
      } catch (e) {
        console.log(`ERROR ${c.scene}/${c.variant} ${rate}x: ${String(e?.message ?? e).split("\n")[0]}`);
      } finally {
        await ctx.close().catch(() => null);
      }
    }
  }
}

if (doYard) {
  /** The phone at 1.5×: the raid renderer's resolution cap, so the shot holds the canvas's own pixels (a 3× phone
   *  shows the same canvas scaled up). */
  const YARD_PHONE = { ...PHONE, name: "phone-844x390", deviceScaleFactor: 1.5 };
  /** The shots the plan links: today's yard, the choice (`art`), the first hand-off (`stretch`) and the sand underlay. */
  const shots = [
    ...["gen", "art", "stretch", "sand"].flatMap((mode) => ["pump", "edge"].map((at) => ({ view: YARD_PHONE, mode, at }))),
    ...["art", "stretch"].map((mode) => ({ view: DESKTOP, mode, at: "pump" })),
  ];
  for (const { view, mode, at } of shots) {
    const { ctx, page } = await newPage(view);
    try {
      await page.goto(`${base}/dev/yard-art?mode=${mode}&at=${at}`, { waitUntil: "domcontentloaded", timeout: 180_000 });
      await page.waitForSelector("[data-bench-canvas][data-ready='1']", { state: "attached", timeout: 120_000 });
      await page.waitForTimeout(2500);
      const z = await page.evaluate(() => ({ zoom: document.querySelector("[data-bench-canvas]")?.dataset.zoom, res: document.querySelector("[data-bench-canvas]")?.dataset.res }));
      console.log(`yard ${view.name} ${mode} ${at}: zoom ${z.zoom}, resolution ${z.res}`);
      if (out) await page.screenshot({ path: join(out, `yard-${mode}-${at}-${view.name}.jpg`), type: "jpeg", quality: 80 });
    } catch (e) {
      console.log(`ERROR yard ${mode} ${at}: ${String(e?.message ?? e).split("\n")[0]}`);
    } finally {
      await ctx.close().catch(() => null);
    }
  }
}

await browser.close();
server?.stop();
if (rows.length) {
  console.log(`\nload average ${loadavg().map((x) => x.toFixed(1)).join(" ")}`);
  console.log("cpu | scene | variant | fps | p50 | p95 | p99 | max ms | >50 ms | main busy % | script % | style+layout %" + (doTrace ? " | paints/s | paint ms/s | raster ms/s" : ""));
  for (const r of rows) {
    const t = doTrace ? ` | ${r.paintsPerS} | ${r.paintMsPerS} | ${r.rasterMsPerS}` : "";
    console.log(`${r.cpu} | ${r.scene} | ${r.variant} | ${r.fps} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.max} | ${r.over50} | ${r.busyPct} | ${r.scriptPct} | ${r.stylePct}${t}`);
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ at: new Date().toISOString(), loadavg: loadavg(), seconds, rows }, null, 2));
}
process.exit(0);
