"use client";

import Link from "next/link";
import { RESOURCE_NAME, stashDonateByLabel, stashResourceLabel } from "@extract/shared";
import { resourceIcon } from "@/lib/hex-art";
import { panelHref } from "@/lib/lobby/panels";
import type { StashResourceDto } from "@/lib/world/resource-stash";

/**
 * The stash's Resources section (WP-10; docs/HEX_WORLD.md §9.8): what the raider carried out of resource events — no
 * stash slots, never autosold, kept by the book (GET /api/stash `resources`, resource_stash_v). Each row: the icon, the
 * resource, its units and BP (and how many are up on the market), and how many are the raider's own to donate by their
 * deadline (P-4 p. 4, resource_stash_v); the ways on — Donate (Guild · Base) and Sell (Shop · Market). Nothing at all when the stash holds none. No <form> (the iDos frame).
 */
export function StashResources({ resources, compact = false }: { resources: readonly StashResourceDto[] | undefined; compact?: boolean }) {
  const rows = (resources ?? []).filter((r) => r.units > 0 || r.listed > 0);
  if (rows.length === 0) return null;
  return (
    <section aria-label="Resources" className="mt-3 shrink-0 rounded-xl border-2 border-black/70 bg-black/25 px-3 py-2 short:mt-2 short:py-1.5">
      <header className="flex items-baseline justify-between gap-2">
        <h3 className="font-body text-sm font-extrabold tracking-wide text-amber-200">Resources</h3>
        <p className="font-body text-[0.6875rem] text-white/60 short:hidden">No stash slots · never sold for CR</p>
      </header>
      <ul className={compact ? "mt-1 flex flex-wrap gap-x-3 gap-y-1" : "mt-1.5 flex flex-col gap-1"}>
        {rows.map((r) => {
          const by = stashDonateByLabel(r.own, r.donateBy ?? null, Date.now());
          return (
            <li key={r.def} className="font-body flex min-h-9 flex-wrap items-center gap-x-2 text-sm text-white/90">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={resourceIcon(r.resource)} alt="" width={28} height={28} className="h-7 w-7 shrink-0 object-contain" />
              <span className="font-bold">{RESOURCE_NAME[r.resource]}</span>
              <span className="text-white/75 tabular-nums">{stashResourceLabel(r.resource, r.units, r.bp, r.listed)}</span>
              {by && <span className="text-xs text-amber-200/90 tabular-nums">{by}</span>}
            </li>
          );
        })}
      </ul>
      <p className="font-body mt-1.5 flex flex-wrap gap-x-3 text-xs">
        <Link href={panelHref({ panel: "guild", tab: "base" })} className="inline-flex min-h-11 items-center text-zooa-lime underline-offset-4 hover:underline">
          Donate to your guild&apos;s base
        </Link>
        <Link href={panelHref({ panel: "shop", tab: "market" })} className="inline-flex min-h-11 items-center text-zooa-lime underline-offset-4 hover:underline">
          Sell on the Market
        </Link>
      </p>
    </section>
  );
}
