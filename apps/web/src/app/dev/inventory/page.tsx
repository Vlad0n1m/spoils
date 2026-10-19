"use client";

/**
 * /dev/inventory — the in-raid inventory bench (inventory-ui.tsx: the real InventoryClient + InventoryOverlay against
 * FakeInventoryRoom, the outcome overlay), dev builds only. NODE_ENV is inlined, so the production build drops the
 * import with its branch and ships this stub alone (as /dev/hex-bench, /dev/hex-raid, /dev/yard-art): the early return
 * it had in the same module compiled the whole bench into a 310 kB production route (ART-finish, `next build` 19.10).
 */
import dynamic from "next/dynamic";

const Inventory = process.env.NODE_ENV === "production" ? null : dynamic(() => import("./inventory-ui"), { ssr: false });

export default function InventoryDevPage() {
  if (!Inventory) return <main className="p-8 font-mono text-sm text-white/70">Not available in production builds.</main>;
  return <Inventory />;
}
