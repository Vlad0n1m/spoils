#!/usr/bin/env node
// WP-6: Markdown tables for docs/HEX_BENCH.md from the bench outputs (run-browser.mjs, tile-gen-node.mts,
// runtime-mem.mts, tile-crowd.mts, tile-payload.mts). Reads the newest file of each kind in the directory (default
// scripts/bench/out). Hop rows pool the hops of every page of one configuration (--repeat) and print n and
// the spread between pages; a nearest-rank p95 of n < 20 is the max and is marked "p95=max".
//
//   node scripts/bench/report.mjs [dir]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { byRun } from "./run-util.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const dir = resolve(process.argv[2] ?? join(here, "out"));

/**
 * Newest JSON whose name starts with `prefix` (and contains `infix`, and passes `keep`), parsed, or null.
 * @param {string} prefix
 * @param {string} [infix]
 * @param {(data: any, name: string) => boolean} [keep]
 * @returns {{ file: string, data: any } | null}
 */
function newest(prefix, infix = "", keep = () => true) {
  if (!existsSync(dir)) return null;
  const names = readdirSync(dir).filter((n) => n.startsWith(prefix) && n.includes(infix) && n.endsWith(".json")).sort(byRun);
  for (let i = names.length - 1; i >= 0; i--) {
    const data = JSON.parse(readFileSync(join(dir, names[i]), "utf8"));
    if (keep(data, names[i])) return { file: names[i], data };
  }
  return null;
}

const row = (cells) => `| ${cells.join(" | ")} |`;
const sep = (n) => `|${" --- |".repeat(n)}`;
const ms = (v) => (v === null || v === undefined || Number.isNaN(v) ? "—" : String(Math.round(v)));

/** Nearest-rank percentile (the same as apps/web/src/lib/dev/hex-bench.ts). */
function pct(sorted, p) {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}
function pool(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, p50: pct(s, 50), p95: pct(s, 95), max: s[s.length - 1] };
}
/** "p50 / p95 / max (n N)", p95 flagged when it can only be the max. */
function triple(xs) {
  const q = pool(xs);
  return `${ms(q.p50)} / ${ms(q.p95)}${q.n < 20 ? " (p95=max)" : ""} / ${ms(q.max)} (n ${q.n})`;
}
const range = (vals) => (vals.length > 1 ? `${ms(Math.min(...vals))}–${ms(Math.max(...vals))}` : ms(vals[0]));

/** Runs of one configuration (rate, mode, order or orders, RTT) together, in file order. */
function groups(runs) {
  const by = new Map();
  for (const r of runs) {
    const key = `${r.rate}|${r.mode}|${r.orders ? r.orders.join("+") : r.order}|${r.net?.rttMs ?? ""}`;
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(r);
  }
  return [...by.values()];
}

function tile(t) {
  if (!t) return;
  const r0 = t.data.runs[0];
  console.log(`\n### Tile generation, headless Chromium (${t.file}; ${r0?.tiles ?? "?"} tiles × ${r0?.rounds ?? 1} rounds = n ${(r0?.tiles ?? 0) * (r0?.rounds ?? 1)} per mode)\n`);
  console.log(row(["CPU", "cold: first tile, main", "cold: new worker → map", "main basic p50 / p95 / max", "main none p50 / p95 / max", "worker basic round trip p50 / p95 / max", "clone p95", "frame gap during worker gen", "load"]));
  console.log(sep(9));
  for (const r of t.data.runs) {
    const mb = r.main.find((m) => m.validate === "basic");
    const mn = r.main.find((m) => m.validate === "none");
    const wb = r.worker.find((w) => w.validate === "basic");
    const f = (s) => (s ? `${ms(s.p50)} / ${ms(s.p95)} / ${ms(s.max)}` : "—");
    // mainWarmCalls > 0: the page had generated tiles before, so that "cold" number is warm (older files lack the field).
    const coldMain = `${ms(r.cold.mainFirstMs)}${r.cold.mainWarmCalls > 0 ? " (warm)" : ""}`;
    console.log(row([`${r.rate}×`, coldMain, ms(r.cold.workerFirstMs), f(mb?.total), f(mn?.total), f(wb?.roundTrip), wb ? String(wb.clone.p95) : "—", wb ? ms(wb.maxFrameGapMs) : "—", `${r.load1}→${r.loadAfter}`]));
  }
  console.log(`\nBy tier, main thread, basic (p50 / max):\n`);
  console.log(row(["CPU", "T1", "T2", "T3", "T4"]));
  console.log(sep(5));
  for (const r of t.data.runs) {
    const mb = r.main.find((m) => m.validate === "basic");
    console.log(row([`${r.rate}×`, ...["T1", "T2", "T3", "T4"].map((k) => (mb?.byTier[k] ? `${ms(mb.byTier[k].p50)} / ${ms(mb.byTier[k].max)}` : "—"))]));
  }
}

