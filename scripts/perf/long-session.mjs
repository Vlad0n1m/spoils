#!/usr/bin/env node
/**
 * Long-session client bench (docs/perf/2026-10-21-lag.md): a phone-shaped headless Chrome (844×390 landscape, DPR 2,
 * touch, Android WebView user agent, CDP CPU throttling) plays SPOILS on a LOCAL stand for N minutes — touch sticks
 * through CDP touch events, USE / inventory / map taps, a teleport every 30 s to explore the tile (dev_hook tp,
 * GAME_TEST_HOOKS=1), gate hops, deaths (dev_hook kill or NPCs), "Back to lobby" and "Play again" in turn — and samples
 * once a minute: Pixi ticker CPU per frame (update + render), main-thread busy share, draw-list rebuilds of render
 * groups, JS heap after GC, DOM nodes, listeners, connected Web Audio nodes, timers, WebGL contexts, open WebSockets,
 * Pixi objects / textures and whether the drawn map is the room's map. Heap snapshots and CPU profiles on request.
 *
 *   node scripts/perf/long-session.mjs --label after --minutes 30 [--throttle 4] [--stint 150000] [--snapshots]
 *        [--profile 4,27] [--seed 7]
 *
 * The page needs `?perf=1` support (renderer.ts exposes window.__spoilsPerf only then). Env: PERF_WEB (default
 * http://127.0.0.1:3101 — a production build of web: `next build` + `next start`), PERF_DB (the stand's DATABASE_URL:
 * the guest gets ten past exits so its gates open), PERF_OUT (output root, default scripts/perf/out), PLAYWRIGHT_CORE
 * (a directory with node_modules/playwright-core), CHROME (browser binary, default Google Chrome). Never point it at a
 * shared or production host: it kills and teleports its own raider with test hooks.
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync, appendFileSync, createWriteStream } from "node:fs";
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
const MINUTES = Number(arg("minutes", 30));
const THROTTLE = Number(arg("throttle", 4));
const SNAPS = argv.includes("--snapshots");
const PROFILE_AT = String(arg("profile", "")).split(",").filter(Boolean).map(Number);
const STINT = Number(arg("stint", 150000));
const SEED = Number(arg("seed", 7));
const WEB = process.env.PERF_WEB ?? "http://127.0.0.1:3101";
const OUT = path.join(process.env.PERF_OUT ?? path.join(HERE, "out"), LABEL);
mkdirSync(OUT, { recursive: true });
const exe = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

let rnd = SEED >>> 0;
const rand = () => ((rnd = (rnd * 1664525 + 1013904223) >>> 0) / 4294967296);
const t0 = Date.now();
const el = () => (Date.now() - t0) / 60000;
const log = (m) => { const s = `[${el().toFixed(2)}m] ${m}`; console.log(s); appendFileSync(`${OUT}/log.txt`, s + "\n"); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await chromium.launch({ executablePath: exe, args: ["--use-angle=metal", "--enable-gpu", "--ignore-gpu-blocklist", "--enable-precise-memory-info", "--js-flags=--expose-gc", "--autoplay-policy=no-user-gesture-required"] });
const ctx = await browser.newContext({ viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true,
  userAgent: "Mozilla/5.0 (Linux; Android 14; Seeker Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36" });
await ctx.addInitScript(() => {
  try { localStorage.setItem("spoils.coachDone", "1"); } catch {}
  const w = window;
  // frame deltas
  w.__ft = [];
  let last = 0;
  const loop = (t) => { if (last) w.__ft.push(t - last); last = t; requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  // long tasks
  w.__lt = { n: 0, ms: 0 };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) { w.__lt.n++; w.__lt.ms += e.duration; } }).observe({ type: "longtask", buffered: false }); } catch {}
  // audio graph: nodes connected and not yet fully disconnected
  // WeakRefs only (the probe must not keep nodes alive): `connected` = connected, not fully disconnected and not
  // collected — a node the graph still owns. Counted after a forced GC at sample time.
  const refs = new Set();
  w.__audio = { refs, made: 0, ctx: 0, count() { let n = 0; for (const r of refs) { const x = r.deref(); if (!x || !x.__conn) refs.delete(r); else n++; } return n; } };
  const AN = w.AudioNode?.prototype;
  if (AN) {
    const c = AN.connect, d = AN.disconnect;
    AN.connect = function (...a) { if (!this.__conn) { this.__conn = 1; refs.add(new WeakRef(this)); w.__audio.made++; } return c.apply(this, a); };
    AN.disconnect = function (...a) { if (a.length === 0) this.__conn = 0; return d.apply(this, a); };
  }
  const AC = w.AudioContext;
  if (AC) w.AudioContext = class extends AC { constructor(...a) { super(...a); w.__audio.ctx++; } };
  // timers
  const si = w.setInterval, ci = w.clearInterval, st = w.setTimeout, ct = w.clearTimeout;
  const iv = new Set(), to = new Set();
  w.__timers = { iv, to };
  w.setInterval = function (...a) { const id = si.apply(this, a); iv.add(id); return id; };
  w.clearInterval = function (id) { iv.delete(id); return ci.call(this, id); };
  w.setTimeout = function (fn, ms, ...rest) { let id; const f = typeof fn === "function" ? function (...x) { to.delete(id); return fn.apply(this, x); } : fn; id = st.call(this, f, ms, ...rest); to.add(id); return id; };
  w.clearTimeout = function (id) { to.delete(id); return ct.call(this, id); };
  // tick CPU: Pixi ticker update+render time, hooked onto every new Application
  w.__cpu = [];
  w.__rebuilds = 0;
  setInterval(() => {
    const sp0 = w.__spoilsPerf;
    const hookGroup = (g) => { if (!g) return; if (!g.__rb) { g.__rb = 1; const is = g.instructionSet; const r = is.reset; is.reset = function (...a) { w.__rebuilds++; return r.apply(this, a); }; } for (const c of g.renderGroupChildren ?? []) hookGroup(c); };
    try { hookGroup(sp0?.app?.stage?.renderGroup); } catch {}
    const sp = w.__spoilsPerf;
    if (!sp?.app?.ticker || sp.app.__cpuHook) return;
    sp.app.__cpuHook = 1;
    let s0 = 0;
    sp.app.ticker.add(() => { s0 = performance.now(); }, null, 1000);
    sp.app.ticker.add(() => { if (s0) w.__cpu.push(performance.now() - s0); s0 = 0; }, null, -1000);
  }, 300);
  // WebSockets still open
  const WS = w.WebSocket; const socks = new Set(); w.__socks = socks;
  w.WebSocket = class extends WS { constructor(...a) { super(...a); socks.add(this); this.addEventListener("close", () => socks.delete(this)); } };
  // GL contexts
  w.__gl = 0;
  const gc = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (t, ...a) { const r = gc.call(this, t, ...a); if (r && /webgl/.test(t) && !this.__counted) { this.__counted = 1; w.__gl++; } return r; };
});
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => { errors.push(e.message); log(`PAGEERR ${String(e.stack ?? e.message).slice(0, 900)}`); });
const cdp = await ctx.newCDPSession(page);
await cdp.send("Performance.enable");
await cdp.send("Emulation.setCPUThrottlingRate", { rate: THROTTLE });

const db = new pg.Pool({ connectionString: process.env.PERF_DB });

// ---------------------------------------------------------------- touch
const fingers = new Map(); // id -> {x,y}
async function touch(type) {
  const touchPoints = [...fingers.entries()].map(([id, p]) => ({ x: p.x, y: p.y, id, radiusX: 8, radiusY: 8, force: 1 }));
  await cdp.send("Input.dispatchTouchEvent", { type, touchPoints }).catch(() => {});
}
async function fingerDown(id, x, y) { fingers.set(id, { x, y }); await touch("touchStart"); }
async function fingerMove(id, x, y) { if (!fingers.has(id)) return fingerDown(id, x, y); fingers.set(id, { x, y }); await touch("touchMove"); }
async function fingerUp(id) { if (!fingers.has(id)) return; fingers.delete(id); await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [...fingers.entries()].map(([i, p]) => ({ x: p.x, y: p.y, id: i })) }).catch(() => {}); }
async function tap(x, y) { const id = 9; fingers.set(id, { x, y }); await touch("touchStart"); await sleep(60); await fingerUp(id); }
const MOVE = { x: 80, y: 322 }, AIM = { x: 780, y: 325 };

// ---------------------------------------------------------------- sampling
const samples = [];
let prevTask = null, prevAt = 0;
async function sample(phase) {
  const page_ = await page.evaluate(() => {
    const w = window;
    const ft = w.__ft.splice(0).sort((a, b) => a - b);
    const q = (p) => (ft.length ? ft[Math.min(ft.length - 1, Math.floor(p * ft.length))] : null);
    const sum = ft.reduce((a, b) => a + b, 0);
    const lt = { ...w.__lt }; w.__lt.n = 0; w.__lt.ms = 0;
    const cpu = (w.__cpu ?? []).splice(0).sort((a, b) => a - b);
    const cq = (p) => (cpu.length ? +cpu[Math.min(cpu.length - 1, Math.floor(p * cpu.length))].toFixed(2) : null);
    const nowS = performance.now(); const span = (nowS - (w.__lastSampleAt ?? nowS)) / 1000; w.__lastSampleAt = nowS;
    const rb = w.__rebuilds; w.__rebuilds = 0;
    const out = { rebuildsPerS: span > 0 ? +(rb / span).toFixed(1) : null, renderFps: span > 0 ? +(cpu.length / span).toFixed(1) : null, tickP50: cq(0.5), tickP95: cq(0.95), tickMean: cpu.length ? +(cpu.reduce((a, b) => a + b, 0) / cpu.length).toFixed(2) : null, fps: ft.length && sum ? (ft.length * 1000) / sum : null, p50: q(0.5), p95: q(0.95), p99: q(0.99), jank50: ft.filter((x) => x > 50).length, frames: ft.length, longTasks: lt.n, longTaskMs: Math.round(lt.ms),
      heap: performance.memory?.usedJSHeapSize ?? null, dom: document.getElementsByTagName("*").length,
      audioLive: (window.gc?.(), w.__audio.count()), audioMade: w.__audio.made, audioCtx: w.__audio.ctx, intervals: w.__timers.iv.size, timeouts: w.__timers.to.size, gl: w.__gl, ws: w.__socks.size };
    const sp = w.__spoilsPerf;
    if (sp?.app?.stage) {
      let n = 0, vis = 0, text = 0, gfx = 0, sprite = 0;
      const walk = (c, v) => { n++; const vv = v && c.visible; if (vv) vis++; const k = c.renderPipeId ?? ""; if (/text/i.test(k)) text++; else if (k === "graphics") gfx++; else if (/sprite/i.test(k)) sprite++; for (const ch of c.children ?? []) walk(ch, vv); };
      if (!sp.app.__cpuHook) {
        sp.app.__cpuHook = 1; w.__cpu = w.__cpu ?? [];
        let s0 = 0;
        sp.app.ticker.add(() => { s0 = performance.now(); }, null, 1000);
        sp.app.ticker.add(() => { if (s0) w.__cpu.push(performance.now() - s0); }, null, -1000);
      }
      walk(sp.app.stage, true);
      const r = sp.app.renderer;
      out.pixi = { objects: n, visible: vis, text, gfx, sprite, textures: r.texture?.managedTextures?.length ?? null, res: r.resolution, w: r.width, h: r.height };
      try { const st = sp.room.state; let pl = 0; st.players?.forEach(() => pl++); out.pixi.players = pl; } catch {}
      try { const m = sp.renderer.map(); out.mapOk = m ? m.id === sp.room.state.mapId : null; out.mapId = m?.id ?? null; } catch {}
    }
    return out;
  }).catch((e) => ({ err: String(e.message).slice(0, 100) }));
  const m = Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value]));
  const s = { t: +el().toFixed(2), phase, ...page_, listeners: m.JSEventListeners, nodes: m.Nodes, docs: m.Documents, jsHeapUsed: m.JSHeapUsedSize, jsHeapTotal: m.JSHeapTotalSize, layouts: m.LayoutCount, styles: m.RecalcStyleCount, scriptS: m.ScriptDuration, taskS: m.TaskDuration };
  s.busy = prevTask != null ? +((m.TaskDuration - prevTask) / ((Date.now() - prevAt) / 1000)).toFixed(3) : null;
  prevTask = m.TaskDuration; prevAt = Date.now();
  samples.push(s);
  if (samples.length % 5 === 0) await page.screenshot({ path: `${OUT}/shot-${samples.length}.jpg`, type: "jpeg", quality: 70 }).catch(() => {});
  appendFileSync(`${OUT}/samples.jsonl`, JSON.stringify(s) + "\n");
  log(`sample ${phase}: rb/s ${s.rebuildsPerS} rfps ${s.renderFps} tick ${s.tickP50}/${s.tickP95} busy ${s.busy} fps ${s.fps?.toFixed(1)} p50 ${s.p50?.toFixed(1)} p95 ${s.p95?.toFixed(1)} heap ${(s.heap / 1e6).toFixed(1)}MB dom ${s.dom} lis ${s.listeners} audio ${s.audioLive} iv ${s.intervals} to ${s.timeouts} gl ${s.gl} ws ${s.ws} map ${s.mapOk === false ? "WRONG(" + s.mapId + ")" : s.mapOk ? "ok" : "-"} pixi ${s.pixi ? `${s.pixi.objects}/${s.pixi.visible} tex ${s.pixi.textures} txt ${s.pixi.text}` : "-"}`);
}

const profiled = new Set();
async function maybeProfile() {
  for (const m of PROFILE_AT) {
    if (profiled.has(m) || el() < m) continue;
    profiled.add(m);
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
    await cdp.send("Profiler.start");
    profiling = Date.now() + 20000;
    profName = `prof-${m}m`;
  }
  if (profiling && Date.now() > profiling) {
    const { profile } = await cdp.send("Profiler.stop");
    writeFileSync(`${OUT}/${profName}.cpuprofile`, JSON.stringify(profile));
    log(`cpu profile ${profName}`);
    profiling = 0;
  }
}
let profiling = 0, profName = "";
async function heapSnapshot(name) {
  await cdp.send("HeapProfiler.enable");
  await cdp.send("HeapProfiler.collectGarbage");
  const f = createWriteStream(`${OUT}/${name}.heapsnapshot`);
  const onChunk = (p) => f.write(p.chunk);
  cdp.on("HeapProfiler.addHeapSnapshotChunk", onChunk);
  await cdp.send("HeapProfiler.takeHeapSnapshot", { reportProgress: false });
  cdp.off("HeapProfiler.addHeapSnapshotChunk", onChunk);
  await new Promise((r) => f.end(r));
  log(`heap snapshot ${name}`);
}

// ---------------------------------------------------------------- flow
const inRaid = () => page.evaluate(() => !!window.__spoilsPerf?.app).catch(() => false);
const text = () => page.evaluate(() => document.body.innerText).catch(() => "");
let userId = null;
let firstRaidCleared = false;

async function clearFirstRaid() {
  if (firstRaidCleared) return;
  const me = await page.evaluate(async () => (await (await fetch("/api/me")).json()).user).catch(() => null);
  if (!me?.id) return;
  userId = me.id;
  for (let i = 0; i < 10; i++) await db.query(`insert into raid_exits (entry_id, match_id, user_id, exit, report, on_map_ms, at) values (gen_random_uuid(), gen_random_uuid(), $1, 'extract', '{"firstRaid": 4}'::jsonb, 600000, now() - interval '1 day')`, [userId]).catch((e) => log(`raid_exits: ${e.message}`));
  firstRaidCleared = true;
  log(`first raid cleared for ${userId}`);
}

async function play() {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await inRaid()) return true;
    const b = page.locator(".play-btn:visible").first();
    await b.click({ timeout: 30000 }).catch(() => {});
    await sleep(1500);
    const g = page.getByText("Play as guest");
    if (await g.count().catch(() => 0)) await g.first().click({ timeout: 5000 }).catch(() => {});
    for (let i = 0; i < 30; i++) { if (await inRaid()) return true; await sleep(1000); }
    log(`play attempt ${attempt} failed: ${(await text()).replace(/\n+/g, " | ").slice(0, 200)}`);
  }
  return false;
}

async function clickText(re, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const loc = page.getByText(re).first();
    if (await loc.count().catch(() => 0)) { await loc.click({ timeout: 3000 }).catch(() => {}); return true; }
    await sleep(500);
  }
  return false;
}

async function releaseAll() { await fingerUp(2); await fingerUp(1); }

/** One raid stint: play with the sticks for `ms`, exploring by teleport. */
async function stint(ms, nextSample) {
  const end = Date.now() + ms;
  let dir = rand() * Math.PI * 2, aimDir = 0, lastTurn = 0, lastTp = Date.now(), lastUse = 0, lastInv = Date.now(), lastMap = Date.now() - 20000, aimOn = false, aimFlip = 0;
  while (Date.now() < end) {
    if (Date.now() >= nextSample.at) { await sample("raid"); nextSample.at += 60000; }
    await maybeProfile();
    if (!(await inRaid())) { log("left the raid unexpectedly"); return "left"; }
    if (await isDead()) { log("died in the raid"); await releaseAll(); return "dead"; }
    const now = Date.now();
    if (now - lastTurn > 3000) { dir = rand() * Math.PI * 2; lastTurn = now; }
    await fingerMove(1, MOVE.x + Math.cos(dir) * 45, MOVE.y + Math.sin(dir) * 45);
    if (now - aimFlip > 2000) { aimOn = !aimOn; aimFlip = now; if (!aimOn) await fingerUp(2); }
    if (aimOn) { aimDir += 0.35; await fingerMove(2, AIM.x + Math.cos(aimDir) * 50, AIM.y + Math.sin(aimDir) * 50); }
    if (now - lastTp > 30000) {
      lastTp = now;
      await page.evaluate(([a, b]) => { const sp = window.__spoilsPerf; const m = sp.renderer.map(); const cx = m.shape?.cx ?? m.width / 2, cy = m.shape?.cy ?? m.height / 2; const r = Math.min(m.width, m.height) * 0.38 * Math.sqrt(a); sp.room.send("dev_hook", { op: "tp", x: cx + Math.cos(b * 6.283) * r, y: cy + Math.sin(b * 6.283) * r }); }, [rand(), rand()]).catch(() => {});
    }
    if (now - lastUse > 15000) { lastUse = now; await releaseAll(); await tap(695, 327); }
    if (now - lastInv > 70000) { lastInv = now; await releaseAll(); await tap(805, 146); await sleep(2500); await page.keyboard.press("Escape").catch(() => {}); await sleep(300); if (/STASH|BACKPACK|INVENTORY/i.test(await text())) await tap(805, 146); }
    if (now - lastMap > 90000) { lastMap = now; await releaseAll(); await tap(782, 104); await sleep(3000); await page.keyboard.press("Escape").catch(() => {}); await page.keyboard.press("m").catch(() => {}); await sleep(300); }
    await sleep(250);
  }
  await releaseAll();
  return "time";
}
const isDead = () => page.evaluate(() => { const sp = window.__spoilsPerf; const me = sp?.room?.state?.players?.get(sp.room.sessionId); return !!me && me.alive === false; }).catch(() => false);

