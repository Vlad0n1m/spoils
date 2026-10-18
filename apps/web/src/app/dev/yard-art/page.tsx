"use client";

/**
 * /dev/yard-art — the event yard art bench (yard-art-ui.tsx: Pixi, the tile ground, a map built on the page), dev
 * builds only. NODE_ENV is inlined, so the production build drops the import with its branch and ships this stub
 * alone (as /dev/hex-bench): an early return in the same module (the first version) compiled the bench, Pixi and the
 * map generator into a 385 kB production route (ART-finish, `next build` 19.10).
 */
import dynamic from "next/dynamic";

const YardArt = process.env.NODE_ENV === "production" ? null : dynamic(() => import("./yard-art-ui"), { ssr: false });

export default function YardArtDevPage() {
  if (!YardArt) return <main className="p-8 font-mono text-sm text-white/70">Not available in production builds.</main>;
  return <YardArt />;
}