/**
 * Worker generation under a real slowdown (run-browser.mjs --ecores: page and worker on the E-cores) against
 * the same page on the P-cores: gen (+ hash) inside the worker vs on the main thread, per validate mode.
 */
function ecores(e, p) {
  if (!e) return;
  console.log(`\n### Worker vs main thread, E-cores (${e.file}) and P-cores (${p?.file ?? "—"})\n`);
  console.log(row(["cores", "validate", "main gen p50 / p95 / max", "worker gen p50 / p95 / max", "worker / main p50, p95", "worker round trip p95", "frame gap during worker gen", "cold: main / new worker", "load"]));
  console.log(sep(9));
  for (const [label, f] of [["P (1×)", p], ["E (1×)", e]]) {
    if (!f) continue;
    const r = f.data.runs[0];
    for (const v of ["none", "basic"]) {
      const m = r.main.find((x) => x.validate === v)?.gen;
      const w = r.worker.find((x) => x.validate === v);
      if (!m || !w) continue;
      const g = w.workerGen;
      console.log(row([label, v, `${ms(m.p50)} / ${ms(m.p95)} / ${ms(m.max)} (n ${m.n})`, `${ms(g.p50)} / ${ms(g.p95)} / ${ms(g.max)} (n ${g.n})`, `${(g.p50 / m.p50).toFixed(2)}, ${(g.p95 / m.p95).toFixed(2)}`, ms(w.roundTrip.p95), ms(w.maxFrameGapMs), `${ms(r.cold.mainFirstMs)} / ${ms(r.cold.workerFirstMs)}`, `${r.load1}→${r.loadAfter}`]));
    }
  }
}

/**
 * Worker vs main thread under duty slices (run-browser.mjs --duty: SIGSTOP / SIGCONT of the renderer, page and
 * worker slowed alike), next to the CDP run of the same session as the control for the main thread.
 */
function duty(d, cdp) {
  if (!d) return;
  console.log(`\n### Worker vs main thread under duty slices (${d.file}; CDP control ${cdp?.file ?? "—"}; quantum ${d.data.meta?.throttle?.quantumUs ?? "?"} µs)\n`);
  console.log(row(["CPU", "throttle (achieved)", "validate", "main gen p50 / p95 / max", "worker gen p50 / p95 / max", "worker / main p50, p95", "worker round trip p95", "frame gap during worker gen", "cold: main / new worker", "load"]));
  console.log(sep(10));
  const all = [...(cdp?.data.runs ?? []).map((r) => ({ r, how: "CDP" })), ...d.data.runs.map((r) => ({ r, how: r.throttle?.kind === "duty" ? `duty (${r.throttle.achieved ?? "?"}×)` : "none" }))];
  all.sort((a, b) => a.r.rate - b.r.rate || a.how.localeCompare(b.how));
  for (const { r, how } of all) {
    for (const v of ["none", "basic"]) {
      const m = r.main.find((x) => x.validate === v)?.gen;
      const w = r.worker.find((x) => x.validate === v);
      if (!m || !w) continue;
      const g = w.workerGen;
      // Under CDP the worker is not slowed: its numbers are not a phone's and are left out.
      const wk = how === "CDP" ? "(not slowed)" : `${ms(g.p50)} / ${ms(g.p95)} / ${ms(g.max)} (n ${g.n})`;
      const ratio = how === "CDP" ? "—" : `${(g.p50 / m.p50).toFixed(2)}, ${(g.p95 / m.p95).toFixed(2)}`;
      console.log(row([`${r.rate}×`, how, v, `${ms(m.p50)} / ${ms(m.p95)} / ${ms(m.max)} (n ${m.n})`, wk, ratio, how === "CDP" ? "—" : ms(w.roundTrip.p95), ms(w.maxFrameGapMs), `${ms(r.cold.mainFirstMs)} / ${how === "CDP" ? "—" : ms(r.cold.workerFirstMs)}`, `${r.load1}→${r.loadAfter}`]));
    }
  }
}

