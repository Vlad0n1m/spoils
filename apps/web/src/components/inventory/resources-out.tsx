import { resourcesLine } from "@extract/shared";

/**
 * WP-10 (HW §9.8): the resources carried out — their own line, never in the CR receipt: they land in the stash's Resources
 * section (a guest's are not kept). Nothing without resources.
 */
export function ResourcesOut({ items, guest }: { items: ReadonlyArray<{ def: string; qty: number }>; guest: boolean }) {
  const line = resourcesLine(items);
  if (!line) return null;
  return (
    <div className="rounded-xl border-2 border-black/60 bg-black/30 px-3 py-2">
      <p className="font-body text-xs font-extrabold uppercase tracking-wider text-amber-200">{guest ? "Resources — register to keep them" : "Resources to your stash"}</p>
      <p className="font-body mt-0.5 text-base font-bold text-white tabular-nums">{line}</p>
    </div>
  );
}
