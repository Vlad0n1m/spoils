/**
 * The long-poll of the chat (docs/HEX_WORLD.md §11.2), one hub per web process:
 *  - GET /api/chat/poll answers at once when a channel of the account has lines newer than its cursor
 *    (`after`, a revision per channel; -1 — the first page: the newest CHAT.POLL.GAP_NEWEST); otherwise it
 *    waits up to `wait` ≤ CHAT.POLL.WAIT_MAX_MS for a line, coalescing CHAT.POLL.COALESCE_MS after the
 *    first one, and then answers (an empty answer at the end of the wait);
 *  - one waiting poll per account: a new one ends the old one in this process (`superseded`) and, at most
 *    once per wait per account and process, tells the others on spoils_chat_ctl (`{sup}`; in a race two
 *    may briefly wait, HW §11.2);
 *  - at most CHAT.POLL.MAX_WAITERS waiting polls per process; over it — `{retryInMs}`;
 *  - lines come from the ring (ring.ts) while LISTEN is live; a cursor below the ring, a stale ring (LISTEN
 *    broke) or an unprimed one reads the database: `rev > after`, limit CHAT.POLL.DB_LIMIT, more missed —
 *    the newest CHAT.POLL.GAP_NEWEST and `gap`. While LISTEN is down a poll waits at most STALE_WAIT_MS
 *    and reads the database again (nothing would wake it); back up, the rings catch up in one query.
 * Each viewer sees lines through lines.ts lineDto (blocks, shadow, hidden, personal lines); a line it must
 * not see still moves its cursor. The chat context (channels, write state) is cached CHAT.CACHE.CHANNELS_MS,
 * channel settings CHAT.CACHE.SETTINGS_MS; a `{cfg}` / `{blk}` / `{ctx}` control message drops them, `{rings:"reset"}`
 * (migration 040 copying old guild lines while the web is live) drops every ring.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { CHAT, parseChatChannel, slowModeLabel, type ChatChannelKind } from "@extract/shared";
import type { Db } from "../inventory/db";
import { ChatBus, listenUrl } from "./bus";
import {
  loadChatContext,
  loadSettings,
  readableChannels,
  slowModeMs,
  writeState,
  type ChannelSettings,
  type ChatContext,
  type WriteState,
} from "./channels";
import { LINE_SELECT, lineDto, lineFromNotify, lineFromRow, type ChatLineDto, type LineRow, type Viewer } from "./lines";
import { updateAutoSlow } from "./limits";
import { RingStore, type ChatRing, type RingLine } from "./ring";
import { notifyCtl } from "./send";

/** While LISTEN is down a poll waits this long at most, then reads the database again. */
export const STALE_WAIT_MS = 3_000;

export interface ChannelPage {
  lines: ChatLineDto[];
  /** The revision the client sends back as `after` for this channel. */
  cursor: number;
  /** More was missed than one page: these are the newest, older ones are skipped. */
  gap?: true;
}

export interface ChannelInfo {
  key: string;
  kind: ChatChannelKind;
  write: WriteState;
  /** The slow mode shown over the input ("Slow mode: 10s"), null — off. */
  slow: string | null;
  /** Guild: the account is an officer or the leader (deletes others' lines). */
  mod?: true;
}

export interface PollResult {
  serverTime: number;
  channels: Record<string, ChannelPage>;
  /** The account's channels and what it may do in each (every answer: cheap, from the caches). */
  info?: { channels: ChannelInfo[]; feedHideName: boolean; guest: boolean };
  superseded?: true;
  retryInMs?: number;
}

interface Waiter {
  userId: string;
  gen: number;
  channels: string[];
  finish: (r: PollResult) => void;
  wake: () => void;
}

export interface HubWho {
  userId: string;
  nickname: string;
  guest: boolean;
}

type Clock = () => number;

