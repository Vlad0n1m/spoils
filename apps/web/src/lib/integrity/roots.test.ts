/**
 * Wallet funding roots (GS §8.2, WP-13): the jsonParsed transfer reader, the backwards signature paging,
 * the first funder, the walk with its whitelist stop, the cron batch (pending, failed retries, unknown
 * re-checks with backoff, a too-long history final at once), a first SOL after the link as a hint only,
 * and the mainnet RPC client's requests.
 * Run (from apps/web): DATABASE_URL=postgresql://localhost:5432/extract_test_wp_13_integrity \
 *   ../game-server/node_modules/.bin/tsx --test src/lib/integrity/roots.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import { closeTestDb, lockTestDb, makeUser, openTestDb } from "../inventory/test-db";
import { PayRpcError, createRootRpc, type RootRpc, type SignatureInfo } from "../spoils-pay/rpc";
import {
  MAX_ATTEMPTS,
  MAX_PAGES,
  UNKNOWN_MAX_ATTEMPTS,
  firstFunder,
  incomingSolFrom,
  oldestSignatures,
  resolvePendingRoots,
  resolveRoot,
  resolveWalletRoot,
  lateFundingPairs,
  rootWhitelist,
  sharedRoots,
} from "./roots";

const DAY = 86_400_000;
/** The batch's counts without the queue left (asserted on its own). */
const rf = (r: { resolved: number; failed: number }) => ({ resolved: r.resolved, failed: r.failed });

/** A jsonParsed transaction with system instructions (top level and inner). */
function tx(ixs: Array<{ type: string; info: Record<string, unknown> }>, o: { inner?: Array<{ type: string; info: Record<string, unknown> }>; err?: unknown } = {}) {
  const sys = (i: { type: string; info: Record<string, unknown> }) => ({ program: "system", parsed: { type: i.type, info: i.info } });
  return {
    meta: { err: o.err ?? null, innerInstructions: o.inner ? [{ index: 0, instructions: o.inner.map(sys) }] : [] },
    transaction: { message: { instructions: ixs.map(sys) } },
  };
}

/** A fake chain: per address its signatures (oldest first) and per signature its transaction. */
class FakeChain implements RootRpc {
  sigs = new Map<string, SignatureInfo[]>();
  txs = new Map<string, unknown>();
  calls = { sigs: 0, tx: 0 };
  fail = false;
  private n = 0;

  /** `to` received `lamports` from `from` in a new transaction (appended as its newest). */
  fund(from: string, to: string, lamports = 1_000_000, o: { err?: unknown } = {}): string {
    const sig = `sig${++this.n}`;
    this.txs.set(sig, tx([{ type: "transfer", info: { source: from, destination: to, lamports } }], o));
    for (const a of [from, to]) {
      const l = this.sigs.get(a) ?? [];
      l.push({ signature: sig, slot: this.n, err: o.err ?? null, blockTime: this.n });
      this.sigs.set(a, l);
    }
    return sig;
  }
  /** Padding: `count` unrelated transactions of `addr` (newest). */
  noise(addr: string, count: number): void {
    const l = this.sigs.get(addr) ?? [];
    for (let i = 0; i < count; i++) l.push({ signature: `noise${++this.n}`, slot: this.n, err: null, blockTime: this.n });
    this.sigs.set(addr, l);
  }
  async getSignaturesForAddress(address: string, opts?: { before?: string; limit?: number }): Promise<SignatureInfo[]> {
    this.calls.sigs++;
    if (this.fail) throw new PayRpcError("getSignaturesForAddress: HTTP 429");
    const newestFirst = [...(this.sigs.get(address) ?? [])].reverse();
    const start = opts?.before ? newestFirst.findIndex((s) => s.signature === opts.before) + 1 : 0;
    return newestFirst.slice(start, start + (opts?.limit ?? 1000));
  }
  async getTransaction(signature: string): Promise<unknown | null> {
    this.calls.tx++;
    return this.txs.get(signature) ?? null;
  }
}

