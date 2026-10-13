"use client";

import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import type { CurveEstimateDto } from "@/lib/season/curve-estimate";

/**
 * "What if X verified players join" (Vlad 14.10): every 5 s it moves to the next X of 100 / 500 /
 * 1,000 / 10,000 (a click picks one and pauses the cycle) and counts up what that means: the SPOILS
 * bought on the bonding curve for the passes, how much the prize pool grows (half of every spend) and a
 * rough curve price change from live Jupiter quotes (GET /api/season/curve; Vlad asked for it with a
 * "How does the calculator work?" explainer that spells out the method and its assumptions).
 */
const STEPS = [100, 500, 1_000, 10_000] as const;

export function SeasonWhatIf({ passUsd, poolUsd, compact = false }: { passUsd: number; poolUsd: number | null; compact?: boolean }) {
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
  const toPool = bought / 2;
  const pct = curve?.steps.find((x) => x.n === n)?.pct ?? null;
  // The pool is held in SPOILS: at the new token price it is worth more too.
  const poolAfter = ((poolUsd ?? 0) + toPool) * (1 + (pct ?? 0) / 100);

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
          sub={pct === null ? (curve?.at ? "curve fills → token goes to a DEX" : "estimating…") : "on the curve, if nobody sells"}
          lime
          big
        />
        <Cell label="SPOILS bought on the curve" value={<Usd value={bought} />} sub={`${n.toLocaleString("en-US")} passes × $${passUsd}`} />
        <Cell label="Added to the prize pool" value={<Usd value={toPool} />} sub="half of every spend" />
        <Cell label="Prize pool would be" value={<Usd value={poolAfter} />} sub={pct !== null ? "at the new token price · top 3 guilds" : "for the top 3 guilds"} />
      </div>
      <button
        type="button"
        onClick={() => setHow((v) => !v)}
        aria-expanded={how}
        className="mt-5 inline-flex items-center gap-2 rounded-full border-[3px] border-black bg-white px-4 py-1.5 font-display text-sm text-black shadow-[0_3px_0_#000] transition-transform active:translate-y-[2px]"
      >
        How does the calculator work? <span aria-hidden>{how ? "▲" : "▼"}</span>
      </button>
      {how && <HowItWorks curve={curve} passUsd={passUsd} />}
    </div>
  );
}

function HowItWorks({ curve, passUsd }: { curve: CurveEstimateDto | null; passUsd: number }) {
  const when = curve?.at ? new Date(curve.at).toUTCString().replace(" GMT", " UTC") : null;
  return (
    <div className="font-body mt-4 rounded-2xl border-[3px] border-black bg-black/40 p-5 text-sm leading-relaxed text-white/80">
      <ol className="list-decimal space-y-2 pl-5">
        <li>
          <b>Spend.</b> N verified players × the ${passUsd} season pass = the dollars that buy SPOILS. Half of every SPOILS spend goes to the
          prize pool, so the pool grows by half of that. The pool is held in SPOILS, so &quot;Prize pool would be&quot; is (today&apos;s pool + the
          added half) valued at the new token price.
        </li>
        <li>
          <b>Live quotes.</b> We ask Jupiter (the Solana swap router) what buying that much SPOILS with SOL would get right now, on the token&apos;s
          Meteora bonding curve, and compare the average price paid with the price of a single pass
          {curve?.solUsd ? ` (SOL ≈ $${curve.solUsd.toFixed(2)})` : ""}. Trading fees (3.95%) are included in the quotes.
        </li>
        <li>
          <b>Price after the buys.</b> On a bonding curve the price after a buy is roughly the square of how much the average price went up — that
          is the % shown. The real curve is built from several segments, so treat it as a ballpark, not an exact number.
        </li>
        <li>
          <b>Assumptions.</b> Every pass is bought with fresh SOL right before paying, and nobody sells in the meantime. In real life some players
          pay with SPOILS they already hold and some holders sell, so the real move is usually smaller. Sells move the price down.
        </li>
        <li>
          <b>Beyond the curve.</b> If the buys would push the price past about 10×, they would fill the bonding curve first: the token graduates
          to a DEX pool, where this simple model no longer holds — the calculator shows a dash instead of a number.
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