export class ChatHub {
  readonly pid = randomUUID();
  readonly rings = new RingStore();
  private readonly waiters = new Map<string, Waiter>();
  private readonly listeners = new Map<string, Set<Waiter>>();
  private readonly gens = new Map<string, number>();
  private readonly supSentAt = new Map<string, number>();
  private readonly ctxCache = new Map<string, { nick: string; ctx: ChatContext }>();
  /**
   * Context invalidations (dropContext, `{ctx}`, `{blk}`): a counter, and per account the count at its last one. A
   * context load that overlapped an invalidation of its account read the database before that change committed: it is
   * not cached (it would hide the change for CHAT.CACHE.CHANNELS_MS), and a poll that started before it reads again
   * once it listens (the `{ctx}` wake found no waiter of it yet). Below `ctxDropFloor` — pruned, counts as dropped.
   */
  private ctxEpoch = 0;
  private ctxDropFloor = 0;
  private readonly ctxDroppedAt = new Map<string, number>();
  private readonly loadContext: typeof loadChatContext;
  private readonly settingsCache = new Map<string, { at: number; s: ChannelSettings }>();
  private readonly slowCheckedAt = new Map<string, number>();
  private bus: ChatBus | null = null;
  /** LISTEN is not live: the rings are not trusted. */
  stale = true;
  /**
   * LISTEN drops so far. A database read that started before a drop (a ring's prime, a catch-up) holds nothing of
   * what committed while LISTEN was down: it must not mark a ring (or the hub) fresh.
   */
  private drops = 0;
  /** Called (throttled by the caller) on polls of a world: the feed queue flush (feed.ts). */
  onWorldTick: ((world: string, now: number) => Promise<void>) | null = null;

  /** At most this many waiting polls (CHAT.POLL.MAX_WAITERS; tests lower it). */
  readonly maxWaiters: number;

  constructor(
    readonly db: Db,
    private readonly now: Clock = Date.now,
    opts: { maxWaiters?: number; loadContext?: typeof loadChatContext } = {},
  ) {
    this.maxWaiters = opts.maxWaiters ?? CHAT.POLL.MAX_WAITERS;
    this.loadContext = opts.loadContext ?? loadChatContext;
  }

  // ------------------------------------------------------------ the bus

  /** Starts LISTEN on `url` (DATABASE_DIRECT_URL); without a URL the hub works from the database only. */
  start(url: string | undefined = listenUrl()): void {
    if (this.bus || !url) return;
    this.bus = ChatBus.forUrl(url, {
      onLine: (p) => this.onLinePayload(p),
      onCtl: (p) => this.onCtlPayload(p),
      onDown: () => this.onDown(),
      onUp: () => this.catchUp(),
    });
    this.bus.start();
  }

  /** For tests: a bus built elsewhere (its handlers must call the hub's). */
  attach(bus: ChatBus): void {
    this.bus = bus;
  }

  handlers() {
    return {
      onLine: (p: string) => this.onLinePayload(p),
      onCtl: (p: string) => this.onCtlPayload(p),
      onDown: () => this.onDown(),
      onUp: () => this.catchUp(),
    };
  }

  async stop(): Promise<void> {
    await this.bus?.stop();
    this.bus = null;
    for (const w of [...this.waiters.values()]) w.finish({ serverTime: this.now(), channels: {} });
  }

  get waiting(): number {
    return this.waiters.size;
  }

  /** LISTEN is up and the rings are trusted. */
  get listening(): boolean {
    return Boolean(this.bus?.isLive) && !this.stale;
  }

  /** Breaks the LISTEN connection as a network drop would (tests): rings go stale, the bus reconnects with backoff. */
  async dropListen(): Promise<void> {
    await this.bus?.drop();
  }

  private onDown(): void {
    this.drops++;
    this.stale = true;
    this.rings.markStale();
    // Waiting polls would never be woken: let them read the database now.
    for (const w of this.waiters.values()) w.wake();
  }

