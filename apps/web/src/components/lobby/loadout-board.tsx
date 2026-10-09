"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { CONSUMABLES_CR, EQUIP_KEYS, FREE_KIT, POCKET_SLOTS, ammoDefOf, itemDef, type ConsumableId, type LoadoutEntry } from "@extract/shared";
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
import { StashList } from "./stash-list";
import { Paged } from "@/components/paged";
import { api, newRequestId } from "./use-lobby";

const SLOT_LABEL: Record<string, string> = { w1: "Primary", w2: "Secondary", armor: "Armor", bp: "Backpack" };
const SLOT_HINT: Record<string, string> = { w1: "Pick a gun", w2: "Optional gun", armor: "Pick armor", bp: "More slots" };
const SAVE_DEBOUNCE_MS = 600;

type SaveState = "idle" | "saving" | "saved" | "error";

/**
 * Loadout tab (inventory memo "loadout-board"): stash on the left, the raid doll in the middle
 * (2 weapons, armor, backpack, 4 pockets, backpack grid sized by the equipped pack), summary on
 * the right. Click a stash item to auto-place it with the shared planPlace; click a slot to send
 * it back. The draft autosaves; PLAY in the main menu (POST /api/world/join) locks it for the raid.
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
          <div className="flex items-center gap-1">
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
          "flex min-w-0 items-center gap-3 rounded-2xl border-2 p-2 short:gap-2 short:p-1.5",
          d ? "border-black bg-black/30" : "border-dashed border-white/15 bg-black/15",
        )}
      >
        {slot(key, "md")}
        <div className="min-w-0">
          <p className="text-[0.7rem] uppercase tracking-[0.14em] text-white/55">{SLOT_LABEL[key]}</p>
          <p className={clsx("truncate text-sm tracking-wide", d ? "text-white" : "text-white/45")}>{d?.name ?? "Empty"}</p>
          {sub && <p className="font-body truncate text-xs text-white/60">{sub}</p>}
        </div>
      </div>
    );
  };

  return (
    // Landscape: stash | raid gear | summary side by side, each column fits the height (lists page,
    // Save & close stays at the bottom); portrait phones stack them.
    <div className="flex min-h-0 flex-1 flex-col gap-3 land:grid land:grid-cols-[minmax(0,1fr)_minmax(0,27rem)_minmax(0,17rem)] short:!grid-cols-[minmax(0,1fr)_minmax(0,19rem)_minmax(0,13.5rem)] land:grid-rows-[minmax(0,1fr)] land:gap-4 short:!gap-2">
      <section className="toon-panel flex min-h-0 flex-1 flex-col bg-[#161b28]/95 p-5 short:p-3">
        <header className="flex shrink-0 items-baseline justify-between gap-3">
          <h2 className="toon-text-thin text-2xl tracking-wide text-white short:text-xl">Stash</h2>
          <p className="font-body text-xs lg:text-[0.8125rem] text-white/70">
            <span className="[@media(hover:none)]:hidden">Click an item to equip it</span>
            <span className="hidden [@media(hover:none)]:inline">Tap to equip</span>
          </p>
        </header>
        <div className="mt-3 flex min-h-0 flex-1 flex-col short:mt-2">
          <StashList
            uniques={stash.uniques.filter((u) => u.state === "in_stash")}
            stacks={free}
            usedIds={used}
            onPickUnique={readOnly ? undefined : pickUnique}
            onPickStack={readOnly ? undefined : pickStack}
            emptyHint={
              <>
                Your stash is empty.{" "}
                <Link
                  href={panelHref({ panel: "inventory", tab: "stash" })}
                  className="inline-flex min-h-11 items-center text-zooa-lime underline-offset-4 hover:underline"
                >
                  Buy a starter kit
                </Link>
              </>
            }
          />
        </div>
      </section>

      <section className="toon-panel relative flex min-h-0 flex-col bg-[#161b28]/95 p-5 short:p-3">
        <header className="flex shrink-0 items-baseline justify-between gap-3">
          <h2 className="toon-text-thin text-2xl tracking-wide text-white short:text-xl">Raid gear</h2>
          {!readOnly && <SaveBadge state={save} />}
        </header>
        <Paged className="mt-3 short:mt-2" gap={14} label="Raid gear pages">
        <div className="grid grid-cols-2 gap-2">{EQUIP_KEYS.map((k) => gearCard(k))}</div>
        <div>
          <h3 className="text-xs lg:text-[0.8125rem] uppercase tracking-[0.12em] text-white/70">Pockets</h3>
          <div className="mt-2 grid grid-cols-4 justify-items-center gap-2 rounded-2xl bg-black/20 p-2">
            {Array.from({ length: POCKET_SLOTS }, (_, i) => (
              <div key={i}>{slot(`p${i}`, "sm")}</div>
            ))}
          </div>
        </div>
        <div>
          <h3 className="text-xs lg:text-[0.8125rem] uppercase tracking-[0.12em] text-white/70">
            Backpack <span className="tabular-nums text-white/70">{cap > 0 ? `${entries.filter((e) => /^b\d/.test(e.key)).length}/${cap}` : ""}</span>
          </h3>
          {cap > 0 ? (
            <div className="mt-2 grid grid-cols-4 justify-items-center gap-2 rounded-2xl bg-black/20 p-2">
              {Array.from({ length: cap }, (_, i) => (
                <div key={i}>{slot(`b${i}`, "sm")}</div>
              ))}
            </div>
          ) : (
            <p className="font-body mt-2 rounded-2xl border-2 border-dashed border-white/15 px-3 py-2 text-sm text-white/60">
              No backpack: only the 4 pockets carry ammo, meds and loot.
            </p>
          )}
        </div>
        </Paged>
        {toast && (
          <p role="status" className="font-body absolute inset-x-5 bottom-4 rounded-xl border-2 border-black bg-amber-300 px-3 py-2 text-sm font-semibold text-black shadow-[0_3px_0_#000]">
            {toast}
          </p>
        )}
      </section>

      <aside className="toon-panel flex min-h-0 flex-col bg-[#161b28]/95 p-5 short:p-3">
        <h2 className="toon-text-thin shrink-0 text-2xl tracking-wide text-white short:sr-only">Ready check</h2>
        <Paged className="mt-3 short:mt-0" gap={12} label="Summary pages">
        {locked ? (
          <div className="rounded-2xl border-2 border-black bg-amber-300 p-4 text-black">
            <p className="text-sm tracking-wide">{locked.status === "in_raid" ? "Gear is in a raid" : "Locked for your next drop"}</p>
            <p className="font-body mt-1 text-sm">
              {locked.status === "in_raid"
                ? "It comes back to your stash when you extract (or is lost if you die)."
                : "This loadout is reserved for your next raid. Unlock it to make changes."}
            </p>
            {locked.status === "locked" && (
              <button type="button" onClick={unlock} disabled={busy} className="toon-btn-ghost mt-3 min-h-10 w-full text-sm">
                <span className="optical-center">{busy ? "Unlocking…" : "Unlock"}</span>
              </button>
            )}
          </div>
        ) : !v.ok ? (
          <p className="font-body rounded-xl border-2 border-black bg-rose-300 px-3 py-2 text-sm font-semibold text-black" role="alert">
            {LOADOUT_ERR_TEXT[v.code]}
          </p>
        ) : dryGuns.length > 0 ? (
          <p className="font-body rounded-xl border-2 border-black bg-amber-300 px-3 py-2 text-sm font-semibold text-black" role="alert">
            No ammo for your {dryGuns.join(" and ")}. Load some below.
          </p>
        ) : (
          <p className="font-body rounded-xl border-2 border-black bg-zooa-lime/90 px-3 py-2 text-sm font-semibold text-black">Ready to drop in.</p>
        )}

        {ammoRows.length > 0 && (
          <div className="rounded-2xl border-2 border-black bg-black/30 p-3">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-xs lg:text-[0.8125rem] uppercase tracking-[0.12em] text-white/70">Ammo</h3>
              <span className="font-body text-xs tabular-nums text-amber-300">{fmtCr(stash.credits)}</span>
            </div>
            <ul className="mt-2 flex flex-col gap-3">
              {ammoRows.map((r) => (
                <li key={r.def} className="flex flex-col gap-2">
                  <div className="flex items-center gap-2.5">
                    <ItemCard def={r.def} qty={r.packed} size="sm" dim={r.packed === 0} />
                    <div className="min-w-0">
                      <p className="truncate text-sm tracking-wide text-white">{itemDef(r.def)?.name}</p>
                      <p className="font-body text-xs tabular-nums text-white/60">
                        Packed {r.packed} · stash {r.free}
                      </p>
                    </div>
                  </div>
                  {!readOnly && (
                    <div className="flex gap-1.5">
                      {r.free > 0 && (
                        <button type="button" onClick={() => pickStack(r.def)} className="toon-btn-ghost min-h-9 flex-1 px-2 text-xs">
                          <span className="optical-center">Load</span>
                        </button>
                      )}
                      {r.offer && (
                        <button
                          type="button"
                          onClick={() => void buyAmmo(r.def, r.offer!.qty)}
                          disabled={buying !== null || stash.credits < r.offer.cr}
                          title={stash.credits < r.offer.cr ? "Not enough CR: extract with junk to earn more" : undefined}
                          className="toon-btn min-h-9 flex-[2] px-2 text-xs [@media(pointer:coarse)]:min-h-11"
                        >
                          <span className="optical-center tabular-nums">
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

        <dl className="font-body grid grid-cols-2 gap-y-1.5 text-sm">
          <dt className="text-white/70">Gear at risk</dt>
          <dd className="text-right tabular-nums text-white">
            {atRisk} {atRisk === 1 ? "item" : "items"}
          </dd>
          <dt className="text-white/70">Ammo</dt>
          <dd className="text-right tabular-nums text-white">{qtyOf((d) => itemDef(d)?.cat === "ammo")}</dd>
          <dt className="text-white/70">Meds</dt>
          <dd className="text-right tabular-nums text-white">{qtyOf((d) => itemDef(d)?.cat === "med")}</dd>
          <dt className="text-white/70">Grenades</dt>
          <dd className="text-right tabular-nums text-white">{qtyOf((d) => itemDef(d)?.cat === "throwable")}</dd>
        </dl>
        <p className="font-body text-xs leading-relaxed text-white/60">
          {entries.length === 0
            ? `Empty loadout = basic gear: a pistol, ${FREE_KIT.AMMO_LIGHT} light ammo and a bandage. You can't lose it, but it adds no gear to the map's crates: only raiders who bring their own gear do.`
            : "Die and each item has a 50% chance to break into the lost pool; the rest stays in your body for whoever finds it. Extract to keep everything."}
        </p>
        </Paged>
        <div className="mt-3 flex shrink-0 flex-col gap-2 short:mt-2">
          {onDone && (
            <button
              type="button"
              onClick={saveAndClose}
              disabled={busy || (!v.ok && !readOnly)}
              className="toon-btn min-h-14 text-xl tracking-wide short:min-h-11 short:text-lg"
            >
              <span className="optical-center">{readOnly ? "Close" : busy ? "Saving…" : "Save & close"}</span>
            </button>
          )}
          {!readOnly && entries.length > 0 && (
            <button type="button" onClick={() => edit([])} className="font-body min-h-9 text-sm text-white/60 underline-offset-4 hover:text-white hover:underline">
              Clear loadout
            </button>
          )}
        </div>
      </aside>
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
