/**
 * The chat client of the lobby dock (docs/HEX_WORLD.md §11.2, §11.6): one long-poll loop over the account's
 * channels with a cursor (revision) per channel. A new poll starts at least CHAT.POLL.CLIENT_MIN_GAP_MS after
 * the previous one started; errors back off CHAT.POLL.CLIENT_BACKOFF_MS (2 s doubling to 30 s); a hidden tab,
 * a raid or a closed drawer stops it (the dock calls stop()); `superseded` (the account polls elsewhere) pauses
 * it until the dock is looked at again. Lines are kept per channel by id, a changed line replaces its old
 * copy, at most CHAT.UI.DOM_MAX_LINES per channel. Plain module: no React, the dock subscribes to it.
 */
import { CHAT } from "@extract/shared";
import type { ChatLineDto } from "./lines";
import type { ChannelInfo, ChannelPage, PollResult } from "./poll";

export type ChatStatus = "idle" | "loading" | "live" | "reconnecting" | "offline" | "paused";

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

const EMPTY: ChatSnapshot = { status: "idle", channels: [], lines: {}, gaps: {}, unread: {}, viewed: {}, feedHideName: false, guest: false };

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (ms <= 0) return resolve();
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });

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
  private ctrl: AbortController | null = null;
  private lastStart = 0;
  private backoff = 0;
  private active: string | null = null;
  private readonly seenSent = new Map<string, number>();
  private loopDone: Promise<void> | null = null;

  constructor(private readonly fetchImpl: typeof fetch = (...a) => fetch(...a)) {}

  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  };

  getSnapshot = (): ChatSnapshot => this.snap;

  private set(patch: Partial<ChatSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const f of this.subs) f();
  }

  /** The tab the player looks at: its unread count clears, its newest line is reported as read. */
  setActive(channel: string | null): void {
    this.active = channel;
    if (!channel) return;
    const patch: Partial<ChatSnapshot> = {};
    if ((this.snap.unread[channel] ?? 0) > 0) patch.unread = { ...this.snap.unread, [channel]: 0 };
    if (!this.snap.viewed[channel]) patch.viewed = { ...this.snap.viewed, [channel]: true };
    if (Object.keys(patch).length) this.set(patch);
  }

  get isRunning(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    // Reopened with lines already shown: they stay "live" until the first answer refreshes them.
    if (this.snap.status === "idle" || this.snap.status === "paused" || this.snap.status === "offline") this.set({ status: this.snap.channels.length ? "live" : "loading" });
    this.loopDone = this.loop();
  }

  /** Stops polling (hidden tab, raid, closed drawer): the waiting request is aborted. */
  stop(): void {
    this.running = false;
    this.ctrl?.abort();
    if (this.snap.status !== "paused" && this.snap.status !== "offline") this.set({ status: "idle" });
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
    const ch = this.active;
    if (!ch) return "";
    const lines = this.snap.lines[ch];
    const newest = lines?.length ? lines[lines.length - 1]!.id : 0;
    if (newest > (this.seenSent.get(ch) ?? 0)) {
      this.seenSent.set(ch, newest);
      return `&seen=${encodeURIComponent(`${ch}@${newest}`)}`;
    }
    return "";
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
      if (!first && ch !== this.active) {
        const fresh = page.lines.filter((l) => !l.mine && l.kind !== "system" && !before.some((b) => b.id === l.id)).length;
        if (fresh > 0) unread[ch] = (unread[ch] ?? 0) + fresh;
      }
    }
    const patch: Partial<ChatSnapshot> = { lines, gaps, unread, status: "live" };
    if (r.info) {
      patch.channels = r.info.channels;
      patch.feedHideName = r.info.feedHideName;
      patch.guest = r.info.guest;
      // A channel left (guild, party): forget it.
      const keep = new Set(r.info.channels.map((c) => c.key));
      for (const k of [...this.cursors.keys()]) if (!keep.has(k)) this.cursors.delete(k);
    }
    this.set(patch);
  }

  private async loop(): Promise<void> {
    while (this.running) {
      await sleep(this.lastStart + CHAT.POLL.CLIENT_MIN_GAP_MS - Date.now());
      if (!this.running) break;
      this.lastStart = Date.now();
      const ctrl = new AbortController();
      this.ctrl = ctrl;
      const after = [...this.cursors].map(([k, v]) => `${k}@${v}`).join(",");
      const url = `/api/chat/poll?wait=${CHAT.POLL.WAIT_MAX_MS}${after ? `&after=${encodeURIComponent(after)}` : ""}${this.seenParam()}`;
      try {
        const res = await this.fetchImpl(url, { credentials: "include", cache: "no-store", signal: ctrl.signal });
        if (res.status === 401) {
          this.running = false;
          this.set({ status: "offline" });
          break;
        }
        if (!res.ok) throw new Error(String(res.status));
        const body = (await res.json()) as PollResult;
        this.backoff = 0;
        if (body.superseded) {
          this.running = false;
          this.set({ status: "paused" });
          break;
        }
        if (body.retryInMs) {
          await sleep(body.retryInMs, ctrl.signal);
          continue;
        }
        this.apply(body);
      } catch {
        if (!this.running) break;
        this.backoff = this.backoff ? Math.min(CHAT.POLL.CLIENT_BACKOFF_MS[1], this.backoff * 2) : CHAT.POLL.CLIENT_BACKOFF_MS[0];
        this.set({ status: "reconnecting" });
        await sleep(this.backoff, ctrl.signal);
      }
    }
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
