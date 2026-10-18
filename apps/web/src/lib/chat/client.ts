/**
 * The chat client of the lobby dock (docs/HEX_WORLD.md §11.2, §11.6): one long-poll loop over the account's
 * channels with a cursor (revision) per channel. A new poll starts at least CHAT.POLL.CLIENT_MIN_GAP_MS after
 * the previous one started — CHAT.POLL.CLIENT_FOLDED_GAP_MS while the PC dock is folded (setFolded; unfolding
 * ends that wait, the 1 s gap still holds); errors back off CHAT.POLL.CLIENT_BACKOFF_MS (2 s doubling to 30 s); `retryInMs`
 * (the process is full) waits that long; a hidden tab, a raid or a closed drawer stops it (the dock calls
 * stop()); `superseded` (the account polls elsewhere) pauses it until the dock is looked at again.
 * States: `reconnecting` — the server answers with errors or the network failed once or twice; `offline` — the
 * device says it is offline, or CHAT.POLL.CLIENT_OFFLINE_AFTER network failures in a row (it keeps retrying, and
 * kick() — the browser's `online` event — retries at once); `signed_out` — a 401, the session ended (the loop stops).
 * Lines are kept per channel by id, a changed line replaces its old copy, at most CHAT.UI.DOM_MAX_LINES per
 * channel. Plain module: no React, the dock subscribes to it; fetch, the clock, sleeping and the network state
 * are injectable (tests).
 */
import { CHAT } from "@extract/shared";
import type { ChatLineDto } from "./lines";
import type { ChannelInfo, ChannelPage, PollResult } from "./poll";

export type ChatStatus = "idle" | "loading" | "live" | "reconnecting" | "offline" | "signed_out" | "paused";

export interface ChatSnapshot {
  status: ChatStatus;
  channels: ChannelInfo[];
  lines: Readonly<Record<string, readonly ChatLineDto[]>>;
  /** Lines were skipped in this channel (more than a page missed). */
  gaps: Readonly<Record<string, boolean>>;
  /** New lines of others per channel since the channel was last open. */
  unread: Readonly<Record<string, number>>;
  /** Channels opened in this session (the server's unread count no longer applies to them). */
  viewed: Readonly<Record<string, boolean>>;
  feedHideName: boolean;
  guest: boolean;
}

export interface SendOutcome {
  ok: boolean;
  error?: string;
  message?: string;
  retryAfterSec?: number;
  until?: number | null;
  sanctionId?: number;
}

/** What the lobby shows of the chat now (components/menu/chat-dock.tsx). */
export interface DockView {
  session: "anon" | "guest" | "user";
  /** A raid runs (the lobby is hidden). */
  hidden: boolean;
  /** The browser tab is visible. */
  visible: boolean;
  /** The PC layout: the dock is always on screen (folded or open). */
  desktop: boolean;
  /** The dock (PC) or the drawer (phone) is open. */
  open: boolean;
  /** GuildChat panes mounted: the Guild panel's Chat tab shows the Guild channel in place. */
  embeds: number;
  /** The channel key of the dock's tab and of the Guild channel (null while unknown). */
  tabKey: string | null;
  guildKey: string | null;
}

/**
 * The dock's loop rule (HW §11.2, §11.6, §11.7): the client runs in the lobby on a visible tab when the PC dock shows
 * (folded or open), the drawer is open or a GuildChat pane is mounted (a phone too); it polls folded only for the
 * folded PC dock with no pane. `reading` — every channel on screen now: on PC the Guild panel opens on the right and
 * the open dock stays in view at the bottom left, so both the dock's tab and the pane's Guild channel are read; on a
 * phone the open drawer covers the panel, so only its tab is.
 */
export function dockLoop(v: DockView): { active: boolean; folded: boolean; reading: string[] } {
  const embedded = v.embeds > 0;
  const reading: string[] = [];
  if (v.open && v.tabKey) reading.push(v.tabKey);
  if (embedded && (v.desktop || !v.open) && v.guildKey && !reading.includes(v.guildKey)) reading.push(v.guildKey);
  return {
    active: v.session !== "anon" && !v.hidden && v.visible && (v.desktop || v.open || embedded),
    folded: v.desktop && !v.open && !embedded,
    reading,
  };
}

