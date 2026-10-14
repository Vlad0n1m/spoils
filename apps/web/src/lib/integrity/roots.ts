import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import type { Db } from "../inventory/db";
import type { RootRpc, SignatureInfo } from "../spoils-pay/rpc";

/**
 * Funding roots of linked wallets (GS §8.2, the strongest signal a third party cannot fake): for a
 * wallet, the source of its FIRST incoming SOL, then that source's own first funder, up to
 * INTEGRITY.ROOT_HOPS hops. Exchanges and known hot wallets (INTEGRITY_ROOT_WHITELIST, comma-separated
 * addresses) stop the walk: thousands of players are funded by one exchange and that says nothing.
 * Two accounts whose walks meet (a shared funder, or one wallet funding the other) get a `wallet_root`
 * edge (graph.ts).
 *
 * Mainnet reads through the payment rails' RPC (spoils-pay/rpc.ts createRootRpc); tests pass fixtures.
 * The cron resolves a bounded batch per run: `pending` first, `failed` retried up to MAX_ATTEMPTS, and
 * `unknown` (no incoming SOL yet — a fresh alt wallet is usually linked before it is funded) re-checked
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
    if ((p.type === "transfer" || p.type === "transferWithSeed") && info.destination === address && typeof info.source === "string") {
      return info.source !== address ? info.source : null;
    }
    if ((p.type === "createAccount" || p.type === "createAccountWithSeed") && info.newAccount === address && typeof info.source === "string") {
      return info.source !== address ? info.source : null;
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

/** The first funder of an address (its first incoming SOL), or null when none is found. */
export async function firstFunder(rpc: RootRpc, address: string): Promise<{ wallet: string; sig: string } | null | "too_old"> {
  const oldest = await oldestSignatures(rpc, address);
  if (oldest === null) return "too_old";
  let tried = 0;
  for (const s of oldest) {
    if (s.err) continue;
    if (tried++ >= MAX_FIRST_TXS) break;
    const tx = await rpc.getTransaction(s.signature);
    const from = incomingSolFrom(tx, address);
    if (from) return { wallet: from, sig: s.signature };
  }
  return null;
}

export interface RootResult {
  status: "resolved" | "whitelisted" | "unknown";
  /** The wallet's own history was too long to find its first transaction: re-checking will not help. */
  tooOld?: boolean;
  /** Funders, nearest first (whitelisted ones excluded: the walk stops before them). */
  path: Array<{ wallet: string; sig: string }>;
  root: string | null;
  firstSig: string | null;
}

/** Walks a wallet's funders back INTEGRITY.ROOT_HOPS hops (pure over the RPC). */
export async function resolveRoot(rpc: RootRpc, wallet: string, whitelist: ReadonlySet<string>): Promise<RootResult> {
  const path: Array<{ wallet: string; sig: string }> = [];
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

/**
 * One cron batch: queue every linked wallet without a row, then resolve up to `limit` wallets — pending
 * first, then failed (below MAX_ATTEMPTS) and due unknown ones (below UNKNOWN_MAX_ATTEMPTS, checked
 * 2^(attempts−1) days ago or earlier), fewest attempts first. An RPC failure marks the row `failed` with
 * the error and counts an attempt. Returns how many rows were resolved and failed.
 */
export async function resolvePendingRoots(
  db: Db,
  rpc: RootRpc,
  opts: { limit?: number; whitelist?: ReadonlySet<string>; now?: Date } = {},
): Promise<{ resolved: number; failed: number }> {
  const now = opts.now ?? new Date();
  const whitelist = opts.whitelist ?? rootWhitelist();
  await db.execute(sql`
    insert into wallet_roots (wallet, created_at)
    select distinct wallet_pubkey, ${now}::timestamptz from users where wallet_pubkey is not null
    on conflict (wallet) do nothing`);
  const todo = await db.execute<{ wallet: string }>(sql`
    select wallet from wallet_roots
    where status = 'pending' or (status = 'failed' and attempts < ${MAX_ATTEMPTS})
      or (status = 'unknown' and attempts < ${UNKNOWN_MAX_ATTEMPTS}
        and coalesce(checked_at, created_at) + power(2, greatest(attempts - 1, 0)) * interval '1 day' <= ${now})
    order by (status = 'pending') desc, attempts, created_at limit ${Math.max(1, Math.min(200, opts.limit ?? 20))}`);
  let resolved = 0;
  let failed = 0;
  for (const { wallet } of todo.rows) {
    try {
      const r = await resolveRoot(rpc, wallet, whitelist);
      await db.execute(sql`
        update wallet_roots set status = ${r.status}, path = ${JSON.stringify(r.path)}::jsonb, root = ${r.root}, first_sig = ${r.firstSig},
          attempts = ${r.tooOld ? sql`greatest(attempts + 1, ${UNKNOWN_MAX_ATTEMPTS})` : sql`attempts + 1`},
          last_error = ${r.tooOld ? "too_old" : null}, checked_at = ${now}
        where wallet = ${wallet}`);
      resolved++;
    } catch (e) {
      await db.execute(sql`
        update wallet_roots set status = 'failed', attempts = attempts + 1, last_error = ${String(e instanceof Error ? e.message : e).slice(0, 300)},
          checked_at = ${now}
        where wallet = ${wallet}`);
      failed++;
    }
  }
  return { resolved, failed };
}

/**
 * A funder shared by more accounts than this is an exchange or a faucet missing from the whitelist, not
 * one person: no edges from it (the admin Links tab lists such addresses to whitelist).
 */
export const MAX_ACCOUNTS_PER_FUNDER = 50;

/**
 * Pairs of accounts whose wallets' funding walks meet: a funder in both paths, or one account's wallet
 * in the other's path (own wallets are unique, so two accounts can only meet on a funder). `detail` names
 * the shared address (a public chain address, not a secret).
 */
export async function sharedRoots(db: Pick<Db, "execute">): Promise<Array<{ a: string; b: string; detail: string }>> {
  const r = await db.execute<{ a: string; b: string; detail: string }>(sql`
    with w as (
      select u.id as user_id, u.wallet_pubkey as wallet, r.path from users u join wallet_roots r on r.wallet = u.wallet_pubkey
      where u.wallet_pubkey is not null and r.status = 'resolved'
    ), nodes as (
      select user_id, wallet as addr from w
      union
      select w.user_id, p->>'wallet' from w cross join lateral jsonb_array_elements(w.path) p
    ), crowd as (
      select addr from nodes group by addr having count(*) between 2 and ${MAX_ACCOUNTS_PER_FUNDER}
    )
    select x.user_id::text as a, y.user_id::text as b, min(x.addr) as detail
    from nodes x
    join crowd c on c.addr = x.addr
    join nodes y on y.addr = x.addr and y.user_id > x.user_id
    group by x.user_id, y.user_id`);
  return r.rows;
}

/** Funders shared by more than MAX_ACCOUNTS_PER_FUNDER accounts (candidates for INTEGRITY_ROOT_WHITELIST). */
export async function crowdedFunders(db: Pick<Db, "execute">): Promise<Array<{ addr: string; accounts: number }>> {
  const r = await db.execute<{ addr: string; accounts: number }>(sql`
    select p->>'wallet' as addr, count(distinct u.id)::int as accounts
    from users u join wallet_roots r on r.wallet = u.wallet_pubkey cross join lateral jsonb_array_elements(r.path) p
    where r.status = 'resolved'
    group by 1 having count(distinct u.id) > ${MAX_ACCOUNTS_PER_FUNDER}
    order by 2 desc limit 50`);
  return r.rows.map((x) => ({ addr: x.addr, accounts: Number(x.accounts) }));
}
