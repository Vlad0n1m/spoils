"use client";

/**
 * /dev/hex-bench — WP-6 bench in the real web bundle (dev builds only; docs/HEX_BENCH.md).
 *
 * Tile generation on this device (main thread vs a Worker, cold vs warm, frame gaps), the client's own
 * part of a hop (switchRoom vs dispose + start with the game's map layers, no network) and the crowd frames
 * (K characters on a T4 scene, HEX_BENCH §4). Open it on a phone through `pnpm dev:web`: over USB with
 * `adb reverse tcp:3001 tcp:3001` and http://localhost:3001/dev/hex-bench (a secure context), or on the LAN.
 * Results: "Copy JSON" (Clipboard API in a secure context, else the execCommand fallback) or "Download JSON".
 * The same code runs headless with CPU throttling in scripts/bench/run-browser.mjs (which also stands in for
 * the network).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { Summary } from "@/lib/dev/hex-bench";
import { copyStatus, copyText, downloadJson } from "@/lib/dev/bench-export";
import { browserEnv, runTileGenBench, type BrowserEnv, type TileGenBenchResult } from "@/lib/dev/hex-bench-browser";
import { hopPath, runCrowd, runHops, type CrowdRunResult, type HopMode, type HopRunResult } from "@/lib/dev/hop-proto";

export default function HexBenchPage() {
  // Inlined at build time: the bench never ships in production bundles' behaviour.
  if (process.env.NODE_ENV === "production") {
    return <main className="p-8 font-mono text-sm text-white/70">Not available in production builds.</main>;
  }
  return <HexBench />;
}

const makeWorker = () => new Worker(new URL("../../../lib/dev/hex-bench-worker.ts", import.meta.url));

/** No network on this page: the hop prototype measures the client's own work only. */
const NO_NET = { rttMs: 0, commitMs: 0, arriveMs: 0, stateBytes: 0 };

function Row({ label, s }: { label: string; s: Summary }) {
  return (
    <tr className="border-b border-white/10">
      <td className="py-1 pr-4">{label}</td>
      <td className="pr-4">{s.p50}</td>
      <td className="pr-4">{s.p95}</td>
      <td>{s.max}</td>
    </tr>
  );
}

