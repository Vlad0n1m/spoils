#!/usr/bin/env node
/**
 * Weak-PC client bench (docs/perf/2026-10-21-lag.md «Слабые ПК»): a desktop-shaped Chrome (1366×768, DPR 1, mouse and
 * keyboard, Windows user agent) plays SPOILS on a LOCAL stand for N seconds with a graphics quality forced through
 * localStorage, optionally on the CPU renderer (SwiftShader, as Chrome does on a blocklisted old GPU) and with CDP CPU
 * throttling. WASD walks in a random direction (new one every 3 s), the mouse circles the aim, a teleport every 30 s
 * explores the tile (dev_hook tp, GAME_TEST_HOOKS=1); after a death it presses "Play again". Every 10 s it samples the
 * rAF frame interval (fps, p50, p95), the Pixi ticker CPU per frame (update + render) and the main-thread busy share,
 * only while the raider is alive in a raid.
 *
 *   node scripts/perf/weak-pc.mjs --label sw-low --gl swiftshader --quality low --throttle 6 --seconds 150
 *        [--width 1366 --height 768] [--cap30]
 *
 * --gl gpu (default: ANGLE/Metal) | swiftshader (--use-angle=swiftshader, WebGL on the CPU). --quality auto|high|low
 * (`extract.gfx.v1`; auto = whatever the client decides). --cap30: app.ticker.maxFPS = 30 for the run (bench only).
 * Env as long-session.mjs: PERF_WEB, PERF_DB, PERF_OUT, PLAYWRIGHT_CORE, CHROME. Never point it at a shared host.
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "../..");
const req = createRequire(path.join(process.env.PLAYWRIGHT_CORE ?? path.join(REPO, "marketing/video/devlog/01-competing"), "package.json"));
const { chromium } = req("playwright-core");
const pg = createRequire(path.join(REPO, "apps/web/package.json"))("pg");
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf("--" + k); return i < 0 ? d : argv[i + 1] ?? true; };
const LABEL = arg("label", "run");
const SECONDS = Number(arg("seconds", 150));
const THROTTLE = Number(arg("throttle", 1));
const GL = arg("gl", "gpu");
const QUALITY = arg("quality", "auto");
const W = Number(arg("width", 1366)), H = Number(arg("height", 768));
const CAP30 = argv.includes("--cap30");
const WEB = process.env.PERF_WEB ?? "http://127.0.0.1:3101";
const OUT = path.join(process.env.PERF_OUT ?? path.join(HERE, "out"), LABEL);
mkdirSync(OUT, { recursive: true });
const exe = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const t0 = Date.now();
const log = (m) => { const s = `[${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`; console.log(s); appendFileSync(`${OUT}/log.txt`, s + "\n"); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let rnd = 7;
const rand = () => ((rnd = (rnd * 1664525 + 1013904223) >>> 0) / 4294967296);

const glArgs = GL === "swiftshader"
  ? ["--use-angle=swiftshader", "--use-gl=angle", "--enable-unsafe-swiftshader", "--disable-gpu-rasterization"]
  : ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist"];
const browser = await chromium.launch({ executablePath: exe, args: [...glArgs, "--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, isMobile: false, hasTouch: false,
  userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36" });
await ctx.addInitScript((q) => {
  try {
    localStorage.setItem("spoils.coachDone", "1");
    for (const k of ["extract.gfx.auto.v1", "extract.gfx.soft.v1", "extract.gfx.notice.v1"]) localStorage.removeItem(k);
    if (q === "auto") localStorage.removeItem("extract.gfx.v1"); else localStorage.setItem("extract.gfx.v1", q);
  } catch {}
  const w = window;
  w.__ft = [];
  let last = 0;
  const loop = (t) => { if (last) w.__ft.push(t - last); last = t; requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  w.__cpu = [];
  setInterval(() => {
    const sp = w.__spoilsPerf;
    if (!sp?.app?.ticker || sp.app.__cpuHook) return;
    sp.app.__cpuHook = 1;
    let s0 = 0;
    sp.app.ticker.add(() => { s0 = performance.now(); }, null, 1000);
    sp.app.ticker.add(() => { if (s0) w.__cpu.push(performance.now() - s0); s0 = 0; }, null, -1000);
  }, 300);
}, QUALITY);
// The init script resets the gfx keys on every navigation; one run = one page load (Play again keeps the page).
const page = await ctx.newPage();
page.on("pageerror", (e) => log(`PAGEERR ${String(e.message).slice(0, 300)}`));
const cdp = await ctx.newCDPSession(page);
await cdp.send("Performance.enable");
if (THROTTLE > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: THROTTLE });
const db = new pg.Pool({ connectionString: process.env.PERF_DB });

const inRaid = () => page.evaluate(() => !!window.__spoilsPerf?.app).catch(() => false);
const isDead = () => page.evaluate(() => { const sp = window.__spoilsPerf; const me = sp?.room?.state?.players?.get(sp.room.sessionId); return !!me && me.alive === false; }).catch(() => false);
const text = () => page.evaluate(() => document.body.innerText).catch(() => "");
async function play() {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await inRaid()) return true;
    await page.locator(".play-btn:visible").first().click({ timeout: 60000 }).catch(() => {});
    await sleep(1500);
    const g = page.getByText("Play as guest");
    if (await g.count().catch(() => 0)) await g.first().click({ timeout: 5000 }).catch(() => {});
    for (let i = 0; i < 60; i++) { if (await inRaid()) return true; await sleep(1000); }
    log(`play attempt ${attempt} failed: ${(await text()).replace(/\n+/g, " | ").slice(0, 200)}`);
  }
  return false;
}
async function clearFirstRaid() {
  const me = await page.evaluate(async () => (await (await fetch("/api/me")).json()).user).catch(() => null);
  if (!me?.id || !process.env.PERF_DB) return;
  for (let i = 0; i < 10; i++) await db.query(`insert into raid_exits (entry_id, match_id, user_id, exit, report, on_map_ms, at) values (gen_random_uuid(), gen_random_uuid(), $1, 'extract', '{"firstRaid": 4}'::jsonb, 600000, now() - interval '1 day')`, [me.id]).catch(() => {});
}

const samples = [];
let prevTask = null, prevAt = 0;
async function sample() {
  const s = await page.evaluate(() => {
    const w = window;
    const ft = w.__ft.splice(0).sort((a, b) => a - b);
    const cpu = (w.__cpu ?? []).splice(0).sort((a, b) => a - b);
    const q = (a, p) => (a.length ? +a[Math.min(a.length - 1, Math.floor(p * a.length))].toFixed(2) : null);
    const sum = ft.reduce((a, b) => a + b, 0);
    const r = w.__spoilsPerf?.app?.renderer;
    let gfx = {};
    try { gfx = { pref: localStorage.getItem("extract.gfx.v1"), auto: localStorage.getItem("extract.gfx.auto.v1"), soft: localStorage.getItem("extract.gfx.soft.v1") }; } catch {}
    return { fps: ft.length && sum ? +((ft.length * 1000) / sum).toFixed(1) : null, p50: q(ft, 0.5), p95: q(ft, 0.95), tickP50: q(cpu, 0.5), tickP95: q(cpu, 0.95),
      res: r?.resolution ?? null, aa: (() => { try { return r?.gl?.getContextAttributes()?.antialias ?? null; } catch { return null; } })(), gfx };
  }).catch((e) => ({ err: String(e.message).slice(0, 80) }));
  const m = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value]));
  s.busy = prevTask != null ? +((m.TaskDuration - prevTask) / ((Date.now() - prevAt) / 1000)).toFixed(3) : null;
  prevTask = m.TaskDuration; prevAt = Date.now();
  s.t = Math.round((Date.now() - t0) / 1000);
  return s;
}

await page.goto(`${WEB}/play?perf=1`, { waitUntil: "domcontentloaded" });
await sleep(4000);
if (!(await play())) throw new Error("could not start a raid");
await clearFirstRaid();
const renderer = await page.evaluate(() => { const gl = window.__spoilsPerf?.app?.renderer?.gl; const e = gl?.getExtension("WEBGL_debug_renderer_info"); return e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : gl?.getParameter(gl.RENDERER); }).catch(() => null);
log(`renderer: ${renderer}`);
if (CAP30) await page.evaluate(() => { window.__spoilsPerf.app.ticker.maxFPS = 30; });
await page.mouse.move(W / 2 + 200, H / 2);
await sleep(8000); // drop-in, intro zoom
await sample();
const endAt = Date.now() + SECONDS * 1000;
let nextSample = Date.now() + 10000, lastTurn = 0, lastTp = Date.now(), held = [], aim = 0, deaths = 0;
const keysFor = (a) => { const k = []; if (Math.cos(a) > 0.38) k.push("d"); if (Math.cos(a) < -0.38) k.push("a"); if (Math.sin(a) > 0.38) k.push("s"); if (Math.sin(a) < -0.38) k.push("w"); return k; };
while (Date.now() < endAt) {
  if (!(await inRaid()) || (await isDead())) {
    for (const k of held) await page.keyboard.up(k); held = [];
    deaths++;
    log("dead or out: Play again");
    await sleep(4000);
    const again = page.getByText(/^Play again$/i).first();
    if (await again.count().catch(() => 0)) await again.click({ timeout: 5000 }).catch(() => {});
    for (let i = 0; i < 40 && !(await inRaid()); i++) await sleep(1000);
    if (!(await inRaid()) && !(await play())) break;
    if (CAP30) await page.evaluate(() => { window.__spoilsPerf.app.ticker.maxFPS = 30; }).catch(() => {});
    await sleep(8000);
    await sample(); // drop the dead / loading window
    nextSample = Date.now() + 10000;
    continue;
  }
  const now = Date.now();
  if (now - lastTurn > 3000) {
    lastTurn = now;
    for (const k of held) await page.keyboard.up(k);
    held = keysFor(rand() * Math.PI * 2);
    for (const k of held) await page.keyboard.down(k);
  }
  aim += 0.4;
  await page.mouse.move(W / 2 + Math.cos(aim) * 220, H / 2 + Math.sin(aim) * 160);
  if (now - lastTp > 30000) {
    lastTp = now;
    await page.evaluate(([a, b]) => { const sp = window.__spoilsPerf; const m = sp.renderer.map(); const cx = m.shape?.cx ?? m.width / 2, cy = m.shape?.cy ?? m.height / 2; const r = Math.min(m.width, m.height) * 0.38 * Math.sqrt(a); sp.room.send("dev_hook", { op: "tp", x: cx + Math.cos(b * 6.283) * r, y: cy + Math.sin(b * 6.283) * r }); }, [rand(), rand()]).catch(() => {});
  }
  if (now >= nextSample) {
    nextSample += 10000;
    const s = await sample();
    samples.push(s);
    appendFileSync(`${OUT}/samples.jsonl`, JSON.stringify(s) + "\n");
    log(`fps ${s.fps} p50 ${s.p50} p95 ${s.p95} tick ${s.tickP50}/${s.tickP95} busy ${s.busy} res ${s.res} aa ${s.aa} gfx ${JSON.stringify(s.gfx)}`);
  }
  await sleep(200);
}
for (const k of held) await page.keyboard.up(k);
const med = (k) => { const v = samples.map((s) => s[k]).filter((x) => typeof x === "number").sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
const summary = { label: LABEL, gl: GL, quality: QUALITY, throttle: THROTTLE, cap30: CAP30, viewport: `${W}x${H}`, renderer, samples: samples.length, deaths,
  fps: med("fps"), p50: med("p50"), p95: med("p95"), tickP50: med("tickP50"), tickP95: med("tickP95"), busy: med("busy"), last: samples.at(-1) ?? null };
writeFileSync(`${OUT}/summary.json`, JSON.stringify(summary, null, 2));
log(`done ${JSON.stringify(summary)}`);
await page.screenshot({ path: `${OUT}/end.jpg`, type: "jpeg", quality: 70 }).catch(() => {});
await browser.close();
await db.end();
