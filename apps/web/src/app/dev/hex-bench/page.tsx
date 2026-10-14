"use client";

/**
 * /dev/hex-bench — WP-6 bench (docs/HEX_BENCH.md), dev builds only. The UI (hex-bench-ui.tsx: Pixi, the map
 * layers, a Worker) is imported only in a dev build: NODE_ENV is inlined, the production build drops the
 * import with its branch and ships this stub alone. An early return in the same module, as before, still
 * compiled the worker and ~1.2 MB of bench chunks (Pixi among them) into the production build and changed
 * how the shared chunks of /play were split.
 */
import dynamic from "next/dynamic";

const HexBench = process.env.NODE_ENV === "production" ? null : dynamic(() => import("./hex-bench-ui"), { ssr: false });

export default function HexBenchPage() {
  if (!HexBench) return <main className="p-8 font-mono text-sm text-white/70">Not available in production builds.</main>;
  return <HexBench />;
}