function hop(h, label) {
  if (!h) return;
  console.log(`\n### Hop prototype, ${label} (${h.file}; ${h.data.runs[0]?.webgl ?? ""}; pages per configuration: ${h.data.meta?.repeat ?? 1})\n`);
  console.log(row(["CPU", "mode / order", "RTT", "hop p50 / p95 / max (pooled)", "pages: p50 / p95 range", "local switch p50", "of it: app + textures", "first frame p50", "waited for join p50", "prefetch p95", "frame gap in A p95", "lost ctx", "load"]));
  console.log(sep(13));
  for (const g of groups(h.data.runs)) {
    const r = g[0];
    const all = g.flatMap((x) => x.result.samples);
    const med = (f) => pool(all.map(f)).p50;
    const order = r.orders ? r.orders.join(" ⇄ ") : r.order;
    const err = g.map((x) => x.result.error).filter(Boolean);
    console.log(
      row([
        `${r.rate}×`,
        `${r.mode} / ${order}`,
        String(r.net?.rttMs ?? ""),
        triple(all.map((s) => s.hopMs)),
        g.length > 1 ? `${range(g.map((x) => x.result.hop.p50))} / ${range(g.map((x) => x.result.hop.p95))}` : "—",
        ms(med((s) => s.teardownMs + s.appInitMs + s.buildMs)),
        ms(med((s) => s.appInitMs)),
        ms(med((s) => s.firstFrameMs)),
        ms(med((s) => s.joinWaitMs)),
        ms(pool(all.map((s) => s.prefetchMs)).p95),
        ms(pool(all.map((s) => s.channelGapMs)).p95),
        String(g.reduce((a, x) => a + x.result.contextLost, 0)),
        g.map((x) => `${x.load1}→${x.loadAfter}`).join(", "),
      ]) + (err.length ? ` **${err.join("; ")}**` : ""),
    );
    if (r.orders) {
      for (const o of r.orders) {
        const xs = all.filter((s) => s.order === o).map((s) => s.hopMs);
        const pages = g.map((x) => x.result.byOrder?.[o]).filter(Boolean);
        console.log(row(["", `  ${o}`, "", triple(xs), pages.length > 1 ? `${range(pages.map((p) => p.p50))} / ${range(pages.map((p) => p.p95))}` : "—", "", "", "", ms(pool(all.filter((s) => s.order === o).map((s) => s.joinWaitMs)).p50), "", "", "", ""]));
      }
    }
  }
  const parts = groups(h.data.runs.filter((r) => r.mode === "switch" && r.order === "par" && !r.orders && r.net?.rttMs === 100));
  if (parts.length) {
    console.log(`\nBuild of B by part (switch, p50 over the hops of every page):\n`);
    console.log(row(["CPU", "WorldView", "chunk warmup", "fog", "minimap", "containers"]));
    console.log(sep(6));
    for (const g of parts) {
      const all = g.flatMap((x) => x.result.samples);
      const med = (k) => ms(pool(all.map((s) => s.buildParts[k])).p50);
      console.log(row([`${g[0].rate}×`, med("world"), med("warmup"), med("fog"), med("minimap"), med("containers")]));
    }
  }
}

function crowd(c, label) {
  if (!c) return;
  console.log(`\n### Crowd frames, ${label} (${c.file}; ${c.data.runs[0]?.webgl ?? ""}; scene ${c.data.runs[0]?.result.mapId ?? ""})\n`);
  const ks = c.data.runs[0]?.result.samples.map((x) => x.k) ?? [];
  console.log(row(["CPU", ...ks.map((k) => `K ${k}: JS p50 / p95`), "per character p50 / p95", "of it: characters' update at max K, p50", "frames > 16.7 ms at max K", "rAF gap p95: K 0 → max K", "load"]));
  console.log(sep(ks.length + 6));
  for (const r of c.data.runs) {
    const x = r.result;
    const first = x.samples[0];
    const last = x.samples[x.samples.length - 1];
    console.log(row([`${r.rate}×`, ...x.samples.map((s) => `${s.js.p50} / ${s.js.p95}`), `${x.perCharP50Ms} / ${x.perCharP95Ms}`, last ? String(last.chars.p50) : "—", last ? `${last.over16} of ${last.frames}` : "—", first && last ? `${first.gap.p95} → ${last.gap.p95}` : "—", `${r.load1}→${r.loadAfter}`]) + (x.error ? ` **${x.error}**` : ""));
  }
}