async function hop() {
  const gate = await page.evaluate(() => { const sp = window.__spoilsPerf; const m = sp.renderer.map(); const cx = m.shape?.cx ?? m.width / 2, cy = m.shape?.cy ?? m.height / 2; const g = m.gates?.[Math.floor(Math.random() * (m.gates?.length || 1))]; if (!g) return null; const d = Math.hypot(cx - g.x, cy - g.y); const x = g.x + ((cx - g.x) / d) * 120, y = g.y + ((cy - g.y) / d) * 120; sp.room.send("dev_hook", { op: "tp", x, y }); return { to: g.to, key: m.tile?.key }; }).catch(() => null);
  if (!gate) return false;
  await sleep(2500);
  const before = gate.key;
  const hint = ((await text()).match(/[^\n]*(cross|gate|Gate|T[1-4])[^\n]*/g) ?? []).slice(0, 6).join(" | ");
  log(`at gate toward ${gate.to}: ${hint}`);
  for (let i = 0; i < 3; i++) { await page.keyboard.press("f"); await sleep(400); }
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    const k = await page.evaluate(() => window.__spoilsPerf?.renderer?.map()?.tile?.key ?? null).catch(() => null);
    if (k && k !== before) { log(`hop ${before} -> ${k}`); return true; }
  }
  log(`hop from ${before} toward ${gate.to} did not happen: ${(await text()).replace(/\n+/g, " | ").slice(0, 200)}`);
  return false;
}

