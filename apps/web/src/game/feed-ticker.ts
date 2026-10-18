/**
 * The raid ticker (WP-14 client; docs/HEX_WORLD.md §11.1 «Лента в рейде», §12.3): world feed lines the host relays
 * (game-server world/feed-relay.ts: the assignment's new `sys:<world>` lines) and the room's own tile lines
 * (`Supply drop incoming`, `Oil pump starts in 1:00`, `Boss is awake`) arrive on the `ev` batches as `EventsMsg.ticker`;
 * this file shows them. WP-9 mounts `<FeedTicker/>` in components/hud.tsx — last in the centred stack of transient
 * notices under the HUD's top row (the wipe pill sits at the left of that row); this file never touches hud.tsx
 * (HEX_WORLD_PLAN.md §0.3).
 *   - CHAT.TICKER: 1 line on a phone, LINES_PC on PC, each held HOLD_MS; free places take the oldest line, at most
 *     QUEUE wait behind them (a newer line pushes the oldest waiting one out); a waiting line is dropped DROP_OLDER_MS
 *     after its event — the room sends each line with its age (`a`: since the feed line's event on W, or the room's own
 *     moment), so the 10 s of HW §11.1 hold end to end, not from the line's arrival.
 *   - Phones (Vlad 13.10: notices must not cover the raid): one short line, small, translucent, no frame, cut with an
 *     ellipsis, in the top stack away from the raider; nothing to tap (the HUD layer takes no pointer).
 *   - Same events merge: W's revision of a feed line («… ×2», same id `i`) replaces the line, never a second one.
 *   - `World feed in raid: On/Off` (feedInRaid, this device; the dock's Chat settings, its Feed tab and, mid-raid, the
 *     HUD's settings popover — components/audio-settings.tsx, its row only while a raid's ticker is up — switch it):
 *     Off hides the world feed lines; the room's own tile lines stay — they are about this tile.
 *   - One raid, one ticker (HEX_WORLD_PLAN.md §5 п. 611): a hex hop (GameRenderer.switchRoom hands the same Pixi
 *     Application to the next room's renderer) keeps the lines on screen, the queue and the W ids already shown — a
 *     revision «… ×2» of a line seen before the hop is not news on the next tile. A new raid starts empty (the system's
 *     init on any other Application), and the raid's end clears it (the raid screen's HUD, with <FeedTicker/>, goes).
 * Layers: TickerQueue (pure, tested), the module store `feedTicker` (timers, the switch), the GameSystem that feeds
 * it from `ev` (systems-registry.ts), the React view. No JSX here (a .ts file of game/): createElement.
 */
import { createElement, useEffect, useSyncExternalStore } from "react";
import clsx from "clsx";
import { CHAT, isFeedKind, parseTickerLine, type TickerKind } from "@extract/shared";
import type { GameSystem } from "./systems";

export interface FeedTickerProps {
  /** Phone layout (touch controls on screen). */
  touch?: boolean;
}

/** One ticker line as the view draws it. */
export interface TickerLine {
  id: number;
  k: TickerKind;
  text: string;
  /** W's id of a world feed line (a merged revision «… ×2» replaces the line of this id). */
  feedId?: number;
  /** A world feed line (the switch hides these), not the room's own. */
  feed: boolean;
  /** When it arrived (the store's clock: performance.now()). */
  at: number;
  /** When its event happened on the same clock: the arrival minus its age (`a`); a merged revision — the merge. */
  born: number;
  /** When it went on screen; null while it waits. */
  shownAt: number | null;
}

/**
 * The ticker's queue: up to `slots` lines on screen, each CHAT.TICKER.HOLD_MS (free slots take the oldest line first);
 * at most CHAT.TICKER.QUEUE waiting behind them, the oldest waiting one dropped for a newer one; a waiting line is
 * dropped CHAT.TICKER.DROP_OLDER_MS after its event (it arrives already `a` ms old; one that old on arrival is never
 * queued). A line whose text is already on screen or waiting is not repeated. Same events are merged (HW §11.1): W merges a repeated event into its feed line (same id, «… ×2»), and
 * that revision replaces the shown line in place (held HOLD_MS again) or the waiting one; a feed line that has left
 * the screen is not shown again (CHAT.TICKER.SEEN_MS). Every method returns whether the shown lines changed.
 */