function HexBench() {
  const [env, setEnv] = useState<BrowserEnv | null>(null);
  const [status, setStatus] = useState("Idle");
  const [busy, setBusy] = useState(false);
  const [tile, setTile] = useState<TileGenBenchResult | null>(null);
  const [hops, setHops] = useState<HopRunResult[]>([]);
  const [crowd, setCrowd] = useState<CrowdRunResult[]>([]);
  const stage = useRef<HTMLDivElement>(null);

  useEffect(() => setEnv(browserEnv()), []);

  const runTiles = useCallback(async (quick: boolean) => {
    setBusy(true);
    setStatus("Running the tile bench…");
    try {
      const r = await runTileGenBench({ makeWorker, ...(quick ? { tiles: 9, modes: ["basic"] } : {}), onProgress: setStatus });
      setTile(r);
      setStatus("Tile bench done");
    } catch (err) {
      setStatus(`Tile bench failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, []);

  const runHop = useCallback(async (mode: HopMode) => {
    if (!stage.current) return;
    setBusy(true);
    setStatus(`Running hops (${mode})…`);
    try {
      const r = await runHops({ mount: stage.current, makeWorker, base: null, net: NO_NET, path: hopPath(), hops: 24, mode, order: "par", channelMs: 1500, onProgress: setStatus });
      setHops((h) => [...h, r]);
      setStatus(r.error ? `Hops stopped: ${r.error}` : "Hops done");
    } catch (err) {
      setStatus(`Hops failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, []);

  const runCrowdFrames = useCallback(async () => {
    if (!stage.current) return;
    setBusy(true);
    setStatus("Running the crowd frames…");
    try {
      const r = await runCrowd({ mount: stage.current, makeWorker, validate: "none", mapId: "hex/s1a/3/-2", counts: [0, 4, 8, 16, 24, 32], frames: 240, onProgress: setStatus });
      setCrowd((c) => [...c, r]);
      setStatus(r.error ? `Crowd stopped: ${r.error}` : "Crowd frames done");
    } catch (err) {
      setStatus(`Crowd failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }, []);

  const json = JSON.stringify({ env, tile, hops: hops.map((h) => ({ ...h, samples: undefined })), crowd }, null, 2);
  const btn = "min-h-11 rounded border border-white/30 bg-white/10 px-4 py-2 disabled:opacity-40";

  return (
    <main className="min-h-screen bg-neutral-950 p-4 font-mono text-sm text-white/80">
      <h1 className="mb-2 text-base text-white">Hex world bench</h1>
      {env && (
        <pre className="mb-3 whitespace-pre-wrap text-xs text-white/50">
          {env.ua}
          {"\n"}cores {env.cores ?? "?"} · memory {env.deviceMemoryGb ?? "?"} GB · dpr {env.dpr} · screen {env.screen} · iframe {String(env.inIframe)}
          {"\n"}WebGL {env.webgl ?? "none"}
        </pre>
      )}
      {/* A wrapping flex row: inline buttons with vertical padding overlapped the lines around them on a phone. */}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={btn} disabled={busy} onClick={() => void runTiles(false)}>Tiles: all</button>
        <button type="button" className={btn} disabled={busy} onClick={() => void runTiles(true)}>Tiles: quick</button>
        <button type="button" className={btn} disabled={busy} onClick={() => void runHop("switch")}>Hops: switchRoom</button>
        <button type="button" className={btn} disabled={busy} onClick={() => void runHop("restart")}>Hops: dispose + start</button>
        <button type="button" className={btn} disabled={busy} onClick={() => void runCrowdFrames()}>Crowd frames</button>
        <button type="button" className={btn} onClick={() => void copyText(json).then((r) => setStatus(copyStatus(r)))}>Copy JSON</button>
        <button type="button" className={btn} onClick={() => downloadJson(`hex-bench-${Date.now()}.json`, json)}>Download JSON</button>
      </div>
      <div className="my-2 text-amber-300">{status}</div>

      {tile && (
        <table className="my-3 w-full max-w-xl">
          <thead>
            <tr className="text-left text-white/50">
              <th>Tile generation, ms</th>
              <th>median</th>
              <th>tail</th>
              <th>max</th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-white/10">
              <td className="py-1">cold: first tile / new worker</td>
              <td colSpan={3}>
                {tile.cold.mainFirstMs} / {tile.cold.workerFirstMs}
                {tile.cold.mainWarmCalls > 0 ? ` (main thread warm: ${tile.cold.mainWarmCalls} tile calls before; reload for a cold number)` : ""}
              </td>
            </tr>
            {tile.main.map((m) => (
              <Row key={`m-${m.validate}`} label={`main thread, ${m.validate}`} s={m.total} />
            ))}
            {tile.worker.map((w) => (
              <Row key={`w-${w.validate}`} label={`worker round trip, ${w.validate}`} s={w.roundTrip} />
            ))}
          </tbody>
        </table>
      )}

      {hops.length > 0 && (
        <table className="my-3 w-full max-w-xl">
          <thead>
            <tr className="text-left text-white/50">
              <th>Hop, client part, ms</th>
              <th>median</th>
              <th>tail</th>
              <th>max</th>
            </tr>
          </thead>
          <tbody>
            {hops.map((h, i) => (
              <Row key={`h-${i}`} label={`${h.mode}: freeze to first frame`} s={h.hop} />
            ))}
          </tbody>
        </table>
      )}

      {crowd.length > 0 && (
        <table className="my-3 w-full max-w-xl">
          <thead>
            <tr className="text-left text-white/50">
              <th>Crowd: frame JS, ms</th>
              <th>median</th>
              <th>tail</th>
              <th>max</th>
            </tr>
          </thead>
          <tbody>
            {crowd.flatMap((c, i) => c.samples.map((x) => <Row key={`c-${i}-${x.k}`} label={`${x.k} characters`} s={x.js} />))}
          </tbody>
        </table>
      )}

      <div ref={stage} className="relative my-3 h-[50vh] w-full overflow-hidden border border-white/10" />
      <pre className="whitespace-pre-wrap break-all text-[11px] text-emerald-300/70">{json}</pre>
    </main>
  );
}
