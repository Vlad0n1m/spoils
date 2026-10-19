/**
 * Resource event pills of the raid HUD (WP-10; docs/HEX_WORLD.md §9.5–§9.8). WP-9 mounts `<EventPills/>` in
 * components/hud.tsx; this file never touches hud.tsx (HEX_WORLD_PLAN.md §0.3). The world-events system
 * (game/world-events.ts) writes the module store `eventPills` from BattleState.wev "e" and SelfState.load every frame
 * (only a change notifies); the pills read it:
 *   - announced: `OIL PUMP · 2:10` (eventPillLabel, to the start);
 *   - running: the kind's status — the pump `Oil pump: running · next barrel 0:12` / `Contested — pump stopped` /
 *     `Guarded — clear the guards` / `Pump dry` / `Pump 142/300` (pumpLabel), the valves `Valves 2/3 · [ABC]`, the convoy
 *     `Convoy · truck 64%`, the objects `<Event> 142/300` — and `Held by [TAG]` while a side holds it (the tag is
 *     public to the whole tile, Vlad);
 *   - the vault `Drill 42% · HP 80% · 2/5 open` / `Vault 2/5 open · plant the drill` (vaultLabel); the crash scanner
 *     `Signal 3/5` (signalLabel, a personal notice) within RES_MECH.CRASH.SCANNER_PX of an unhacked terminal;
 *   - the sides whose quota is reached: `Pump quota reached for [ABC]` (quotaReachedLabel);
 *   - the load while carrying resources: `Load 36/60 · −18% speed` (loadLabel).
 * Every text comes from the rules book's label functions (ui-numbers.test.ts). No JSX here (a .ts file): createElement.
 */
import { createElement, useSyncExternalStore } from "react";
import clsx from "clsx";
import {
  KOTH_CTL,
  OIL,
  WEV_STATE,
  convoyLabel,
  decodeEventAux,
  eventCountLabel,
  eventPillLabel,
  heldByLabel,
  loadLabel,
  pumpLabel,
  quotaReachedLabel,
  resEventOfWevKind,
  signalLabel,
  valvesLabel,
  vaultLabel,
  type KothCtl,
  type ResEventKind,
} from "@extract/shared";

export interface EventPillsProps {
  /** Phone layout (touch controls on screen). */
  touch?: boolean;
}

/** What the pills show (the world-events system writes it). */
export interface EventPillsView {
  kind: ResEventKind | null;
  /** WEV_STATE of the room's resource event (−1 = none). */
  state: number;
  /** ms to the start (announced). */
  startsInMs: number;
  ctl: KothCtl;
  /** The running round's progress 0..255. */
  prog: number;
  minted: number;
  cap: number;
  holder: string;
  aux: string;
  load: number;
  /** The crash scanner's Signal (EventsMsg.res `res_sig`), −1 out of range. */
  signal: number;
}

const NONE: EventPillsView = { kind: null, state: -1, startsInMs: 0, ctl: KOTH_CTL.IDLE, prog: 0, minted: 0, cap: 0, holder: "", aux: "", load: 0, signal: -1 };

/** The pill texts of a view, in order (pure: tests and the view). */
export function eventPillTexts(v: EventPillsView): Array<{ text: string; tone: "event" | "warn" | "load" | "held" }> {
  const out: Array<{ text: string; tone: "event" | "warn" | "load" | "held" }> = [];
  if (v.kind && v.state === WEV_STATE.ANNOUNCED) out.push({ text: eventPillLabel(v.kind, v.startsInMs), tone: "event" });
  if (v.kind && v.state === WEV_STATE.ACTIVE) {
    const aux = decodeEventAux(v.aux);
    const next = Math.max(0, (1 - v.prog / 255) * OIL.ROUND_MS);
    const status =
      v.kind === "oil"
        ? pumpLabel({ ctl: v.ctl, minted: v.minted, cap: v.cap, nextRoundMs: v.ctl === KOTH_CTL.RUNNING ? next : undefined })
        : v.kind === "water"
          ? valvesLabel(aux.v ?? [], v.holder || null)
          : v.kind === "convoy"
            ? convoyLabel(aux.t ?? 0, !!aux.s)
            : v.kind === "vault"
              ? vaultLabel({ openings: aux.o?.[0] ?? 0, drilling: aux.d !== undefined, progressPct: aux.dp ?? 0, hpPct: aux.d ?? 0 })
              : eventCountLabel(v.kind, v.minted, v.cap);
    const warn = v.ctl === KOTH_CTL.CONTESTED || v.ctl === KOTH_CTL.GUARDED;
    out.push({ text: status, tone: warn ? "warn" : "event" });
    if (v.holder && v.kind === "oil" && v.ctl === KOTH_CTL.RUNNING) out.push({ text: heldByLabel(v.holder), tone: "held" });
    if (v.kind === "crash" && v.signal >= 0) out.push({ text: signalLabel(v.signal), tone: "held" });
    for (const tag of aux.q ?? []) out.push({ text: quotaReachedLabel(v.kind, tag), tone: "warn" });
  }
  if (v.load > 0) out.push({ text: loadLabel(v.load), tone: "load" });
  return out;
}

