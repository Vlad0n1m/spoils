"use client";

/**
 * /dev/sfx — the procedural sound bank's audition bench (sfx-ui.tsx: the real AudioEngine, the mixer, the positional
 * pads, the samples), dev builds only. NODE_ENV is inlined, so the production build drops the import with its branch
 * and ships this stub alone (as /dev/hex-bench, /dev/hex-raid, /dev/yard-art): the early return it had in the same
 * module compiled the whole bench into a 254 kB production route (ART-finish, `next build` 19.10).
 */
import dynamic from "next/dynamic";

const Sfx = process.env.NODE_ENV === "production" ? null : dynamic(() => import("./sfx-ui"), { ssr: false });

export default function SfxDevPage() {
  if (!Sfx) return <main className="p-8 font-mono text-sm text-white/70">Not available in production builds.</main>;
  return <Sfx />;
}