export class TickerQueue {
  private shown: TickerLine[] = [];
  private waiting: TickerLine[] = [];
  private seq = 0;
  /** W ids of feed lines put on screen, with when (pruned after CHAT.TICKER.SEEN_MS). */
  private readonly seen = new Map<number, number>();

  constructor(private slots: number = CHAT.TICKER.LINES) {}

  /** The lines on screen (a new array after every change). */
  lines(): readonly TickerLine[] {
    return this.shown;
  }

  get waitingCount(): number {
    return this.waiting.length;
  }

  /** Phone (CHAT.TICKER.LINES) or PC (LINES_PC); fewer slots send the oldest shown lines back to nothing. */
  setSlots(n: number, now: number): boolean {
    const slots = Math.max(1, Math.floor(n));
    if (slots === this.slots) return false;
    this.slots = slots;
    let changed = false;
    if (this.shown.length > slots) {
      this.shown = this.shown.slice(this.shown.length - slots);
      changed = true;
    }
    return this.step(now) || changed;
  }

  /** Lines off the wire (ev.ticker); `feedOn` false — world feed lines are skipped. */
  push(raw: readonly unknown[], now: number, feedOn = true): boolean {
    let changed = false;
    for (const [i, at] of this.seen) if (now - at > CHAT.TICKER.SEEN_MS) this.seen.delete(i);
    for (const r of raw) {
      const m = parseTickerLine(r);
      if (!m) continue;
      const feed = isFeedKind(m.k);
      if (feed && !feedOn) continue;
      const born = now - (m.a ?? 0);
      if (m.i !== undefined) {
        // A revision of a line we have: on screen — the new text in place, held again; waiting — the new text, as fresh
        // as the merge.
        const on = this.shown.findIndex((l) => l.feedId === m.i);
        if (on >= 0) {
          if (this.shown[on]!.text !== m.t) {
            this.shown = this.shown.map((l, j) => (j === on ? { ...l, text: m.t, born: Math.max(l.born, born), shownAt: now } : l));
            changed = true;
          }
          continue;
        }
        const wait = this.waiting.find((l) => l.feedId === m.i);
        if (wait) {
          wait.text = m.t;
          wait.born = Math.max(wait.born, born);
          continue;
        }
        if (this.seen.has(m.i)) continue;
      }
      // Older than DROP_OLDER_MS on arrival (a slow host, a long trip): no news.
      if (now - born >= CHAT.TICKER.DROP_OLDER_MS) continue;
      if (this.shown.some((l) => l.text === m.t) || this.waiting.some((l) => l.text === m.t)) continue;
      this.waiting.push({ id: ++this.seq, k: m.k, text: m.t, ...(m.i !== undefined ? { feedId: m.i } : {}), feed, at: now, born, shownAt: null });
    }
    // Free slots take the oldest first (the ticker keeps time order); then at most QUEUE wait, the newest.
    changed = this.step(now) || changed;
    if (this.waiting.length > CHAT.TICKER.QUEUE) this.waiting.splice(0, this.waiting.length - CHAT.TICKER.QUEUE);
    return changed;
  }

  /** The clock moved: held lines go, stale waiting ones are dropped, free slots take the oldest waiting ones. */
  step(now: number): boolean {
    let changed = false;
    const keep = this.shown.filter((l) => now - (l.shownAt ?? now) < CHAT.TICKER.HOLD_MS);
    if (keep.length !== this.shown.length) changed = true;
    this.waiting = this.waiting.filter((l) => now - l.born < CHAT.TICKER.DROP_OLDER_MS);
    while (keep.length < this.slots && this.waiting.length > 0) {
      const next = { ...this.waiting.shift()!, shownAt: now };
      if (next.feedId !== undefined) this.seen.set(next.feedId, now);
      keep.push(next);
      changed = true;
    }
    if (changed) this.shown = keep;
    return changed;
  }

  /** The switch went Off: the world feed lines leave the screen and the queue. */
  dropFeed(now: number): boolean {
    this.waiting = this.waiting.filter((l) => !l.feed);
    const keep = this.shown.filter((l) => !l.feed);
    const changed = keep.length !== this.shown.length;
    if (changed) this.shown = keep;
    return this.step(now) || changed;
  }

  clear(): boolean {
    const changed = this.shown.length > 0;
    this.shown = [];
    this.waiting = [];
    this.seen.clear();
    return changed;
  }