const sameView = (a: EventPillsView, b: EventPillsView): boolean =>
  a.kind === b.kind && a.state === b.state && a.startsInMs === b.startsInMs && a.ctl === b.ctl && a.prog === b.prog &&
  a.minted === b.minted && a.cap === b.cap && a.holder === b.holder && a.aux === b.aux && a.load === b.load && a.signal === b.signal;

/** The module store (one raid at a time). */
export const eventPills = (() => {
  let view: EventPillsView = NONE;
  /** What `view` prints (kept: set() runs every frame, a phone should not format the old view again each time). */
  let printed = "";
  const subs = new Set<() => void>();
  return {
    get: (): EventPillsView => view,
    subscribe(f: () => void): () => void {
      subs.add(f);
      return () => subs.delete(f);
    },
    /** A new view; listeners hear only a change of what the pills print. The same view again costs nothing. */
    set(next: EventPillsView): void {
      if (sameView(view, next)) return;
      const b = eventPillTexts(next).map((p) => p.text).join("|");
      view = next;
      if (b !== printed) {
        printed = b;
        for (const f of subs) f();
      }
    },
    reset(): void {
      this.set(NONE);
    },
  };
})();

/** The view of the room state (the world-events system calls it every frame). */
export function eventPillsOf(
  e: { kind: number; state: number; at: number; ctl: number; prog: number; minted: number; cap: number; holder: string; aux: string } | undefined,
  clock: number,
  load: number,
  signal = -1,
): EventPillsView {
  const kind = e ? resEventOfWevKind(e.kind) : null;
  if (!e || !kind) return { ...NONE, load };
  return { kind, state: e.state, startsInMs: Math.max(0, e.at - clock), ctl: e.ctl as KothCtl, prog: e.prog, minted: e.minted, cap: e.cap, holder: e.holder, aux: e.aux, load, signal };
}

const PILL = "toon-chip whitespace-nowrap font-body font-extrabold tabular-nums tracking-wide";
const TONE: Record<"event" | "warn" | "load" | "held", string> = {
  event: "bg-amber-300/95 text-black",
  warn: "bg-red-500/90 text-white",
  load: "bg-black/55 text-amber-100",
  held: "bg-black/60 text-white",
};

/** The pills (hud.tsx mounts them in the centred stack of transient notices). */
export function EventPills({ touch = false }: EventPillsProps) {
  const v = useSyncExternalStore(eventPills.subscribe, eventPills.get, () => NONE);
  return eventPillsView(eventPillTexts(v), touch);
}

/** What <EventPills/> draws (nothing for no pill); pure for the tests. */
export function eventPillsView(pills: ReturnType<typeof eventPillTexts>, touch: boolean) {
  if (pills.length === 0) return null;
  return createElement(
    "div",
    { role: "status", "aria-label": "Resource event", className: clsx("pointer-events-none flex flex-col items-center", touch ? "gap-0.5" : "gap-1") },
    pills.map((p, i) => createElement("div", { key: `${i}:${p.tone}`, className: clsx(PILL, TONE[p.tone], touch ? "px-3 py-0.5 text-xs" : "px-4 py-1 text-sm") }, p.text)),
  );
}
