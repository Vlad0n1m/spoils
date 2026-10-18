"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { guildDesign, itemDef, type GuildSlot } from "@extract/shared";
import { BASE_ASLEEP_FILTER, baseArt } from "@/lib/hex-art";
import { useLobby } from "@/lib/lobby/lobby-context";
import { Paged } from "@/components/paged";
import { ApiCallError, api } from "@/components/lobby/use-lobby";
import { PayBox, useIntent } from "@/components/spoils-pay/pay-box";
import type { GuildBaseDto, GuildBasePollDto, GuildDesignDto, GuildErrorBody, GuildLookDto, GuildPayOkBody } from "@/lib/guild/types";
import type { IntentDto } from "@/lib/spoils-pay/ledger";
import { GuildEmblem, GuildStrip, GuildTag } from "../guild-look";
import type { ActResult } from "../party-context";
import { GuildDonate } from "./guild-donate-dialog";

/**
 * Guild · Base (WP-12; docs/GUILD_SEASON_RULES.md §4, §6.4): the base level and its store (BP by resource),
 * the next step with its gates (a resource not released reads "… not released — any N BP", B-1) and the
 * Upgrade button (leader and officers), power ("Powered · 41 rations of oil" / "Asleep — donate oil"),
 * today's ration (a kit per ammo type, B-4), the shared storage (deposit from the stash, take — B-6),
 * the cosmetic slots with the guild's designs (wear, buy for SPOILS — B-7) and the workshop (print a skin
 * for a member: base BP + a SPOILS fee, GS §4.6; payments through PayBox), and the journal the whole guild
 * sees. Every text with a rule number comes from the server, built by the rules book (guild-base.ts); this
 * file types none. The Donate button and its window: guild-donate-dialog.tsx (WP-10). No <form>: buttons only
 * (the iDos frame). The base is drawn by its level (lib/hex-art.ts: tent, stockade, fort, bastion) or by the
 * base look the guild wears (slot B-7).
 */

const REFRESH_MS = 15_000;
/**
 * Polls are light (`?poll=1`: no cosmetics, no deposit list, no Donate state — they change by the viewer's own actions
 * or rarely); every FULL_EVERY-th poll, the tab's opening and each action read everything.
 */
const FULL_EVERY = 4;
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
  design: "Design",
  equip: "Looks",
  print: "Workshop",
};