// Base58-looking addresses (the whitelist parser checks the alphabet).
const addr = (tag: string) => `${tag}${"1".repeat(Math.max(0, 40 - tag.length))}`.slice(0, 40);
const EXCHANGE = addr("Exch");

describe("incomingSolFrom", () => {
  const W = addr("Wal");
  test("a system transfer or createAccount to the address names its source; inner instructions count", () => {
    assert.equal(incomingSolFrom(tx([{ type: "transfer", info: { source: "A", destination: W, lamports: 5 } }]), W), "A");
    assert.equal(incomingSolFrom(tx([{ type: "transferWithSeed", info: { source: "A2", destination: W, lamports: 5 } }]), W), "A2");
    assert.equal(incomingSolFrom(tx([{ type: "createAccount", info: { source: "B", newAccount: W, lamports: 890880 } }]), W), "B");
    assert.equal(incomingSolFrom(tx([{ type: "createAccountWithSeed", info: { source: "B2", newAccount: W, lamports: 1 } }]), W), "B2");
    assert.equal(incomingSolFrom(tx([], { inner: [{ type: "transfer", info: { source: "C", destination: W, lamports: 7 } }] }), W), "C", "a program forwarding SOL");
    const selfThenFunded = tx([{ type: "transfer", info: { source: W, destination: W, lamports: 1 } }, { type: "transfer", info: { source: "D", destination: W, lamports: 9 } }]);
    assert.equal(incomingSolFrom(selfThenFunded, W), "D", "a self-transfer first does not hide the real funder");
  });
  test("no SOL to the address → null: outgoing, zero lamports, a self-transfer, a failed tx, other programs, garbage", () => {
    assert.equal(incomingSolFrom(tx([{ type: "transfer", info: { source: W, destination: "X", lamports: 5 } }]), W), null);
    assert.equal(incomingSolFrom(tx([{ type: "transfer", info: { source: "A", destination: W, lamports: 0 } }]), W), null);
    assert.equal(incomingSolFrom(tx([{ type: "transfer", info: { source: W, destination: W, lamports: 5 } }]), W), null);
    assert.equal(incomingSolFrom(tx([{ type: "transfer", info: { source: "A", destination: W, lamports: 5 } }], { err: { InstructionError: [0, "x"] } }), W), null);
    const token = { meta: { err: null }, transaction: { message: { instructions: [{ program: "spl-token", parsed: { type: "transfer", info: { source: "A", destination: W, amount: "5" } } }] } } };
    assert.equal(incomingSolFrom(token, W), null);
    for (const g of [null, undefined, 5, "x", [], {}, { transaction: {} }, { meta: { innerInstructions: "x" }, transaction: { message: { instructions: [null, 3] } } }]) {
      assert.equal(incomingSolFrom(g, W), null);
    }
  });
});

