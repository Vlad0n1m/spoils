import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import type { Db } from "../inventory/db";
import type { RootRpc, SignatureInfo } from "../spoils-pay/rpc";
import { CROWD_LIST, type Crowd } from "./signals";

/**
 * Funding roots of linked wallets (GS §8.2, the strongest signal a third party cannot fake): for a
 * wallet, the source of its FIRST incoming SOL, then that source's own first funder, up to
 * INTEGRITY.ROOT_HOPS hops. Exchanges and known hot wallets (INTEGRITY_ROOT_WHITELIST, comma-separated
 * addresses) stop the walk: thousands of players are funded by one exchange and that says nothing.
 * Two accounts whose walks meet (a shared funder, or one wallet funding the other) get a `wallet_root`
 * edge (graph.ts) — only when the wallet's first SOL came BEFORE it was linked (GS §8.2: once linked, the
 * address is known, and anyone could send an empty one dust first and "fund" it). A first SOL after the
 * link (path[0].at > users.wallet_linked_at) is kept and shown to the reviewer as a weak hint
 * (lateFundingPairs, the guild dossier), never an edge. An unknown time (no blockTime, no link time)
 * counts as before.
 *
 * Mainnet reads through the payment rails' RPC (spoils-pay/rpc.ts createRootRpc); tests pass fixtures.
 * A wallet is resolved right after it is linked, and the hourly cron `integrity-roots` works the queue
 * within its time budget: `pending` first, `failed` retried up to MAX_ATTEMPTS, and
 * `unknown` (no incoming SOL yet — a fresh alt wallet is usually linked before it is funded; its first SOL
 * then is a weak hint only, see above) re-checked
 * 1, 2, 4… days after each check up to UNKNOWN_MAX_ATTEMPTS (about two months); a wallet whose history is
 * too long to reach its first transaction (MAX_PAGES) is final at once — waiting only makes it longer.
 */

export const MAX_ATTEMPTS = 5;
/** Checks of an `unknown` wallet in all (backoff 2^(attempts−1) days between them). */
export const UNKNOWN_MAX_ATTEMPTS = 7;
/** Signature pages read backwards per address before giving up on finding its first transaction. */
export const MAX_PAGES = 5;
/** Oldest transactions read to find the first incoming SOL. */
const MAX_FIRST_TXS = 8;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);

/**
 * The funder of `address` in a jsonParsed transaction: the source of a system transfer (or the funder
 * of a createAccount / createAccountWithSeed) that sends it lamports. Inner instructions count too
 * (a program that forwards SOL). null when the transaction sends it no SOL or failed.
 */
export function incomingSolFrom(tx: unknown, address: string): string | null {
  const t = obj(tx);
  const meta = obj(t?.meta);
  if (!t || (meta && meta.err)) return null;
  const msg = obj(obj(t.transaction)?.message);
  const top = Array.isArray(msg?.instructions) ? (msg!.instructions as unknown[]) : [];
  const inner = Array.isArray(meta?.innerInstructions)
    ? (meta!.innerInstructions as unknown[]).flatMap((g) => (Array.isArray(obj(g)?.instructions) ? (obj(g)!.instructions as unknown[]) : []))
    : [];
  for (const ix of [...top, ...inner]) {
    const p = obj(obj(ix)?.parsed);
    if (obj(ix)?.program !== "system" || !p) continue;
    const info = obj(p.info);
    if (!info) continue;
    const lamports = Number(info.lamports ?? 0);
    if (!(lamports > 0)) continue;
    // A transfer to itself funds nothing: the next instruction may still be the real incoming SOL.
    if ((p.type === "transfer" || p.type === "transferWithSeed") && info.destination === address && typeof info.source === "string") {
      if (info.source !== address) return info.source;
      continue;
    }
    if ((p.type === "createAccount" || p.type === "createAccountWithSeed") && info.newAccount === address && typeof info.source === "string") {
      if (info.source !== address) return info.source;
    }
  }
  return null;
}

