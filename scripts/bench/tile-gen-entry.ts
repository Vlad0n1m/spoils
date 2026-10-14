/**
 * Entry of scripts/bench/tile-gen-phone.html (bundled by build.mjs into dist/tile-gen.js): buttons for a
 * person holding a phone, `window.hexBench.run(opts)` for the Playwright runner (run-browser.mjs).
 * Results leave the phone by "Send to bench server" (POST /results of run-browser.mjs --serve, any
 * context) or "Copy JSON" (Clipboard API only in a secure context, else the execCommand fallback).
 *
 * Without a click (a browser opened by a script, a phone that should not be touched while it runs):
 *   ?auto=all|quick|probe&send=1  — run, then send the JSON to the bench server;
 *   &next=<url on the bench server>   — then open that page (chains runs in one tab or frame).
 */
import { copyStatus, copyText, sendResults } from "../../apps/web/src/lib/dev/bench-export";
import { browserEnv, probeWorkers, runTileGenBench, workerFactory, type TileGenBenchOpts, type TileGenBenchResult, type WorkerProbe } from "../../apps/web/src/lib/dev/hex-bench-browser";
import type { Summary } from "../../apps/web/src/lib/dev/hex-bench";

const scriptSrc = (document.currentScript as HTMLScriptElement | null)?.src ?? location.href;
/**
 * The bench server: the origin this script came from, however the page is framed. (In an opaque-origin
 * iframe `self.origin` is "null", while `location.origin` still names the URL's origin.)
 */
const benchOrigin = new URL(scriptSrc).origin;
/** A game sprite on the bench server (apps/web/public/sprites), for the WebGL upload probe. */
const spriteUrl = new URL("/sprites/box_crate.png", scriptSrc).href;
const workerUrl = new URL("hex-bench-worker.js", scriptSrc).href;
/** URL worker, else the Blob copy (an opaque-origin iframe), as the MapWorker will. */
const workers = workerFactory(workerUrl);
const makeWorker = workers.make;

declare global {
  interface Window {
    hexBench: {
      run(opts?: Partial<Omit<TileGenBenchOpts, "makeWorker">>): Promise<TileGenBenchResult>;
      probe(): Promise<WorkerProbe>;
    };
  }
}

const $ = (id: string) => document.getElementById(id)!;
/**
 * What the JSON on the page is: "Send" files it under this kind. A probe after a run (or a run after a probe)
 * replaces the JSON, and report.mjs reads a "tile" file as a tile bench: a probe sent as "tile" printed as an
 * empty tile row.
 */
let shownKind: "tile" | "probe" = "tile";

function cells(s: Summary): string {
  return `<td>${s.p50}</td><td>${s.p95}</td><td>${s.max}</td>`;
}

function render(r: TileGenBenchResult) {
  const rows: string[] = [];
  rows.push(`<tr><th colspan="4">Cold (first tile of the page / of a new worker)</th></tr>`);
  const warm = r.cold.mainWarmCalls > 0 ? ` (warm: ${r.cold.mainWarmCalls} tile calls before; reload for a cold number)` : "";
  rows.push(`<tr><td>main thread, first tile</td><td colspan="3">${r.cold.mainFirstMs} ms${warm}</td></tr>`);
  rows.push(`<tr><td>new worker → map ready</td><td colspan="3">${r.cold.workerFirstMs} ms (gen ${r.cold.workerFirstGenMs})</td></tr>`);
  rows.push(`<tr><th>Warm</th><th>p50</th><th>p95</th><th>max</th></tr>`);
  for (const m of r.main) rows.push(`<tr><td>main · ${m.validate} · total</td>${cells(m.total)}</tr>`);
  for (const w of r.worker) {
    rows.push(`<tr><td>worker · ${w.validate} · round trip</td>${cells(w.roundTrip)}</tr>`);
    rows.push(`<tr><td>worker · ${w.validate} · clone</td>${cells(w.clone)}</tr>`);
    rows.push(`<tr><td>worker · ${w.validate} · frame gap max</td><td colspan="3">${w.maxFrameGapMs} ms</td></tr>`);
  }
  $("table").innerHTML = rows.join("");
  $("json").textContent = JSON.stringify(r, null, 2);
  shownKind = "tile";
}