  /** Back on LISTEN: every primed ring reads what it missed in one query; a ring that missed too much re-primes. */
  async catchUp(): Promise<void> {
    const drops = this.drops;
    const rings = this.rings.all().filter((r) => r.primed);
    if (rings.length > 0) {
      const chs = `{${rings.map((r) => `"${r.channel.replace(/"/g, "")}"`).join(",")}}`;
      const revs = `{${rings.map((r) => (r.stale ? r.staleFrom : r.maxRev())).join(",")}}`;
      const res = await this.db.execute<LineRow>(sql`
        select x.* from unnest(${chs}::text[], ${revs}::bigint[]) as k(ch, after)
        cross join lateral (${LINE_SELECT} where m.channel = k.ch and m.rev > k.after order by m.rev limit ${CHAT.POLL.DB_LIMIT + 1}) x`);
      // LISTEN dropped again while this read ran: the rings stay stale; the next reconnect catches up anew.
      if (this.drops !== drops) return;
      const byCh = new Map<string, RingLine[]>();
      for (const row of res.rows) {
        const l = lineFromRow(row);
        (byCh.get(l.channel) ?? byCh.set(l.channel, []).get(l.channel)!).push(l);
      }
      for (const r of rings) {
        const got = byCh.get(r.channel) ?? [];
        if (got.length > CHAT.POLL.DB_LIMIT) {
          r.unprime();
          continue;
        }
        r.stale = false;
        for (const l of got) r.push(l);
      }
    }
    for (const r of this.rings.all()) if (!r.primed) r.stale = false;
    this.stale = false;
    for (const w of this.waiters.values()) w.wake();
  }

  private onLinePayload(payload: string): void {
    const l = lineFromNotify(payload);
    if (!l) return;
    if ("stub" in l) {
      // Too long for the payload. Fetching it by id would leave a window where a later line of the channel is
      // answered from the ring without it (that client's cursor would pass it for good): the ring re-reads the
      // database instead (its commit came before this NOTIFY, so the read holds it) and the waiting polls read now.
      this.rings.peek(l.stub.channel)?.unprime();
      for (const w of this.listeners.get(l.stub.channel) ?? []) w.wake();
      return;
    }
    this.pushLine(l);
  }

  /** A line from LISTEN: into its ring (if this process keeps one) and wake the polls waiting on it. */
  pushLine(l: RingLine): void {
    const ring = this.rings.peek(l.channel);
    if (ring) ring.push(l);
    for (const w of this.listeners.get(l.channel) ?? []) w.wake();
  }

  private onCtlPayload(payload: string): void {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof m.sup === "string" && m.pid !== this.pid) this.supersede(m.sup.toLowerCase());
    if (typeof m.cfg === "string") this.settingsCache.delete(m.cfg);
    if (typeof m.blk === "string") this.dropContext(m.blk);
    if (typeof m.ctx === "string") this.contextChanged(m.ctx);
    if (m.rings === "reset") this.resetRings();
  }

  /**
   * Lines reached the database without NOTIFY (migration 040 run again while the web is live): every ring is
   * dropped and re-read from the database on its next poll; waiting polls read now.
   */
  resetRings(): void {
    this.rings.clear();
    for (const w of this.waiters.values()) w.wake();
  }

  // ------------------------------------------------------------ caches

  async context(who: HubWho): Promise<ChatContext> {
    const now = this.now();
    const id = who.userId.toLowerCase();
    const c = this.ctxCache.get(id);
    if (c && now - c.ctx.loadedAt < CHAT.CACHE.CHANNELS_MS && c.nick === who.nickname) return c.ctx;
    const started = this.ctxEpoch;
    const fresh = await this.loadContext(this.db, who, now);
    // Invalidated while it loaded: what it read may predate the change — use it once, never cache it.
    if (this.contextDroppedSince(id, started)) return fresh;
    this.ctxCache.set(id, { nick: who.nickname, ctx: fresh });
    if (this.ctxCache.size > 20_000) this.ctxCache.delete(this.ctxCache.keys().next().value as string);
    return fresh;
  }

  /** The account's cached context goes (a block, a setting, a sanction, a guild or party joined or left). */
  dropContext(userId: string): void {
    const id = userId.toLowerCase();
    this.ctxCache.delete(id);
    this.ctxEpoch++;
    if (this.ctxDroppedAt.size >= 50_000 && !this.ctxDroppedAt.has(id)) {
      // Bounded: every account forgotten here counts as dropped up to now.
      this.ctxDroppedAt.clear();
      this.ctxDropFloor = this.ctxEpoch;
    }
    this.ctxDroppedAt.set(id, this.ctxEpoch);
  }

  /** The account's context was invalidated after the counter read `epoch`. */
  private contextDroppedSince(id: string, epoch: number): boolean {
    return (this.ctxDroppedAt.get(id) ?? this.ctxDropFloor) > epoch;
  }

  /**
   * The account's chat context changed elsewhere (`{ctx}`: a sanction, a guild joined or left — membership.ts
   * chatContextChanged): the cache goes, and its waiting poll reads again — a changed channel list answers at once.
   */
  contextChanged(userId: string): void {
    const id = userId.toLowerCase();
    this.dropContext(id);
    this.waiters.get(id)?.wake();
  }

  async settings(channel: string): Promise<ChannelSettings> {
    const now = this.now();
    const c = this.settingsCache.get(channel);
    if (c && now - c.at < CHAT.CACHE.SETTINGS_MS) return c.s;
    let s = await loadSettings(this.db, channel);
    // Global's auto slow mode also wears off in silence: re-evaluated here at most every SETTINGS_MS.
    if (s.autoSlowMs > 0 && channel.startsWith(CHAT.CHANNELS.global.prefix) && now - (this.slowCheckedAt.get(channel) ?? 0) >= CHAT.CACHE.SETTINGS_MS) {
      this.slowCheckedAt.set(channel, now);
      const changed = await this.db.transaction(async (tx) => {
        const v = await updateAutoSlow(tx, channel, now);
        if (v !== null) await notifyCtl(tx, { cfg: channel });
        return v;
      });
      if (changed !== null) s = { ...s, autoSlowMs: changed };
    }
    this.settingsCache.set(channel, { at: now, s });
    return s;
  }

  dropSettings(channel: string): void {
    this.settingsCache.delete(channel);
  }

  // ------------------------------------------------------------ reading

  private async prime(ring: ChatRing): Promise<void> {
    const drops = this.drops;
    const r = await this.db.execute<LineRow>(sql`${LINE_SELECT} where m.channel = ${ring.channel} order by m.rev desc limit ${CHAT.RING.LINES + 1}`);
    // LISTEN dropped while the read ran (and may be back, its catch-up done without this ring): the read misses what
    // committed meanwhile. The ring stays unprimed and reads again next time.
    if (this.drops !== drops) return;
    const rows = r.rows.map(lineFromRow);
    const floor = rows.length > CHAT.RING.LINES ? rows[CHAT.RING.LINES]!.rev : 0;
    ring.prime(rows.slice(0, CHAT.RING.LINES).reverse(), floor);
  }

  /** Lines of `channel` above `after` (-1 — the first page): from the ring when it can tell, else the database. */
  async linesAfter(channel: string, after: number): Promise<{ lines: RingLine[]; gap: boolean; top: number }> {
    const now = this.now();
    const ring = this.rings.use(channel, now, (ch) => (this.listeners.get(ch)?.size ?? 0) > 0);
    if (!this.stale && !ring.primed) await this.prime(ring);
    if (after < 0) {
      const mem = this.stale ? null : ring.newest(CHAT.POLL.GAP_NEWEST);
      if (mem) return { lines: mem, gap: false, top: ring.maxRev() };
      const r = await this.db.execute<LineRow>(sql`${LINE_SELECT} where m.channel = ${channel} order by m.rev desc limit ${CHAT.POLL.GAP_NEWEST}`);
      const lines = r.rows.map(lineFromRow).reverse();
      return { lines, gap: false, top: lines.length ? lines[lines.length - 1]!.rev : 0 };
    }
    const mem = this.stale ? null : ring.after(after);
    if (mem) return { lines: mem, gap: false, top: Math.max(after, ring.maxRev()) };
    const r = await this.db.execute<LineRow>(sql`${LINE_SELECT} where m.channel = ${channel} and m.rev > ${after} order by m.rev limit ${CHAT.POLL.DB_LIMIT + 1}`);
    if (r.rows.length <= CHAT.POLL.DB_LIMIT) {
      const lines = r.rows.map(lineFromRow);
      return { lines, gap: false, top: lines.length ? lines[lines.length - 1]!.rev : after };
    }
    const g = await this.db.execute<LineRow>(sql`${LINE_SELECT} where m.channel = ${channel} and m.rev > ${after} order by m.rev desc limit ${CHAT.POLL.GAP_NEWEST}`);
    const lines = g.rows.map(lineFromRow).reverse();
    return { lines, gap: true, top: lines[lines.length - 1]!.rev };
  }

  /** What the account sees now above its cursors. */
  async collect(ctx: ChatContext, after: ReadonlyMap<string, number>): Promise<{ channels: Record<string, ChannelPage>; news: boolean }> {
    const viewer: Viewer = { userId: ctx.userId, admin: ctx.admin, blocked: ctx.blocked };
    const channels: Record<string, ChannelPage> = {};
    let news = false;
    for (const ch of readableChannels(ctx)) {
      const a = after.get(ch) ?? -1;
      const got = await this.linesAfter(ch, a);
      const lines: ChatLineDto[] = [];
      for (const l of got.lines) {
        const d = lineDto(l, viewer);
        if (d) lines.push(d);
      }
      const page: ChannelPage = { lines, cursor: Math.max(a, got.top) };
      if (got.gap) page.gap = true;
      channels[ch] = page;
      if (a < 0 || lines.length > 0 || got.gap) news = true;
    }
    return { channels, news };
  }

  async info(ctx: ChatContext): Promise<NonNullable<PollResult["info"]>> {
    const now = this.now();
    const out: ChannelInfo[] = [];
    for (const key of readableChannels(ctx)) {
      const kind = parseChatChannel(key)!.kind;
      const s = kind === "feed" ? null : await this.settings(key);
      const info: ChannelInfo = { key, kind, write: writeState(ctx, key, s ?? { slowMs: 0, locked: false, autoSlowMs: 0 }, now), slow: s ? slowModeLabel(slowModeMs(kind, s)) : null };
      if (kind === "guild" && (ctx.guildRole === "leader" || ctx.guildRole === "officer")) info.mod = true;
      out.push(info);
    }
    return { channels: out, feedHideName: ctx.feedHideName, guest: ctx.guest };
  }

  // ------------------------------------------------------------ waiting

  /** The channel's ring (primed, live) holds a revision above `cursor`, or was dropped to be read again. */
  private ringAhead(channel: string, cursor: number): boolean {
    if (this.stale) return false;
    const ring = this.rings.peek(channel);
    if (!ring) return true;
    return !ring.primed || ring.maxRev() > cursor;
  }

  private supersede(userId: string): void {
    // Bounded: a generation matters only while one of the account's polls is in flight.
    if (this.gens.size > 50_000 && !this.gens.has(userId)) this.gens.clear();
    this.gens.set(userId, (this.gens.get(userId) ?? 0) + 1);
    const w = this.waiters.get(userId);
    if (w) w.finish({ serverTime: this.now(), channels: {}, superseded: true });
  }

  /**
   * One poll of `who` with cursors `after` (channel → revision, -1 or missing — first page), waiting up to
   * `waitMs`. Resolves with the lines it sees, `superseded` when a newer poll of the account came, or
   * `retryInMs` when the process holds CHAT.POLL.MAX_WAITERS waiting polls.
   */
  async poll(who: HubWho, after: ReadonlyMap<string, number>, waitMs: number, signal?: AbortSignal): Promise<PollResult> {
    const userId = who.userId.toLowerCase();
    // A new poll ends the account's waiting one here (and, once per wait, in the other processes).
    this.supersede(userId);
    const gen = this.gens.get(userId)!;
    const epoch = this.ctxEpoch;
    const ctx = await this.context(who);
    if (ctx.world && this.onWorldTick) void this.onWorldTick(ctx.world, this.now()).catch(() => undefined);
    const first = await this.collect(ctx, after);
    const wait = Math.max(0, Math.min(CHAT.POLL.WAIT_MAX_MS, waitMs));
    if (first.news || wait === 0 || signal?.aborted) return { serverTime: this.now(), channels: first.channels, info: await this.info(ctx) };
    if (this.gens.get(userId) !== gen) return { serverTime: this.now(), channels: first.channels, superseded: true };
    if (this.waiters.size >= this.maxWaiters) return { serverTime: this.now(), channels: {}, retryInMs: CHAT.POLL.RETRY_IN_MS };
    const now = this.now();
    if (now - (this.supSentAt.get(userId) ?? 0) >= CHAT.POLL.WAIT_MAX_MS) {
      this.supSentAt.set(userId, now);
      if (this.supSentAt.size > 50_000) this.supSentAt.clear();
      void notifyCtl(this.db, { sup: userId, pid: this.pid }).catch(() => undefined);
    }

    return new Promise<PollResult>((resolve) => {
      const cursors = new Map(after);
      for (const [ch, page] of Object.entries(first.channels)) cursors.set(ch, page.cursor);
      let done = false;
      let coalesce: ReturnType<typeof setTimeout> | null = null;
      let reading = false;
      /** A read asked for while one runs: null — none, else whether it is the final one. */
      let again: boolean | null = null;
      const deadline = this.now() + wait;
      const channels = Object.keys(first.channels);
      const cleanup = () => {
        clearTimeout(timer);
        if (coalesce) clearTimeout(coalesce);
        if (staleTimer) clearInterval(staleTimer);
        signal?.removeEventListener("abort", onAbort);
        if (this.waiters.get(userId) === w) this.waiters.delete(userId);
        for (const ch of channels) {
          const set = this.listeners.get(ch);
          set?.delete(w);
          if (set && set.size === 0) this.listeners.delete(ch);
        }
      };
      const finish = (r: PollResult) => {
        if (done) return;
        done = true;
        cleanup();
        resolve(r);
      };
      const read = async (final: boolean): Promise<void> => {
        if (done) return;
        if (reading) {
          // Never drop a read (the final one above all): it runs right after the current one.
          again = again === true || final;
          return;
        }
        reading = true;
        try {
          const c = await this.context(who);
          const got = await this.collect(c, cursors);
          if (done) return;
          // A guild or party joined or left (the channel list changed): answer now with the new list.
          const moved = Object.keys(got.channels).length !== channels.length || channels.some((ch) => !(ch in got.channels));
          if (got.news || final || moved) finish({ serverTime: this.now(), channels: got.channels, info: await this.info(c) });
        } catch {
          if (final) finish({ serverTime: this.now(), channels: {} });
        } finally {
          reading = false;
          if (again !== null && !done) {
            const f = again;
            again = null;
            void read(f);
          }
        }
      };
      const w: Waiter = {
        userId,
        gen,
        channels,
        finish,
        wake: () => {
          if (done || coalesce) return;
          coalesce = setTimeout(() => {
            coalesce = null;
            void read(this.now() >= deadline);
          }, CHAT.POLL.COALESCE_MS);
        },
      };
      const timer = setTimeout(() => void read(true), wait);
      // LISTEN down: nothing wakes the poll; re-read the database every STALE_WAIT_MS.
      const staleTimer = setInterval(() => {
        if (this.stale) void read(false);
      }, STALE_WAIT_MS);
      const onAbort = () => finish({ serverTime: this.now(), channels: {} });
      signal?.addEventListener("abort", onAbort);
      this.waiters.set(userId, w);
      for (const ch of channels) {
        const set = this.listeners.get(ch) ?? new Set<Waiter>();
        set.add(w);
        this.listeners.set(ch, set);
      }
      // A line LISTEN brought while the first read waited on the database (a ring primed, a cursor below a ring)
      // woke nobody — this poll was not listening yet: its ring is already past the cursor, so read it now.
      // Likewise a `{ctx}` that came while the first read ran (a guild or party joined or left) woke no waiter of this
      // poll, and that read may have used the old channel list: read again now.
      if (this.contextDroppedSince(userId, epoch) || channels.some((ch) => this.ringAhead(ch, cursors.get(ch) ?? -1))) w.wake();
    });
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __spoilsChatHub: ChatHub | undefined;
}

/** The process's hub (one per process, kept on globalThis so every route bundle shares it), LISTEN started. */
export function chatHub(db: Db): ChatHub {
  if (!globalThis.__spoilsChatHub) {
    const hub = new ChatHub(db);
    hub.start();
    globalThis.__spoilsChatHub = hub;
  }
  return globalThis.__spoilsChatHub;
}
