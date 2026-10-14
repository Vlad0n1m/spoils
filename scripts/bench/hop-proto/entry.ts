/**
 * Entry of scripts/bench/hop-proto/index.html (bundled by ../build.mjs into dist/hop-proto.js): the hop
 * prototype of apps/web/src/lib/dev/hop-proto.ts with buttons for a phone and `window.hopProto.run` for
 * the Playwright runner (../run-browser.mjs, which also serves the stand-in network /mock/*).
 */
import { browserEnv } from "../../../apps/web/src/lib/dev/hex-bench-browser";
import { hopPath, runHops, type HopMode, type HopNet, type HopOrder, type HopRunResult } from "../../../apps/web/src/lib/dev/hop-proto";

const scriptSrc = (document.currentScript as HTMLScriptElement | null)?.src ?? location.href;
const makeWorker = () => new Worker(new URL("hex-bench-worker.js", scriptSrc).href);

export interface HopPageOpts {
  mode?: HopMode;
  order?: HopOrder;
  hops?: number;
  channelMs?: number;
  net?: Partial<HopNet>;
  forceGc?: boolean;
  /** Debugging: after these hops wait until the driver calls window.hopProto.resume() (heap snapshots). */
  pauseAfter?: number[];
}

declare global {
  interface Window {
    hopProto: { run(opts?: HopPageOpts): Promise<HopRunResult>; env: typeof browserEnv; paused(): number; resume(): void };
  }
}

const DEFAULT_NET: HopNet = { rttMs: 100, commitMs: 50, arriveMs: 30, stateBytes: 5100 };

const $ = (id: string) => document.getElementById(id)!;
let paused = 0;
let resume: () => void = () => undefined;

async function run(opts: HopPageOpts = {}): Promise<HopRunResult> {
  for (const b of document.querySelectorAll("button")) b.disabled = true;
  try {
    const r = await runHops({
      mount: $("stage"),
      makeWorker,
      base: location.origin,
      net: { ...DEFAULT_NET, ...opts.net },
      path: hopPath(),
      hops: opts.hops ?? 8,
      mode: opts.mode ?? "switch",
      order: opts.order ?? "par",
      channelMs: opts.channelMs ?? 1500,
      forceGc: opts.forceGc ?? true,
      afterHop: async (i) => {
        if (!opts.pauseAfter?.includes(i)) return;
        paused = i;
        await new Promise<void>((r) => (resume = r));
        paused = 0;
      },
      onProgress: (m) => { $("status").textContent = m; console.log(m); },
    });
    $("status").textContent = `${r.mode}/${r.order}: hop p50 ${r.hop.p50} p95 ${r.hop.p95} ms · context lost ${r.contextLost} (retired ${r.retiredLost})`;
    $("json").textContent = JSON.stringify({ ...r, samples: undefined }, null, 2);
    return r;
  } finally {
    for (const b of document.querySelectorAll("button")) b.disabled = false;
  }
}

window.hopProto = { run, env: browserEnv, paused: () => paused, resume: () => resume() };
for (const [id, mode] of [["run-switch", "switch"], ["run-restart", "restart"]] as const) {
  $(id).addEventListener("click", () => void run({ mode }).catch((e) => ($("status").textContent = `Failed: ${String(e)}`)));
}
