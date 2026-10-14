"use client";

import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { CONSUMABLES_CR, ITEM_SINKS, crCosmetics, itemDef, type ConsumableId, type CosmeticDef, type WearableKind } from "@extract/shared";
import { describeItem, fmtCr } from "@/lib/items-ui";
import type { StashItemDto } from "@/lib/inventory/stash";
import { bannerStyle } from "@/lib/lobby/banner-style";
import { WearButton } from "@/components/menu/reward-art";
import { useQuests } from "@/components/menu/quests-context";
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

interface RepairResponse {
  ok: true;
  applied: boolean;
  credits: number;
  itemId: string;
  durability: number;
  maxDurability: number;
  bound: boolean;
  cr: number;
}

interface CosmeticResponse {
  ok: true;
  applied: boolean;
  credits: number;
  id: string;
}

/** CR cosmetics by kind, in the order the trader shows them (HW §10.11: titles, kill-feed sprays and banners). */
const COSMETIC_GROUPS: ReadonlyArray<{ kind: CosmeticDef["kind"]; title: string; note: string }> = [
  { kind: "title", title: "Titles", note: "Shown with your name in the menu and on the boards." },
  { kind: "spray", title: "Kill-feed sprays", note: "Stamped next to your name when you take someone out." },
  { kind: "banner", title: "Kill-feed banners", note: "The strip behind your name in the kill feed." },
];

/**
 * The junker (critique cut 2): ammo and meds for CR, repairs and the CR cosmetics; the same character buys your junk at
 * extraction, so the autosell "demand" multiplier is shown here too. Loot v2 (WP-3, HW §10.11–§10.12): no gear for CR;
 * a repair brings an item back to its maximum (the maximum drops) and binds a tradable one; Worn finds are never
 * repaired; the cosmetics are titles, kill-feed sprays and banners — never what the SPOILS store sells. Owned
 * cosmetics are worn from here (POST /api/quests/equip). CR never converts to money.
 */
export function TraderJunker({
  credits,
  stacks,
  uniques,
  autosellMult,
  nickname,
  onBought,
  onRepaired,
  onCredits,
}: {
  credits: number;
  stacks: Readonly<Record<string, number>>;
  /** The stash's uniques (StashItemDto.repair says what may be repaired and for how much). */
  uniques: readonly StashItemDto[];
  autosellMult: number;
  /** The player's nick for the banner preview. */
  nickname: string;
  onBought: (r: { credits: number; def: string; qty: number }) => void;
  onRepaired: (r: { credits: number; itemId: string; dur: number; maxDur: number; bound: boolean }) => void;
  /** A cosmetic purchase changed the balance. */
  onCredits: (credits: number) => void;
}) {
  const quests = useQuests();
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  useEffect(() => {
    if (!msg) return;
    const t = window.setTimeout(() => setMsg(null), 2600);
    return () => window.clearTimeout(t);
  }, [msg]);

  const repairs = useMemo(() => uniques.filter((u) => u.repair !== null), [uniques]);
  const owned = useMemo(() => new Set(quests.data?.granted ?? []), [quests.data]);
  const catalog = useMemo(() => crCosmetics(), []);

  const run = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    setMsg(null);
    try {
      setMsg({ ok: true, text: await fn() });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Purchase failed" });
    } finally {
      setBusy(null);
    }
  };

  const buy = (def: ConsumableId) =>
    run(def, async () => {
      const r = await api<BuyResponse>("/api/trader/buy", { body: { def, packs: 1, requestId: newRequestId() } });
      onBought({ credits: r.credits, def: r.def, qty: r.qty });
      return `Bought ${CONSUMABLES_CR[def].qty} × ${itemDef(def)?.name ?? def}.`;
    });

  const repair = (u: StashItemDto) =>
    run(`repair:${u.id}`, async () => {
      const r = await api<RepairResponse>("/api/trader/repair", { body: { itemId: u.id, requestId: newRequestId() } });
      onRepaired({ credits: r.credits, itemId: r.itemId, dur: r.durability, maxDur: r.maxDurability, bound: r.bound });
      return `${describeItem({ def: u.def, rarity: u.rarity }).name} repaired to ${Math.round(r.durability)}%.`;
    });

  const buyCosmetic = (c: CosmeticDef) =>
    run(`cos:${c.id}`, async () => {
      const r = await api<CosmeticResponse>("/api/trader/cosmetic", { body: { id: c.id, requestId: newRequestId() } });
      onCredits(r.credits);
      await quests.reload();
      return `${c.name} is yours. Wear it from here.`;
    });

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
            <span className="short:hidden">“Ammo, meds, repairs, a bit of style. I buy your junk too.” </span>Junk demand today{" "}
            <span className="font-semibold tabular-nums text-white">×{autosellMult.toFixed(2)}</span>
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className="toon-text-thin text-2xl tabular-nums tracking-wide text-amber-300 short:text-xl">{fmtCr(credits)}</p>
          <p className="font-body text-xs text-white/60 short:hidden">Earned by extracting junk</p>
        </div>
      </header>
      <Paged className="mt-4 short:mt-2" gap={8} minCol={330} maxCols={3} label="Trader pages">
        <GroupTitle>Ammo and meds</GroupTitle>
        <ul className="paged-group">
          {OFFERS.map(([def, o]) => (
            <Row key={def}>
              <ItemCard def={def} qty={o.qty} size="sm" />
              <RowText name={itemDef(def)?.name ?? def} sub={`Pack of ${o.qty} · in stash ${stacks[def] ?? 0}`} />
              <PriceButton cr={o.cr} afford={credits >= o.cr} busy={busy === def} disabled={busy !== null} onClick={() => void buy(def)} />
            </Row>
          ))}
        </ul>

        <GroupTitle>Repairs</GroupTitle>
        <p className="font-body text-xs leading-snug text-white/60">
          <span>Back to the item&apos;s maximum; the maximum drops a little each time. Worn finds can&apos;t be repaired. </span>
          <span className="font-semibold text-amber-300">{ITEM_SINKS.REPAIR_BINDS_LABEL}</span>
        </p>
        {repairs.length === 0 ? (
          <p className="font-body rounded-2xl border-2 border-dashed border-white/20 px-3 py-3 text-sm text-white/60">Nothing in your stash needs a repair.</p>
        ) : (
          <ul className="paged-group">
            {repairs.map((u) => {
              const q = u.repair!;
              const d = describeItem({ def: u.def, rarity: u.rarity });
              return (
                <Row key={u.id}>
                  <ItemCard def={u.def} rarity={u.rarity} dur={u.dur} size="sm" />
                  <RowText
                    name={d.name}
                    sub={`${Math.round(u.dur)}% → ${Math.round(q.maxAfter)}% · max ${Math.round(u.maxDur)}% → ${Math.round(q.maxAfter)}%`}
                    warn={q.binds ? "Becomes yours only: can't be sold after" : undefined}
                  />
                  <PriceButton cr={q.cr} afford={credits >= q.cr} busy={busy === `repair:${u.id}`} disabled={busy !== null} onClick={() => void repair(u)} label="Repair" />
                </Row>
              );
            })}
          </ul>
        )}

        {COSMETIC_GROUPS.map((g) => {
          const list = catalog.filter((c) => c.kind === g.kind);
          if (list.length === 0) return null;
          return (
            <div key={g.kind} className="paged-group">
              <GroupTitle>{g.title}</GroupTitle>
              <p className="font-body text-xs leading-snug text-white/60">{g.note}</p>
              <ul className="paged-group">
                {list.map((c) => {
                  const mine = owned.has(c.id);
                  return (
                    <Row key={c.id}>
                      <CosmeticPreview def={c} nickname={nickname} />
                      <RowText name={c.name} sub={mine ? "Owned" : "For CR · a look only"} />
                      {mine ? (
                        <span className="ml-auto w-[6.5rem]">
                          <WearButton kind={c.kind as WearableKind} id={c.id} className="min-h-10 shadow-none [@media(pointer:coarse)]:min-h-11" />
                        </span>
                      ) : (
                        <PriceButton cr={c.cr ?? 0} afford={credits >= (c.cr ?? 0)} busy={busy === `cos:${c.id}`} disabled={busy !== null || !quests.data} onClick={() => void buyCosmetic(c)} />
                      )}
                    </Row>
                  );
                })}
              </ul>
            </div>
          );
        })}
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

