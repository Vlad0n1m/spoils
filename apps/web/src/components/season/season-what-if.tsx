"use client";

import { useEffect, useRef, useState } from "react";
import clsx from "clsx";

/**
 * "What if X verified players join" (Vlad 14.10): every 5 s it moves to the next X of 100 / 500 /
 * 1,000 / 10,000 (a click picks one and pauses the cycle) and counts up what that means: the SPOILS
 * bought on the bonding curve for the passes, and how much the prize pool grows (half of every spend).
 * Only amounts that follow from the rules — no promised token price. Numbers are in US dollars.
 */
const STEPS = [100, 500, 1_000, 10_000] as const;

export function SeasonWhatIf({ passUsd, poolUsd, compact = false }: { passUsd: number; poolUsd: number | null; compact?: boolean }) {
  const [i, setI] = useState(0);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return;
    const t = window.setInterval(() => setI((v) => (v + 1) % STEPS.length), 5_000);
    return () => window.clearInterval(t);
  }, [paused]);

  const n = STEPS[i]!;
  const bought = n * passUsd;
  const toPool = bought / 2;
  const poolAfter = (poolUsd ?? 0) + toPool;

  return (
    <div className={clsx("toon-panel relative overflow-hidden bg-[#141a24]", compact ? "p-5" : "p-6 md:p-10")}>
      <div className="pointer-events-none absolute -bottom-20 -right-20 h-64 w-64 rounded-full bg-zooa-lime/10 blur-3xl" aria-hidden />
      <p className="font-pixel text-[10px] uppercase tracking-[0.18em] text-white/55 md:text-xs">What if…</p>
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
      <div className={clsx("mt-6 grid gap-3", compact ? "grid-cols-1 sm:grid-cols-3" : "md:grid-cols-3")}>
        <Cell label="SPOILS bought on the curve" value={<Usd value={bought} />} sub={`${n.toLocaleString("en-US")} passes × $${passUsd}`} />
        <Cell label="Added to the prize pool" value={<Usd value={toPool} />} sub="half of every spend" lime />
        <Cell label="Prize pool would be" value={<Usd value={poolAfter} />} sub="for the top 3 guilds" />
      </div>
      <p className="font-body mt-5 text-sm leading-relaxed text-white/70">
        Every season pass is a market buy of SPOILS on the bonding curve — buys move the curve price up, sells move it down. An illustration of
        the rules, not a price forecast; guilds ($10 each) and the store add more.
      </p>
    </div>
  );
}

function Cell({ label, value, sub, lime }: { label: string; value: React.ReactNode; sub: string; lime?: boolean }) {
  return (
    <div className="rounded-2xl border-[3px] border-black bg-black/30 p-4">
      <p className="mb-1 font-pixel text-[8px] uppercase leading-none tracking-[0.12em] text-white/55 md:text-[9px]">{label}</p>
      <p className={clsx("font-display text-3xl tabular-nums md:text-4xl", lime ? "text-zooa-lime" : "text-white")}>{value}</p>
      <p className="font-body text-xs text-white/55">{sub}</p>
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
