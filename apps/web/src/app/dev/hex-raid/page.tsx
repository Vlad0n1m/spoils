"use client";

/**
 * /dev/hex-raid — the in-raid hex UI bench (hex-raid-ui.tsx: Pixi, the tile, the HUD, the M overlay), dev builds
 * only. NODE_ENV is inlined, so the production build drops the import with its branch and ships this stub alone (as
 * /dev/hex-bench and /dev/yard-art): the early return it had in the same module compiled the bench into a 446 kB
 * production route (ART-finish, `next build` 19.10). The E2E (e2e-world-lobby.mjs, e2e-art-wire.mjs) run on `next dev`.
 */
import dynamic from "next/dynamic";

const HexRaid = process.env.NODE_ENV === "production" ? null : dynamic(() => import("./hex-raid-ui"), { ssr: false });

export default function HexRaidDevPage() {
  if (!HexRaid) return <main className="p-8 font-mono text-sm text-white/70">Not available in production builds.</main>;
  return <HexRaid />;
}
