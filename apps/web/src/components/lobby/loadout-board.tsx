"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { BREAK_CHANCE_ON_DEATH, CONSUMABLES_CR, EQUIP_KEYS, FREE_KIT, POCKET_SLOTS, ammoDefOf, itemDef, type ConsumableId, type LoadoutEntry } from "@extract/shared";
import type { StashResponse } from "@/lib/lobby/api-types";
import {
  LOADOUT_ERR_TEXT,
  bagCapacity,
  draftFromLocked,
  freeStacks,
  placeStack,
  placeUnique,
  pruneDraft,
  removeAt,
  setStackQty,
  usedUniqueIds,
  validateDraft,
  type StashView,
} from "@/lib/lobby/loadout-model";
import { describeItem, fmtCr } from "@/lib/items-ui";
import { flushDraft, registerDraftFlush, trackDraftSave } from "@/lib/lobby/draft-flush";
import { panelHref } from "@/lib/lobby/panels";
import { ItemCard, EmptySlot } from "./item-card";
import { StashFilterSelect, StashList, type StashFilter } from "./stash-list";
import { StashResources } from "./stash-resources";
import { Paged, useShortScreen } from "@/components/paged";
import { api, newRequestId } from "./use-lobby";

const SLOT_LABEL: Record<string, string> = { w1: "Primary", w2: "Secondary", armor: "Armor", bp: "Backpack" };
const SLOT_HINT: Record<string, string> = { w1: "Pick a gun", w2: "Optional gun", armor: "Pick armor", bp: "More slots" };
const SAVE_DEBOUNCE_MS = 600;

type SaveState = "idle" | "saving" | "saved" | "error";

/**
 * Loadout tab (inventory memo "loadout-board"): the raid gear on the left (2 weapons, armor,
 * backpack, ammo for the equipped guns with a one-click buy, 4 pockets, backpack grid sized by the
 * equipped pack), the stash on the right with the status and Save & close pinned under it. Click a
 * stash item to auto-place it with the shared planPlace; click a slot to send it back. The draft autosaves; PLAY in the main menu (POST /api/world/join) locks it for the raid.
 * While gear is locked or in a raid the board is read-only. `onDone` closes the Inventory panel
 * ("Save & close" flushes a pending autosave first).
 */