/** The oldest signatures of an address (the last page read backwards), oldest first; null past MAX_PAGES. */
export async function oldestSignatures(rpc: RootRpc, address: string, maxPages = MAX_PAGES): Promise<SignatureInfo[] | null> {
  let before: string | undefined;
  let last: SignatureInfo[] = [];
  for (let page = 0; page < maxPages; page++) {
    const sigs = await rpc.getSignaturesForAddress(address, { before, limit: 1000 });
    if (sigs.length === 0) return [...last].reverse();
    last = sigs;
    if (sigs.length < 1000) return [...sigs].reverse();
    before = sigs[sigs.length - 1]!.signature;
  }
  return null;
}

/** A funder in a walk: its address, the transaction, and its block time (wall ms; null when the chain has none). */
export interface Funding {
  wallet: string;
  sig: string;
  at: number | null;
}

/** The first funder of an address (its first incoming SOL), or null when none is found. */
export async function firstFunder(rpc: RootRpc, address: string): Promise<Funding | null | "too_old"> {
  const oldest = await oldestSignatures(rpc, address);
  if (oldest === null) return "too_old";
  let tried = 0;
  for (const s of oldest) {
    if (s.err) continue;
    if (tried++ >= MAX_FIRST_TXS) break;
    const tx = await rpc.getTransaction(s.signature);
    const from = incomingSolFrom(tx, address);
    if (from) return { wallet: from, sig: s.signature, at: s.blockTime === null || s.blockTime === undefined ? null : s.blockTime * 1000 };
  }
  return null;
}

export interface RootResult {
  status: "resolved" | "whitelisted" | "unknown";
  /** The wallet's own history was too long to find its first transaction: re-checking will not help. */
  tooOld?: boolean;
  /** Funders, nearest first (whitelisted ones excluded: the walk stops before them). */
  path: Funding[];
  root: string | null;
  firstSig: string | null;
}

/** Walks a wallet's funders back INTEGRITY.ROOT_HOPS hops (pure over the RPC). */
export async function resolveRoot(rpc: RootRpc, wallet: string, whitelist: ReadonlySet<string>): Promise<RootResult> {
  const path: Funding[] = [];
  let cur = wallet;
  let stoppedAtWhitelist = false;
  let tooOld = false;
  for (let hop = 0; hop < INTEGRITY.ROOT_HOPS; hop++) {
    const f = await firstFunder(rpc, cur);
    if (f === "too_old") tooOld = hop === 0;
    if (!f || f === "too_old") break;
    if (whitelist.has(f.wallet)) {
      stoppedAtWhitelist = true;
      break;
    }
    if (f.wallet === wallet || path.some((p) => p.wallet === f.wallet)) break;
    path.push(f);
    cur = f.wallet;
  }
  return {
    status: path.length > 0 ? "resolved" : stoppedAtWhitelist ? "whitelisted" : "unknown",
    ...(tooOld ? { tooOld: true } : {}),
    path,
    root: path.at(-1)?.wallet ?? null,
    firstSig: path[0]?.sig ?? null,
  };
}

export function rootWhitelist(env: Readonly<Record<string, string | undefined>> = process.env): Set<string> {
  return new Set(
    (env.INTEGRITY_ROOT_WHITELIST ?? "")
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter((s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s)),
  );
}

/** Resolves one wallet and stores the result (`failed` with the error on an RPC failure). True when resolved. */
async function resolveOne(db: Pick<Db, "execute">, rpc: RootRpc, wallet: string, whitelist: ReadonlySet<string>, now: Date): Promise<boolean> {
  try {
    const r = await resolveRoot(rpc, wallet, whitelist);
    await db.execute(sql`
      update wallet_roots set status = ${r.status}, path = ${JSON.stringify(r.path)}::jsonb, root = ${r.root}, first_sig = ${r.firstSig},
        attempts = ${r.tooOld ? sql`greatest(attempts + 1, ${UNKNOWN_MAX_ATTEMPTS})` : sql`attempts + 1`},
        last_error = ${r.tooOld ? "too_old" : null}, checked_at = ${now}
      where wallet = ${wallet}`);
    return true;
  } catch (e) {
    await db.execute(sql`
      update wallet_roots set status = 'failed', attempts = attempts + 1, last_error = ${String(e instanceof Error ? e.message : e).slice(0, 300)},
        checked_at = ${now}
      where wallet = ${wallet}`);
    return false;
  }
}

