/**
 * Entry of scripts/bench/hop-proto/index.html (bundled by ../build.mjs into dist/hop-proto.js): the hop
 * prototype and the crowd frames of apps/web/src/lib/dev/hop-proto.ts with buttons for a phone, and
 * `window.hopProto.run` / `.crowd` for the Playwright runner (../run-browser.mjs, which also serves the
 * stand-in network /mock/* and takes results at POST /results).
 *
 * Query:
 *   ?img=plain|cors — how the page loads the game's sprites. Default: "cors" in an opaque origin (an
 *     iframe with `sandbox` but no `allow-same-origin`), where WebGL refuses images loaded without CORS
 *     (SecurityError in texImage2D, HEX_BENCH §5), else "plain" — what the game does today.
 *     `img=plain` in an opaque frame reproduces that failure.
 *   ?auto=switch,restart,crowd&hops=24&send=1 — run these without a click, then send the JSON. Jobs:
 *     switch, restart, restart-leak (hops), crowd. `&net=short` — the stability network of
 *     run-browser.mjs --suite stability (RTT 20 ms, channel 200 ms): a run about context reuse, not time.
 *     `&next=<url on the bench server>` — then open that page (chains runs in one tab or frame).
 */
import { copyStatus, copyText, sendResults } from "../../../apps/web/src/lib/dev/bench-export";
import { browserEnv, corsImages, workerFactory } from "../../../apps/web/src/lib/dev/hex-bench-browser";
import {
  hopPath,
  runCrowd,
  runHops,
  type CrowdRunResult,
  type HopMode,
  type HopNet,
  type HopOrder,
  type HopRunResult,
} from "../../../apps/web/src/lib/dev/hop-proto";

const scriptSrc = (document.currentScript as HTMLScriptElement | null)?.src ?? location.href;
/** The bench server (its /mock/* network, /results): the origin of this script, however the page is framed. */
const benchOrigin = new URL(scriptSrc).origin;
const query = new URLSearchParams(location.search);
/** `self.origin`, not `location.origin`: only the former is "null" in a sandboxed frame. */
const opaque = String(self.origin) === "null";
const imgParam = query.get("img");
const imageMode: "plain" | "cors" = imgParam === "plain" || imgParam === "cors" ? imgParam : opaque ? "cors" : "plain";
if (imageMode === "cors") corsImages();
/** URL worker, else the Blob copy (an opaque-origin iframe), as the MapWorker will. */
const workers = workerFactory(new URL("hex-bench-worker.js", scriptSrc).href);
const makeWorker = workers.make;

export interface HopPageOpts {
  mode?: HopMode;
  order?: HopOrder;
  /** Alternate these join orders hop by hop (same machine load for both). */
  orders?: HopOrder[];
  hops?: number;
  channelMs?: number;
  net?: Partial<HopNet>;
  forceGc?: boolean;
  /** Debugging: after these hops wait until the driver calls window.hopProto.resume() (heap snapshots). */
  pauseAfter?: number[];
}

export interface CrowdPageOpts {
  mapId?: string;
  counts?: number[];
  frames?: number;
}

declare global {
  interface Window {
    hopProto: {
      run(opts?: HopPageOpts): Promise<HopRunResult>;
      crowd(opts?: CrowdPageOpts): Promise<CrowdRunResult>;
      env: typeof browserEnv;
      paused(): number;
      resume(): void;
    };
  }
}

const DEFAULT_NET: HopNet = { rttMs: 100, commitMs: 50, arriveMs: 30, stateBytes: 5100 };
/** T4 (the densest garrison) and character counts covering what tile-crowd.mts saw drawn (p99 ≤ ~20). */
const CROWD_MAP = "hex/s1a/3/-2";
const CROWD_COUNTS = [0, 4, 8, 16, 24, 32];

const $ = (id: string) => document.getElementById(id)!;
let paused = 0;
let resume: () => void = () => undefined;
/** Everything this page measured, for Send / Copy. */
const results: {
  env: ReturnType<typeof browserEnv>;
  workerKind: "url" | "blob" | null;
  /** How the page loaded the sprites ("cors": every new Image() with crossOrigin, see the query above). */
  imageMode: "plain" | "cors";
  hops: Array<Omit<HopRunResult, "samples">>;
  crowd: CrowdRunResult[];
} = { env: browserEnv(), workerKind: null, imageMode, hops: [], crowd: [] };

function showResults() {
  results.workerKind = workers.kind();
  $("json").textContent = JSON.stringify(results, null, 2);
}