function tileCrowd(t) {
  if (!t) return;
  const d = t.data;
  console.log(`\n### Crowding, server and what a client draws (${t.file}; ${d.node}, ${d.minutes} simulated min per run, load ${d.loadavg.before.join(" ")} → ${d.loadavg.after.join(" ")})\n`);
  console.log(row(["map", "seats", "NPC", "containers", "playable / walkable Mpx²", "per 100 Mpx²: seats / NPC / containers", "in a view: containers p95 / max", "NPC at posts in a view p95 / max", "humans in a view if spread evenly"]));
  console.log(sep(9));
  for (const x of d.densities) console.log(row([x.mapId, String(x.seats), String(x.npcs), String(x.containers), `${x.playableMpx2} / ${x.walkableMpx2}`, `${x.per100.seats} / ${x.per100.npcs} / ${x.per100.containers}`, `${x.containersInView.p95} / ${x.containersInView.max}`, `${x.npcsInView.p95} / ${x.npcsInView.max}`, String(x.humansPerViewUniform)]));
  console.log("");
  console.log(row(["map", "drive (min × seeds)", "humans / NPC", "step CPU avg / p99 / max, ms", "step wall p99 / max", "NPC brains", "awake NPC avg / max", "shots", "drawn players p95 / max", "drawn NPC p95 / max", "drawn total p50 / p95 / p99 / max", "containers in view p95"]));
  console.log(sep(12));
  for (const r of d.runs) {
    console.log(row([r.mapId, `${r.drive} (${r.minutes} min × ${r.seeds?.length ?? 1})`, `${r.humans} / ${r.npcs}`, `${r.stepCpu.mean} / ${r.stepCpu.p99} / ${r.stepCpu.max}`, `${r.stepWall.p99} / ${r.stepWall.max}`, `${Math.round(r.npcBrainShare * 100)} %`, `${r.awakeAvg} / ${r.awakeMax}`, String(r.shots), `${r.drawnPlayers.p95} / ${r.drawnPlayers.max}`, `${r.drawnNpcs.p95} / ${r.drawnNpcs.max}`, `${r.drawnTotal.p50} / ${r.drawnTotal.p95} / ${r.drawnTotal.p99} / ${r.drawnTotal.max}`, String(r.containersInView.p95)]) + (r.errors.length ? ` **${r.errors.join("; ")}**` : ""));
  }
}

function stability(s, label) {
  if (!s) return;
  console.log(`\n### Stability, ${label} (${s.file})\n`);
  console.log(row(["mode", "hops done", "hop p50 / max", "context lost: canvas in use / retired", "WebGL warnings", "heap first → last MB", "error"]));
  console.log(sep(7));
  for (const r of s.data.runs) {
    const x = r.result;
    console.log(row([r.mode, String(x.hops), `${ms(x.hop.p50)} / ${ms(x.hop.max)}`, `${x.contextLost} / ${x.retiredLost ?? "—"}`, String(r.warnings), `${x.heapFirstMb ?? "—"} → ${x.heapLastMb ?? "—"}`, x.error ?? ""]));
  }
}

