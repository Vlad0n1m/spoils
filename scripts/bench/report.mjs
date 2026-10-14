#!/usr/bin/env node
// WP-6: Markdown tables for docs/HEX_BENCH.md from the bench outputs (run-browser.mjs, tile-gen-node.mts,
// runtime-mem.mts). Reads the newest file of each kind in the directory (default scripts/bench/out).
//
//   node scripts/bench/report.mjs [dir]
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dir = resolve(process.argv[2] ?? join(here, "out"));

/** Newest JSON whose name starts with `prefix` (and contains `infix`), parsed, or null. */
function newest(prefix, infix = "") {
  if (!existsSync(dir)) return null;
  const f = readdirSync(dir).filter((n) => n.startsWith(prefix) && n.includes(infix) && n.endsWith(".json")).sort().pop();
  return f ? { file: f, data: JSON.parse(readFileSync(join(dir, f), "utf8")) } : null;
}

const row = (cells) => `| ${cells.join(" | ")} |`;
const sep = (n) => `|${" --- |".repeat(n)}`;
const ms = (v) => (v === null || v === undefined || Number.isNaN(v) ? "—" : String(Math.round(v)));

function tile(t) {
  if (!t) return;
  console.log(`\n### Tile generation, headless Chromium (${t.file})\n`);
  console.log(row(["CPU", "cold: first tile, main", "cold: new worker → map", "main basic p50 / p95 / max", "main none p50 / p95 / max", "worker basic round trip p50 / p95 / max", "clone p95", "frame gap during worker gen", "load"]));
  console.log(sep(9));
  for (const r of t.data.runs) {
    const mb = r.main.find((m) => m.validate === "basic");
    const mn = r.main.find((m) => m.validate === "none");
    const wb = r.worker.find((w) => w.validate === "basic");
    const f = (s) => (s ? `${ms(s.p50)} / ${ms(s.p95)} / ${ms(s.max)}` : "—");
    console.log(row([`${r.rate}×`, ms(r.cold.mainFirstMs), ms(r.cold.workerFirstMs), f(mb?.total), f(mn?.total), f(wb?.roundTrip), wb ? String(wb.clone.p95) : "—", wb ? ms(wb.maxFrameGapMs) : "—", `${r.load1}→${r.loadAfter}`]));
  }
  console.log(`\nBy tier, main thread, basic (p50 / max):\n`);
  console.log(row(["CPU", "T1", "T2", "T3", "T4"]));
  console.log(sep(5));
  for (const r of t.data.runs) {
    const mb = r.main.find((m) => m.validate === "basic");
    console.log(row([`${r.rate}×`, ...["T1", "T2", "T3", "T4"].map((k) => (mb?.byTier[k] ? `${ms(mb.byTier[k].p50)} / ${ms(mb.byTier[k].max)}` : "—"))]));
  }
}

function hop(h, label) {
  if (!h) return;
  console.log(`\n### Hop prototype, ${label} (${h.file}; ${h.data.runs[0]?.webgl ?? ""})\n`);
  console.log(row(["CPU", "mode / order", "RTT", "hop p50 / p95 / max", "local switch p50", "of it: app + textures", "first frame p50", "waited for join p50", "prefetch p95", "frame gap in A p95", "lost ctx", "heap MB", "load"]));
  console.log(sep(13));
  for (const r of h.data.runs) {
    const x = r.result;
    console.log(
      row([
        `${r.rate}×`,
        `${r.mode} / ${r.order}`,
        String(r.net?.rttMs ?? ""),
        `${ms(x.hop.p50)} / ${ms(x.hop.p95)} / ${ms(x.hop.max)}`,
        ms(x.local.p50),
        ms(x.appInit.p50),
        ms(x.firstFrame.p50),
        ms(x.joinWait.p50),
        ms(x.prefetch.p95),
        ms(x.channelGap.p95),
        String(x.contextLost),
        `${x.heapFirstMb ?? "—"}→${x.heapLastMb ?? "—"}`,
        `${r.load1}→${r.loadAfter}`,
      ]) + (x.error ? ` **${x.error}**` : ""),
    );
  }
  const parts = h.data.runs.filter((r) => r.mode === "switch" && r.order === "par" && r.net?.rttMs === 100);
  if (parts.length) {
    console.log(`\nBuild of B by part (switch, p50 over the hops):\n`);
    console.log(row(["CPU", "WorldView", "chunk warmup", "fog", "minimap", "containers"]));
    console.log(sep(6));
    for (const r of parts) {
      const med = (k) => {
        const xs = r.result.samples.map((s) => s.buildParts[k]).sort((a, b) => a - b);
        return ms(xs[Math.floor(xs.length / 2)]);
      };
      console.log(row([`${r.rate}×`, med("world"), med("warmup"), med("fog"), med("minimap"), med("containers")]));
    }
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
  console.log(`\n### Worker in a cross-origin iframe (${f.file})\n`);
  console.log(row(["sandbox", "origin", "URL worker", "Blob worker", "WebGL"]));
  console.log(sep(5));
  for (const r of f.data.runs) {
    const p = r.probe;
    console.log(row([r.sandbox ?? "none", p.origin ?? "—", p.url ?? p.error ?? "—", p.blob ?? "—", p.webgl ? "yes" : "no"]));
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
  console.log(`Boot ${d.tiles} tiles: ${d.boot.ms} ms (${d.boot.perTileMs} ms/tile; first ${d.boot.firstTileMs}, p50 ${d.boot.p50TileMs}, max ${d.boot.maxTileMs}).`);
  console.log(`Memory: +${d.memory.totalMb} MB heap + external (${d.memory.perTileMb} MB/tile: heap ${d.memory.heapMb}, external ${d.memory.externalMb}); RSS ${d.memory.baseRssMb} → ${d.memory.endRssMb} MB.`);
  console.log(`Steppe for scale: ${d.steppe.ms} ms, ${d.steppe.totalMb} MB. Room on ${d.room.mapId ?? "—"}: ${JSON.stringify(d.room)}\n`);
  console.log(row(["part", "ms", "MB"]));
  console.log(sep(3));
  for (const [k, v] of Object.entries(d.parts)) console.log(row([k, String(v.ms), String(v.mb)]));
  console.log("");
  console.log(row(["tier", "tiles", "generateMap ms (avg)", "mapRuntime ms (avg)", "MB per tile (parts)"]));
  console.log(sep(5));
  for (const [t, b] of Object.entries(d.byTier)) console.log(row([t, String(b.n), String(b.genMs), String(b.runtimeMs), b.partsMb.join(" / ")]));
}

node(newest("tile-node"));
tile(newest("tile-2"));
mem(newest("runtime-mem"));
hop(newest("hop-", "metal"), "GPU: Metal");
hop(newest("hop-", "swiftshader"), "GPU: SwiftShader");
hop(newest("order-"), "join order");
stability(newest("stability-", "metal"), "GPU: Metal");
stability(newest("stability-", "swiftshader"), "GPU: SwiftShader");
iframe(newest("iframe-"));