function showProbe(p: WorkerProbe) {
  $("json").textContent = JSON.stringify(p, null, 2);
  shownKind = "probe";
}

async function run(opts: Partial<Omit<TileGenBenchOpts, "makeWorker">> = {}): Promise<TileGenBenchResult> {
  $("status").textContent = "Running…";
  for (const b of document.querySelectorAll("button")) b.disabled = true;
  try {
    await workers.ready;
    const r: TileGenBenchResult = { ...(await runTileGenBench({ ...opts, makeWorker, onProgress: (m) => ($("status").textContent = m) })), workerKind: workers.kind() };
    render(r);
    $("status").textContent = "Done";
    return r;
  } catch (err) {
    $("status").textContent = `Failed: ${err instanceof Error ? err.message : String(err)}`;
    throw err;
  } finally {
    for (const b of document.querySelectorAll("button")) b.disabled = false;
  }
}

window.hexBench = { run, probe: () => probeWorkers(workerUrl, spriteUrl) };

const env = browserEnv();
$("env").textContent = `${env.ua}\ncores ${env.cores ?? "?"} · memory ${env.deviceMemoryGb ?? "?"} GB · dpr ${env.dpr} · screen ${env.screen} · iframe ${env.inIframe} · origin ${env.origin} · storage ${env.storage}\nWebGL ${env.webgl ?? "none"}`;
$("run-all").addEventListener("click", () => void run());
$("run-quick").addEventListener("click", () => void run({ tiles: 9, modes: ["basic"] }));
$("probe").addEventListener("click", () => {
  $("status").textContent = "Probing…";
  void probeWorkers(workerUrl, spriteUrl).then((p) => {
    showProbe(p);
    $("status").textContent = `Probe: URL worker ${p.url} · Blob worker ${p.blob} · sprite into WebGL ${p.sprites.plain} (CORS: ${p.sprites.cors})`;
  });
});
$("copy").addEventListener("click", () => void copyText($("json").textContent ?? "").then((r) => ($("status").textContent = copyStatus(r))));
$("send").addEventListener("click", () => {
  const json = $("json").textContent ?? "";
  if (!json) {
    $("status").textContent = "Nothing to send yet: run the bench first";
    return;
  }
  $("status").textContent = "Sending…";
  void sendResults(benchOrigin, shownKind, json)
    .then((f) => ($("status").textContent = `Saved on the bench server: ${f}`))
    .catch((e) => ($("status").textContent = `Send failed (${e instanceof Error ? e.message : String(e)}): use Copy JSON`));
});

/** `next` of an auto run: only a page of the bench server itself. */
function goNext(next: string | null): void {
  if (!next) return;
  try {
    const u = new URL(next, scriptSrc);
    if (u.origin === benchOrigin) location.href = u.href;
  } catch {
    /* not a URL */
  }
}

// ?auto=all|quick|probe&send=1: run without a click, then send (HEX_BENCH §7.2).
{
  const q = new URLSearchParams(location.search);
  const auto = q.get("auto");
  if (auto) {
    const job: Promise<unknown> =
      auto === "probe" ? probeWorkers(workerUrl, spriteUrl) : auto === "quick" ? run({ tiles: 9, modes: ["basic"] }) : run();
    void job
      .then((r) => {
        if (auto === "probe") showProbe(r as WorkerProbe);
        if (q.get("send") !== "1") return;
        return sendResults(benchOrigin, auto === "probe" ? "probe" : "tile", JSON.stringify(r)).then((f) => ($("status").textContent = `Saved on the bench server: ${f}`));
      })
      .catch((e) => ($("status").textContent = `Auto run failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => goNext(q.get("next")));
  }
}
