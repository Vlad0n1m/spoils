"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { baseLevelLabel, itemDef } from "@extract/shared";
import { useLobby } from "@/lib/lobby/lobby-context";
import { Paged } from "@/components/paged";
import type { GuildBaseDto, GuildErrorBody } from "@/lib/guild/types";
import type { ActResult } from "../party-context";

/**
 * Guild · Base (WP-12; docs/GUILD_SEASON_RULES.md §4, §6.4): the base level and its store (BP by resource),
 * the next step with its gates (a resource not released reads "… not released — any N BP", B-1) and the
 * Upgrade button (leader and officers), power ("Powered · 41 rations of oil" / "Asleep — donate oil"),
 * today's ration (a kit per ammo type, B-4), the shared storage (deposit from the stash, take — B-6),
 * cosmetic slots by level and the journal the whole guild sees. Every text with a rule number comes
 * from the server, built by the rules book (guild-base.ts); this file types none. WP-10 adds the
 * Donate button (one line, guild-donate-dialog.tsx). No <form>: buttons only (the iDos frame).
 */

const REFRESH_MS = 15_000;
const BTN =
  "font-body inline-flex min-h-11 shrink-0 items-center justify-center rounded-xl border-[3px] border-black px-3 text-sm font-bold shadow-[0_3px_0_#000] transition-[transform,box-shadow] active:translate-y-[2px] active:shadow-[0_1px_0_#000] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70 disabled:cursor-not-allowed disabled:opacity-60";
const BTN_LIME = `${BTN} bg-zooa-lime text-black`;
const BTN_WHITE = `${BTN} bg-white text-black`;
const BTN_DARK = `${BTN} bg-[#1d2333] text-white`;
/** A section whose children page one by one (components/paged.tsx: `paged-group` is display: contents). */
const CARD = "paged-group";
const H3 = "text-lg tracking-wide text-white";
const NOTE = "font-body text-xs text-white/70 lg:text-[0.8125rem]";

type Run = (action: string, body?: Record<string, unknown>) => Promise<ActResult>;

const AMMO_LABEL: Readonly<Record<string, string>> = { light: "Light", shell: "Shells", heavy: "Heavy", bolt: "Bolts" };
const LOG_LABEL: Readonly<Record<GuildBaseDto["log"][number]["kind"], string>> = {
  upgrade: "Upgrade",
  ration: "Ration",
  deposit: "Storage",
  withdraw: "Storage",
  donate: "Donation",
};