describe("signatures paging and the first funder", () => {
  test("oldestSignatures reads pages backwards (before = the last of a full page) and returns the oldest page, oldest first", async () => {
    const c = new FakeChain();
    const W = addr("Pag");
    const first = c.fund(addr("Fun"), W);
    c.noise(W, 2_500);
    const o = await oldestSignatures(c, W);
    assert.ok(o);
    assert.equal(o![0]!.signature, first, "oldest first");
    assert.equal(o!.length, 501, "the last, partial page");
    assert.equal(c.calls.sigs, 3);
  });
  test("an exact multiple of 1 000 ends on an empty page; past MAX_PAGES full pages → null (too old)", async () => {
    const c = new FakeChain();
    const W = addr("Exa");
    c.fund(addr("Fun"), W);
    c.noise(W, 999);
    const o = await oldestSignatures(c, W);
    assert.equal(o!.length, 1000);
    assert.equal(c.calls.sigs, 2, "a full page, then an empty one");
    const big = new FakeChain();
    big.noise(W, MAX_PAGES * 1000 + 1);
    assert.equal(await oldestSignatures(big, W), null);
    assert.equal(await oldestSignatures(new FakeChain(), W).then((x) => x!.length), 0, "no history at all");
  });
  test("firstFunder: the first transaction that sent it SOL, skipping failed ones; none → null; too old → 'too_old'", async () => {
    const c = new FakeChain();
    const W = addr("Ff");
    c.fund(addr("Bad"), W, 5, { err: { InstructionError: [0, "x"] } });
    c.noise(W, 2); // unknown transactions (no tx body): read, give no funder
    const sig = c.fund(addr("Good"), W);
    c.fund(addr("Later"), W);
    const f = await firstFunder(c, W);
    assert.deepEqual(f, { wallet: addr("Good"), sig, at: (f as { at: number }).at });
    assert.ok(typeof (f as { at: unknown }).at === "number", "the block time comes along (link-time check)");
    assert.equal(await firstFunder(new FakeChain(), W), null);
    const big = new FakeChain();
    big.noise(W, MAX_PAGES * 1000);
    assert.equal(await firstFunder(big, W), "too_old");
  });
});

describe("resolveRoot", () => {
  test("walks INTEGRITY.ROOT_HOPS funders back, nearest first", async () => {
    const c = new FakeChain();
    const chain = Array.from({ length: INTEGRITY.ROOT_HOPS + 2 }, (_, i) => addr(`H${i}`));
    for (let i = chain.length - 1; i > 0; i--) c.fund(chain[i]!, chain[i - 1]!);
    const r = await resolveRoot(c, chain[0]!, new Set());
    assert.equal(r.status, "resolved");
    assert.deepEqual(r.path.map((p) => p.wallet), chain.slice(1, 1 + INTEGRITY.ROOT_HOPS));
    assert.equal(r.root, chain[INTEGRITY.ROOT_HOPS]);
    assert.equal(r.firstSig, r.path[0]!.sig);
  });
  test("a whitelisted exchange stops the walk: first hop → whitelisted; later → resolved up to it", async () => {
    const c = new FakeChain();
    const A = addr("Wa");
    const M = addr("Mid");
    c.fund(EXCHANGE, A);
    assert.deepEqual(await resolveRoot(c, A, new Set([EXCHANGE])), { status: "whitelisted", path: [], root: null, firstSig: null });
    c.fund(EXCHANGE, M);
    const B = addr("Wb");
    c.fund(M, B);
    const r = await resolveRoot(c, B, new Set([EXCHANGE]));
    assert.equal(r.status, "resolved");
    assert.deepEqual(r.path.map((p) => p.wallet), [M]);
  });
  test("a cycle stops; no SOL yet → unknown (re-checked later); a history too long → unknown and tooOld", async () => {
    const c = new FakeChain();
    const A = addr("Ca");
    const B = addr("Cb");
    c.fund(B, A);
    c.fund(A, B);
    const r = await resolveRoot(c, A, new Set());
    assert.deepEqual(r.path.map((p) => p.wallet), [B]);
    const fresh = await resolveRoot(new FakeChain(), addr("Fresh"), new Set());
    assert.equal(fresh.status, "unknown");
    assert.equal(fresh.tooOld, undefined);
    const big = new FakeChain();
    big.noise(addr("Busy"), MAX_PAGES * 1000);
    const busy = await resolveRoot(big, addr("Busy"), new Set());
    assert.equal(busy.status, "unknown");
    assert.equal(busy.tooOld, true);
  });
  test("rootWhitelist keeps base58 addresses only", () => {
    assert.deepEqual([...rootWhitelist({ INTEGRITY_ROOT_WHITELIST: ` ${EXCHANGE}, not-an-address,0OIl${"1".repeat(36)}\n${addr("Two")}` })], [EXCHANGE, addr("Two")]);
    assert.equal(rootWhitelist({}).size, 0);
  });
});