/**
 * Where the Guild panel's chat (chat-dock.tsx GuildChat) sits on a phone while the on-screen keyboard is up (HW §11.6:
 * the input stays at the bottom and follows visualViewport): a fixed sheet over the visible viewport (`vv`), or null —
 * in place (PC; no keyboard; a webview that shrinks the layout itself, where the panel already fits). `layoutHeight` —
 * the layout viewport (document.documentElement.clientHeight), which the keyboard does not shrink on iOS or Chrome.
 */
export function keyboardSheet(vv: { height: number; top: number } | null, layoutHeight: number, desktop: boolean): { top: number; height: number } | null {
  if (desktop || !vv || !(layoutHeight > 0) || !(vv.height > 0)) return null;
  return layoutHeight - vv.height >= CHAT.UI.KEYBOARD_MIN_PX ? { top: Math.max(0, vv.top), height: vv.height } : null;
}

const EMPTY: ChatSnapshot = { status: "idle", channels: [], lines: {}, gaps: {}, unread: {}, viewed: {}, feedHideName: false, guest: false };

const realSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });

/** What the client runs on (the browser's by default; tests pass fakes). */
export interface ChatClientDeps {
  fetch?: typeof fetch;
  now?: () => number;
  /** Resolves after `ms` or as soon as `signal` aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The device's network state (navigator.onLine); false — offline. */
  online?: () => boolean;
}

/** Upserts `incoming` into `have` by id (the higher revision wins), sorted by id, the newest `cap` kept. */
export function mergeLines(have: readonly ChatLineDto[], incoming: readonly ChatLineDto[], cap: number = CHAT.UI.DOM_MAX_LINES): ChatLineDto[] {
  if (incoming.length === 0) return have as ChatLineDto[];
  const byId = new Map<number, ChatLineDto>();
  for (const l of have) byId.set(l.id, l);
  for (const l of incoming) {
    const old = byId.get(l.id);
    if (old && old.rev >= l.rev) continue;
    // A line deleted outside a guild (no officer) is gone for everyone: drop it.
    if (l.state === "deleted" && !l.by) byId.delete(l.id);
    else byId.set(l.id, l);
  }
  const out = [...byId.values()].sort((a, b) => a.id - b.id);
  return out.length > cap ? out.slice(out.length - cap) : out;
}

export class ChatClient {
  private snap: ChatSnapshot = EMPTY;
  private readonly cursors = new Map<string, number>();
  private readonly subs = new Set<() => void>();
  private running = false;
  /** Each start() runs its own loop; a loop from before a stop() ends even if start() came again meanwhile. */
  private gen = 0;
  private ctrl: AbortController | null = null;
  private lastStart = Number.NEGATIVE_INFINITY;
  private backoff = 0;
  private netFails = 0;
  /**
   * refresh() / repoll() aborted the poll in flight: its end is not a failure, poll again. Set only while a poll is in
   * flight (`ctrl`) and cleared at the next poll's start: a call between polls (the gap, a backoff) must not turn the
   * next poll's real network failure into a silent retry.
   */
  private refreshing = false;
  /**
   * The current wait: stop() ends any, kick() a backoff or retryInMs one (never the 1 s gap between polls),
   * setFolded(false) the gap between polls (which is then waited again with the unfolded gap).
   */
  private nap: { ctrl: AbortController; kickable: boolean; gap: boolean } | null = null;
  /** The PC dock is folded: polls start CHAT.POLL.CLIENT_FOLDED_GAP_MS apart. */
  private folded = false;
  private active = new Set<string>();
  private readonly seenSent = new Map<string, number>();
  private loopDone: Promise<void> | null = null;

  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly online: () => boolean;

