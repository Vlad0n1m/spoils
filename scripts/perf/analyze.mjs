#!/usr/bin/env node
/**
 * Reading long-session.mjs output (docs/perf/2026-10-21-lag.md):
 *   node scripts/perf/analyze.mjs table <out/label>                     per-minute table + halves
 *   node scripts/perf/analyze.mjs prof <file.cpuprofile> [top]          self / inclusive time by function
 *        (MAPS=<apps/web/.next/static> maps minified frames through a build with productionBrowserSourceMaps)
 *   node scripts/perf/analyze.mjs heap <a.heapsnapshot> <b.heapsnapshot> [top]   node count / size delta b − a
 */
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
let SM = null;
try {
  SM = createRequire(path.join(REPO, "apps/web/package.json"))("next/dist/compiled/source-map");
} catch {
  SM = null;
}
const MAPS = process.env.MAPS; // a .next/static dir
const mapIndex = new Map();
if (MAPS && SM) { const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(d + "/" + e.name); else if (e.name.endsWith(".js.map")) mapIndex.set(e.name.slice(0, -4), d + "/" + e.name); } }; walk(MAPS); }
const consumers = new Map();
function orig(url, line, col) {
  const f = url.split("/").pop();
  const mp = mapIndex.get(f); if (!mp) return null;
  let c = consumers.get(mp); if (!c) { c = new SM.SourceMapConsumer(JSON.parse(readFileSync(mp, "utf8"))); consumers.set(mp, c); }
  const o = c.originalPositionFor({ line: line + 1, column: col });
  if (!o.source) return null;
  return `${o.name ?? "?"} ${o.source.replace(/^.*(node_modules\/|src\/)/, "$1")}:${o.line}`;
}
const [mode, a, b, topArg] = process.argv.slice(2);
if (mode === "table") {
  const rows = readFileSync(path.join(a, "samples.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const f = (v, d = 1) => (v == null ? "-" : typeof v === "number" ? v.toFixed(d) : v);
  console.log("t     phase rfps  tickP50 tickP95 tickMean busy  rb/s  heapMB dom  listen audio iv to gl ws map  pixiObj vis  tex  text");
  for (const r of rows) console.log([f(r.t, 1).padStart(5), r.phase.padEnd(5), f(r.renderFps).padStart(5), f(r.tickP50, 2).padStart(7), f(r.tickP95, 2).padStart(7), f(r.tickMean, 2).padStart(8), f(r.busy, 2).padStart(5), f(r.rebuildsPerS).padStart(5), f(r.heap / 1e6).padStart(6), String(r.dom).padStart(4), String(r.listeners).padStart(6), String(r.audioLive).padStart(5), String(r.intervals).padStart(2), String(r.timeouts).padStart(2), String(r.gl).padStart(2), String(r.ws ?? "-").padStart(2), (r.mapOk === false ? "WRONG" : r.mapOk ? "ok" : "-").padEnd(5), String(r.pixi?.objects ?? "-").padStart(7), String(r.pixi?.visible ?? "-").padStart(4), String(r.pixi?.textures ?? "-").padStart(4), String(r.pixi?.text ?? "-").padStart(5)].join(" "));
  const raid = rows.filter((r) => r.phase === "raid" && r.tickP50 != null);
  const half = Math.floor(raid.length / 2);
  const avg = (xs, k) => xs.reduce((s, r) => s + (r[k] ?? 0), 0) / Math.max(1, xs.length);
  for (const [name, xs] of [["first half", raid.slice(0, half)], ["second half", raid.slice(half)], ["all", raid]]) console.log(`${name}: n ${xs.length} tickP50 ${avg(xs, "tickP50").toFixed(2)} tickP95 ${avg(xs, "tickP95").toFixed(2)} tickMean ${avg(xs, "tickMean").toFixed(2)} busy ${avg(xs, "busy").toFixed(3)} rfps ${avg(xs, "renderFps").toFixed(1)} heap ${(avg(xs, "heap") / 1e6).toFixed(1)}`);
} else if (mode === "prof") {
  const top = Number(b ?? 35);
  const p = JSON.parse(readFileSync(a, "utf8"));
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  const dt = new Map();
  for (let i = 0; i < p.samples.length; i++) dt.set(p.samples[i], (dt.get(p.samples[i]) ?? 0) + (p.timeDeltas[i] ?? 0));
  const total = [...dt.values()].reduce((x, y) => x + y, 0);
  const self = new Map();
  const keyCache = new Map();
  const key = (n) => { const raw = `${n.callFrame.functionName || "(anon)"} ${n.callFrame.url.split("/").pop()}:${n.callFrame.lineNumber}:${n.callFrame.columnNumber}`; if (!MAPS) return raw; let k = keyCache.get(raw); if (k === undefined) { k = (n.callFrame.url ? orig(n.callFrame.url, n.callFrame.lineNumber, n.callFrame.columnNumber) : null) ?? raw; keyCache.set(raw, k); } return k; };
  for (const n of p.nodes) { const k = key(n); self.set(k, (self.get(k) ?? 0) + (dt.get(n.id) ?? 0)); }
  // inclusive
  const parent = new Map();
  for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const incl = new Map();
  for (const n of p.nodes) {
    const t = dt.get(n.id) ?? 0; if (!t) continue;
    const seen = new Set();
    for (let id = n.id; id != null; id = parent.get(id)) { const k = key(byId.get(id)); if (seen.has(k)) continue; seen.add(k); incl.set(k, (incl.get(k) ?? 0) + t); }
  }
  console.log(`total ${(total / 1000).toFixed(0)} ms`);
  console.log("SELF");
  for (const [k, v] of [...self].sort((x, y) => y[1] - x[1]).slice(0, top)) console.log(`${(v / 1000).toFixed(1).padStart(8)} ms ${(100 * v / total).toFixed(1).padStart(5)}%  ${k}`);
  console.log("INCLUSIVE");
  for (const [k, v] of [...incl].sort((x, y) => y[1] - x[1]).slice(0, top)) console.log(`${(v / 1000).toFixed(1).padStart(8)} ms ${(100 * v / total).toFixed(1).padStart(5)}%  ${k}`);
} else if (mode === "heap") {
  const top = Number(topArg ?? 40);
  const agg = (f) => {
    const s = JSON.parse(readFileSync(f, "utf8"));
    const m = s.snapshot.meta; const nf = m.node_fields.length;
    const ti = m.node_fields.indexOf("type"), ni = m.node_fields.indexOf("name"), si = m.node_fields.indexOf("self_size");
    const types = m.node_types[0];
    const out = new Map();
    let total = 0;
    for (let i = 0; i < s.nodes.length; i += nf) {
      const type = types[s.nodes[i + ti]];
      const name = type === "object" || type === "closure" || type === "native" ? `${type}:${s.strings[s.nodes[i + ni]]}` : `(${type})`;
      const r = out.get(name) ?? { n: 0, size: 0 };
      r.n++; r.size += s.nodes[i + si]; total += s.nodes[i + si];
      out.set(name, r);
    }
    return { out, total };
  };
  const A = agg(a), B = agg(b);
  console.log(`total ${(A.total / 1e6).toFixed(1)} MB -> ${(B.total / 1e6).toFixed(1)} MB`);
  const rows = [];
  for (const [k, v] of B.out) { const u = A.out.get(k) ?? { n: 0, size: 0 }; rows.push([k, v.n - u.n, v.size - u.size, u.n, v.n]); }
  for (const [k, u] of A.out) if (!B.out.has(k)) rows.push([k, -u.n, -u.size, u.n, 0]);
  console.log("BY COUNT DELTA");
  for (const r of rows.sort((x, y) => y[1] - x[1]).slice(0, top)) console.log(`${String(r[1]).padStart(8)} (${r[3]} -> ${r[4]})  ${(r[2] / 1e3).toFixed(0).padStart(7)} kB  ${r[0].slice(0, 90)}`);
  console.log("BY SIZE DELTA");
  for (const r of rows.sort((x, y) => y[2] - x[2]).slice(0, 25)) console.log(`${(r[2] / 1e3).toFixed(0).padStart(8)} kB  ${String(r[1]).padStart(7)}  ${r[0].slice(0, 90)}`);
}