function iframe(f) {
  if (!f) return;
  console.log(`\n### The client in a cross-origin iframe (${f.file})\n`);
  if (!f.data.runs.some((r) => r.jobs)) {
    // The first run: the worker probe only.
    console.log(row(["sandbox", "origin", "URL worker", "Blob worker", "WebGL"]));
    console.log(sep(5));
    for (const r of f.data.runs) {
      const p = r.probe;
      console.log(row([r.sandbox ?? "none", p.origin ?? "—", p.url ?? p.error ?? "—", p.blob ?? "—", p.webgl ? "yes" : "no"]));
    }
    return;
  }
  const short = (v) => (v === undefined || v === null ? "—" : String(v).replace(/^error: /, "").replace(/Failed to execute 'texImage2D' on 'WebGL2?RenderingContext': /, "texImage2D: ").replace(/Failed to construct 'Worker': .*/, "Failed to construct 'Worker'").slice(0, 120));
  console.log(row(["sandbox", "origin", "storage", "URL worker", "Blob worker", "sprite → WebGL: plain / CORS"]));
  console.log(sep(6));
  for (const r of f.data.runs) {
    const p = r.jobs.find((j) => j.job === "probe")?.result;
    if (!p) continue;
    console.log(row([r.sandbox ?? "none", p.origin ?? "—", String(p.storage ?? "—"), short(p.url ?? p.error), short(p.blob), `${short(p.sprites?.plain)} / ${short(p.sprites?.cors)}`]));
  }
  console.log("");
  console.log(row(["sandbox", "sprites", "job", "CPU", "hops", "hop p50 / p95 / max", "first frame p50", "context lost: in use / retired", "heap first → last MB", "crowd: per character p50 / p95", "load", "error"]));
  console.log(sep(12));
  for (const r of f.data.runs) {
    for (const j of r.jobs) {
      if (j.job === "probe") continue;
      const x = j.result ?? {};
      const hop = j.job !== "crowd";
      const hops = hop && x.samples ? x.samples.map((s) => s.hopMs) : [];
      console.log(
        row([
          r.sandbox ?? "none",
          r.img ?? "default",
          j.job,
          `${j.rate}×`,
          hop ? String(x.hops ?? 0) : "—",
          hop && hops.length ? triple(hops) : "—",
          hop && x.samples?.length ? ms(pool(x.samples.map((s) => s.firstFrameMs)).p50) : "—",
          hop ? `${x.contextLost ?? "—"} / ${x.retiredLost ?? "—"}` : "—",
          hop ? `${x.heapFirstMb ?? "—"} → ${x.heapLastMb ?? "—"}` : "—",
          j.job === "crowd" && !x.error ? `${x.perCharP50Ms} / ${x.perCharP95Ms}` : "—",
          `${j.load1}→${j.loadAfter}`,
          short(x.error ?? ""),
        ]),
      );
    }
  }
}

function payload(p) {
  if (!p) return;
  const d = p.data;
  console.log(`\n### Plan B payload (${p.file}; ${d.format}; ${d.tiles} tiles, hash ok ${d.hashOk}; KB = 1 024 bytes)\n`);
  console.log(row(["encoding", "tile p50 / max, KB", "world as 27 files, KB", "world as one file, KB"]));
  console.log(sep(4));
  for (const [k, label] of [["raw", "raw JSON"], ["gzip6", "gzip -6"], ["gzip9", "gzip -9"], ["br5", "brotli 5"], ["br11", "brotli 11"]]) {
    const t = d.perTileKb[k];
    console.log(row([label, `${t.p50} / ${t.max}`, String(t.sum), String(d.bundleKb[k])]));
  }
}

function node(n) {
  if (!n) return;
  const d = n.data;
  console.log(`\n### Tile generation, Node (${n.file}; ${d.node}, ${d.cpu}, load ${d.loadavg.join(" ")}, cpu = ${d.cpuClock})\n`);
  console.log(row(["validate", "wall p50 / p95 / max", "cpu p50 / p95 / max", "T1 cpu p50", "T2 cpu p50", "T3 cpu p50", "T4 cpu p50", "hash p95", "finish p95"]));
  console.log(sep(9));
  for (const r of d.warm) {
    console.log(row([r.validate, `${ms(r.wall.p50)} / ${ms(r.wall.p95)} / ${ms(r.wall.max)}`, `${ms(r.cpu.p50)} / ${ms(r.cpu.p95)} / ${ms(r.cpu.max)}`, ...["T1", "T2", "T3", "T4"].map((k) => ms(r.byTier[k]?.cpu.p50)), String(r.hash.p95), String(r.finish.p95)]));
  }
  for (const [v, s] of Object.entries(d.cold)) console.log(`\nCold (fresh process, first tile), ${v}: wall p50 ${ms(s.wall.p50)} max ${ms(s.wall.max)}, cpu p50 ${ms(s.cpu.p50)} max ${ms(s.cpu.max)} (n ${s.wall.n})`);
}