async function busy<T>(f: () => Promise<T>): Promise<T> {
  for (const b of document.querySelectorAll("button")) b.disabled = true;
  try {
    await workers.ready;
    return await f();
  } finally {
    for (const b of document.querySelectorAll("button")) b.disabled = false;
  }
}

function run(opts: HopPageOpts = {}): Promise<HopRunResult> {
  return busy(async () => {
    const r = await runHops({
      mount: $("stage"),
      makeWorker,
      base: benchOrigin,
      net: { ...DEFAULT_NET, ...opts.net },
      path: hopPath(),
      hops: opts.hops ?? 8,
      mode: opts.mode ?? "switch",
      order: opts.order ?? "par",
      orders: opts.orders,
      channelMs: opts.channelMs ?? 1500,
      forceGc: opts.forceGc ?? true,
      afterHop: async (i) => {
        if (!opts.pauseAfter?.includes(i)) return;
        paused = i;
        await new Promise<void>((r) => (resume = r));
        paused = 0;
      },
      onProgress: (m) => {
        $("status").textContent = m;
        console.log(m);
      },
    });
    $("status").textContent = `${r.mode}/${r.order}: hop p50 ${r.hop.p50} p95 ${r.hop.p95} ms (n ${r.hop.n}) · context lost ${r.contextLost} (retired ${r.retiredLost})${r.error ? ` · ERROR ${r.error}` : ""}`;
    results.hops.push({ ...r, samples: undefined } as unknown as Omit<HopRunResult, "samples">);
    showResults();
    return r;
  });
}

function crowd(opts: CrowdPageOpts = {}): Promise<CrowdRunResult> {
  return busy(async () => {
    const r = await runCrowd({
      mount: $("stage"),
      makeWorker,
      validate: "none",
      mapId: opts.mapId ?? CROWD_MAP,
      counts: opts.counts ?? CROWD_COUNTS,
      frames: opts.frames ?? 240,
      onProgress: (m) => {
        $("status").textContent = m;
        console.log(m);
      },
    });
    $("status").textContent = r.error ? `Crowd stopped: ${r.error}` : `Crowd: +${r.perCharP50Ms} ms per character (p50), +${r.perCharP95Ms} (p95)`;
    results.crowd.push(r);
    showResults();
    return r;
  });
}

window.hopProto = { run, crowd, env: browserEnv, paused: () => paused, resume: () => resume() };
for (const [id, mode] of [["run-switch", "switch"], ["run-restart", "restart"]] as const) {
  $(id).addEventListener("click", () => void run({ mode, hops: 24 }).catch((e) => ($("status").textContent = `Failed: ${String(e)}`)));
}
$("run-crowd").addEventListener("click", () => void crowd().catch((e) => ($("status").textContent = `Failed: ${String(e)}`)));
$("copy").addEventListener("click", () => void copyText($("json").textContent ?? "").then((r) => ($("status").textContent = copyStatus(r))));
$("send").addEventListener("click", () => {
  $("status").textContent = "Sending…";
  void sendResults(benchOrigin, "hop", JSON.stringify(results))
    .then((f) => ($("status").textContent = `Saved on the bench server: ${f}`))
    .catch((e) => ($("status").textContent = `Send failed (${e instanceof Error ? e.message : String(e)}): use Copy JSON`));
});

// ?auto=switch,restart,crowd&hops=24&send=1: run without a click (a browser opened by a script, a phone on
// a stand), then send everything to the bench server (HEX_BENCH §7.2).
{
  const auto = (query.get("auto") ?? "").split(",").filter(Boolean);
  if (auto.length) {
    const hops = Math.max(1, Number(query.get("hops")) || 24);
    const short = query.get("net") === "short";
    void (async () => {
      for (const job of auto) {
        try {
          if (job === "switch" || job === "restart" || job === "restart-leak") {
            await run(short ? { mode: job, hops, channelMs: 200, net: { rttMs: 20, commitMs: 5, arriveMs: 5 } } : { mode: job, hops });
          } else if (job === "crowd") await crowd();
        } catch (e) {
          $("status").textContent = `Failed: ${String(e)}`;
        }
      }
      if (query.get("send") === "1") {
        const f = await sendResults(benchOrigin, "hop", JSON.stringify(results)).catch((e) => `send failed: ${String(e)}`);
        $("status").textContent = `Auto run done: ${f}`;
      }
      const next = query.get("next");
      if (next) {
        try {
          const u = new URL(next, scriptSrc);
          if (u.origin === benchOrigin) location.href = u.href;
        } catch {
          /* not a URL */
        }
      }
    })();
  }
}