describe("the cron batch (DB)", () => {
  const { db, pool } = openTestDb();
  before(() => lockTestDb(pool));
  after(() => closeTestDb(pool));
  beforeEach(async () => {
    await db.execute(sql`truncate table wallet_roots`);
    await db.execute(sql`update users set wallet_pubkey = null where wallet_pubkey is not null`);
  });
  const NOW = new Date("2026-10-14T03:00:00Z");
  const at = (days: number) => new Date(NOW.getTime() + days * DAY);
  async function linked(wallet: string): Promise<string> {
    const u = await makeUser(db);
    await db.execute(sql`update users set wallet_pubkey = ${wallet} where id = ${u}`);
    return u;
  }
  const row = async (w: string) =>
    (await db.execute<{ status: string; attempts: number; root: string | null; last_error: string | null }>(sql`
      select status, attempts, root, last_error from wallet_roots where wallet = ${w}`)).rows[0]!;

  test("queues linked wallets, resolves them, and two wallets with one funder share a root", async () => {
    const c = new FakeChain();
    const A = addr("Qa");
    const B = addr("Qb");
    const F = addr("Fam");
    c.fund(F, A);
    c.fund(F, B);
    const ua = await linked(A);
    const ub = await linked(B);
    assert.deepEqual(rf(await resolvePendingRoots(db, c, { now: NOW, whitelist: new Set() })), { resolved: 2, failed: 0 });
    assert.equal((await row(A)).root, F);
    const pairs = await sharedRoots(db);
    assert.deepEqual(pairs.map((p) => [[p.a, p.b].sort().join("|"), p.detail]), [[[ua, ub].sort().join("|"), F]]);
    assert.deepEqual(rf(await resolvePendingRoots(db, c, { now: NOW, whitelist: new Set() })), { resolved: 0, failed: 0 }, "nothing left to do");
  });

  test("a first SOL after the link is no edge (GS §8.2: anyone can dust a known address), only the dossier's hint", async () => {
    const c = new FakeChain();
    const A = addr("La");
    const B = addr("Lb");
    const F = addr("Dust");
    c.fund(F, A); // block time 1 s
    c.fund(F, B); // block time 2 s
    const ua = await linked(A);
    const ub = await linked(B);
    // A was linked before its first SOL came, B after it.
    await db.execute(sql`update users set wallet_linked_at = to_timestamp(0.5) where id = ${ua}`);
    await db.execute(sql`update users set wallet_linked_at = to_timestamp(10) where id = ${ub}`);
    await resolvePendingRoots(db, c, { now: NOW, whitelist: new Set() });
    assert.equal((await row(A)).root, F, "the walk is stored all the same");
    assert.deepEqual(await sharedRoots(db), [], "A's path does not count: its first SOL came after the link");
    const late = await lateFundingPairs(db, [ua]);
    assert.deepEqual(late.map((p) => [[p.a, p.b].sort().join("|"), p.detail]), [[[ua, ub].sort().join("|"), F]]);
    assert.deepEqual(await lateFundingPairs(db, [randomUUID()]), [], "only pairs touching the asked accounts");
    await db.execute(sql`update users set wallet_linked_at = to_timestamp(10) where id = ${ua}`);
    assert.equal((await sharedRoots(db)).length, 1, "both funded before their link: an edge");
    assert.deepEqual(await lateFundingPairs(db, [ua]), []);
  });

  test("an RPC failure marks the row failed and is retried until MAX_ATTEMPTS", async () => {
    const c = new FakeChain();
    const W = addr("Rf");
    await linked(W);
    c.fail = true;
    for (let i = 0; i < MAX_ATTEMPTS; i++) assert.deepEqual(rf(await resolvePendingRoots(db, c, { now: NOW })), { resolved: 0, failed: 1 });
    const r = await row(W);
    assert.equal(r.status, "failed");
    assert.equal(r.attempts, MAX_ATTEMPTS);
    assert.match(r.last_error!, /429/);
    assert.deepEqual(rf(await resolvePendingRoots(db, c, { now: NOW })), { resolved: 0, failed: 0 }, "given up");
  });

  test("a wallet linked before its first SOL is re-checked with backoff and resolves once funded", async () => {
    const c = new FakeChain();
    const W = addr("Alt");
    const F = addr("Main");
    await linked(W);
    await resolvePendingRoots(db, c, { now: NOW, whitelist: new Set() });
    assert.deepEqual(await row(W), { status: "unknown", attempts: 1, root: null, last_error: null });
    assert.deepEqual(rf(await resolvePendingRoots(db, c, { now: at(0.5), whitelist: new Set() })), { resolved: 0, failed: 0 }, "not due before a day");
    assert.deepEqual(rf(await resolvePendingRoots(db, c, { now: at(1), whitelist: new Set() })), { resolved: 1, failed: 0 }, "due after 1 day");
    assert.equal((await row(W)).attempts, 2);
    assert.deepEqual(rf(await resolvePendingRoots(db, c, { now: at(2.5), whitelist: new Set() })), { resolved: 0, failed: 0 }, "next one 2 days after");
    c.fund(F, W);
    assert.deepEqual(rf(await resolvePendingRoots(db, c, { now: at(3), whitelist: new Set() })), { resolved: 1, failed: 0 });
    const r = await row(W);
    assert.equal(r.status, "resolved");
    assert.equal(r.root, F);
  });

  test("unknown checks stop at UNKNOWN_MAX_ATTEMPTS; a history too long is final at once", async () => {
    const c = new FakeChain();
    const W = addr("Never");
    await linked(W);
    let t = 0;
    for (let i = 0; i < UNKNOWN_MAX_ATTEMPTS + 2; i++) {
      await resolvePendingRoots(db, c, { now: at(t), whitelist: new Set() });
      t += 2 ** i + 0.01;
    }
    assert.equal((await row(W)).attempts, UNKNOWN_MAX_ATTEMPTS);
    const busy = addr("Busy");
    c.noise(busy, MAX_PAGES * 1000);
    await linked(busy);
    await resolvePendingRoots(db, c, { now: at(t), whitelist: new Set() });
    const r = await row(busy);
    assert.deepEqual([r.status, r.attempts, r.last_error], ["unknown", UNKNOWN_MAX_ATTEMPTS, "too_old"]);
    assert.deepEqual(rf(await resolvePendingRoots(db, c, { now: at(t + 400), whitelist: new Set() })), { resolved: 0, failed: 0 });
  });

  test("pending rows go before due re-checks within the batch limit", async () => {
    const c = new FakeChain();
    const old = addr("Old");
    await linked(old);
    await resolvePendingRoots(db, c, { now: NOW, whitelist: new Set() });
    const fresh = addr("New");
    await linked(fresh);
    await resolvePendingRoots(db, c, { now: at(5), whitelist: new Set(), limit: 1 });
    assert.equal((await row(fresh)).attempts, 1);
    assert.equal((await row(old)).attempts, 1, "the due re-check waits for the next batch");
  });

  test("a run resolves a few wallets at once and stops starting new ones at its deadline; `left` counts the rest", async () => {
    const c = new FakeChain();
    const F = addr("Fx");
    const ws = Array.from({ length: 12 }, (_, i) => addr(`W${i}x`));
    for (const w of ws) {
      c.fund(F, w);
      await linked(w);
    }
    // A slow RPC: count how many walks run at the same time.
    let running = 0;
    let peak = 0;
    const slow: RootRpc = {
      getSignaturesForAddress: async (a, o) => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 5));
        running--;
        return c.getSignaturesForAddress(a, o);
      },
      getTransaction: (sig) => c.getTransaction(sig),
    };
    let clock = 0;
    const r = await resolvePendingRoots(db, slow, { now: NOW, whitelist: new Set(), concurrency: 3, deadline: 6, clock: () => clock++ });
    assert.ok(peak <= 3 && peak >= 2, `peak ${peak}`);
    assert.ok(r.resolved < ws.length, "the deadline stopped the run early");
    assert.equal(r.left, ws.length - r.resolved);
    const all = await resolvePendingRoots(db, slow, { now: NOW, whitelist: new Set(), concurrency: 4 });
    assert.equal(all.left, 0);
  });

  test("a wallet is resolved right when it is linked; a second call does nothing", async () => {
    const c = new FakeChain();
    const W = addr("Now");
    const F = addr("Src");
    c.fund(F, W);
    await linked(W);
    assert.equal(await resolveWalletRoot(db, c, W, NOW), true);
    assert.equal((await row(W)).root, F);
    assert.equal(await resolveWalletRoot(db, c, W, NOW), false, "already resolved");
    const broken: RootRpc = { getSignaturesForAddress: async () => { throw new Error("down"); }, getTransaction: async () => null };
    const X = addr("Down");
    await linked(X);
    assert.equal(await resolveWalletRoot(db, broken, X, NOW), false, "never throws; the cron retries");
    assert.equal((await row(X)).status, "failed");
  });
});

