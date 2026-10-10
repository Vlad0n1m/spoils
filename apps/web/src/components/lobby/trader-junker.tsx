"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { BOUND_OFFERS, CONSUMABLES_CR, boundTraderLevel, itemDef, type ConsumableId } from "@extract/shared";
import { fmtCr } from "@/lib/items-ui";
import { ItemCard } from "./item-card";
import { api, newRequestId } from "./use-lobby";
import { Paged } from "@/components/paged";

const OFFERS = Object.entries(CONSUMABLES_CR) as Array<[ConsumableId, { qty: number; cr: number }]>;

interface BuyResponse {
  ok: true;
  applied: boolean;
  credits: number;
  qty: number;
  def: ConsumableId;
}

/**
 * The junker (critique cut 2: consumables only). Sells ammo and meds for CR; the same character
 * buys your junk at extraction, so the autosell "demand" multiplier is shown here too.
 */
export function TraderJunker({
  credits,
  stacks,
  autosellMult,
  level = 1,
  onBought,
  onBoundBought,
}: {
  credits: number;
  stacks: Readonly<Record<string, number>>;
  autosellMult: number;
  /** Player level: unlocks bound-trader offers (boundTraderLevel). */
  level?: number;
  onBought: (r: { credits: number; def: string; qty: number }) => void;
  /** A bound item was bought (new CR balance); the caller reloads the stash. */
  onBoundBought?: (credits: number) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  useEffect(() => {
    if (!msg) return;
    const t = window.setTimeout(() => setMsg(null), 2600);
    return () => window.clearTimeout(t);
  }, [msg]);

  const buy = async (def: ConsumableId) => {
    const n = 1; // one pack per click
    setBusy(def);
    setMsg(null);
    try {
      const r = await api<BuyResponse>("/api/trader/buy", { body: { def, packs: n, requestId: newRequestId() } });
      onBought({ credits: r.credits, def: r.def, qty: r.qty });
      setMsg({ ok: true, text: `Bought ${CONSUMABLES_CR[def].qty * n} × ${itemDef(def)?.name ?? def}.` });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Purchase failed" });
    } finally {
      setBusy(null);
    }
  };

  const buyBoundItem = async (def: string) => {
    setBusy(`bound:${def}`);
    setMsg(null);
    try {
      const r = await api<{ ok: true; credits: number }>("/api/trader/bound", { body: { def, requestId: newRequestId() } });
      onBoundBought?.(r.credits);
      setMsg({ ok: true, text: `Bought a bound ${itemDef(def)?.name ?? def}. It is yours to use, never to sell.` });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Purchase failed" });
    } finally {
      setBusy(null);
    }
  };
  const tl = boundTraderLevel(level);

  return (
    <section className="toon-panel relative flex min-h-0 flex-1 flex-col bg-[#1b2234]/95 p-5 short:p-3">
      <header className="flex shrink-0 items-center gap-4 short:gap-3">
        <span className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl border-[3px] border-black bg-amber-300 shadow-[0_3px_0_#000] short:h-11 short:w-11">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/sprites/junk_toolbox.png" alt="" className="h-10 w-10 object-contain" draggable={false} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="toon-text-thin text-2xl tracking-wide text-amber-300 short:text-xl">Junker</h2>
          <p className="font-body text-sm text-white/75">
            <span className="short:hidden">“Ammo, bandages, the good stuff. I buy your junk too.” </span>Junk demand today{" "}
            <span className="font-semibold tabular-nums text-white">×{autosellMult.toFixed(2)}</span>
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="toon-text-thin text-2xl tabular-nums tracking-wide text-amber-300 short:text-xl">{fmtCr(credits)}</p>
          <p className="font-body text-xs text-white/60 short:hidden">Earned by extracting junk</p>
        </div>
      </header>
      <Paged className="mt-4 short:mt-2" gap={8} minCol={330} maxCols={3} label="Trader pages">
      <h3 className="font-body pb-1 text-xs font-bold uppercase leading-none tracking-[0.14em] text-white/60">Ammo and meds</h3>
      <ul className="paged-group">
        {OFFERS.map(([def, o]) => {
          const cost = o.cr;
          const afford = credits >= cost;
          return (
            <li key={def} className="flex flex-wrap items-center gap-3 rounded-2xl border-2 border-black bg-black/30 p-2.5 short:gap-2 short:p-2">
              <ItemCard def={def} qty={o.qty} size="sm" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <span className="truncate text-sm leading-none tracking-wide text-white">{itemDef(def)?.name ?? def}</span>
                <span className="font-body text-xs leading-none text-white/60">
                  Pack of {o.qty} · in stash {stacks[def] ?? 0}
                </span>
              </div>
              <button
                type="button"
                onClick={() => buy(def)}
                disabled={!afford || busy !== null}
                className="toon-btn ml-auto min-h-10 min-w-[6.5rem] px-3 text-sm [@media(pointer:coarse)]:min-h-11"
              >
                <span className="optical-center tabular-nums">{busy === def ? "…" : fmtCr(cost)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <div className="pb-1 pt-3">
        <h3 className="font-body text-xs font-bold uppercase leading-none tracking-[0.14em] text-white/60">Bound gear</h3>
        <p className="font-body mt-1 text-xs lg:text-[0.8125rem] text-white/70">
          For CR. Bound gear can&apos;t be sold or traded and is destroyed when lost.
        </p>
      </div>
      <ul className="paged-group">
        {BOUND_OFFERS.map((o) => {
          const locked = o.traderLevel > tl;
          const afford = credits >= o.cr;
          return (
            <li key={`${o.def}:${o.rarity}`} className="flex flex-wrap items-center gap-3 rounded-2xl border-2 border-black bg-black/30 p-2.5 short:gap-2 short:p-2">
              <ItemCard def={o.def} qty={1} size="sm" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <p className="truncate text-sm leading-none tracking-wide text-white">{itemDef(o.def)?.name ?? o.def}</p>
                <p className="font-body text-xs leading-none text-white/60">{locked ? `Unlocks at level ${(o.traderLevel - 1) * 5}` : "Bound · can't be sold"}</p>
              </div>
              <button
                type="button"
                onClick={() => buyBoundItem(o.def)}
                disabled={locked || !afford || busy !== null}
                className="toon-btn ml-auto min-h-10 min-w-[6.5rem] px-3 text-sm [@media(pointer:coarse)]:min-h-11"
              >
                <span className="optical-center tabular-nums">{busy === `bound:${o.def}` ? "…" : fmtCr(o.cr)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      </Paged>
      {/* A toast over the list, not a line under it: a line would take height and re-page the offers. */}
      {msg && (
        <p
          role="status"
          className={clsx(
            "font-body pointer-events-none absolute inset-x-5 bottom-4 z-10 rounded-xl border-2 border-black px-3 py-2 text-sm font-semibold text-black shadow-[0_3px_0_#000] short:inset-x-3 short:bottom-2",
            msg.ok ? "bg-zooa-lime" : "bg-rose-300",
          )}
        >
          {msg.text}
        </p>
      )}
    </section>
  );
}