function GroupTitle({ children }: { children: React.ReactNode }) {
  return <h3 className="font-body pb-1 pt-1 text-xs font-bold uppercase leading-none tracking-[0.14em] text-white/60">{children}</h3>;
}

function Row({ children }: { children: React.ReactNode }) {
  return <li className="flex flex-wrap items-center gap-3 rounded-2xl border-2 border-black bg-black/30 p-2.5 short:gap-2 short:p-2">{children}</li>;
}

function RowText({ name, sub, warn }: { name: string; sub: string; warn?: string }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <span className="truncate text-sm leading-none tracking-wide text-white">{name}</span>
      <span className="font-body text-xs leading-none text-white/60">{sub}</span>
      {warn && <span className="font-body text-[11px] font-semibold leading-tight text-amber-300">{warn}</span>}
    </div>
  );
}

function PriceButton({ cr, afford, busy, disabled, onClick, label }: { cr: number; afford: boolean; busy: boolean; disabled: boolean; onClick: () => void; label?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!afford || disabled}
      title={afford ? undefined : "Not enough CR"}
      className="toon-btn ml-auto min-h-10 min-w-[6.5rem] px-3 text-sm [@media(pointer:coarse)]:min-h-11"
    >
      <span className="optical-center tabular-nums">{busy ? "…" : label ? `${label} · ${fmtCr(cr)}` : fmtCr(cr)}</span>
    </button>
  );
}

/** What the cosmetic looks like: a title as its nameplate, a spray as its stamp, a banner behind the player's nick. */
function CosmeticPreview({ def, nickname }: { def: CosmeticDef; nickname: string }) {
  if (def.kind === "spray" && def.icon) {
    return (
      <span className="grid h-12 w-12 shrink-0 place-items-center rounded-xl border-[3px] border-black bg-[#0f141d] shadow-[0_3px_0_#000]">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={def.icon} alt="" className="h-9 w-9 object-contain" draggable={false} />
      </span>
    );
  }
  if (def.kind === "banner") {
    return (
      <span
        className="flex h-12 w-28 shrink-0 items-center justify-center overflow-hidden rounded-xl border-[3px] border-black px-1 shadow-[0_3px_0_#000]"
        style={bannerStyle(def.id) ?? undefined}
      >
        <span className="truncate rounded bg-black/60 px-1.5 py-0.5 font-display text-xs text-white">{nickname || "You"}</span>
      </span>
    );
  }
  return (
    <span className="toon-chip flex h-12 w-28 shrink-0 items-center justify-center px-2 text-center font-display text-sm leading-tight text-amber-300">
      {def.name}
    </span>
  );
}
