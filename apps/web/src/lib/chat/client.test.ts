/**
 * The dock's long-poll loop (lib/chat/client.ts; docs/HEX_WORLD.md §11.2, §11.6) on a fake clock, fetch and
 * network: the 1 s gap between poll starts (the folded PC dock's longer gap, ended by unfolding), the 2–30 s
 * backoff and its reset, `reconnecting` against `offline`
 * (the device's state or CHAT.POLL.CLIENT_OFFLINE_AFTER network failures in a row), kick() on the `online` event,
 * `superseded` pausing the loop, `retryInMs`, a 401 ending it as `signed_out`, and a stopped loop never running
 * beside a new one. Pure: no database.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/chat/client.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { CHAT } from "@extract/shared";
import { ChatClient, dockLoop, keyboardSheet, type ChatStatus, type DockView } from "./client";
import type { ChatLineDto } from "./lines";
import type { PollResult } from "./poll";

const G = "g:eu1";
const [B0, B1] = CHAT.POLL.CLIENT_BACKOFF_MS;
const GAP = CHAT.POLL.CLIENT_MIN_GAP_MS;
/** How long a fake request takes. */
const RTT = 10;

/** A poll answer: an HTTP status and its JSON, a network failure, or a request that waits until it is aborted. */
type Step = { status?: number; body?: Partial<PollResult> } | "net" | "hang";

const line = (id: number, text = `line ${id}`, nick = "Rook"): ChatLineDto => ({ id, rev: id, kind: "msg", nick, tag: null, text, at: 0 });
const page = (cursor: number, lines: ChatLineDto[] = []): Partial<PollResult> => ({
  serverTime: 0,
  channels: { [G]: { lines, cursor } },
  info: { channels: [{ key: G, kind: "global", write: { ok: true }, slow: null }], feedHideName: false, guest: false },
});

class Env {
  t = 1_000_000;
  /** Every wait the client asked for (> 0 ms), and whether it ran to its end. */
  sleeps: Array<{ ms: number; full: boolean }> = [];
  /** Poll start times and URLs. */
  starts: number[] = [];
  urls: string[] = [];
  statuses: ChatStatus[] = [];
  online = true;
  /** Waits only end by abort (kick/stop) or release(): for kick() tests. */
  manual = false;
  private release_: (() => void) | null = null;
  readonly client: ChatClient;

  constructor(private readonly steps: Step[]) {
    this.client = new ChatClient({
      fetch: (url, init) => this.fetch(String(url), init),
      now: () => this.t,
      sleep: (ms, signal) => this.sleep(ms, signal),
      online: () => this.online,
    });
    this.client.subscribe(() => {
      const s = this.client.getSnapshot().status;
      if (this.statuses.at(-1) !== s) this.statuses.push(s);
    });
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    const rec = { ms, full: false };
    this.sleeps.push(rec);
    if (!this.manual) {
      this.t += ms;
      rec.full = true;
      return new Promise((r) => setImmediate(r));
    }
    return new Promise<void>((resolve) => {
      const done = (full: boolean) => {
        rec.full = full;
        this.release_ = null;
        resolve();
      };
      this.release_ = () => {
        this.t += ms;
        done(true);
      };
      signal?.addEventListener("abort", () => done(false));
    });
  }

  release(): void {
    this.release_?.();
  }