  /** When the next change is due (a held line ends or a waiting one goes stale), or null when nothing is up. */
  nextAt(): number | null {
    let at = Number.POSITIVE_INFINITY;
    for (const l of this.shown) at = Math.min(at, (l.shownAt ?? l.at) + CHAT.TICKER.HOLD_MS);
    for (const l of this.waiting) at = Math.min(at, l.born + CHAT.TICKER.DROP_OLDER_MS);
    return Number.isFinite(at) ? at : null;
  }
}

// ---------------------------------------------------------------- the switch (this device)

const FEED_KEY = "spoils.raid-feed";
let feedOn: boolean | null = null;
const feedSubs = new Set<() => void>();

/** `World feed in raid` on this device (default On; a private window without storage keeps it for the page). */
export function feedInRaid(): boolean {
  if (feedOn === null) {
    try {
      feedOn = typeof window === "undefined" || window.localStorage.getItem(FEED_KEY) !== "off";
    } catch {
      feedOn = true;
    }
  }
  return feedOn;
}

export function setFeedInRaid(on: boolean): void {
  feedOn = on;
  try {
    if (on) window.localStorage.removeItem(FEED_KEY);
    else window.localStorage.setItem(FEED_KEY, "off");
  } catch {
    // Private mode: the choice lasts until the page reloads.
  }
  if (!on) feedTicker.dropFeed();
  for (const f of feedSubs) f();
}

function subscribeFeedInRaid(f: () => void): () => void {
  feedSubs.add(f);
  return () => feedSubs.delete(f);
}

/** The switch for a settings control (the dock's Chat settings, its Feed tab). */
export function useFeedInRaid(): boolean {
  return useSyncExternalStore(subscribeFeedInRaid, feedInRaid, () => true);
}

// ---------------------------------------------------------------- the store

const NONE: readonly TickerLine[] = [];
const clockNow = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** The raid's ticker: the queue on the page clock, a timer for its next change, subscribers (the view). */
class TickerStore {
  private readonly q = new TickerQueue();
  private snap: readonly TickerLine[] = NONE;
  private readonly subs = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  subscribe = (f: () => void): (() => void) => {
    this.subs.add(f);
    return () => this.subs.delete(f);
  };

  get = (): readonly TickerLine[] => this.snap;

  push(raw: readonly unknown[]): void {
    const now = clockNow();
    this.after(this.q.push(raw, now, feedInRaid()), now);
  }

  setSlots(n: number): void {
    const now = clockNow();
    this.after(this.q.setSlots(n, now), now);
  }

  dropFeed(): void {
    const now = clockNow();
    this.after(this.q.dropFeed(now), now);
  }

  /** A raid starts or ends: nothing carries over. */
  clear(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.after(this.q.clear(), clockNow());
  }

  private after(changed: boolean, now: number): void {
    if (changed) {
      this.snap = this.q.lines().length ? this.q.lines() : NONE;
      for (const f of this.subs) f();
    }
    this.schedule(now);
  }

  private schedule(now: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    const at = this.q.nextAt();
    if (at === null || typeof setTimeout === "undefined") return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const t = clockNow();
      this.after(this.q.step(t), t);
    }, Math.max(16, Math.ceil(at - now)));
  }
}

export const feedTicker = new TickerStore();

// Dev builds only: scripts/e2e-chat-client.mjs puts lines on the ticker of /dev/hex-raid to check and shoot it.
if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") {
  (window as unknown as { __spoilsTicker?: TickerStore }).__spoilsTicker = feedTicker;
}

/**
 * The Pixi Application of the raid the ticker belongs to (a WeakSet of one: a finished raid's Application is not kept
 * alive here). switchRoom hands it to the next room's renderer, so the same one at init is a hop.
 */
let raidApp = new WeakSet<object>();

/**
 * Feeds the ticker from the `ev` batches (systems-registry.ts). Draws nothing itself. A hex hop keeps the ticker: the
 * old room's dispose leaves it, the next room's init finds the same Application (§5 п. 611). Init on any other
 * Application — a new raid, or the fallback of a hop that could not hand it over (a fresh renderer) — starts empty.
 */