const NO_LOOK: GuildLookDto = { tagColor: null, tagFrame: null, emblem: null, flag: null, banner: null, extractAnim: null, baseLook: null };
const usdText = (cents: number) => `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;

/** A design's look in small: the tag chip, the emblem, the strip, or a colour dot (extract animation, base look). */
function DesignSwatch({ slot, d, tag }: { slot: GuildSlot; d: GuildDesignDto; tag: string }) {
  switch (slot) {
    case "tag_color":
      return <GuildTag tag={tag} look={{ ...NO_LOOK, tagColor: d.hex }} className="text-xs" />;
    case "tag_frame":
      return d.style ? <GuildTag tag={tag} look={{ ...NO_LOOK, tagFrame: { hex: d.hex, style: d.style } }} className="text-xs" /> : null;
    case "emblem":
      return d.glyph ? <GuildEmblem emblem={{ hex: d.hex, glyph: d.glyph }} size={24} /> : null;
    case "flag":
    case "banner":
      return d.pattern ? <GuildStrip strip={{ hex: d.hex, hex2: d.hex2 ?? d.hex, pattern: d.pattern }} className="h-5 w-10" label={d.name} /> : null;
    case "base_look": {
      // The base look's picture (the shared catalog holds its file; the DTO carries the colour only).
      const g = guildDesign(d.id);
      if (g?.icon && g.art !== false) {
        // eslint-disable-next-line @next/next/no-img-element
        return <img src={g.icon} alt="" width={40} height={40} loading="lazy" decoding="async" draggable={false} className="h-10 w-10 shrink-0 object-contain" />;
      }
      return <span aria-hidden className="h-5 w-5 shrink-0 rounded-full border-2 border-black" style={{ background: d.hex }} />;
    }
    default:
      return <span aria-hidden className="h-5 w-5 shrink-0 rounded-full border-2 border-black" style={{ background: d.hex }} />;
  }
}

/** An order of the caller still waiting for payment: loads its intent and pays it. */
function ResumePay({ intentId, label, onDone, onCancel }: { intentId: string; label: string; onDone: () => void; onCancel: () => void }) {
  const { intent } = useIntent(intentId);
  if (!intent) return <p className="font-body text-sm text-white/70">Loading the payment…</p>;
  return <PayBox intent={intent} label={label} onDone={onDone} onCancel={onCancel} />;
}

function ago(at: number, now: number): string {
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

export function GuildBaseTab({ run, say }: { run: Run; say?: (r: ActResult) => void }) {
  const { visible } = useLobby();
  const [base, setBase] = useState<GuildBaseDto | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** The last full read: a light poll keeps its cosmetics and deposit list. */
  const last = useRef<GuildBaseDto | null>(null);

  const load = useCallback(async (light = false): Promise<void> => {
    const prev = last.current;
    const poll = light && prev !== null;
    try {
      const res = await fetch(poll ? "/api/guild/base?poll=1" : "/api/guild/base", { credentials: "include", cache: "no-store" });
      const body = (await res.json().catch(() => null)) as ((GuildBaseDto | GuildBasePollDto) & Partial<GuildErrorBody>) | null;
      if (!res.ok || !body || !Array.isArray(body.store)) throw new Error(body?.message ?? "Could not load the base.");
      if (body.cosmetics === null || body.storage.mine === null) {
        // A light poll: what it leaves out depends on the level, the role and the deposit right — when one of
        // them changed, read everything now instead of waiting for the next full poll.
        if (!prev || prev.level !== body.level || prev.myRole !== body.myRole || prev.storage.canDeposit !== body.storage.canDeposit) {
          return load();
        }
        const next: GuildBaseDto = { ...body, storage: { ...body.storage, mine: prev.storage.mine }, cosmetics: prev.cosmetics, donate: prev.donate };
        last.current = next;
        setBase(next);
      } else {
        last.current = body as GuildBaseDto;
        setBase(body as GuildBaseDto);
      }
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the base.");
    }
  }, []);
  useEffect(() => {
    if (!visible) return;
    void load();
    let n = 0;
    const t = window.setInterval(() => void load(++n % FULL_EVERY !== 0), REFRESH_MS);
    return () => window.clearInterval(t);
  }, [visible, load]);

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
  return <GuildBaseView base={base} reload={() => load()} run={run} say={say} />;
}

/** The Base tab's pages for one GuildBaseDto (no lobby context: GuildBaseTab loads and polls it). */
export function GuildBaseView({ base, reload, run, say }: { base: GuildBaseDto; reload: () => Promise<void>; run: Run; say?: (r: ActResult) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [ammo, setAmmo] = useState<string | null>(null);
  const [pay, setPay] = useState<{ intent: IntentDto; label: string } | { intentId: string; label: string } | null>(null);
  const [printFor, setPrintFor] = useState<string>("");
  const printForId = useId();
  const load = reload;

  const go = async (key: string, action: string, body: Record<string, unknown>) => {
    setBusy(key);
    await run(action, body);
    setBusy(null);
    await load();
  };
  /** Starts a SPOILS purchase (a design for the guild, a print for a member) and opens its payment. */
  const buy = async (key: string, url: string, body: Record<string, unknown>, label: string) => {
    setBusy(key);
    try {
      const r = await api<GuildPayOkBody>(url, { body });
      say?.({ ok: true, message: r.message });
      setPay({ intent: r.intent, label });
    } catch (e) {
      say?.({ ok: false, message: e instanceof ApiCallError || e instanceof Error ? e.message : "Something went wrong. Try again." });
    } finally {
      setBusy(null);
      await load();
    }
  };
  const paid = async () => {
    setPay(null);
    say?.({ ok: true, message: "Paid. It is yours once the payment lands." });
    await load();
  };

  const officer = base.myRole !== "member";
  const kit = ammo ?? base.ration.kits[0]?.ammo ?? null;
  const art = baseArt(base.level, base.cosmetics.look.baseLook, base.power.asleep);
  return (
    <Paged gap={8} minCol={340} maxCols={2} label="Base pages">
      <section aria-labelledby="b-level" className={CARD}>
        <h3 id="b-level" className={H3}>
          {base.levelLabel}
        </h3>
        <div className="flex items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={art.src}
            alt={art.look ? (base.cosmetics.look.baseLook?.name ?? "") : base.levelLabel}
            width={144}
            height={144}
            decoding="async"
            draggable={false}
            data-asleep={art.dim ? "" : undefined}
            className={clsx("h-36 w-36 shrink-0 object-contain short:h-28 short:w-28", art.dim && BASE_ASLEEP_FILTER)}
          />
          <div className="min-w-0 flex-1">
            <p className={clsx("font-body text-sm font-bold", base.power.asleep ? "text-rose-300" : "text-zooa-lime")}>{base.power.label}</p>
            {base.power.hint && <p className={NOTE}>{base.power.hint}</p>}
          </div>
        </div>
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
        <GuildDonate base={base} run={run} reload={load} say={say} />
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

      {pay && (
        <section aria-labelledby="b-pay" className={CARD}>
          <h3 id="b-pay" className={H3}>
            Payment
          </h3>
          {"intent" in pay ? (
            <PayBox intent={pay.intent} label={pay.label} onDone={() => void paid()} onCancel={() => setPay(null)} />
          ) : (
            <ResumePay intentId={pay.intentId} label={pay.label} onDone={() => void paid()} onCancel={() => setPay(null)} />
          )}
        </section>
      )}

      <section aria-labelledby="b-slots" className={CARD}>
        <h3 id="b-slots" className={H3}>
          Guild looks
        </h3>
        <ul className="paged-group" aria-label="Cosmetic slots">
          {base.cosmetics.slots.map((sl) => (
            <li key={sl.slot} className="font-body flex flex-col gap-1.5 rounded-xl border-2 border-black bg-black/30 p-2 text-sm">
              <span className="flex items-center justify-between gap-2">
                <b className={sl.open ? "text-white" : "text-white/50"}>{sl.label}</b>
                <span className="text-xs text-white/60">{sl.opensLabel ?? (sl.worn ? "Worn" : "Empty")}</span>
              </span>
              {sl.open && (
                <ul className="flex flex-col gap-1" aria-label={`${sl.label} designs`}>
                  {sl.designs.map((d) => (
                    <li key={d.id} className={clsx("flex items-center gap-2", !d.owned && d.off && "opacity-70")}>
                      <DesignSwatch slot={sl.slot} d={d} tag={base.tag} />
                      <span className="min-w-0 flex-1 truncate text-white/90">
                        {d.name}
                        {d.worn && <span className="text-zooa-lime"> · worn</span>}
                        {!d.owned && d.off && <span className="text-white/55"> · {d.off}</span>}
                      </span>
                      {base.cosmetics.canManage &&
                        (d.owned ? (
                          <button
                            type="button"
                            disabled={busy !== null}
                            onClick={() => void go(`e:${d.id}`, "design/equip", { slot: sl.slot, design: d.worn ? null : d.id })}
                            className={d.worn ? BTN_DARK : BTN_WHITE}
                          >
                            {d.worn ? "Take off" : "Wear"}
                          </button>
                        ) : d.off === null && d.usdCents !== null ? (
                          <button
                            type="button"
                            disabled={busy !== null || pay !== null}
                            onClick={() => void buy(`b:${d.id}`, "/api/guild/design/buy", { design: d.id }, `${d.name} for [${base.tag}]`)}
                            className={BTN_LIME}
                          >
                            {usdText(d.usdCents)}
                          </button>
                        ) : null)}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
        <p className={NOTE}>A level opens a slot; designs are bought for SPOILS (half goes to the season pool). Looks only: no seats, points or power.</p>
      </section>

      <section aria-labelledby="b-workshop" className={CARD}>
        <h3 id="b-workshop" className={H3}>
          {base.cosmetics.workshop.label}
        </h3>
        <p className={NOTE}>A printed skin is bound to the member it is printed for. The base store pays the BP, the printer pays the fee.</p>
        {base.cosmetics.workshop.feeLabel && <p className="font-body text-sm text-amber-200">{base.cosmetics.workshop.feeLabel}</p>}
        {base.cosmetics.canManage && base.cosmetics.workshop.tier > 0 && (
          <div className="font-body flex flex-wrap items-center gap-2 text-sm text-white/85">
            <label htmlFor={printForId}>Print for</label>
            <select
              id={printForId}
              value={printFor}
              onChange={(e) => setPrintFor(e.target.value)}
              className="min-h-11 min-w-0 flex-1 rounded-xl border-[3px] border-black bg-[#1d2333] px-2 text-white"
            >
              <option value="">Pick a member</option>
              {base.cosmetics.workshop.members.map((m) => (
                <option key={m.nickname} value={m.nickname}>
                  {m.nickname}
                </option>
              ))}
            </select>
          </div>
        )}
        <ul className="paged-group" aria-label="Workshop skins">
          {base.cosmetics.workshop.skins.map((k) => {
            const owner = base.cosmetics.workshop.members.find((m) => m.nickname === printFor);
            const owns = owner?.owns.includes(k.id) ?? false;
            return (
              <li key={k.id} className="font-body flex items-center gap-2 rounded-xl border-2 border-black bg-black/30 px-2 py-1.5 text-sm">
                <span aria-hidden className="h-6 w-6 shrink-0 rounded-full border-2 border-black" style={{ background: k.hex }} />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="truncate leading-5 text-white">{k.name}</span>
                  <span className="text-xs leading-4 text-white/60">{k.deny ?? (owns ? `${printFor} has it` : k.costLabel)}</span>
                </span>
                {base.cosmetics.canManage && (
                  <button
                    type="button"
                    disabled={busy !== null || pay !== null || k.deny !== null || !printFor || owns}
                    onClick={() => void buy(`p:${k.id}`, "/api/guild/workshop/print", { skin: k.id, nickname: printFor }, `${k.name} for ${printFor}`)}
                    className={BTN_LIME}
                  >
                    Print
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {base.cosmetics.orders.length > 0 && (
          <ul className="paged-group" aria-label="Waiting for your payment">
            {base.cosmetics.orders.map((o) => {
              const label = o.kind === "print" ? `${o.name} for ${o.nickname ?? "a member"}` : `${o.name} for [${base.tag}]`;
              return (
                <li key={o.id} className="font-body flex items-center gap-2 text-sm text-white/85">
                  <span className="min-w-0 flex-1 truncate">Waiting for payment: {label}</span>
                  <button type="button" disabled={pay !== null} onClick={() => setPay({ intentId: o.intentId, label })} className={BTN_WHITE}>
                    Pay
                  </button>
                </li>
              );
            })}
          </ul>
        )}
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
