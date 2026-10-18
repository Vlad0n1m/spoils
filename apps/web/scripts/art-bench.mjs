#!/usr/bin/env node
/**
 * ART-finish measurements (docs/HEX_WORLD_PLAN.md, ART-finish), in headless Chromium:
 *   --perf  frame times of the full world map with its SVG plates on a phone held sideways (844×390 at 3× —
 *           2.96 Mpx, about a Seeker's 2400×1080), CPU slowed 1× and 6× (CDP Emulation.setCPUThrottlingRate, the
 *           WP-6 proxy of an average Android): the lobby's World panel (guest, mock world) and the raid's World tab
 *           over the live Pixi canvas (/dev/hex-raid?scene=world), each as shipped (`plates`), with the plates
 *           switched off by a CSS rule (`flat`: what the map cost before the art), and as shipped under
 *           prefers-reduced-motion (`still`: no pulsing ≤ 5 min frame, no breathing hero), plus the raid with its World
 *           tab closed (`tile`: Pixi alone) and the lobby with no map open (`closed`; `calm` — the same under
 *           prefers-reduced-motion). Per run: frames a second, frame p50 /
 *           p95 / p99 / max, frames over 50 ms, and the renderer main thread's busy share (CDP Performance
 *           TaskDuration over the window). The raid's frame rate is the software GL's (swiftshader), not a phone's:
 *           read its main-thread share and the differences between variants. The page runs on `next dev` unless a URL
 *           of a production server is given (`next start`; the raid cases need the dev bench, /dev/hex-raid);
 *   --yard  screenshots of /dev/yard-art (the oil yard's ground at the raid's zoom: gen, art, stretch, sand) for the
 *           phone (at 1.5×, the renderer's resolution: the canvas's own pixels; at the pump and at the fence) and the
 *           desktop (1×), into --out.
 * Nothing is checked: it prints a table (and --json <file> writes it). Run it alone on the machine: other load
 * skews the numbers (the plan records the load average with them).
 *
 * Usage (from apps/web):
 *   node scripts/art-bench.mjs --serve --perf --yard [--out ../../docs/screens/art-wire] [--seconds 8] [--json f]
 *     [--trace] [--layers] [--repeat 3] [--rates 1,6] [--cases lobby:plates,lobby:still,raid:plates,raid:still]
 *     [--idle] [--settle 8]
 *   node scripts/art-bench.mjs http://localhost:3001 --perf
 * Measure a production build (`next build && next start`), not `next dev`: the development React and the dev overlay
 * cost several times more (ART-finish: the open map's main-thread share on a 6× phone read 60 % on `next dev`, 20 %
 * on the production build before the fixes, 5 % after).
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
/**
 * --layers: the compositor layers of the lobby with its full map open and why each exists. ART-finish used it to
 * check the pulsing ≤ 5 min frames: Chromium gives each one its own ActiveOpacityAnimation layer of the frame's box,
 * so the pulse repaints neither the SVG nor its plates.
 */
const doLayers = args.includes("--layers");
/**
 * --idle: no rAF loop over the window. A page that runs requestAnimationFrame every frame gets the whole rendering
 * lifecycle (style, prepaint, commit) every frame, so the frame loop itself adds main-thread work that grows with
 * the DOM; --idle reads the page as it idles — the main thread's busy share and, with --trace, its long tasks (the
 * once-a-second re-render shows there). No frame times then.
 */
const idle = args.includes("--idle");
/** --settle <s>: seconds at 1× between opening a case and its window (the audio bake after the first tap; default 8). */
const SETTLE_MS = Number(opt("--settle", "8")) * 1000;
/** --repeat N: every case N times, interleaved (case order within each round), and the table prints medians. */
const repeat = Math.max(1, Number(opt("--repeat", "1")));
/** --trace-out <dir>: keep each run's raw trace there (chrome://tracing / Perfetto). */
const traceOut = opt("--trace-out");
if (traceOut) mkdirSync(traceOut, { recursive: true });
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