export function createFeedTickerSystem(): GameSystem {
  return {
    id: "feed-ticker",
    init(ctx) {
      const app = (ctx as { app?: unknown }).app;
      const live = typeof app === "object" && app !== null ? app : null;
      if (live && raidApp.has(live)) return;
      feedTicker.clear();
      raidApp = new WeakSet(live ? [live] : []);
    },
    onEvents(ev) {
      if (Array.isArray(ev.ticker) && ev.ticker.length > 0) feedTicker.push(ev.ticker);
    },
    dispose() {
      // Nothing to clear: a hop's next room takes the ticker over (init above), and the raid's end clears it with the
      // raid screen's HUD (mountFeedTicker). The lines on screen keep their own timers meanwhile.
    },
  };
}

// ---------------------------------------------------------------- the raid's lifetime (the view's mount)

let views = 0;
const viewSubs = new Set<() => void>();

/**
 * <FeedTicker/>'s mount (a useEffect body; returns the unmount). hud.tsx mounts it unconditionally, so it lives as long
 * as the raid screen's HUD: through every hop (battle-screen.tsx keeps its HUD while it switches rooms) and gone with
 * the raid's end — the screen closes — or the screen's error card; the last unmount clears the ticker. While one is up,
 * raidTickerUp() is true: the HUD's settings popover shows `World feed in raid` then and only then (the lobby's top bars
 * mount the same popover; there the dock's Chat settings hold the switch).
 */
export function mountFeedTicker(): () => void {
  views++;
  for (const f of viewSubs) f();
  let gone = false;
  return () => {
    if (gone) return;
    gone = true;
    views = Math.max(0, views - 1);
    if (views === 0) feedTicker.clear();
    for (const f of viewSubs) f();
  };
}

/** A raid's ticker is on the page (its HUD is up). */
export function raidTickerUp(): boolean {
  return views > 0;
}

function subscribeViews(f: () => void): () => void {
  viewSubs.add(f);
  return () => viewSubs.delete(f);
}

/** raidTickerUp() for a component (components/audio-settings.tsx: the `World feed in raid` row). */
export function useRaidTickerUp(): boolean {
  return useSyncExternalStore(subscribeViews, raidTickerUp, () => false);
}

// ---------------------------------------------------------------- the view

const LINE = "pointer-events-none truncate font-body font-bold animate-panel-in motion-reduce:animate-none [text-shadow:0_1px_2px_rgba(0,0,0,0.9)]";
// Phone: one small translucent line, no frame; portrait gives it more width. hud.tsx scales the whole notice stack by 0.8
// on touch, so these CSS sizes render ×0.8: 15 px (a phone held sideways, ≤ 480 px tall) → 12 px text, 16 px → 12.8 px.
// The pill is the line (leading 1) plus `.truncate`'s 0.25em bottom padding (globals.css, room for the descenders),
// 1.25em: 15 px tall on such a phone (HW §11.7: text 12–13 px, height ~15 px). The E2E checks the rendered sizes.
const LINE_TOUCH =
  "max-w-[80vw] land:max-w-[56vw] rounded-full bg-black/30 px-2 text-[1rem] leading-none [@media(max-height:480px)]:text-[0.9375rem]";
const LINE_PC = "max-w-[min(32rem,60vw)] rounded-lg bg-black/35 px-3 py-0.5 text-sm leading-tight";

/** The ticker (hud.tsx mounts it last in the centred stack of transient notices under the top row). */
export function FeedTicker({ touch = false }: FeedTickerProps) {
  const lines = useSyncExternalStore(feedTicker.subscribe, feedTicker.get, () => NONE);
  useEffect(mountFeedTicker, []);
  useEffect(() => feedTicker.setSlots(touch ? CHAT.TICKER.LINES : CHAT.TICKER.LINES_PC), [touch]);
  return feedTickerView(lines, touch);
}

/** What <FeedTicker/> draws for these lines (nothing for none); pure, so a test can render it without a page. */
export function feedTickerView(lines: readonly TickerLine[], touch: boolean) {
  if (lines.length === 0) return null;
  return createElement(
    "div",
    { role: "status", "aria-live": "polite", "aria-label": "World feed", className: clsx("flex max-w-full flex-col items-center", touch ? "gap-0.5" : "gap-1") },
    lines.map((l) =>
      createElement("p", { key: l.id, className: clsx(LINE, touch ? LINE_TOUCH : LINE_PC, l.feed ? "text-white/90" : "text-amber-200") }, l.text),
    ),
  );
}
