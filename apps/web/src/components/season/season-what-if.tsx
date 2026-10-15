"use client";

import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import type { CurveEstimateDto } from "@/lib/season/curve-estimate";
import { spendShareWord } from "@/lib/season/format";

/**
 * "What if X verified players join" (Vlad 14.10): every 5 s it moves to the next X of 100 / 500 /
 * 1,000 / 10,000 (a click picks one and pauses the cycle) and counts up what that means: the SPOILS
 * bought on the bonding curve for the passes, how much the prize pool grows (its share of every spend, `poolPct` — the
 * season DTO's `rules.poolSpendPct`, never a typed half) and a
 * rough curve price change from live Jupiter quotes (GET /api/season/curve; Vlad asked for it with a
 * "How does the calculator work?" explainer that spells out the method and its assumptions).
 */
const STEPS = [100, 500, 1_000, 10_000] as const;

export function SeasonWhatIf({
  passUsd,
  poolUsd,
  poolPct,
  prizeTop,
  compact = false,
}: {
  passUsd: number;
  poolUsd: number | null;
  poolPct: number;
  /** Who splits the pool, from the rules book (prizeTopLabel("guilds"), lower case): "top 3 guilds". */
  prizeTop: string;
  compact?: boolean;
}) {
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  const [curve, setCurve] = useState<CurveEstimateDto | null>(null);
  const [how, setHow] = useState(false);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch("/api/season/curve", { cache: "no-store" });
        if (r.ok && alive) setCurve((await r.json()) as CurveEstimateDto);
      } catch {
        // No estimate: the cell shows a dash.
      }
    };
    void load();
    const t = window.setInterval(() => void load(), 10 * 60_000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, []);
  useEffect(() => {
    if (paused) return;
    const t = window.setInterval(() => setI((v) => (v + 1) % STEPS.length), 5_000);
    return () => window.clearInterval(t);
  }, [paused]);

  const n = STEPS[i]!;
  const bought = n * passUsd;
  const toPool = (bought * poolPct) / 100;
  const share = spendShareWord(poolPct);
  const pct = curve?.steps.find((x) => x.n === n)?.pct ?? null;
  // The pool is held in SPOILS. Today's pool is worth `mult` more at the new price; the added share was
  // bought along the way at the average price, which on a constant-product curve is √mult below the
  // end price, so it gains √mult.
  const mult = 1 + (pct ?? 0) / 100;
  const poolAfter = (poolUsd ?? 0) * mult + toPool * Math.sqrt(mult);

  return (
    <div className={clsx("toon-panel relative overflow-hidden bg-[#141a24]", compact ? "p-5" : "p-6 md:p-10")}>
      <div className="pointer-events-none absolute -bottom-20 -right-20 h-64 w-64 rounded-full bg-zooa-lime/10 blur-3xl" aria-hidden />
      <p className="font-body text-xs font-extrabold uppercase tracking-wider text-white/70 md:text-[13px]">What if…</p>
      <p className={clsx("mt-3 font-display leading-tight", compact ? "text-2xl" : "text-3xl md:text-5xl")}>
        <Count value={n} className="text-zooa-lime" /> verified players join
      </p>
      <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Number of verified players">
        {STEPS.map((s, k) => (
          <button
            key={s}
            type="button"
            role="tab"
            aria-selected={k === i}
            onClick={() => {
              setI(k);
              setPaused(true);
            }}
            className={clsx(
              "rounded-full border-[3px] border-black px-3 py-1 font-display text-sm shadow-[0_3px_0_#000] transition-transform active:translate-y-[2px]",
              k === i ? "bg-zooa-lime text-black" : "bg-white/10 text-white hover:bg-white/20",
            )}
          >
            {s.toLocaleString("en-US")}
          </button>
        ))}
        {!paused && (
          <span className="flex items-center gap-1.5 self-center font-body text-xs text-white/45">
            <span className="season-live-dot h-1.5 w-1.5 rounded-full bg-zooa-lime" /> auto
          </span>
        )}
      </div>
      <div className={clsx("mt-6 grid gap-3", compact ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-4" : "sm:grid-cols-2 lg:grid-cols-4")}>
        <Cell
          label="SPOILS token price"
          value={pct === null ? <span className="text-white/40">—</span> : <>≈ +<Count value={pct} />%</>}
          sub={
            pct === null
              ? curve?.at
                ? "no estimate right now"
                : "estimating…"
              : curve?.passesToDex != null && n >= curve.passesToDex
                ? `goes to a DEX after ~${curve.passesToDex.toLocaleString("en-US")} passes · if nobody sells`
                : "on the bonding curve · if nobody sells"
          }
          lime
          big
        />
        <Cell label="SPOILS bought on the curve" value={<Usd value={bought} />} sub={`${n.toLocaleString("en-US")} passes × $${passUsd}`} />
        <Cell label="Added to the prize pool" value={<Usd value={toPool} />} sub={`${share.toLowerCase()} of every spend`} />
        <Cell label="Prize pool would be" value={<Usd value={poolAfter} />} sub={pct !== null ? `at the new token price · ${prizeTop}` : `for the ${prizeTop}`} />
      </div>
      <button
        type="button"
        onClick={() => setHow((v) => !v)}
        aria-expanded={how}
        className="mt-5 inline-flex items-center gap-2 rounded-full border-[3px] border-black bg-white px-4 py-1.5 font-display text-sm text-black shadow-[0_3px_0_#000] transition-transform active:translate-y-[2px]"
      >
        How does the calculator work? <span aria-hidden>{how ? "▲" : "▼"}</span>
      </button>
      {how && <HowItWorks curve={curve} passUsd={passUsd} share={share} />}
    </div>
  );
}

function HowItWorks({ curve, passUsd, share }: { curve: CurveEstimateDto | null; passUsd: number; share: string }) {
  const when = curve?.at ? new Date(curve.at).toUTCString().replace(" GMT", " UTC") : null;
  return (
    <div className="font-body mt-4 rounded-2xl border-[3px] border-black bg-black/40 p-5 text-sm leading-relaxed text-white/80">
      <ol className="list-decimal space-y-2 pl-5">
        <li>
          <b>Spend.</b> N verified players × the ${passUsd} season pass = the dollars that buy SPOILS. {share} of every SPOILS spend goes to the
          prize pool, so the pool grows by that share of it. The pool is held in SPOILS, so &quot;Prize pool would be&quot; values today&apos;s pool at
          the new token price, plus the added share, which was bought along the way at the average price and gains less.
        </li>
        <li>
          <b>SOL price.</b> Dollars are turned into SOL at the live Jupiter price{curve?.solUsd ? ` (SOL ≈ $${curve.solUsd.toFixed(2)})` : ""}.
        </li>
        <li>
          <b>The bonding curve.</b> SPOILS trades on a Meteora bonding curve. We read its live price from Solana and apply the curve&apos;s own math
          to the SOL the passes bring in (after the 3.95% trade fee){curve?.curveProgress != null ? ` — the curve is ${curve.curveProgress.toFixed(2)}% filled right now` : ""}.
        </li>
        <li>
          <b>Graduation to a DEX.</b> When the curve collects 86 SOL it is complete: that SOL and 215M SPOILS move into a DEX pool, at about 12× today&apos;s
          price. Buys beyond that point are priced on the DEX pool as a constant-product pool
          {curve?.passesToDex != null ? ` — that happens after about ${curve.passesToDex.toLocaleString("en-US")} passes` : ""}.
        </li>
        <li>
          <b>Assumptions.</b> Every pass is bought with fresh SOL right before paying, and nobody sells in the meantime. In real life some players
          pay with SPOILS they already hold and some holders sell, so the real move is usually smaller. Sells move the price down.
        </li>
      </ol>
      <p className="mt-3 text-xs text-white/55">
        An estimate from public market data{when ? `, updated ${when}` : ""}, refreshed every 10 minutes. Not financial advice and not a promise of
        any price.
      </p>
    </div>
  );
}

function Cell({ label, value, sub, lime, big }: { label: string; value: React.ReactNode; sub: string; lime?: boolean; big?: boolean }) {
  return (
    <div className={clsx("rounded-2xl border-[3px] border-black p-4", big ? "bg-zooa-lime/10 ring-2 ring-zooa-lime/50" : "bg-black/30")}>
      <p className="mb-1.5 font-body text-xs font-extrabold uppercase leading-tight tracking-wide text-white/75 md:text-[13px]">{label}</p>
      <p className={clsx("font-display text-3xl tabular-nums md:text-4xl", lime ? "text-zooa-lime" : "text-white")}>{value}</p>
      <p className="font-body mt-1 text-[13px] text-white/65">{sub}</p>
    </div>
  );
}

function Usd({ value }: { value: number }) {
  return (
    <>
      $<Count value={value} decimals={value < 10 ? 2 : 0} />
    </>
  );
}

/** Counts from the previous value to `value` in ~700 ms (instantly with reduced motion). */
function Count({ value, decimals = 0, className }: { value: number; decimals?: number; className?: string }) {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    const start = from.current;
    if (start === value || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      from.current = value;
      setShown(value);
      return;
    }
    const t0 = performance.now();
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 700);
      const e = 1 - Math.pow(1 - k, 3);
      const v = start + (value - start) * e;
      setShown(v);
      from.current = v;
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <span className={className}>{shown.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}</span>;
}