describe("createRootRpc (mainnet JSON-RPC)", () => {
  function fakeFetch(answer: (body: { method: string; params: unknown[] }) => { status?: number; json: unknown }) {
    const seen: Array<{ method: string; params: unknown[] }> = [];
    const f = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
      seen.push(body);
      const a = answer(body);
      return new Response(JSON.stringify(a.json), { status: a.status ?? 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    return { f, seen };
  }

  test("getSignaturesForAddress: limit clamped to 1…1000, before passed on, confirmed; rows normalised", async () => {
    const { f, seen } = fakeFetch(() => ({ json: { jsonrpc: "2.0", id: 1, result: [{ signature: "s1", slot: 9, err: null, blockTime: 5 }, { slot: 1 }, null, { signature: "s2", err: { x: 1 } }] } }));
    const rpc = createRootRpc("http://rpc", { fetchImpl: f });
    const r = await rpc.getSignaturesForAddress("W", { before: "b0", limit: 5000 });
    assert.deepEqual(r, [
      { signature: "s1", slot: 9, err: null, blockTime: 5 },
      { signature: "s2", slot: 0, err: { x: 1 }, blockTime: null },
    ]);
    assert.deepEqual(seen[0], { method: "getSignaturesForAddress", params: ["W", { limit: 1000, commitment: "confirmed", before: "b0" }], jsonrpc: "2.0", id: 1 } as unknown as typeof seen[0]);
    await rpc.getSignaturesForAddress("W", { limit: 0 });
    assert.deepEqual(seen[1]!.params, ["W", { limit: 1, commitment: "confirmed" }]);
  });

  test("getTransaction asks for jsonParsed v0; errors surface as PayRpcError", async () => {
    const { f, seen } = fakeFetch((b) => (b.method === "getTransaction" ? { json: { result: { ok: 1 } } } : { json: { result: "nope" } }));
    const rpc = createRootRpc("http://rpc", { fetchImpl: f });
    assert.deepEqual(await rpc.getTransaction("s1"), { ok: 1 });
    assert.deepEqual(seen[0]!.params, ["s1", { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
    await assert.rejects(rpc.getSignaturesForAddress("W"), (e: unknown) => e instanceof PayRpcError && /no list/.test(e.message));
    const http = createRootRpc("http://rpc", { fetchImpl: fakeFetch(() => ({ status: 429, json: {} })).f });
    await assert.rejects(http.getTransaction("s"), (e: unknown) => e instanceof PayRpcError && /HTTP 429/.test(e.message));
    const rpcErr = createRootRpc("http://rpc", { fetchImpl: fakeFetch(() => ({ json: { error: { code: -32009, message: "slot skipped" } } })).f });
    await assert.rejects(rpcErr.getTransaction("s"), (e: unknown) => e instanceof PayRpcError && /slot skipped/.test(e.message));
  });
});