function ago(at: number, now: number): string {
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

export function GuildBaseTab({ run }: { run: Run }) {
  const { visible } = useLobby();
  const [base, setBase] = useState<GuildBaseDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [ammo, setAmmo] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/guild/base", { credentials: "include", cache: "no-store" });
      const body = (await res.json().catch(() => null)) as (GuildBaseDto & Partial<GuildErrorBody>) | null;
      if (!res.ok || !body || !Array.isArray(body.store)) throw new Error(body?.message ?? "Could not load the base.");
      setBase(body);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the base.");
    }
  }, []);
  useEffect(() => {
    if (!visible) return;
    void load();
    const t = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(t);
  }, [visible, load]);

  const go = async (key: string, action: string, body: Record<string, unknown>) => {
    setBusy(key);
    await run(action, body);
    setBusy(null);
    await load();
  };

  if (!base) {
    return (
      <div className="font-body flex flex-1 flex-col items-center justify-center gap-3 text-sm text-white/75" role="status">
        {error ?? "Loading the base…"}
        {error && (
          <button type="button" onClick={() => void load()} className={BTN_WHITE}>
            Retry
          </button>
        )}
      </div>
    );
  }
  const officer = base.myRole !== "member";
  const kit = ammo ?? base.ration.kits[0]?.ammo ?? null;
  return (
    <Paged gap={8} minCol={340} maxCols={2} label="Base pages">
      <section aria-labelledby="b-level" className={CARD}>
        <h3 id="b-level" className={H3}>
          {base.levelLabel}
        </h3>
        <p className={clsx("font-body text-sm font-bold", base.power.asleep ? "text-rose-300" : "text-zooa-lime")}>{base.power.label}</p>
        {base.power.hint && <p className={NOTE}>{base.power.hint}</p>}
        <ul className="grid grid-cols-2 gap-1.5 sm:grid-cols-3" aria-label="Base store">
          {base.store.map((r) => (
            <li
              key={r.resource}
              className={clsx("font-body flex items-center justify-between gap-2 rounded-xl border-2 border-black bg-black/30 px-2 py-1.5 text-sm", !r.released && "opacity-60")}
            >
              <span className="truncate text-white/85">{r.name}</span>
              <span className="tabular-nums text-white">{r.label}</span>
            </li>
          ))}
        </ul>
        <p className={NOTE}>Store total: {base.totalLabel}. Building takes BP but never points: points come with the donation.</p>
      </section>

      {base.next && (
        <section aria-labelledby="b-next" className={CARD}>
          <h3 id="b-next" className={H3}>
            Next level
          </h3>
          <p className="font-body text-sm text-white/85">{base.next.label}</p>
          <ul className="paged-group" aria-label="Gate">
            {base.next.gates.length === 0 && <li className={NOTE}>No gate on this step.</li>}
            {base.next.gates.map((g) => (
              <li key={g.label} className="font-body flex items-start gap-2 text-sm">
                <span aria-hidden className={g.ok ? "text-zooa-lime" : "text-rose-300"}>
                  {g.ok ? "✓" : "✗"}
                </span>
                <span className={clsx(g.replaced ? "text-amber-200" : "text-white/85")}>{g.label}</span>
              </li>
            ))}
          </ul>
          <p className={NOTE}>An upgrade keeps {base.next.keepOilLabel} of oil for a week of rations.</p>
          {base.next.deny && <p className="font-body text-sm text-rose-200">{base.next.deny}</p>}
          {officer && (
            <button
              type="button"
              disabled={!base.next.canUpgrade || busy !== null}
              onClick={() => void go("upgrade", "base/upgrade", { to: base.next!.to })}
              className={BTN_LIME}
            >
              {busy === "upgrade" ? "Upgrading…" : "Upgrade the base"}
            </button>
          )}
        </section>
      )}

      <section aria-labelledby="b-ration" className={CARD}>
        <h3 id="b-ration" className={H3}>
          Daily ration
        </h3>
        <div role="radiogroup" aria-label="Ammo of your gun" className="flex flex-wrap gap-1.5">
          {base.ration.kits.map((k) => (
            <button
              key={k.ammo}
              type="button"
              role="radio"
              aria-checked={kit === k.ammo}
              onClick={() => setAmmo(k.ammo)}
              className={kit === k.ammo ? BTN_LIME : BTN_DARK}
            >
              {AMMO_LABEL[k.ammo] ?? k.ammo}
            </button>
          ))}
        </div>
        {kit && <p className="font-body text-sm text-white/85">{base.ration.kits.find((k) => k.ammo === kit)?.label}</p>}
        <p className={NOTE}>Bound to you: it can&apos;t be sold, stored or dropped, and it is gone if you die with it.</p>
        {base.ration.deny && <p className="font-body text-sm text-rose-200">{base.ration.deny}</p>}
        <button
          type="button"
          disabled={!base.ration.claimable || !kit || busy !== null}
          onClick={() => void go("ration", "base/ration", { ammo: kit })}
          className={BTN_LIME}
        >
          {busy === "ration" ? "Claiming…" : "Claim ration"}
        </button>
      </section>

      <section aria-labelledby="b-storage" className={CARD}>
        <h3 id="b-storage" className={H3}>
          {base.storage.label}
        </h3>
        {base.storage.takenLabel && <p className={NOTE}>{base.storage.takenLabel}</p>}
        {base.storage.rows.length === 0 ? (
          <p className={NOTE}>The storage is empty.</p>
        ) : (
          <ul className="paged-group" aria-label="Guild storage">
            {base.storage.rows.map((r) => (
              <li key={r.id} className="font-body flex items-center gap-2 rounded-xl border-2 border-black bg-black/30 px-2 py-1.5 text-sm">
                <span className="min-w-0 flex-1 truncate text-white">
                  {r.qty > 1 ? `${r.qty} × ` : ""}
                  {r.name}
                  {r.by && <span className="text-white/55"> · {r.by}</span>}
                </span>
                <button type="button" disabled={busy !== null} onClick={() => void go(`w:${r.id}`, "storage/withdraw", { id: r.id })} className={BTN_WHITE}>
                  Take
                </button>
              </li>
            ))}
          </ul>
        )}
        {base.storage.depositDeny && <p className={NOTE}>{base.storage.depositDeny}</p>}
        {base.storage.canDeposit && base.storage.mine.length > 0 && (
          <details className="font-body text-sm text-white/85">
            <summary className="cursor-pointer select-none py-1 font-bold">Put something in</summary>
            <ul className="paged-group mt-1.5" aria-label="Your stash">
              {base.storage.mine.map((c) => {
                const qty = c.itemId ? 1 : Math.min(c.qty, itemDef(c.def)?.stack ?? 1);
                const key = c.itemId ?? c.def;
                return (
                  <li key={key} className="flex items-center gap-2 rounded-xl border-2 border-black bg-black/20 px-2 py-1.5">
                    <span className="min-w-0 flex-1 truncate">
                      {c.itemId ? c.name : `${c.name} · ${c.qty}`}
                    </span>
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void go(`d:${key}`, "storage/deposit", c.itemId ? { itemId: c.itemId } : { def: c.def, qty })}
                      className={BTN_DARK}
                    >
                      {c.itemId ? "Put in" : `Put in ${qty}`}
                    </button>
                  </li>
                );
              })}
            </ul>
          </details>
        )}
        <p className={NOTE}>What went through the storage never counts as found loot.</p>
      </section>

      <section aria-labelledby="b-slots" className={CARD}>
        <h3 id="b-slots" className={H3}>
          Slots and workshop
        </h3>
        <ul className="paged-group" aria-label="What each level opens">
          {base.unlocks.map((u) => (
            <li key={u.key} className={clsx("font-body flex items-center justify-between gap-2 text-sm", u.open ? "text-white" : "text-white/50")}>
              <span>{u.label}</span>
              <span className="text-xs">{u.open ? "Open" : baseLevelLabel(u.level)}</span>
            </li>
          ))}
        </ul>
        <p className={NOTE}>A level opens a slot; the designs are in the store. The base never adds seats, points or power.</p>
      </section>

      <section aria-labelledby="b-log" className={CARD}>
        <h3 id="b-log" className={H3}>
          Journal
        </h3>
        {base.log.length === 0 ? (
          <p className={NOTE}>Nothing yet.</p>
        ) : (
          <ul className="paged-group" aria-label="Base journal">
            {base.log.map((l, k) => (
              <li key={`${l.at}-${k}`} className="font-body text-sm text-white/85">
                <span className="text-white/55">{LOG_LABEL[l.kind]} · {ago(l.at, base.serverTime)} · </span>
                <b className="text-white">{l.nickname || "Someone"}</b> {l.text}
              </li>
            ))}
          </ul>
        )}
      </section>
    </Paged>
  );
}