/** Wallets one run takes at most (the queue is ordered: pending first, then the fewest attempts). */
export const ROOTS_BATCH_MAX = 1_000;
/** Wallets resolved at once (each walk is a few dozen sequential RPC reads; the RPC's rate limit bounds this). */
export const ROOTS_CONCURRENCY = 4;

export interface RootsRunOpts {
  limit?: number;
  whitelist?: ReadonlySet<string>;
  now?: Date;
  /** Wall ms after which no new wallet is started (the cron's time budget); the ones running finish. */
  deadline?: number;
  concurrency?: number;
  /** Wall clock (tests). */
  clock?: () => number;
}

/**
 * One run: queue every linked wallet without a row, then resolve up to `limit` wallets — pending first,
 * then failed (below MAX_ATTEMPTS) and due unknown ones (below UNKNOWN_MAX_ATTEMPTS, checked
 * 2^(attempts−1) days ago or earlier), fewest attempts first — `concurrency` at a time, starting no new
 * one after `deadline`. An RPC failure marks the row `failed` with the error and counts an attempt.
 * Runs: the hourly cron `integrity-roots` (its own time budget, so the nightly graph and detectors never
 * wait on the RPC), and one wallet right after it is linked (resolveWalletRoot). Returns how many rows
 * were resolved and failed, and how many are still due.
 */
export async function resolvePendingRoots(db: Db, rpc: RootRpc, opts: RootsRunOpts = {}): Promise<{ resolved: number; failed: number; left: number }> {
  const now = opts.now ?? new Date();
  const clock = opts.clock ?? Date.now;
  const whitelist = opts.whitelist ?? rootWhitelist();
  const limit = Math.max(1, Math.min(ROOTS_BATCH_MAX, Math.floor(opts.limit ?? 200)));
  await db.execute(sql`
    insert into wallet_roots (wallet, created_at)
    select distinct wallet_pubkey, ${now}::timestamptz from users where wallet_pubkey is not null
    on conflict (wallet) do nothing`);
  const due = sql`(status = 'pending' or (status = 'failed' and attempts < ${MAX_ATTEMPTS})
      or (status = 'unknown' and attempts < ${UNKNOWN_MAX_ATTEMPTS}
        and coalesce(checked_at, created_at) + power(2, greatest(attempts - 1, 0)) * interval '1 day' <= ${now}))`;
  const todo = await db.execute<{ wallet: string }>(sql`
    select wallet from wallet_roots where ${due}
    order by (status = 'pending') desc, attempts, created_at limit ${limit}`);
  let resolved = 0;
  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < todo.rows.length && (opts.deadline === undefined || clock() < opts.deadline)) {
      const { wallet } = todo.rows[next++]!;
      if (await resolveOne(db, rpc, wallet, whitelist, now)) resolved++;
      else failed++;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(16, opts.concurrency ?? ROOTS_CONCURRENCY)) }, worker));
  const left = await db.execute<{ n: number }>(sql`select count(*)::int as n from wallet_roots where ${due}`);
  return { resolved, failed, left: Number(left.rows[0]?.n ?? 0) };
}

/**
 * Right after a wallet is linked (POST /api/wallet/link, in `after()`): queue it and resolve it now, so a
 * new wallet does not wait for the next cron. Never throws (the cron retries a failure).
 */
export async function resolveWalletRoot(db: Db, rpc: RootRpc, wallet: string, now: Date = new Date()): Promise<boolean> {
  try {
    const q = await db.execute<{ status: string }>(sql`
      insert into wallet_roots (wallet, created_at) values (${wallet}, ${now})
      on conflict (wallet) do update set wallet = excluded.wallet
      returning status`);
    if (q.rows[0]?.status !== "pending") return false;
    return await resolveOne(db, rpc, wallet, rootWhitelist(), now);
  } catch (e) {
    console.error("[integrity] wallet root at link failed", e instanceof Error ? e.message : e);
    return false;
  }
}