/** A port free on `::` too (ours binds 127.0.0.1 and counts as up once its log says it listens; e2e-art-wire.mjs). */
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
    const child = spawn(join(webDir, "node_modules/.bin/next"), ["dev", "--port", String(port), "--hostname", "127.0.0.1"], { cwd: webDir, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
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
        // Ours only once this child says it listens (Next logs "Ready in" after its own listen, on 127.0.0.1 — the
        // address fetched): before that, a server that took the port between the probe and the listen (another
        // run, another agent's `next dev`) would answer /play and the run would test someone else's build.
        if (!/\bReady in\b/.test(log)) throw new Error("not listening yet");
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

/**
 * The lobby on the mock world (a guest: the map is public); `map` leaves the World panel's full map open. Every
 * lobby case opens the map (`closed` closes it again with Escape) and then settles SETTLE_MS at 1×: the first tap
 * unlocks the audio engine, which bakes its sounds for a few seconds (game/audio/bake.ts, a setTimeout(0) between
 * takes — ~90 of them, ~64 ms/s of main thread at 6×). ART-finish's first runs measured right after the tap and
 * read that one-time bake as the map's cost.
 */
async function openLobby(page, map) {
  await page.goto(`${base}/play?world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await page.waitForSelector('svg[aria-label="World map preview"]', { state: "attached", timeout: 120_000 });
  await page.locator('section[aria-label="World"]:visible').getByRole("button", { name: /Open map|World map/ }).first().click();
  const full = page.locator('[role="dialog"] svg[aria-label="World map"]');
  await full.waitFor({ state: "attached", timeout: 30_000 });
  if (!map) {
    await page.keyboard.press("Escape");
    await full.waitFor({ state: "detached", timeout: 10_000 });
  }
  await page.waitForTimeout(SETTLE_MS);
}

/** The raid bench (Pixi tile, HUD); `world` opens the M overlay's World tab over the canvas. */
async function openRaid(page, world) {
  await page.goto(`${base}/dev/hex-raid?scene=world&world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await page.waitForSelector("[data-bench-canvas][data-ready='1']", { state: "attached", timeout: 120_000 });
  if (world) {
    await page.getByRole("tab", { name: "World" }).click();
    await page.locator('svg[aria-label="World map"]').waitFor({ state: "attached", timeout: 30_000 });
  }
  await page.waitForTimeout(SETTLE_MS);
}

/**
 * Every picture of the map has loaded (the measurement starts on a warm map): each `<image>` href loaded once more
 * through an Image (the browser's cache answers), awaited — nothing keeps polling into the window. ART-finish's first
 * runs waited with waitForFunction on Resource Timing entries: the lobby fills the 250-entry buffer, the predicate
 * never held, and Playwright's poll (a setTimeout(0) about 11 times a second, ~64 ms/s of main thread at 6×) ran
 * through the whole window — the "~100 setTimeout(0) with no stack" of those traces were the bench's own.
 */
async function mapPicturesLoaded(page) {
  const r = await page.evaluate(async () => {
    const svg = document.querySelector('svg[aria-label="World map"]');
    const hrefs = svg ? [...new Set([...svg.querySelectorAll("image")].map((i) => i.getAttribute("href")).filter(Boolean))] : [];
    const ok = await Promise.all(
      hrefs.map(
        (h) =>
          new Promise((res) => {
            const i = new Image();
            i.onload = () => res(true);
            i.onerror = () => res(false);
            i.src = h;
          }),
      ),
    );
    return { n: hrefs.length, ok: ok.filter(Boolean).length };
  });
  if (r.ok < r.n || r.n === 0) console.log(`WARN map pictures loaded ${r.ok}/${r.n}`);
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
  if (doTrace) await browser.startTracing(page, { categories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.stack"] });
  const t0 = Date.now();
  const deltas = idle
    ? (await page.waitForTimeout(seconds * 1000), [])
    : await page.evaluate(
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
  const raw = doTrace ? (await browser.stopTracing()).toString("utf8") : null;
  if (raw && traceOut) writeFileSync(join(traceOut, `${page.__case ?? "case"}-${rate}x-${Date.now()}.json`), raw);
  const trace = raw ? traceStats(JSON.parse(raw), wall) : {};
  const m1 = await metric();
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  const busy = (k) => (m1[k] ?? 0) - (m0[k] ?? 0);
  return {
    fps: +(deltas.length / seconds).toFixed(1),
    p50: +q(deltas, 0.5).toFixed(1),
    p95: +q(deltas, 0.95).toFixed(1),
    p99: +q(deltas, 0.99).toFixed(1),
    max: deltas.length ? +Math.max(...deltas).toFixed(1) : 0,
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
  // The renderer's main thread (the CrRendererMain with the most events) and its top-level tasks over 50 ms.
  const mains = new Set(ev.filter((e) => e.ph === "M" && e.name === "thread_name" && e.args?.name === "CrRendererMain").map((e) => `${e.pid}:${e.tid}`));
  const per = new Map();
  for (const e of ev) if (e.ph === "X" && mains.has(`${e.pid}:${e.tid}`)) per.set(`${e.pid}:${e.tid}`, (per.get(`${e.pid}:${e.tid}`) ?? 0) + 1);
  const main = [...per.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const tasks = ev.filter((e) => e.ph === "X" && e.name === "RunTask" && `${e.pid}:${e.tid}` === main).map((e) => (e.dur ?? 0) / 1000);
  const long = tasks.filter((d) => d > 50);
  return {
    paintsPerS: +(paints.length / wall).toFixed(1),
    paintMsPerS: +(sum((e) => e.name === "Paint") / wall).toFixed(1),
    rasterMsPerS: +(sum((e) => e.name === "RasterTask" || e.name === "RasterDecoderImpl::DoEndRasterCHROMIUM") / wall).toFixed(1),
    longTasks: long.length,
    longestMs: tasks.length ? +Math.max(...tasks).toFixed(1) : 0,
    jsMsPerS: +(sum((e) => e.name === "FunctionCall" && `${e.pid}:${e.tid}` === main) / wall).toFixed(1),
  };
}

const rows = [];
if (doPerf) {
  const cases = [
    { scene: "lobby", variant: "closed" },
    { scene: "lobby", variant: "calm" },
    { scene: "lobby", variant: "plates" },
    { scene: "lobby", variant: "flat" },
    { scene: "lobby", variant: "still" },
    { scene: "raid", variant: "tile" },
    { scene: "raid", variant: "plates" },
    { scene: "raid", variant: "flat" },
    { scene: "raid", variant: "still" },
  ];
  for (const rate of rates) for (let round = 0; round < repeat; round++) {
    for (const c of cases.filter((x) => !onlyCases || onlyCases.includes(`${x.scene}:${x.variant}`))) {
      const { ctx, page } = await newPage(PHONE, { reducedMotion: c.variant === "still" || c.variant === "calm" ? "reduce" : "no-preference" });
      try {
        if (c.scene === "lobby") await openLobby(page, c.variant !== "closed" && c.variant !== "calm");
        else await openRaid(page, c.variant !== "tile");
        if (c.variant === "flat") await page.addStyleTag({ content: FLAT_CSS });
        if (c.variant !== "tile" && c.variant !== "closed") await mapPicturesLoaded(page);
        // Wipe-soon frames on the map now (each pulses unless `still`).
        const pulsing = await page.evaluate(() => document.querySelectorAll('svg[aria-label="World map"] .motion-safe\\:animate-pulse').length);
        page.__case = `${c.scene}-${c.variant}`;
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

if (doLayers) {
  const { ctx, page } = await newPage(PHONE);
  try {
    await openLobby(page, true);
    await mapPicturesLoaded(page);
    const cdp = await ctx.newCDPSession(page);
    // The last layer tree after 3 s (the first one can come before the animations start).
    let layers = [];
    cdp.on("LayerTree.layerTreeDidChange", (e) => {
      if (e.layers) layers = e.layers;
    });
    await cdp.send("LayerTree.enable");
    await page.waitForTimeout(3000);
    // The ≤ 5 min red frames of the full map (each pulses: an opacity animation on an SVG polygon) and their boxes.
    const pulse = await page.evaluate(() =>
      [...document.querySelectorAll('[role="dialog"] svg[aria-label="World map"] .motion-safe\\:animate-pulse')].map((p) => {
        const r = p.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), running: p.getAnimations().length };
      }),
    );
    let animated = 0;
    for (const l of layers) {
      const r = await cdp.send("LayerTree.compositingReasons", { layerId: l.layerId }).catch(() => ({ compositingReasonIds: [] }));
      const ids = r.compositingReasonIds ?? r.compositingReasons ?? [];
      if (ids.some((x) => /opacity|animation/i.test(x))) {
        animated++;
        console.log(`layer ${l.layerId} ${l.width}×${l.height}: ${ids.join(", ")}`);
      }
    }
    console.log(`layers ${layers.length}, with an opacity or animation reason ${animated}; the map's pulsing frames ${JSON.stringify(pulse)}`);
  } catch (e) {
    console.log(`ERROR layers: ${String(e?.message ?? e).split("\n")[0]}`);
  } finally {
    await ctx.close().catch(() => null);
  }
}

await browser.close();
server?.stop();
/** Rows of the same cpu, scene and variant folded to their medians (--repeat), with `n` runs. */
function medians(list) {
  const groups = new Map();
  for (const r of list) {
    const k = `${r.cpu}|${r.scene}|${r.variant}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups.values()].map((g) => {
    const out = { ...g[0], n: g.length };
    for (const key of Object.keys(g[0])) if (typeof g[0][key] === "number") out[key] = q(g.map((x) => x[key]), 0.5);
    return out;
  });
}

if (rows.length) {
  console.log(`\nload average ${loadavg().map((x) => x.toFixed(1)).join(" ")}${repeat > 1 ? ` · medians of ${repeat} interleaved runs` : ""}`);
  console.log(`mode ${idle ? "idle (no rAF loop: no frame times)" : "rAF frame loop"}`);
  console.log("cpu | scene | variant | fps | p50 | p95 | p99 | max ms | >50 ms | main busy % | script % | style+layout %" + (doTrace ? " | paints/s | paint ms/s | raster ms/s | tasks >50 ms | longest task ms | JS ms/s" : ""));
  for (const r of medians(rows)) {
    const t = doTrace ? ` | ${r.paintsPerS} | ${r.paintMsPerS} | ${r.rasterMsPerS} | ${r.longTasks} | ${r.longestMs} | ${r.jsMsPerS}` : "";
    console.log(`${r.cpu} | ${r.scene} | ${r.variant} | ${r.fps} | ${r.p50} | ${r.p95} | ${r.p99} | ${r.max} | ${r.over50} | ${r.busyPct} | ${r.scriptPct} | ${r.stylePct}${t}`);
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ at: new Date().toISOString(), loadavg: loadavg(), seconds, rows }, null, 2));
}
process.exit(0);