function mem(m) {
  if (!m) return;
  const d = m.data;
  console.log(`\n### Static runtimes (${m.file}; ${d.node}, load ${d.loadavg.join(" ")})\n`);
  if (d.boot.cpuMs !== undefined) {
    console.log(`Boot ${d.tiles} tiles in the memory process (load ${d.boot.load1}): CPU ${d.boot.cpuMs} ms (${d.boot.perTileCpuMs} ms/tile; first ${d.boot.firstTileCpuMs}, p50 ${d.boot.p50TileCpuMs}, max ${d.boot.maxTileCpuMs}); wall ${d.boot.ms} ms (${d.boot.perTileMs} ms/tile).`);
    const r = d.bootRuns;
    if (r?.cpuMs) {
      console.log(`Boot in ${r.cpuMs.n} fresh processes (each after load < ${r.quiet}): CPU p50 ${r.cpuMs.p50} ms (${r.cpuMs.min}–${r.cpuMs.max}), ${r.perTileCpuMs.p50} ms/tile (${r.perTileCpuMs.min}–${r.perTileCpuMs.max}); wall p50 ${r.wallMs.p50} ms (${r.wallMs.min}–${r.wallMs.max}), ${r.perTileWallMs.p50} ms/tile; load before each: ${r.runs.map((x) => x.load1).join(", ")}.`);
    }
  } else {
    console.log(`Boot ${d.tiles} tiles: ${d.boot.ms} ms (${d.boot.perTileMs} ms/tile; first ${d.boot.firstTileMs}, p50 ${d.boot.p50TileMs}, max ${d.boot.maxTileMs}).`);
  }
  console.log(`Memory: +${d.memory.totalMb} MB heap + external (${d.memory.perTileMb} MB/tile: heap ${d.memory.heapMb}, external ${d.memory.externalMb}); RSS ${d.memory.baseRssMb} → ${d.memory.endRssMb} MB.`);
  console.log(`Steppe for scale: ${d.steppe.ms} ms, ${d.steppe.totalMb} MB. Room on ${d.room.mapId ?? "—"}: ${JSON.stringify(d.room)}\n`);
  console.log(row(["part", "ms", "MB"]));
  console.log(sep(3));
  for (const [k, v] of Object.entries(d.parts)) console.log(row([k, String(v.ms), String(v.mb)]));
  console.log("");
  console.log(row(["tier", "tiles", "generateMap ms (avg): CPU / wall", "mapRuntime ms (avg): CPU / wall", "MB per tile (parts)"]));
  console.log(sep(5));
  for (const [t, b] of Object.entries(d.byTier)) console.log(row([t, String(b.n), `${b.genCpuMs ?? "—"} / ${b.genMs}`, `${b.runtimeCpuMs ?? "—"} / ${b.runtimeMs}`, b.partsMb.join(" / ")]));
}