  constructor(deps: ChatClientDeps = {}) {
    this.fetchImpl = deps.fetch ?? ((...a) => fetch(...a));
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? realSleep;
    this.online = deps.online ?? (() => typeof navigator === "undefined" || navigator.onLine !== false);
  }

  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  };

  getSnapshot = (): ChatSnapshot => this.snap;

  private set(patch: Partial<ChatSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const f of this.subs) f();
  }

  /**
   * The channels the player looks at now (the dock's tab, the Guild panel's chat — dockLoop `reading`): their unread
   * counts clear, their newest lines are reported as read.
   */
  setActive(channels: string | readonly string[] | null): void {
    const list = channels === null ? [] : typeof channels === "string" ? [channels] : channels;
    this.active = new Set(list);
    const unread = { ...this.snap.unread };
    const viewed = { ...this.snap.viewed };
    let changed = false;
    for (const ch of list) {
      if ((unread[ch] ?? 0) > 0) {
        unread[ch] = 0;
        changed = true;
      }
      if (!viewed[ch]) {
        viewed[ch] = true;
        changed = true;
      }
    }
    if (changed) this.set({ unread, viewed });
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // Reopened with lines already shown: they stay "live" until the first answer refreshes them.
    const s = this.snap.status;
    if (s === "idle" || s === "paused" || s === "signed_out") this.set({ status: this.snap.channels.length ? "live" : "loading" });
    this.loopDone = this.loop(++this.gen);
  }

  /** Stops polling (hidden tab, raid, closed drawer): the waiting request is aborted. */
  stop(): void {
    this.running = false;
    this.ctrl?.abort();
    this.nap?.ctrl.abort();
    const s = this.snap.status;
    if (s !== "paused" && s !== "signed_out" && s !== "offline") this.set({ status: "idle" });
  }

  /**
   * The PC dock folded (it shows the newest Global line and the badges) or unfolded: folded, polls start at most
   * every CHAT.POLL.CLIENT_FOLDED_GAP_MS; unfolded, a folded wait ends and the next poll keeps only the 1 s gap.
   */
  setFolded(folded: boolean): void {
    if (this.folded === folded) return;
    this.folded = folded;
    if (!folded && this.nap?.gap) this.nap.ctrl.abort();
  }

  /** The network is back (the browser's `online` event): end the current wait and poll now. */
  kick(): void {
    this.backoff = 0;
    if (this.nap?.kickable) this.nap.ctrl.abort();
  }

  /** The network went away (the browser's `offline` event): the waiting request ends as a network failure. */
  netDown(): void {
    this.ctrl?.abort();
  }

  /**
   * Every tab reads its newest page again at the next poll (after an unblock: the server cut that player's
   * lines and the cursors are past them). Lines already shown stay; the page merges into them by id.
   */
  refresh(): void {
    this.cursors.clear();
    if (this.ctrl && !this.ctrl.signal.aborted) {
      this.refreshing = true;
      this.ctrl.abort();
    }
  }

  /**
   * The waiting poll ends now and the next one starts after the usual gap, cursors kept (the Guild panel's chat when the
   * account's guild channel is not in the list yet: the server answers the new list to a new poll — WP-14 client).
   */
  repoll(): void {
    if (this.ctrl && !this.ctrl.signal.aborted) {
      this.refreshing = true;
      this.ctrl.abort();
    }
  }

  /** A block: the player's lines leave every tab at once (the server cuts the next ones). */
  dropAuthor(nick: string): void {
    const n = nick.toLowerCase();
    const lines: Record<string, readonly ChatLineDto[]> = {};
    let changed = false;
    for (const [ch, ls] of Object.entries(this.snap.lines)) {
      const keep = ls.filter((l) => l.kind !== "msg" || l.nick.toLowerCase() !== n);
      if (keep.length !== ls.length) changed = true;
      lines[ch] = keep;
    }
    if (changed) this.set({ lines });
  }

  /** A new account (sign-in, sign-out): everything starts over. */
  reset(): void {
    this.stop();
    this.cursors.clear();
    this.seenSent.clear();
    this.snap = EMPTY;
    for (const f of this.subs) f();
  }

  private seenParam(): string {
    const seen: string[] = [];
    for (const ch of this.active) {
      const lines = this.snap.lines[ch];
      const newest = lines?.length ? lines[lines.length - 1]!.id : 0;
      if (newest > (this.seenSent.get(ch) ?? 0)) {
        this.seenSent.set(ch, newest);
        seen.push(`${ch}@${newest}`);
      }
    }
    return seen.length ? `&seen=${encodeURIComponent(seen.join(","))}` : "";
  }

  private apply(r: PollResult): void {
    const lines: Record<string, readonly ChatLineDto[]> = { ...this.snap.lines };
    const gaps: Record<string, boolean> = { ...this.snap.gaps };
    const unread: Record<string, number> = { ...this.snap.unread };
    for (const [ch, page] of Object.entries(r.channels) as Array<[string, ChannelPage]>) {
      const first = !this.cursors.has(ch);
      this.cursors.set(ch, Math.max(this.cursors.get(ch) ?? -1, page.cursor));
      if (page.gap) gaps[ch] = true;
      const before = lines[ch] ?? [];
      lines[ch] = mergeLines(before, page.lines);
      if (!first && !this.active.has(ch)) {
        const fresh = page.lines.filter((l) => !l.mine && l.kind !== "system" && !before.some((b) => b.id === l.id)).length;
        if (fresh > 0) unread[ch] = (unread[ch] ?? 0) + fresh;
      }
    }
    const patch: Partial<ChatSnapshot> = { lines, gaps, unread, status: "live" };
    if (r.info) {
      patch.channels = r.info.channels;
      patch.feedHideName = r.info.feedHideName;
      patch.guest = r.info.guest;
      // A channel left (guild, party): forget it — its cursor, and its unread count, which would still add to the tab's
      // badge (chat-dock.tsx useBadges counts by kind) once the next party or guild is joined.
      const keep = new Set(r.info.channels.map((c) => c.key));
      for (const k of [...this.cursors.keys()]) if (!keep.has(k)) this.cursors.delete(k);
      for (const k of Object.keys(unread)) if (!keep.has(k)) delete unread[k];
    }
    this.set(patch);
  }

  /** Sleeps `ms` unless stop() (or, `kickable`, kick(); or, `gap`, setFolded(false)) comes first. */
  private async wait(ms: number, kickable: boolean, gap = false): Promise<void> {
    const nap = { ctrl: new AbortController(), kickable, gap };
    this.nap = nap;
    await this.sleep(ms, nap.ctrl.signal);
    if (this.nap === nap) this.nap = null;
  }

  /** The gap between poll starts: folded — CLIENT_FOLDED_GAP_MS, else CLIENT_MIN_GAP_MS; re-measured when unfolded. */
  private async gapWait(alive: () => boolean): Promise<void> {
    for (;;) {
      const left = this.lastStart + (this.folded ? CHAT.POLL.CLIENT_FOLDED_GAP_MS : CHAT.POLL.CLIENT_MIN_GAP_MS) - this.now();
      if (left <= 0 || !alive()) return;
      const folded = this.folded;
      await this.wait(left, false, true);
      // Only an unfold ends a folded gap early: wait what is left of the 1 s gap.
      if (!folded || this.folded) return;
    }
  }

  private async loop(gen: number): Promise<void> {
    const alive = () => this.running && this.gen === gen;
    while (alive()) {
      await this.gapWait(alive);
      if (!alive()) break;
      this.lastStart = this.now();
      const ctrl = new AbortController();
      this.ctrl = ctrl;
      this.refreshing = false;
      const after = [...this.cursors].map(([k, v]) => `${k}@${v}`).join(",");
      // After a failure the first poll answers at once (wait=0): the dock shows `live` as soon as the server is back,
      // not after a long-poll of silence.
      const st = this.snap.status;
      const wait = st === "reconnecting" || st === "offline" ? 0 : CHAT.POLL.WAIT_MAX_MS;
      const url = `/api/chat/poll?wait=${wait}${after ? `&after=${encodeURIComponent(after)}` : ""}${this.seenParam()}`;
      let res: Response;
      try {
        res = await this.fetchImpl(url, { credentials: "include", cache: "no-store", signal: ctrl.signal });
      } catch {
        // No answer at all: the network (or netDown()), or refresh().
        if (this.ctrl === ctrl) this.ctrl = null;
        if (!alive()) break;
        if (this.refreshing) {
          this.refreshing = false;
          continue;
        }
        this.netFails++;
        this.fail(!this.online() || this.netFails >= CHAT.POLL.CLIENT_OFFLINE_AFTER ? "offline" : "reconnecting");
        await this.wait(this.backoff, true);
        continue;
      }
      if (!alive()) break;
      this.netFails = 0;
      if (res.status === 401) {
        this.running = false;
        this.set({ status: "signed_out" });
        break;
      }
      let body: PollResult | null = null;
      if (res.ok) body = (await res.json().catch(() => null)) as PollResult | null;
      // The poll is over: refresh() / repoll() from here on aim at the next one (they abort only a poll in flight).
      if (this.ctrl === ctrl) this.ctrl = null;
      if (!alive()) break;
      // refresh() / repoll() aimed at this request: its end is no failure; the flag never outlives the request.
      if (this.refreshing) {
        this.refreshing = false;
        if (!body) continue;
      }
      if (!body) {
        this.fail("reconnecting");
        await this.wait(this.backoff, true);
        continue;
      }
      this.backoff = 0;
      if (body.superseded) {
        this.running = false;
        this.set({ status: "paused" });
        break;
      }
      if (body.retryInMs) {
        await this.wait(body.retryInMs, true);
        continue;
      }
      this.apply(body);
    }
  }

  /** A failed poll: the next wait doubles (CHAT.POLL.CLIENT_BACKOFF_MS) and the dock shows `status`. */
  private fail(status: "reconnecting" | "offline"): void {
    const [lo, hi] = CHAT.POLL.CLIENT_BACKOFF_MS;
    this.backoff = this.backoff ? Math.min(hi, this.backoff * 2) : lo;
    if (this.snap.status !== status) this.set({ status });
  }

  /** Waits for the loop to end after stop() (tests). */
  async settled(): Promise<void> {
    await this.loopDone;
  }

  /** POST /api/chat/send; the stored line shows at once (the poll brings it again, merged by id). */
  async send(channel: string, text: string): Promise<SendOutcome> {
    try {
      const res = await this.fetchImpl("/api/chat/send", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel, text }),
      });
      const body = (await res.json().catch(() => null)) as (SendOutcome & { line?: ChatLineDto; message?: string }) | null;
      if (!res.ok || !body?.line) {
        return { ok: false, error: body?.error ?? "request_failed", message: body?.message, retryAfterSec: body?.retryAfterSec, until: body?.until, sanctionId: body?.sanctionId };
      }
      this.set({ lines: { ...this.snap.lines, [channel]: mergeLines(this.snap.lines[channel] ?? [], [body.line]) } });
      return { ok: true };
    } catch {
      return { ok: false, error: "request_failed" };
    }
  }

  /** A POST of the dock (report, block, delete, appeal, settings): `{ ok, message }`. */
  async post(path: string, body: Record<string, unknown>): Promise<{ ok: boolean; message: string; data?: Record<string, unknown> }> {
    try {
      const res = await this.fetchImpl(path, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      return { ok: res.ok, message: typeof j?.message === "string" ? j.message : res.ok ? "Done." : "Something went wrong.", data: j ?? undefined };
    } catch {
      return { ok: false, message: "No connection. Try again." };
    }
  }

  /** A GET of the dock (the blocked list): `{ ok, message, data }`. */
  async get(path: string): Promise<{ ok: boolean; message: string; data?: Record<string, unknown> }> {
    try {
      const res = await this.fetchImpl(path, { credentials: "include", cache: "no-store" });
      const j = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      return { ok: res.ok, message: typeof j?.message === "string" ? j.message : res.ok ? "" : "Something went wrong.", data: j ?? undefined };
    } catch {
      return { ok: false, message: "No connection. Try again." };
    }
  }

  /** «Hide my name in the world feed» changed: shown at once, the next poll confirms it. */
  setFeedHideName(v: boolean): void {
    this.set({ feedHideName: v });
  }

  /** A line removed locally after a delete (the poll brings the change too). */
  dropLine(channel: string, id: number): void {
    const have = this.snap.lines[channel];
    if (!have) return;
    this.set({ lines: { ...this.snap.lines, [channel]: have.filter((l) => l.id !== id) } });
  }
}