await page.goto(`${WEB}/play?perf=1`, { waitUntil: "domcontentloaded" });
await sleep(5000);
const nextSample = { at: Date.now() + 60000 };
await sample("lobby");
let raids = 0, hops = 0, deaths = 0, lobbies = 0;
const endAt = t0 + MINUTES * 60000;
let snapMid = false;
if (!(await play())) throw new Error("could not start a raid");
raids++;
await clearFirstRaid();
if (SNAPS) { await sleep(20000); await heapSnapshot("snap-start"); }
let k = 0, d = 0;
while (Date.now() < endAt) {
  if (!(await inRaid())) { if (!(await play())) { log("PLAY failed"); break; } raids++; }
  const left = endAt - Date.now();
  let r = await stint(Math.min(left, STINT + rand() * STINT * 0.4), nextSample);
  if (Date.now() >= endAt) break;
  if (SNAPS && !snapMid && el() > MINUTES / 2) { snapMid = true; await heapSnapshot("snap-mid"); }
  if (r === "left") continue;
  if (r === "time" && k++ % 2 === 0) { if (await hop()) hops++; continue; }
  // die (or already dead): alternately back to the lobby and Play again
  if (r === "time") await page.evaluate(() => window.__spoilsPerf?.room.send("dev_hook", { op: "kill" })).catch(() => {});
  deaths++;
  await sleep(1500);
  if (deaths <= 2) await page.screenshot({ path: `${OUT}/death-${deaths}.jpg`, type: "jpeg", quality: 70 }).catch(() => {});
  await sleep(2500);
  if (d++ % 2 === 0) {
    await clickText(/^Back to lobby$/i, 20000);
    lobbies++;
    await sleep(3000);
    // the lobby: a few tabs, as a player browses between raids
    for (const tab of ["Gear", "Quests", "Ranks"]) { await clickText(new RegExp(`^${tab}$`), 3000); await sleep(2500); await page.keyboard.press("Escape").catch(() => {}); await sleep(800); }
    if (Date.now() >= nextSample.at) { await sample("lobby"); nextSample.at += 60000; }
    if (!(await play())) { log("re-PLAY failed"); break; }
  } else {
    await clickText(/^Play again$/i, 20000);
    for (let i = 0; i < 30 && !(await inRaid()); i++) await sleep(1000);
    if (!(await inRaid())) { const b = page.getByText("Play as guest"); if (await b.count().catch(() => 0)) await b.first().click().catch(() => {}); if (!(await play())) { log("play again failed"); break; } }
  }
  raids++;
}
await releaseAll();
if (Date.now() >= nextSample.at - 30000) await sample("end");
if (SNAPS) await heapSnapshot("snap-end");
const summary = { label: LABEL, minutes: MINUTES, throttle: THROTTLE, raids, hops, deaths, lobbies, errors: errors.slice(0, 20) };
writeFileSync(`${OUT}/summary.json`, JSON.stringify(summary, null, 2));
log(`done ${JSON.stringify(summary)}`);
await browser.close();
await db.end();