  private async fetch(url: string, init?: RequestInit): Promise<Response> {
    assert.ok(url.startsWith("/api/chat/poll?"), url);
    this.starts.push(this.t);
    this.urls.push(url);
    const step = this.steps.shift();
    await new Promise((r) => setImmediate(r));
    if (step === undefined) {
      // The script is over: the dock closes.
      this.client.stop();
      throw new DOMException("aborted", "AbortError");
    }
    if (step === "net") throw new TypeError("fetch failed");
    if (step === "hang") {
      return new Promise<Response>((_, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) return reject(new DOMException("aborted", "AbortError"));
        sig?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    this.t += RTT;
    return new Response(JSON.stringify(step.body ?? {}), { status: step.status ?? 200, headers: { "content-type": "application/json" } });
  }

  async run(): Promise<void> {
    this.client.start();
    await this.client.settled();
  }
}

const until = async (cond: () => boolean, what = "") => {
  for (let i = 0; i < 1_000 && !cond(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(cond(), `timed out ${what}`);
};

describe("ChatClient: the dock's poll loop (HW §11.2)", () => {
  test("polls start at least CLIENT_MIN_GAP_MS apart; a page moves the cursor and shows its lines", async () => {
    const env = new Env([{ body: page(5, [line(5, "hello")]) }, { body: page(5) }, { body: page(7, [line(7)]) }]);
    await env.run();
    assert.equal(env.starts.length, 4, "three answers, then the script ends");
    for (let i = 1; i < env.starts.length; i++) assert.ok(env.starts[i]! - env.starts[i - 1]! >= GAP, `gap ${i}`);
    assert.deepEqual(env.sleeps.map((s) => s.ms), [GAP - RTT, GAP - RTT, GAP - RTT]);
    assert.ok(!env.urls[0]!.includes("after="), "the first poll asks for the first page");
    assert.ok(env.urls[1]!.includes(`after=${encodeURIComponent(`${G}@5`)}`), env.urls[1]);
    assert.ok(env.urls[3]!.includes(encodeURIComponent(`${G}@7`)), env.urls[3]);
    assert.deepEqual(env.client.getSnapshot().lines[G]?.map((l) => l.text), ["hello", "line 7"]);
    assert.deepEqual(env.statuses, ["loading", "live", "idle"]);
  });

  test("the folded PC dock starts polls CLIENT_FOLDED_GAP_MS apart; unfolded, CLIENT_MIN_GAP_MS again", async () => {
    const FOLDED = CHAT.POLL.CLIENT_FOLDED_GAP_MS;
    assert.ok(FOLDED > GAP);
    const env = new Env([{ body: page(5, [line(5)]) }, { body: page(6, [line(6)]) }, { body: page(7, [line(7)]) }]);
    env.client.setFolded(true);
    await env.run();
    assert.deepEqual(env.sleeps.map((s) => s.ms), [FOLDED - RTT, FOLDED - RTT, FOLDED - RTT]);
    for (let i = 1; i < env.starts.length; i++) assert.ok(env.starts[i]! - env.starts[i - 1]! >= FOLDED, `gap ${i}`);
    assert.deepEqual(env.client.getSnapshot().lines[G]?.map((l) => l.id), [5, 6, 7], "a folded dock still gets every line");
    const open = new Env([{ body: page(1) }, { body: page(1) }]);
    open.client.setFolded(true);
    open.client.setFolded(false);
    await open.run();
    assert.deepEqual(open.sleeps.map((s) => s.ms), [GAP - RTT, GAP - RTT]);
  });

  test("unfolding ends the folded wait: a poll at once, but never sooner than CLIENT_MIN_GAP_MS after the last start", async () => {
    const FOLDED = CHAT.POLL.CLIENT_FOLDED_GAP_MS;
    for (const unfoldAt of [300, 2_000]) {
      const env = new Env([{ body: page(1) }, { body: page(2, [line(2)]) }]);
      env.manual = true;
      env.client.setFolded(true);
      env.client.start();
      await until(() => env.sleeps.length === 1, "the folded wait");
      assert.equal(env.sleeps[0]!.ms, FOLDED - RTT);
      env.t += unfoldAt;
      env.client.kick();
      await new Promise((r) => setImmediate(r));
      assert.equal(env.starts.length, 1, "kick() does not end the gap between polls");
      env.client.setFolded(false);
      if (RTT + unfoldAt < GAP) {
        await until(() => env.sleeps.length === 2, "the rest of the 1 s gap");
        assert.deepEqual([env.sleeps[0]!.full, env.sleeps[1]!.ms], [false, GAP - RTT - unfoldAt]);
        env.release();
        await until(() => env.starts.length === 2);
        assert.equal(env.starts[1]! - env.starts[0]!, GAP);
      } else {
        await until(() => env.starts.length === 2);
        assert.equal(env.starts[1]! - env.starts[0]!, RTT + unfoldAt, "polled at once");
      }
      env.client.stop();
      await env.client.settled();
    }
  });

  test("server errors back off 2 s doubling to 30 s (reconnecting); an answer resets the backoff", async () => {
    const env = new Env([...Array.from({ length: 6 }, () => ({ status: 500 })), { body: page(1) }, { status: 503 }]);
    await env.run();
    const waits = env.sleeps.map((s) => s.ms);
    assert.deepEqual(waits, [B0, B0 * 2, B0 * 4, B0 * 8, B1, B1, GAP - RTT, B0]);
    assert.deepEqual(env.statuses, ["loading", "reconnecting", "live", "reconnecting", "idle"]);
  });

  test("network failures: reconnecting, offline after CLIENT_OFFLINE_AFTER in a row; an answer is live again", async () => {
    const n = CHAT.POLL.CLIENT_OFFLINE_AFTER;
    const env = new Env([...Array.from({ length: n }, () => "net" as const), { body: page(1) }]);
    await env.run();
    assert.deepEqual(env.statuses, ["loading", "reconnecting", "offline", "live", "idle"]);
    assert.equal(env.sleeps.filter((s) => s.ms >= B0).length, n, "each failure backs off");
    const waits = env.urls.map((u) => new URL(u, "http://x").searchParams.get("wait"));
    assert.deepEqual(waits, [String(CHAT.POLL.WAIT_MAX_MS), ...Array.from({ length: n }, () => "0"), String(CHAT.POLL.WAIT_MAX_MS)], "after a failure the poll answers at once: live without a long-poll of silence");
  });

  test("the device says it is offline: offline at the first failure; a server error is never offline", async () => {
    const env = new Env(["net", { status: 502 }]);
    env.online = false;
    await env.run();
    assert.deepEqual(env.statuses, ["loading", "offline", "reconnecting", "idle"]);
  });

  test("kick() (the online event) ends a backoff wait at once, never the 1 s gap between polls", async () => {
    const env = new Env(["net", { body: page(1) }, { body: page(1) }]);
    env.manual = true;
    env.client.start();
    await until(() => env.sleeps.length === 1, `a ${JSON.stringify(env.sleeps)}`);
    assert.equal(env.sleeps[0]!.ms, B0);
    env.t += GAP + 500; // the network comes back 1.5 s into the 2 s backoff
    env.client.kick();
    await until(() => env.starts.length === 2, `b ${JSON.stringify(env.sleeps)} ${env.starts}`);
    assert.equal(env.sleeps[0]!.full, false, "the backoff was cut short");
    assert.equal(env.starts[1]! - env.starts[0]!, GAP + 500, "polled again at once, not after the full backoff");
    await until(() => env.sleeps.length === 2, `c ${JSON.stringify(env.sleeps)} ${env.starts}`);
    assert.equal(env.sleeps[1]!.ms, GAP - RTT, "after an answer: the gap");
    env.client.kick();
    await new Promise((r) => setImmediate(r));
    assert.equal(env.starts.length, 2, "kick() does not cut the gap");
    env.release();
    await until(() => env.starts.length === 3, `d ${JSON.stringify(env.sleeps)} ${env.starts}`);
    assert.ok(env.starts[2]! - env.starts[1]! >= GAP);
    env.client.stop();
    await env.client.settled();
  });

  test("superseded (the account polls in another window) pauses the loop; start() resumes it", async () => {
    const env = new Env([{ body: { serverTime: 0, channels: {}, superseded: true } }, { body: page(3, [line(3)]) }]);
    await env.run();
    assert.equal(env.starts.length, 1, "no poll after superseded");
    assert.equal(env.client.getSnapshot().status, "paused");
    assert.equal(env.client.isRunning, false);
    await env.run();
    assert.deepEqual(env.client.getSnapshot().lines[G]?.map((l) => l.id), [3]);
  });

  test("retryInMs (the process is full) waits that long and polls again, lines untouched", async () => {
    const env = new Env([{ body: page(2, [line(2)]) }, { body: { serverTime: 0, channels: {}, retryInMs: CHAT.POLL.RETRY_IN_MS } }, { body: page(2) }]);
    await env.run();
    assert.ok(env.sleeps.some((s) => s.ms === CHAT.POLL.RETRY_IN_MS));
    assert.ok(env.starts[2]! - env.starts[1]! >= CHAT.POLL.RETRY_IN_MS);
    assert.deepEqual(env.client.getSnapshot().lines[G]?.map((l) => l.id), [2]);
  });

  test("a 401 ends the loop as signed_out (not offline)", async () => {
    const env = new Env([{ status: 401 }, { body: page(1) }]);
    await env.run();
    assert.equal(env.starts.length, 1);
    assert.equal(env.client.getSnapshot().status, "signed_out");
  });

  test("a block drops the player's lines from every tab at once; refresh() (an unblock) reads the newest pages again", async () => {
    const env = new Env([{ body: page(5, [line(4, "hi", "Ned"), line(5, "yo")]) }, "hang", { body: page(6, [line(3, "back", "Ned"), line(6, "new")]) }]);
    env.client.start();
    await until(() => env.starts.length === 2, "the second poll waits");
    env.client.dropAuthor("NED");
    assert.deepEqual(env.client.getSnapshot().lines[G]?.map((l) => l.text), ["yo"]);
    env.client.refresh();
    await env.client.settled();
    assert.ok(!env.urls[2]!.includes("after="), `the refresh asks for the first pages: ${env.urls[2]}`);
    assert.equal(env.sleeps.filter((x) => x.ms >= B0).length, 0, "an aborted poll for a refresh is no failure");
    assert.ok(!env.statuses.includes("reconnecting"));
    assert.deepEqual(env.client.getSnapshot().lines[G]?.map((l) => l.text), ["back", "yo", "new"]);
  });

  test("repoll() (the Guild panel's chat without its channel yet): the waiting poll ends, the next keeps the cursors", async () => {
    const GK = "guild:g1";
    const withGuild: Partial<PollResult> = {
      serverTime: 0,
      channels: { [GK]: { lines: [line(9, "Rook joined")], cursor: 9 } },
      info: {
        channels: [
          { key: G, kind: "global", write: { ok: true }, slow: null },
          { key: GK, kind: "guild", write: { ok: true }, slow: null },
        ],
        feedHideName: false,
        guest: false,
      },
    };
    const env = new Env([{ body: page(5, [line(5, "yo")]) }, "hang", { body: withGuild }]);
    env.client.start();
    await until(() => env.starts.length === 2, "the second poll waits");
    env.client.repoll();
    await env.client.settled();
    assert.equal(env.starts.length, 4, "the hung poll, the new one, then the script ends");
    assert.ok(env.starts[2]! - env.starts[1]! >= GAP, "the usual gap");
    assert.ok(env.urls[2]!.includes(`after=${encodeURIComponent(`${G}@5`)}`), `cursors kept: ${env.urls[2]}`);
    assert.equal(env.sleeps.filter((x) => x.ms >= B0).length, 0, "an aborted poll for a repoll is no failure");
    assert.ok(!env.statuses.includes("reconnecting"));
    const snap = env.client.getSnapshot();
    assert.ok(snap.channels.some((c) => c.key === GK));
    assert.deepEqual(snap.lines[GK]?.map((l) => l.text), ["Rook joined"]);
    assert.deepEqual(snap.lines[G]?.map((l) => l.text), ["yo"], "nothing read again");
  });

  test("repoll() / refresh() between polls (the Guild panel's 10 s repoll in the gap): the next poll's network failure is still a failure", async () => {
    for (const call of ["repoll", "refresh"] as const) {
      const env = new Env([{ body: page(5, [line(5, "yo")]) }, "net", { body: page(5) }]);
      env.manual = true;
      env.client.start();
      await until(() => env.sleeps.length === 1, `${call}: the gap after the first answer`);
      assert.equal(env.sleeps[0]!.ms, GAP - RTT);
      // No poll in flight: nothing to abort, and nothing may linger for the next one.
      env.client[call]();
      env.release();
      await until(() => env.sleeps.length === 2, `${call}: the wait after the failed poll ${JSON.stringify(env.sleeps)}`);
      assert.equal(env.starts.length, 2);
      assert.equal(env.sleeps[1]!.ms, B0, `${call}: the failure backs off (${JSON.stringify(env.sleeps)})`);
      assert.ok(env.statuses.includes("reconnecting"), `${call}: the dock says so: ${env.statuses.join(",")}`);
      env.client.stop();
      await env.client.settled();
    }
  });

  test("stop() aborts the waiting poll; a loop stopped and started again runs once, not twice", async () => {
    const env = new Env(["hang", { body: page(4) }, { body: page(4) }]);
    env.client.start();
    await until(() => env.starts.length === 1);
    env.client.stop();
    env.client.start();
    await env.client.settled();
    // The hung poll was aborted; the new loop polled the two answers, then the script ended: 4 starts, one at a time.
    assert.equal(env.starts.length, 4);
    for (let i = 2; i < env.starts.length; i++) assert.ok(env.starts[i]! - env.starts[i - 1]! >= GAP);
  });
});

describe("dockLoop: when the lobby chat polls (HW §11.6; WP-14 client — the Guild panel's chat in place)", () => {
  const base: DockView = { session: "user", hidden: false, visible: true, desktop: false, open: false, embeds: 0, tabKey: "g:eu1", guildKey: "guild:g1" };
  test("phone: only the open drawer polls; PC: the dock always (folded without a pane)", () => {
    assert.deepEqual(dockLoop(base), { active: false, folded: false, reading: [] });
    assert.deepEqual(dockLoop({ ...base, open: true }), { active: true, folded: false, reading: ["g:eu1"] });
    assert.deepEqual(dockLoop({ ...base, desktop: true }), { active: true, folded: true, reading: [] });
    assert.deepEqual(dockLoop({ ...base, desktop: true, open: true }), { active: true, folded: false, reading: ["g:eu1"] });
  });
  test("a GuildChat pane: the client runs unfolded (a phone too) and the Guild channel is read; the phone drawer covers it", () => {
    assert.deepEqual(dockLoop({ ...base, embeds: 1 }), { active: true, folded: false, reading: ["guild:g1"] });
    assert.deepEqual(dockLoop({ ...base, desktop: true, embeds: 1 }), { active: true, folded: false, reading: ["guild:g1"] });
    assert.deepEqual(dockLoop({ ...base, embeds: 1, open: true }), { active: true, folded: false, reading: ["g:eu1"] });
    assert.deepEqual(dockLoop({ ...base, embeds: 1, guildKey: null }).reading, [], "no guild channel yet: nothing is marked read");
  });
  test("PC: the open dock stays in view beside the Guild panel — both its tab and the pane's Guild channel are read", () => {
    assert.deepEqual(dockLoop({ ...base, desktop: true, open: true, embeds: 1 }), { active: true, folded: false, reading: ["g:eu1", "guild:g1"] });
    assert.deepEqual(dockLoop({ ...base, desktop: true, open: true, embeds: 1, tabKey: "guild:g1" }).reading, ["guild:g1"], "the dock on Guild too: once");
    assert.deepEqual(dockLoop({ ...base, desktop: true, open: true, embeds: 1, guildKey: null }).reading, ["g:eu1"]);
    // The panel closed: the open dock's tab only.
    assert.deepEqual(dockLoop({ ...base, desktop: true, open: true, embeds: 0 }).reading, ["g:eu1"]);
  });
  test("never in a raid, on a hidden tab or without a session", () => {
    for (const v of [{ hidden: true }, { visible: false }, { session: "anon" as const }]) {
      assert.equal(dockLoop({ ...base, desktop: true, open: true, embeds: 1, ...v }).active, false, JSON.stringify(v));
    }
    assert.equal(dockLoop({ ...base, session: "guest", open: true }).active, true, "a guest reads Global and the feed");
  });
});

describe("setActive: every channel on screen is read (PC: the dock's tab and the Guild panel's chat)", () => {
  test("both clear their unread, neither counts new lines, and one poll reports both as seen", async () => {
    const GK = "guild:g1";
    const two = (cursor: number, lines: Record<string, ChatLineDto[]>): Partial<PollResult> => ({
      serverTime: 0,
      channels: { [G]: { lines: lines[G] ?? [], cursor }, [GK]: { lines: lines[GK] ?? [], cursor } },
      info: {
        channels: [
          { key: G, kind: "global", write: { ok: true }, slow: null },
          { key: GK, kind: "guild", write: { ok: true }, slow: null },
        ],
        feedHideName: false,
        guest: false,
      },
    });
    const env = new Env([
      { body: two(2, { [G]: [line(1, "hi")], [GK]: [line(2, "yo")] }) },
      { body: two(4, { [G]: [line(3, "new global")], [GK]: [line(4, "new guild")] }) },
      { body: two(5, { [G]: [line(5, "unseen")] }) },
      { body: two(5, {}) },
    ]);
    env.client.setActive([G, GK]);
    await env.run();
    const snap = env.client.getSnapshot();
    assert.equal(snap.unread[G] ?? 0, 0);
    assert.equal(snap.unread[GK] ?? 0, 0);
    const seen = env.urls.map((u) => new URL(u, "http://x").searchParams.get("seen"));
    assert.equal(seen[1], `${G}@1,${GK}@2`, "the second poll reports both channels");
    assert.equal(seen[2], `${G}@3,${GK}@4`);
    assert.equal(seen[3], `${G}@5`, "only what moved");
    // One channel left the screen: its new lines count again.
    env.client.setActive(GK);
    const env2 = new Env([{ body: two(2, { [G]: [line(1)], [GK]: [line(2)] }) }, { body: two(3, { [G]: [line(3, "while hidden")] }) }]);
    env2.client.setActive([GK]);
    await env2.run();
    assert.equal(env2.client.getSnapshot().unread[G], 1);
  });

  test("a channel left (the party dissolved) takes its unread count along: the next party's tab badge starts from its own lines", async () => {
    const P1 = "party:p1";
    const P2 = "party:p2";
    const withParty = (key: string | null, cursor: number, lines: ChatLineDto[] = []): Partial<PollResult> => ({
      serverTime: 0,
      channels: { [G]: { lines: [], cursor: 1 }, ...(key ? { [key]: { lines, cursor } } : {}) },
      info: {
        channels: [{ key: G, kind: "global", write: { ok: true }, slow: null }, ...(key ? [{ key, kind: "party" as const, write: { ok: true as const }, slow: null }] : [])],
        feedHideName: false,
        guest: false,
      },
    });
    const env = new Env([
      { body: withParty(P1, 1, [line(1, "first")]) },
      { body: withParty(P1, 3, [line(2, "a"), line(3, "b")]) },
      { body: withParty(null, 0) },
      { body: withParty(P2, 9, [line(9, "new party")]) },
      { body: withParty(P2, 10, [line(10, "one")]) },
    ]);
    env.client.setActive(G);
    await env.run();
    const snap = env.client.getSnapshot();
    assert.equal(snap.unread[P1], undefined, "the left party's unread is gone");
    assert.equal(snap.unread[P2], 1, "the new party counts its own new line only");
  });
});

describe("keyboardSheet: the Guild panel's chat follows the on-screen keyboard on a phone (HW §11.6)", () => {
  test("keyboard up (the visible viewport much shorter than the layout): a fixed sheet over the visible part", () => {
    assert.deepEqual(keyboardSheet({ height: 380, top: 0 }, 800, false), { top: 0, height: 380 });
    // iOS scrolls the layout under the keyboard: the sheet follows the visible part's top.
    assert.deepEqual(keyboardSheet({ height: 300, top: 120 }, 800, false), { top: 120, height: 300 });
    assert.deepEqual(keyboardSheet({ height: 300, top: -4 }, 800, false), { top: 0, height: 300 });
  });
  test("in place: PC, no keyboard (a URL bar, a short difference), a webview that shrinks the layout, no visualViewport", () => {
    assert.equal(keyboardSheet({ height: 380, top: 0 }, 800, true), null);
    assert.equal(keyboardSheet({ height: 800 - CHAT.UI.KEYBOARD_MIN_PX + 1, top: 0 }, 800, false), null);
    assert.equal(keyboardSheet({ height: 420, top: 0 }, 420, false), null);
    assert.equal(keyboardSheet(null, 800, false), null);
    assert.equal(keyboardSheet({ height: 0, top: 0 }, 800, false), null);
    assert.equal(keyboardSheet({ height: 380, top: 0 }, 0, false), null);
  });
});
