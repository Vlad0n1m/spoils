import clsx from "clsx";
import { RESOURCE_KEYS, RESOURCE_NAME, type ResourceKey, type TileTier } from "@extract/shared";
import type { EconomyChangeDto, EconomyChangesDto } from "@/lib/economy/changes";
import { formatUsdCents } from "@/lib/idos/shop-rules";

/**
 * "Economy changes" (loot v2, docs/HEX_WORLD.md §10.15): the public journal of the loot budget multiplier
 * (mint_mult by tier, moved once a day by the M/D regulator) and the junk payout multiplier, with the values in
 * force now. Server-rendered from lib/economy/changes.ts on /season and /economy (no client JS, no <form>).
 * Every number on it comes from the DTO (the rules book via the server), none is typed here.
 */
export function EconomyChanges({ data, className, tone = "season" }: { data: EconomyChangesDto; className?: string; tone?: "season" | "economy" }) {
  const [lo, hi] = data.target;
  const tiers = Object.entries(data.mintMult).map(([t, v]) => [Number(t) as TileTier, v] as const);
  return (
    <section aria-labelledby="economy-changes" className={clsx("toon-panel overflow-hidden", tone === "season" ? "bg-[#141a24]" : "bg-[#161b28]/95", className)}>
      <div className="p-5 md:p-8">
        <p className="font-body text-xs font-extrabold uppercase tracking-wider text-white/70">Open books · automatic</p>
        <h2 id="economy-changes" className="toon-text mt-2 font-display text-3xl leading-tight tracking-wide md:text-4xl">
          Economy changes
        </h2>
        <p className="font-body mt-3 max-w-[68ch] text-sm leading-relaxed text-white/75 md:text-base">
          Each map makes new tradable gear only from its loot budget. Once a day the budget multiplier steps by itself on the last{" "}
          {data.windowDays} days: gear made and extracted against tradable gear destroyed (M/D). Above {fmt(hi)} it shrinks by {data.stepPct}%,
          below {fmt(lo)} it grows by {data.stepPct}%, and it stays between ×{fmt(data.range[0])} and ×{fmt(data.range[1])}. It waits for{" "}
          {data.minDestroyed} destroyed items in the window. Nobody moves it by hand; an emergency change would be listed here too.
        </p>
        <dl className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-5">
          {tiers.map(([t, v]) => (
            <div key={t} className="rounded-xl border-[3px] border-black bg-black/30 px-3 py-2">
              <dt className="font-body text-[11px] font-extrabold uppercase tracking-wider text-white/60">{`Loot budget T${t}`}</dt>
              <dd className="mt-0.5 font-display text-2xl tabular-nums text-zooa-lime">×{fmt(v)}</dd>
            </div>
          ))}
          <div className="col-span-2 rounded-xl border-[3px] border-black bg-black/30 px-3 py-2 sm:col-span-1">
            <dt className="font-body text-[11px] font-extrabold uppercase tracking-wider text-white/60">Junk payout</dt>
            <dd className="mt-0.5 font-display text-2xl tabular-nums text-amber-300">×{fmt(data.autosellMult)}</dd>
          </div>
        </dl>
      </div>
      {data.steps.length === 0 ? (
        <p className="font-body border-t-[3px] border-black bg-black/30 px-5 py-4 text-sm text-white/70 md:px-8">
          No changes yet: every multiplier is where the season started.
        </p>
      ) : (
        <ol className="border-t-[3px] border-black" aria-label="Changes, newest first">
          {data.steps.map((s, i) => (
            <Step key={`${s.at}-${s.key}-${i}`} s={s} lo={lo} hi={hi} />
          ))}
        </ol>
      )}
    </section>
  );
}

function Step({ s, lo, hi }: { s: EconomyChangeDto; lo: number; hi: number }) {
  // A release (or an earlier one) is good news; a price multiplier going up is not.
  const up = s.resource !== null ? s.to !== null && (s.from === null || s.to < s.from) : s.from !== null && s.to !== null && s.to > s.from;
  return (
    <li className="grid grid-cols-[1fr_auto] items-baseline gap-x-4 gap-y-0.5 border-b-2 border-black/60 px-5 py-3 last:border-b-0 sm:grid-cols-[7.5rem_1fr_auto] md:px-8">
      <time dateTime={new Date(s.at).toISOString()} className="font-body col-span-2 text-xs tabular-nums text-white/55 sm:col-span-1 sm:text-sm">
        {new Date(s.at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}
      </time>
      <span className="min-w-0">
        <span className="font-display text-lg text-white">{paramLabel(s)}</span>
        <span className="font-body block text-xs leading-snug text-white/60">{why(s, lo, hi)}</span>
      </span>
      <span className={clsx("text-right font-display text-lg tabular-nums", up ? "text-zooa-lime" : "text-rose-300")}>
        {s.from !== null ? `${valueText(s, s.from)} → ` : ""}
        {valueText(s, s.to)}
      </span>
    </li>
  );
}

/** The open-intent cap of price-jump hours (HW §10.14; economy param intent_jump_cap_cents, set by hand). */
const JUMP_CAP_KEY = "intent_jump_cap_cents";

/** WP-12: the guild base's price multiplier (economy param base_cost_scale). */
const BASE_COST_KEY = "base_cost_scale";
const resourceName = (r: string): string => ((RESOURCE_KEYS as readonly string[]).includes(r) ? RESOURCE_NAME[r as ResourceKey] : r);

function paramLabel(s: EconomyChangeDto): string {
  if (s.tier !== null) return `Loot budget T${s.tier}`;
  if (s.resource !== null) return `Base gates: ${resourceName(s.resource)}`;
  if (s.key === BASE_COST_KEY) return "Guild base prices";
  if (s.key === "autosell_mult") return "Junk payout";
  if (s.key === JUMP_CAP_KEY) return "Purchase cap after a price jump";
  return s.key.replace(/_/g, " ");
}

/** A multiplier as ×1.05; the jump cap in dollars (0 = no cap); a release as its UTC date (null = held back). */
function valueText(s: EconomyChangeDto, v: number | null): string {
  if (s.resource !== null) {
    return v === null ? "held back" : new Date(v).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  }
  if (v === null) return "—";
  if (s.key === JUMP_CAP_KEY) return v > 0 ? formatUsdCents(v) : "off";
  return `×${fmt(v)}`;
}

function why(s: EconomyChangeDto, lo: number, hi: number): string {
  if (s.reason === "release") return s.to === null ? "Held back: base gates on it take any released resource" : "Counts for the guild base gates from this date";
  if (s.key === BASE_COST_KEY) return "Set by the owner: only down once the season started";
  if (s.reason === "manual") return "Emergency change by the owner";
  if (s.reason === "autosell") return "Steered by the median credit balance of regular raiders";
  if (s.reason === "regulator" && s.md !== null) {
    const side = s.md > hi ? "above" : s.md < lo ? "below" : "inside";
    return `M/D over the window ${fmt(s.md)}, ${side} the target band`;
  }
  return "Automatic step";
}

/** ×1.05-style numbers: two decimals, no trailing noise. */
function fmt(v: number): string {
  return Number.isFinite(v) ? v.toFixed(2) : "—";
}
