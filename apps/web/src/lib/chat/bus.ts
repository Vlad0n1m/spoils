/**
 * LISTEN side of the chat (docs/HEX_WORLD.md §11.2): each web process keeps one dedicated pg.Client on the
 * direct DSN `DATABASE_DIRECT_URL` (PgBouncer in transaction mode cannot LISTEN; falls back to DATABASE_URL),
 * listening to `spoils_chat` (lines) and `spoils_chat_ctl` (supersede, block caches, channel settings).
 * The connection is pinged every PING_MS; an error, an end or a failed ping marks it down (the hub marks
 * its rings stale and reads the database) and it reconnects with backoff CHAT.POLL.LISTEN_BACKOFF_MS
 * (1 s doubling to 30 s); once listening again the hub catches its rings up (poll.ts) — a failed catch-up
 * counts as a drop (reconnect, catch up again), or the rings would stay stale.
 */
import { Client, type Notification } from "pg";
import { CHAT } from "@extract/shared";
import { NOTIFY_CHANNEL, NOTIFY_CTL } from "./send";

/** What the bus needs of a pg.Client (tests pass a real one on their own database). */
export interface ListenClient {
  connect(): Promise<unknown>;
  query(text: string): Promise<unknown>;
  end(): Promise<void>;
  on(event: "notification", fn: (n: Notification) => void): unknown;
  on(event: "error", fn: (e: Error) => void): unknown;
  on(event: "end", fn: () => void): unknown;
  removeAllListeners(): unknown;
}

export interface BusHandlers {
  onLine(payload: string): void;
  onCtl(payload: string): void;
  /** The connection broke (rings must not be trusted). */
  onDown(): void;
  /** Listening again (or for the first time): catch up. */
  onUp(): void | Promise<void>;
}

export const PING_MS = 30_000;

/** The DSN the bus listens on: DATABASE_DIRECT_URL (no PgBouncer), else DATABASE_URL. */
export function listenUrl(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  return env.DATABASE_DIRECT_URL?.trim() || env.DATABASE_URL?.trim() || undefined;
}

export class ChatBus {
  private client: ListenClient | null = null;
  private live = false;
  private stopped = true;
  private backoff: number = CHAT.POLL.LISTEN_BACKOFF_MS[0];
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private generation = 0;

  constructor(
    private readonly handlers: BusHandlers,
    private readonly makeClient: () => ListenClient,
    private readonly log: (msg: string, e?: unknown) => void = (m, e) => console.warn(`[chat/bus] ${m}`, e ?? ""),
  ) {}

  static forUrl(url: string, handlers: BusHandlers): ChatBus {
    return new ChatBus(handlers, () => new Client({ connectionString: url, keepAlive: true, application_name: "spoils-chat-listen" }) as unknown as ListenClient);
  }

  get isLive(): boolean {
    return this.live;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.retryTimer = null;
    this.pingTimer = null;
    const c = this.client;
    this.client = null;
    this.live = false;
    if (c) {
      c.removeAllListeners();
      await c.end().catch(() => undefined);
    }
  }

  /** Breaks the connection as if the network dropped it (tests; also a failed ping). */
  async drop(): Promise<void> {
    const c = this.client;
    if (!c) return;
    await this.down(this.generation, new Error("dropped"));
    await c.end().catch(() => undefined);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const gen = ++this.generation;
    const c = this.makeClient();
    this.client = c;
    c.on("notification", (n) => {
      if (gen !== this.generation) return;
      if (n.channel === NOTIFY_CHANNEL) this.handlers.onLine(n.payload ?? "");
      else if (n.channel === NOTIFY_CTL) this.handlers.onCtl(n.payload ?? "");
    });
    c.on("error", (e) => void this.down(gen, e));
    c.on("end", () => void this.down(gen, new Error("connection ended")));
    try {
      await c.connect();
      await c.query(`LISTEN ${NOTIFY_CHANNEL}`);
      await c.query(`LISTEN ${NOTIFY_CTL}`);
    } catch (e) {
      await this.down(gen, e);
      return;
    }
    if (gen !== this.generation || this.stopped) return;
    this.live = true;
    this.backoff = CHAT.POLL.LISTEN_BACKOFF_MS[0];
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (gen !== this.generation) return;
      c.query("select 1").catch((e) => void this.down(gen, e));
    }, PING_MS);
    this.pingTimer.unref?.();
    try {
      await this.handlers.onUp();
    } catch (e) {
      // The rings stay stale until a catch-up succeeds (every waiting poll would read the database every few
      // seconds for good): start over — reconnect with the backoff and catch up again.
      this.log("catch-up failed; reconnecting", e instanceof Error ? e.message : e);
      await this.down(gen, e);
    }
  }

  private async down(gen: number, e: unknown): Promise<void> {
    if (gen !== this.generation) return;
    this.generation++;
    const wasLive = this.live;
    this.live = false;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    const c = this.client;
    this.client = null;
    if (c) {
      c.removeAllListeners();
      c.on("error", () => undefined);
      void c.end().catch(() => undefined);
    }
    this.handlers.onDown();
    if (this.stopped) return;
    if (wasLive) this.log("LISTEN lost; reconnecting", e instanceof Error ? e.message : e);
    const wait = this.backoff;
    this.backoff = Math.min(CHAT.POLL.LISTEN_BACKOFF_MS[1], this.backoff * 2);
    this.retryTimer = setTimeout(() => void this.connect(), wait);
    this.retryTimer.unref?.();
  }
}