/** Runs sent from a real browser (POST /results of --serve: phones, Safari): one block per file. */
function devices() {
  if (!existsSync(dir)) return;
  // Loose device-*.json files and the runs collected in the newest safari-*.json (--suite safari).
  const list = readdirSync(dir)
    .filter((n) => n.startsWith("device-") && n.endsWith(".json"))
    .sort()
    .map((f) => ({ f, d: JSON.parse(readFileSync(join(dir, f), "utf8")) }));
  // Every collection (safari-*.json, webkit-*.json: one per run of the suite); the files one carries are listed once,
  // from it.
  const all = (prefix) => readdirSync(dir).filter((n) => n.startsWith(prefix) && n.endsWith(".json")).sort(byRun).map((n) => ({ file: n, data: JSON.parse(readFileSync(join(dir, n), "utf8")) }));
  const safs = all("safari-");
  const wks = all("webkit-");
  const inCollection = new Set([...safs.flatMap((c) => c.data.runs.map((r) => r.file)), ...wks.flatMap((c) => c.data.runs.flatMap((run) => run.results.map((r) => r.file)))]);
  for (let i = list.length - 1; i >= 0; i--) if (inCollection.has(list[i].f)) list.splice(i, 1);
  for (const c of safs) for (const r of c.data.runs) list.push({ f: r.file, d: r });
  // --suite webkit: runs grouped by rate (duty slices at > 1×).
  for (const c of wks) for (const run of c.data.runs) for (const r of run.results) list.push({ f: `${run.rate}× ${r.file}`, d: r });
  list.sort((a, b) => String(a.d.receivedAt ?? a.f).localeCompare(String(b.d.receivedAt ?? b.f)));
  if (!list.length) return;
  console.log(`\n### Device runs (${list.length}${[...safs, ...wks].map((c) => `; ${c.file}`).join("")})\n`);
  console.log(row(["file", "browser", "origin / in iframe", "what", "result"]));
  console.log(sep(5));
  const f3 = (x) => (x ? `${ms(x.p50)} / ${ms(x.p95)} / ${ms(x.max)}` : "—");
  for (const { f, d } of list) {
    const b = d.body ?? {};
    const ua = String(d.userAgent ?? "").match(/(Version\/[\d.]+ (Mobile\/\S+ )?Safari|SpoilsBenchWebKit\/\d+|Chrome\/[\d.]+|Firefox\/[\d.]+)/)?.[0] ?? String(d.userAgent ?? "").slice(0, 40);
    const env = b.env ?? {};
    const where = `${env.origin ?? b.origin ?? "—"} / ${env.inIframe ?? b.inIframe ?? "—"}`;
    if (d.kind === "tile") {
      const g = (a, v) => a?.find((x) => x.validate === v);
      const parts = ["none", "basic"].map((v) => `main ${v} ${f3(g(b.main, v)?.total)}; worker ${v} gen ${f3(g(b.worker, v)?.workerGen)}`);
      console.log(row([f.slice(0, 40), ua, where, `tile (${b.tiles}×${b.rounds}, worker ${b.workerKind ?? "?"})`, `cold main ${ms(b.cold?.mainFirstMs)}${b.cold?.mainWarmCalls > 0 ? " (warm: not a cold number)" : ""} / worker ${ms(b.cold?.workerFirstMs)}; ${parts.join("; ")}`]));
    } else if (d.kind === "probe") {
      console.log(row([f.slice(0, 40), ua, where, "probe", `storage ${b.storage}; URL worker ${b.url}; Blob worker ${b.blob}; sprite plain ${b.sprites?.plain}; CORS ${b.sprites?.cors}`]));
    } else if (d.kind === "hop") {
      for (const h of b.hops ?? []) {
        console.log(row([f.slice(0, 40), ua, where, `hops ${h.mode}/${h.order} RTT ${h.net?.rttMs} (sprites ${b.imageMode ?? "plain"}, worker ${b.workerKind ?? "?"})`, `n ${h.hops}: hop ${f3(h.hop)}; first frame p50 ${ms(h.firstFrame?.p50)}; lost ${h.contextLost} / retired ${h.retiredLost}; heap ${h.heapFirstMb ?? "—"} → ${h.heapLastMb ?? "—"}${h.error ? `; **${h.error}**` : ""}`]));
      }
      for (const c of b.crowd ?? []) {
        console.log(row([f.slice(0, 40), ua, where, `crowd ${c.mapId}`, `${(c.samples ?? []).map((x) => `K ${x.k}: ${x.js.p50} / ${x.js.p95}`).join(", ")}; per character ${c.perCharP50Ms} / ${c.perCharP95Ms}${c.error ? `; **${c.error}**` : ""}`]));
      }
    }
  }
}

node(newest("tile-node"));
tile(newest("tile-2", "", (d) => !d.meta?.ecores && d.meta?.throttle?.kind !== "duty" && d.runs.length > 1));
{
  const e = newest("tile-2", "ecores", (d) => d.meta?.ecores);
  ecores(e, e ? newest("tile-2", "", (d, f) => !d.meta?.ecores && d.runs.length === 1 && d.runs[0].rate === 1 && f.slice(0, 21) === e.file.slice(0, 21)) : null);
}
{
  const d = newest("tile-2", "duty", (x) => x.meta?.throttle?.kind === "duty");
  duty(d, d ? newest("tile-2", "", (x, f) => x.meta?.throttle?.kind === "cdp" && !x.meta?.ecores && f < d.file) : null);
}
mem(newest("runtime-mem"));
payload(newest("tile-payload"));
hop(newest("hop-", "metal"), "GPU: Metal");
hop(newest("hop-", "swiftshader"), "GPU: SwiftShader");
hop(newest("order-"), "join order");
crowd(newest("crowd-", "metal"), "GPU: Metal");
crowd(newest("crowd-", "swiftshader"), "GPU: SwiftShader");
tileCrowd(newest("tile-crowd"));
stability(newest("stability-", "metal"), "GPU: Metal");
stability(newest("stability-", "swiftshader"), "GPU: SwiftShader");
iframe(newest("iframe-"));
devices();