/**
 * Pairs of accounts whose wallets' funding walks meet: a funder in both paths, or one account's wallet
 * in the other's path (own wallets are unique, so two accounts can only meet on a funder). `detail` names
 * the shared address (a public chain address, not a secret). Whitelisted funders never got into a path
 * (resolveRoot stops before them); an address shared by more than INTEGRITY.CROWD.EDGE_MAX accounts gives
 * no pairs (funderCrowds reports it). A wallet's path counts only when its first SOL came before the link
 * (see the header); `any` — every path (lateFundingPairs).
 */
export async function sharedRoots(db: Pick<Db, "execute">, paths: "before_link" | "any" = "before_link"): Promise<Array<{ a: string; b: string; detail: string }>> {
  const r = await db.execute<{ a: string; b: string; detail: string }>(sql`
    with w as (
      select u.id as user_id, r.path,
        (r.path->0->>'at' is null or u.wallet_linked_at is null
          or (r.path->0->>'at')::bigint <= (extract(epoch from u.wallet_linked_at) * 1000)::bigint) as early
      from users u join wallet_roots r on r.wallet = u.wallet_pubkey
      where u.wallet_pubkey is not null and r.status = 'resolved'
    ), nodes as (
      select id as user_id, wallet_pubkey as addr from users where wallet_pubkey is not null
      union
      select w.user_id, p->>'wallet' from w cross join lateral jsonb_array_elements(w.path) p
      ${paths === "any" ? sql`` : sql`where w.early`}
    ), grp as (
      select addr from nodes group by addr having count(*) between 2 and ${INTEGRITY.CROWD.EDGE_MAX}
    )
    select x.user_id::text as a, y.user_id::text as b, min(x.addr) as detail
    from nodes x
    join grp c on c.addr = x.addr
    join nodes y on y.addr = x.addr and y.user_id > x.user_id
    group by x.user_id, y.user_id`);
  return r.rows;
}

/**
 * The weak hint of a first SOL after the link (GS §8.2 counts only the one before): pairs whose walks
 * meet only through such a path, touching one of `ids` (the guild dossier). Never an edge or a flag.
 */
export async function lateFundingPairs(db: Pick<Db, "execute">, ids: readonly string[]): Promise<Array<{ a: string; b: string; detail: string }>> {
  if (ids.length === 0) return [];
  const want = new Set(ids.map((x) => x.toLowerCase()));
  const strict = new Set((await sharedRoots(db)).map((p) => `${p.a}|${p.b}`));
  return (await sharedRoots(db, "any"))
    .filter((p) => !strict.has(`${p.a}|${p.b}`) && (want.has(p.a) || want.has(p.b)))
    .slice(0, 100);
}

/**
 * Funders in the paths of more than INTEGRITY.CROWD.REVIEW_FROM accounts: an exchange or hot wallet to
 * put on INTEGRITY_ROOT_WHITELIST, or a farm's funder to confirm (A-1 `link_crowd`, crowds.ts).
 */
export async function funderCrowds(db: Pick<Db, "execute">): Promise<Crowd[]> {
  const r = await db.execute<{ addr: string; n: number; users: string[] }>(sql`
    select p->>'wallet' as addr, count(distinct u.id)::int as n,
      (array_agg(distinct u.id::text order by u.id::text))[1:${CROWD_LIST}] as users
    from users u join wallet_roots r on r.wallet = u.wallet_pubkey cross join lateral jsonb_array_elements(r.path) p
    where r.status = 'resolved'
    group by 1 having count(distinct u.id) > ${INTEGRITY.CROWD.REVIEW_FROM}
    order by 2 desc`);
  return r.rows.map((x) => ({ kind: "funder" as const, label: x.addr, accounts: Number(x.n), userIds: x.users }));
}

/** Funders shared by more than INTEGRITY.CROWD.REVIEW_FROM accounts (the Links tab: candidates for the whitelist). */
export async function crowdedFunders(db: Pick<Db, "execute">): Promise<Array<{ addr: string; accounts: number }>> {
  return (await funderCrowds(db)).slice(0, 50).map((c) => ({ addr: c.label, accounts: c.accounts }));
}