export function LoadoutBoard({
  stash,
  reload,
  mutate,
  onDone,
}: {
  stash: StashResponse;
  reload: () => Promise<void>;
  /** Patches the cached stash (ammo bought here) without a refetch. */
  mutate?: (fn: (d: StashResponse) => StashResponse) => void;
  onDone?: () => void;
}) {
  const view: StashView = useMemo(() => ({ uniques: stash.uniques, stacks: stash.stacks }), [stash]);
  const locked = stash.active;
  const [entries, setEntries] = useState<LoadoutEntry[]>(() =>
    locked ? draftFromLocked(locked.entries) : pruneDraft(stash.draft ?? [], view),
  );
  const [toast, setToast] = useState<string | null>(null);
  const [save, setSave] = useState<SaveState>("idle");
  const [busy, setBusy] = useState(false);
  const dirty = useRef(false);

  // A reload that changes the lock state (unlock, raid settled) re-seeds the board from the server.
  const lockKey = locked ? `${locked.loadoutId}:${locked.status}` : "none";
  const seenLockKey = useRef(lockKey);
  useEffect(() => {
    if (seenLockKey.current === lockKey) return;
    seenLockKey.current = lockKey;
    dirty.current = false;
    setEntries(locked ? draftFromLocked(locked.entries) : pruneDraft(stash.draft ?? [], view));
  }, [lockKey, locked, stash.draft, view]);

  // Debounced autosave of the draft (only after a user edit, never for the read-only view).
  // `pending` holds an edit not yet sent, so leaving the tab inside the debounce still saves it.
  const pending = useRef<LoadoutEntry[] | null>(null);
  useEffect(() => {
    if (!dirty.current || locked) return;
    setSave("saving");
    pending.current = entries;
    const t = window.setTimeout(() => {
      const body = pending.current;
      pending.current = null;
      if (!body) return; // already sent by a flush (PLAY)
      trackDraftSave(api("/api/loadout/draft", { method: "PUT", body: { entries: body } }))
        .then(() => setSave("saved"))
        .catch(() => setSave("error"));
    }, SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [entries, locked]);
  // PLAY (armed auto-enter, the PLAY chip) first sends an edit still inside the debounce (draft-flush.ts).
  useEffect(
    () =>
      registerDraftFlush(async () => {
        const body = pending.current;
        if (!body) return;
        pending.current = null;
        await trackDraftSave(api("/api/loadout/draft", { method: "PUT", body: { entries: body } })).then(
          () => setSave("saved"),
          () => setSave("error"),
        );
      }),
    [],
  );
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(
    () => () => {
      if (pending.current) {
        // keepalive lets the request outlive the unmount / navigation.
        void trackDraftSave(
          fetch("/api/loadout/draft", {
            method: "PUT",
            credentials: "include",
            keepalive: true,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ entries: pending.current }),
          }),
        ).catch(() => {});
      }
      // The menu behind shows this draft (gear strip, PLAY's "N items at risk"): refetch the stash
      // once the saves landed, or a panel closed right after an edit keeps showing the old loadout.
      if (dirty.current) void flushDraft().then(() => reloadRef.current());
    },
    [],
  );

  const saveAndClose = async () => {
    setBusy(true);
    try {
      if (pending.current) {
        const body = { entries: pending.current };
        pending.current = null;
        await trackDraftSave(api("/api/loadout/draft", { method: "PUT", body }));
        setSave("saved");
      }
      setBusy(false);
      onDone?.();
    } catch (e) {
      setToast(e instanceof Error ? e.message : "Could not save the loadout");
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3200);
    return () => window.clearTimeout(t);
  }, [toast]);

  const edit = (next: LoadoutEntry[]) => {
    dirty.current = true;
    setEntries(next);
  };

  const readOnly = Boolean(locked);
  const free = freeStacks(view, entries);
  const used = usedUniqueIds(entries);
  const cap = bagCapacity(entries);
  const v = validateDraft(entries, view);
  const byKey = new Map(entries.map((e) => [e.key, e]));
  const atRisk = entries.filter((e) => e.itemId).length;
  const qtyOf = (pred: (def: string) => boolean) => entries.filter((e) => pred(e.def)).reduce((s, e) => s + e.qty, 0);

  // Ammo the equipped guns fire, one row per ammo type, with what is packed and what the stash holds.
  const ammoNeeds = (["w1", "w2"] as const).flatMap((k) => {
    const w = itemDef(byKey.get(k)?.def ?? "")?.weapon;
    return w ? [{ gun: itemDef(byKey.get(k)!.def)!.name, def: ammoDefOf(w) }] : [];
  });
  const ammoRows = [...new Set(ammoNeeds.map((n) => n.def))].map((def) => ({
    def,
    guns: ammoNeeds.filter((n) => n.def === def).map((n) => n.gun),
    packed: qtyOf((d) => d === def),
    free: free[def] ?? 0,
    offer: (CONSUMABLES_CR as Record<string, { qty: number; cr: number } | undefined>)[def],
  }));
  const dryGuns = ammoRows.filter((r) => r.packed === 0).flatMap((r) => r.guns);

  const [buying, setBuying] = useState<string | null>(null);
  const [stashFilter, setStashFilter] = useState<StashFilter>("all");
  // Landscape phones: small tiles and a one-line footer so the gear fits on one or two pages.
  const shortScreen = useShortScreen();
  // Buys one pack from the junker and puts it straight into the loadout.
  const buyAmmo = async (def: string, qty: number) => {
    if (readOnly || buying) return;
    setBuying(def);
    try {
      const r = await api<{ credits: number; qty: number }>("/api/trader/buy", {
        body: { def: def as ConsumableId, packs: 1, requestId: newRequestId() },
      });
      if (mutate) mutate((d) => ({ ...d, credits: r.credits, stacks: { ...d.stacks, [def]: r.qty } }));
      else await reload();
      const placed = placeStack(entries, def, (free[def] ?? 0) + qty, qty);
      if (placed.ok) edit(placed.entries);
      else setToast(`Bought ${qty} × ${itemDef(def)?.name ?? def}. ${LOADOUT_ERR_TEXT[placed.code]}`);
    } catch (e) {
      setToast(e instanceof Error ? e.message : "Purchase failed");
    } finally {
      setBuying(null);
    }
  };

  const pickUnique = (u: StashResponse["uniques"][number]) => {
    if (readOnly) return;
    if (u.state !== "in_stash") {
      setToast(u.state === "listed" ? "That item is listed on the market. Cancel the lot to equip it." : "That item is locked in a raid.");
      return;
    }
    const r = placeUnique(entries, u);
    if (r.ok) edit(r.entries);
    else setToast(LOADOUT_ERR_TEXT[r.code]);
  };
  const pickStack = (def: string) => {
    if (readOnly) return;
    const r = placeStack(entries, def, free[def] ?? 0);
    if (r.ok) edit(r.entries);
    else setToast(LOADOUT_ERR_TEXT[r.code]);
  };
  const remove = (key: string) => {
    if (!readOnly) edit(removeAt(entries, key));
  };
  const step = (key: string, delta: number) => {
    const cur = byKey.get(key as LoadoutEntry["key"]);
    if (!readOnly && cur) edit(setStackQty(entries, key, cur.qty + delta, view));
  };

  const unlock = async () => {
    setBusy(true);
    try {
      await api("/api/loadout/unlock", { method: "POST" });
      await reload();
    } catch (e) {
      setToast(e instanceof Error ? e.message : "Unlock failed");
    } finally {
      setBusy(false);
    }
  };

  const slot = (key: string, size: "sm" | "md" | "lg" = "md") => {
    const e = byKey.get(key as LoadoutEntry["key"]);
    if (!e) return <EmptySlot label={SLOT_LABEL[key] ? "+" : ""} size={size} />;
    const u = e.itemId ? stash.uniques.find((x) => x.id === e.itemId) : undefined;
    const d = itemDef(e.def);
    const stackable = !e.itemId && (d?.stack ?? 1) > 1;
    return (
      <div className="flex flex-col items-center gap-1">
        <ItemCard
          def={e.def}
          rarity={u?.rarity}
          dur={u?.dur}
          qty={e.itemId ? undefined : e.qty}
          size={size}
          title={readOnly ? describeItem({ def: e.def, rarity: u?.rarity }).name : "Click to return to stash"}
          onClick={readOnly ? undefined : () => remove(key)}
        />
        {stackable && !readOnly && (
          <div className="flex items-center gap-1 short:hidden">
            <StepBtn label={`Less ${d?.name ?? ""}`} onClick={() => step(key, -1)}>
              −
            </StepBtn>
            <StepBtn label={`More ${d?.name ?? ""}`} onClick={() => step(key, 1)} disabled={(free[e.def] ?? 0) <= 0 || e.qty >= (d?.stack ?? 1)}>
              +
            </StepBtn>
          </div>
        )}
      </div>
    );
  };

  // One main slot: tile + what sits there (gun → its ammo, armor level, pack size).
  const gearCard = (key: string) => {
    const e = byKey.get(key as LoadoutEntry["key"]);
    const d = e ? itemDef(e.def) : undefined;
    const u = e?.itemId ? stash.uniques.find((x) => x.id === e.itemId) : undefined;
    const sub = !d
      ? SLOT_HINT[key]
      : d.weapon
        ? itemDef(ammoDefOf(d.weapon))?.name
        : d.cat === "backpack"
          ? `+${cap} slots`
          : u
            ? `${describeItem({ def: d.id, rarity: u.rarity }).rarityName} · ${Math.round(u.dur)}%`
            : undefined;
    return (
      <div
        key={key}
        className={clsx(
          "flex min-w-0 items-center gap-3 rounded-2xl border-2 p-2 short:flex-col short:gap-1 short:p-1",
          d ? "border-black bg-black/30" : "border-dashed border-white/15 bg-black/15",
        )}
      >
        {slot(key, shortScreen ? "sm" : "md")}
        <div className="flex min-w-0 flex-col gap-1.5 short:items-center">
          <span className="font-body text-[0.7rem] font-bold uppercase leading-none tracking-[0.14em] text-white/55">{SLOT_LABEL[key]}</span>
          <span className={clsx("truncate text-base leading-none tracking-wide short:hidden", d ? "text-white" : "text-white/40")}>{d?.name ?? "Empty"}</span>
          {sub && <span className="font-body truncate text-xs leading-none text-white/60 short:hidden">{sub}</span>}
        </div>
      </div>
    );
  };

  const statusBanner = locked ? (
    <div className="rounded-2xl border-2 border-black bg-amber-300 px-3 py-2 text-black">
      <p className="font-body text-sm font-bold">{locked.status === "in_raid" ? "Gear is in a raid." : "Locked for your next drop."}</p>
      <p className="font-body text-sm">
        {locked.status === "in_raid"
          ? "It comes back to your stash when you extract (or is lost if you die)."
          : "This loadout is reserved for your next raid. Unlock it to make changes."}
      </p>
    </div>
  ) : !v.ok ? (
    <p className="font-body rounded-xl border-2 border-black bg-rose-300 px-3 py-2 text-sm font-semibold text-black" role="alert">
      {LOADOUT_ERR_TEXT[v.code]}
    </p>
  ) : dryGuns.length > 0 ? (
    <p className="font-body rounded-xl border-2 border-black bg-amber-300 px-3 py-2 text-sm font-semibold text-black" role="alert">
      No ammo for your {dryGuns.join(" and ")}. Buy or load some above.
    </p>
  ) : (
    <p className="font-body rounded-xl border-2 border-black bg-zooa-lime/90 px-3 py-2 text-sm font-semibold text-black">
      {entries.length === 0 ? "Ready: you drop in with the free basic kit." : "Ready to drop in."}
    </p>
  );

  const sectionTitle = "font-body text-xs font-bold uppercase leading-none tracking-[0.14em] text-white/60";

  // Status and Save & close sit under the stash: that column has the spare height, the gear column does not.
  const footer = (cls: string) => (
    <footer className={clsx("mt-3 flex shrink-0 flex-col gap-2 border-t-2 border-black/40 pt-3 short:mt-2 short:gap-1.5 short:pt-2 [&_p]:short:py-1 [&_p]:short:text-xs", cls)}>
      <div className={clsx(!locked && v.ok && "short:hidden")}>{statusBanner}</div>
      <p className="font-body text-xs tabular-nums text-white/65 short:hidden">
        At risk {atRisk} · Ammo {qtyOf((d) => itemDef(d)?.cat === "ammo")} · Meds {qtyOf((d) => itemDef(d)?.cat === "med")} · Grenades{" "}
        {qtyOf((d) => itemDef(d)?.cat === "throwable")}
        <span className="text-white/45">
          {" — "}
          {entries.length === 0
            ? `basic kit: a pistol, ${FREE_KIT.AMMO_LIGHT} light ammo and a bandage, can't be lost.`
            : `die and each item has a ${Math.round(BREAK_CHANCE_ON_DEATH * 100)}% chance to break; extract to keep everything.`}
        </span>
      </p>
      <div className="flex gap-2">
        {!readOnly && entries.length > 0 && (
          <button type="button" onClick={() => edit([])} className="toon-btn-ghost min-h-12 px-4 text-sm short:min-h-10">
            <span className="optical-center">Clear</span>
          </button>
        )}
        {locked?.status === "locked" && (
          <button type="button" onClick={unlock} disabled={busy} className="toon-btn-ghost min-h-12 px-4 text-sm short:min-h-10">
            <span className="optical-center">{busy ? "Unlocking…" : "Unlock"}</span>
          </button>
        )}
        {onDone && (
          <button
            type="button"
            onClick={saveAndClose}
            disabled={busy || (!v.ok && !readOnly)}
            className="toon-btn min-h-12 flex-1 text-lg tracking-wide short:min-h-10 short:text-base"
          >
            <span className="optical-center">{readOnly ? "Close" : busy ? "Saving…" : "Save & close"}</span>
          </button>
        )}
      </div>
    </footer>
  );

  return (
    // Landscape: raid gear | stash, with the status and Save & close pinned under the stash. The gear
    // and ammo are fixed; pockets and backpack page (a swipe strip on landscape phones).
    <div className="flex min-h-0 flex-1 flex-col gap-3 land:grid land:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] land:grid-rows-[minmax(0,1fr)] land:gap-4 short:!gap-2">
      <section className="toon-panel relative flex min-h-0 flex-col bg-[#161b28]/95 p-5 short:p-3">
        {/* Landscape phones: no title row; the gear and ammo stay fixed, only pockets and pack page. */}
        <header className="flex shrink-0 items-baseline justify-between gap-3 short:hidden">
          <h2 className="toon-text-thin text-2xl tracking-wide text-white">Raid gear</h2>
          {!readOnly && <SaveBadge state={save} />}
        </header>
        <div className="mt-4 grid shrink-0 grid-cols-2 gap-2 short:mt-0 short:grid-cols-4 short:gap-1.5">{EQUIP_KEYS.map((k) => gearCard(k))}</div>

          {ammoRows.length > 0 && (
            <div className="mt-4 shrink-0 short:mt-2">
              <div className="flex items-baseline justify-between gap-2 short:hidden">
                <h3 className={sectionTitle}>Ammo</h3>
                <span className="font-body text-xs tabular-nums text-amber-300">You have {fmtCr(stash.credits)}</span>
              </div>
              <ul className="mt-2 flex flex-col gap-2 short:mt-0 short:gap-1.5">
                {ammoRows.map((r) => (
                  <li
                    key={r.def}
                    className={clsx(
                      "flex items-center gap-3 rounded-2xl border-2 p-2 short:gap-2 short:rounded-xl short:px-2 short:py-1",
                      r.packed === 0 ? "border-amber-300/70 bg-amber-300/10" : "border-black bg-black/30",
                    )}
                  >
                    <span className="short:hidden">
                      <ItemCard def={r.def} qty={r.packed} size="sm" dim={r.packed === 0} />
                    </span>
                    {/* eslint-disable-next-line @next/next/no-img-element -- tiny static sprite */}
                    <img src={describeItem({ def: r.def }).icon} alt="" className="hidden h-7 w-7 shrink-0 object-contain short:block" draggable={false} />
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5 short:gap-1">
                      <span className="truncate text-sm leading-none tracking-wide text-white">
                        {itemDef(r.def)?.name} <span className="font-body text-xs text-white/55 short:hidden">for {r.guns.join(", ")}</span>
                      </span>
                      <span className="font-body truncate text-xs leading-none tabular-nums text-white/60">
                        Packed {r.packed} · stash {r.free}
                      </span>
                    </div>
                    {!readOnly && (
                      <div className="ml-auto flex shrink-0 gap-1.5">
                        {r.free > 0 && (
                          <button type="button" onClick={() => pickStack(r.def)} className="toon-btn-ghost min-h-10 px-3 text-sm short:!min-h-9 short:px-2.5 short:text-xs">
                            <span className="optical-center">Load</span>
                          </button>
                        )}
                        {r.offer && (
                          <button
                            type="button"
                            onClick={() => void buyAmmo(r.def, r.offer!.qty)}
                            disabled={buying !== null || stash.credits < r.offer.cr}
                            title={stash.credits < r.offer.cr ? "Not enough CR: extract with junk to earn more" : undefined}
                            className="toon-btn min-h-10 px-3 text-sm short:!min-h-9 short:px-2.5 short:text-xs"
                          >
                            <span className="optical-center whitespace-nowrap tabular-nums">
                              {buying === r.def ? "Buying…" : `Buy ${r.offer.qty} · ${fmtCr(r.offer.cr)}`}
                            </span>
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

        {shortScreen ? (
          // Landscape phones: pockets and the pack as one strip that swipes sideways.
          <div className="mt-2 flex min-h-0 flex-1 flex-col">
            <h3 className="sr-only">
              Pockets{cap > 0 && <span className="tabular-nums"> · backpack {entries.filter((e) => /^b\d/.test(e.key)).length}/{cap}</span>}
            </h3>
            <div className="flex gap-1.5 overflow-x-auto pt-1.5 overscroll-x-contain pb-1 [scrollbar-width:none]">
              {Array.from({ length: POCKET_SLOTS }, (_, i) => (
                <div key={`p${i}`} className="shrink-0">{slot(`p${i}`, "sm")}</div>
              ))}
              {cap > 0 && <span className="mx-0.5 w-0.5 shrink-0 self-stretch rounded-full bg-white/15" aria-hidden />}
              {Array.from({ length: cap }, (_, i) => (
                <div key={`b${i}`} className="shrink-0">{slot(`b${i}`, "sm")}</div>
              ))}
            </div>
          </div>
        ) : (
        <Paged className="mt-4 short:mt-2" gap={18} label="Pockets and backpack pages">
          <div>
            <h3 className={sectionTitle}>Pockets</h3>
            <div className="mt-2 flex flex-wrap gap-2 short:mt-1.5 short:gap-1.5">
              {Array.from({ length: POCKET_SLOTS }, (_, i) => (
                <div key={i}>{slot(`p${i}`, "sm")}</div>
              ))}
            </div>
          </div>
          <div>
            <h3 className={sectionTitle}>
              Backpack{" "}
              {cap > 0 && <span className="tabular-nums">{entries.filter((e) => /^b\d/.test(e.key)).length}/{cap}</span>}
            </h3>
            {cap > 0 ? (
              <div className="mt-2 flex flex-wrap gap-2 short:mt-1.5 short:gap-1.5">
                {Array.from({ length: cap }, (_, i) => (
                  <div key={i}>{slot(`b${i}`, "sm")}</div>
                ))}
              </div>
            ) : (
              <p className="font-body mt-2 text-sm text-white/55 short:mt-1 short:text-xs">No backpack: only the 4 pockets carry ammo, meds and loot.</p>
            )}
          </div>
        </Paged>
        )}

        {toast && (
          <p role="status" className="font-body absolute inset-x-5 top-16 rounded-xl border-2 border-black bg-amber-300 px-3 py-2 text-sm font-semibold text-black shadow-[0_3px_0_#000]">
            {toast}
          </p>
        )}
      </section>

      <section className="toon-panel flex min-h-0 flex-1 flex-col bg-[#161b28]/95 p-5 short:p-3">
        <header className="flex shrink-0 items-baseline justify-between gap-3 short:items-center">
          <h2 className="toon-text-thin text-2xl tracking-wide text-white short:text-xl">Stash</h2>
          <p className="font-body text-xs lg:text-[0.8125rem] text-white/70 short:hidden">
            <span className="[@media(hover:none)]:hidden">Click an item to equip it</span>
            <span className="hidden [@media(hover:none)]:inline">Tap to equip</span>
          </p>
          <StashFilterSelect value={stashFilter} onChange={setStashFilter} className="hidden shrink-0 short:block" />
        </header>
        <div className="mt-3 flex min-h-0 flex-1 flex-col short:mt-2">
          <StashList
            uniques={stash.uniques.filter((u) => u.state === "in_stash")}
            stacks={free}
            usedIds={used}
            filter={stashFilter}
            onFilter={setStashFilter}
            onPickUnique={readOnly ? undefined : pickUnique}
            onPickStack={readOnly ? undefined : pickStack}
            emptyHint={
              <>
                Your stash is empty. Extract with loot or{" "}
                <Link
                  href={panelHref({ panel: "shop", tab: "market" })}
                  className="inline-flex min-h-11 items-center text-zooa-lime underline-offset-4 hover:underline"
                >
                  buy gear on the Market
                </Link>
              </>
            }
          />
        </div>
        <StashResources resources={stash.resources} compact />
        {footer("")}
      </section>
    </div>
  );
}

function StepBtn({ children, onClick, disabled, label }: { children: React.ReactNode; onClick: () => void; disabled?: boolean; label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className="grid h-6 w-6 place-items-center rounded-md border-2 border-black bg-white text-sm text-black shadow-[0_2px_0_#000] disabled:opacity-40 [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:text-lg short:[@media(pointer:coarse)]:h-9 short:[@media(pointer:coarse)]:w-9"
    >
      {children}
    </button>
  );
}

function SaveBadge({ state }: { state: SaveState }) {
  if (state === "idle") return null;
  return (
    <span
      className={clsx(
        "font-body text-xs lg:text-[0.8125rem]",
        state === "saving" && "text-white/70",
        state === "saved" && "text-zooa-lime",
        state === "error" && "text-rose-300",
      )}
    >
      {state === "saving" ? "Saving…" : state === "saved" ? "Saved" : "Not saved — retrying on next change"}
    </span>
  );
}
