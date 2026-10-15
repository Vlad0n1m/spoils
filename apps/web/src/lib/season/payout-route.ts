/**
 * What the season end's admin routes share (WP-16, /api/admin/season/{review,finalize,approve,payout-manifest}): the
 * season under review, amounts typed in whole SPOILS, the chain reads a batch needs (blockhash, height, the pool's
 * balance, a payout transaction read back to check it is the batch's — read-only; nothing is ever sent from the
 * server), and the Russian messages.
 *
 * Env (names only, GS §7.5): SPOILS_SEASON_POOL_WALLET — the pool wallet that pays (lib/spoils-pay/config.ts);
 * SEASON_NFT_COLLECTION — the prize collection (Metaplex Core, created by Vlad); SEASON_NFT_AUTHORITY — its update
 * authority (Vlad's wallet, it signs every mint); SEASON_PAYOUT_RPC_URL — the cluster the batches are built for
 * (default the payment rails' mainnet RPC; a devnet URL for the T−14 dry run).
 */
import { SPOILS_BASE, SPOILS_DECIMALS, isBase58Address } from "../spoils-pay/rules";
import { payRpcUrl, spoilsPayConfig, type SpoilsPayConfig } from "../spoils-pay/config";
import { createPayRpc, type PayRpc } from "../spoils-pay/rpc";
import type { Db } from "../inventory/db";
import { listSeasons, type SeasonInfo } from "./config";
import type { BatchLanding, ExpiredBatch, PayoutChain } from "./payout";

type EnvSource = Readonly<Record<string, string | undefined>>;
const val = (v: string | undefined) => (v && v.trim() ? v.trim() : undefined);

/** The season of the end routes: `id` when given, else the latest non-preseason season whose end has passed. */
export async function endSeason(db: Pick<Db, "execute">, now: number, id?: string | null): Promise<SeasonInfo | null> {
  const all = (await listSeasons(db)).filter((s) => !s.preseason && s.endsAt !== null);
  if (id) return all.find((s) => s.pointsId === id) ?? null;
  return all.filter((s) => s.endsAt! <= now).at(-1) ?? null;
}

/** "1250.5" whole SPOILS → base units (≤ SPOILS_DECIMALS decimals); null for anything else (negative included). */
export function parseSpoils(v: unknown): bigint | null {
  const t = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  const m = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(t);
  if (!m) return null;
  return BigInt(m[1]!) * SPOILS_BASE + BigInt((m[2] ?? "").padEnd(SPOILS_DECIMALS, "0") || "0");
}

export interface PayoutChainConfig {
  rpcUrl: string;
  collection: string | null;
  authority: string | null;
}

export function payoutChainConfig(env: EnvSource = process.env): PayoutChainConfig {
  const collection = val(env.SEASON_NFT_COLLECTION);
  const authority = val(env.SEASON_NFT_AUTHORITY);
  return {
    rpcUrl: val(env.SEASON_PAYOUT_RPC_URL) ?? payRpcUrl(env),
    collection: isBase58Address(collection) ? collection : null,
    authority: isBase58Address(authority) ? authority : null,
  };
}

/** The read-only chain calls of a batch: a fresh blockhash, the current height (a live batch is never rebuilt). */
export async function batchChain(rpc: PayRpc): Promise<{ blockhash: string; lastValidBlockHeight: number; currentHeight: number }> {
  const [bh, height] = await Promise.all([rpc.getLatestBlockhash(), rpc.getBlockHeight()]);
  return { ...bh, currentHeight: height };
}

export function payoutRpc(cfg: PayoutChainConfig): PayRpc {
  return createPayRpc(cfg.rpcUrl, { timeoutMs: 8_000 });
}

/**
 * What a payout transaction is checked against (recordSent, reconcileBatches → checkBatchTx): the cluster's
 * getTransaction (jsonParsed, `confirmed`; null — not known or not confirmed yet: the admin page asks again, and if it
 * never confirms, reconcileBatches decides the batch once its blockhash expired), the pool wallet, the SPOILS mint and
 * the prize collection.
 */
export function payoutChain(cfg: PayoutChainConfig, rpc: PayRpc, pay: SpoilsPayConfig = spoilsPayConfig()): PayoutChain {
  return { fetchTx: (sig) => rpc.getTransaction(sig), pool: pay.wallets?.pool ?? null, mint: pay.mint, decimals: pay.decimals, collection: cfg.collection };
}

/** The explorer cluster of the payout RPC (a devnet dry run links its transactions to devnet, not mainnet). */
export type ExplorerCluster = "mainnet" | "devnet" | "testnet";

export function explorerCluster(rpcUrl: string = payoutChainConfig().rpcUrl): ExplorerCluster {
  return /devnet/i.test(rpcUrl) ? "devnet" : /testnet/i.test(rpcUrl) ? "testnet" : "mainnet";
}

/**
 * The payout RPC as an admin page or a response may show it: the host only. A keyed endpoint carries its key in the
 * query (`?api-key=`) or the path, and the key is a secret (env, never on a page — CLAUDE.md).
 */
export function rpcLabel(rpcUrl: string): string {
  try {
    return new URL(rpcUrl).host || "?";
  } catch {
    return "?";
  }
}

/** A transaction on Solscan, on the payout cluster. */
export function txExplorerUrl(signature: string, cluster: ExplorerCluster): string {
  return `https://solscan.io/tx/${encodeURIComponent(signature)}${cluster === "mainnet" ? "" : `?cluster=${cluster}`}`;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);

/** One JSON-RPC read (plain fetch, like lib/spoils-pay/rpc.ts; read-only methods only). */
async function rpcRead(url: string, method: "getSignaturesForAddress", params: unknown[], timeoutMs = 8_000): Promise<unknown> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: ctl.signal,
      cache: "no-store",
    });
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
    const body = obj(await res.json());
    const err = obj(body?.error);
    if (!body || err) throw new Error(`${method}: ${String(err?.message ?? "malformed body")}`.slice(0, 300));
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

/** One signature of an address with its memo (getSignaturesForAddress, `confirmed`), newest first. */
interface SigEntry {
  signature: string;
  err: unknown;
  memo: string | null;
  blockTime: number | null;
}

async function signaturesOf(url: string, address: string, o: { before?: string; limit: number }): Promise<SigEntry[]> {
  const r = await rpcRead(url, "getSignaturesForAddress", [address, { limit: o.limit, commitment: "confirmed", ...(o.before ? { before: o.before } : {}) }]);
  if (!Array.isArray(r)) throw new Error("getSignaturesForAddress: no list");
  return r
    .map((e) => obj(e))
    .filter((e): e is Obj => !!e && typeof e.signature === "string")
    .map((e) => ({ signature: e.signature as string, err: e.err ?? null, memo: typeof e.memo === "string" ? e.memo : null, blockTime: typeof e.blockTime === "number" ? e.blockTime : null }));
}

/** The memos of a transaction as getSignaturesForAddress joins them: `[len] text; [len] text`. */
export function memosOf(field: string | null): string[] {
  if (!field) return [];
  return field.split("; ").map((m) => m.replace(/^\[\d+\] /, ""));
}

/** How far back the SPOILS lookup reads the pool wallet: pages of 1 000, and a margin before the batch was built. */
const LOOKUP_PAGES = 20;
const LOOKUP_MARGIN_MS = 15 * 60_000;

/**
 * The chain lookup of reconcileBatches (read-only): SPOILS — the pool wallet's successful transactions back to the
 * batch's build time (minus a margin), every one carrying a memo of the batch; NFT — each new asset's successful
 * transactions. Candidates only: reconcileBatches reads each and keeps the one checkBatchTx accepts (anyone can write a
 * memo or touch an asset account). Throws when the history cannot be read back far enough: the batch then stays as it is.
 */
export function batchLookup(rpcUrl: string, pool: string | null): (b: ExpiredBatch) => Promise<BatchLanding> {
  return async (b) => {
    const out: BatchLanding = new Map();
    if (b.kind === "spoils") {
      if (!pool) throw new Error("batch lookup: no pool wallet");
      if (b.builtAt === null) throw new Error(`batch lookup: ${b.batchId} has no build time`);
      const floor = (b.builtAt - LOOKUP_MARGIN_MS) / 1000;
      let before: string | undefined;
      for (let page = 0; page < LOOKUP_PAGES; page++) {
        const xs = await signaturesOf(rpcUrl, pool, { before, limit: 1000 });
        for (const x of xs) {
          if (x.err !== null) continue;
          for (const memo of memosOf(x.memo)) if (b.memos.has(memo)) out.set(memo, [...(out.get(memo) ?? []), x.signature]);
        }
        const last = xs.at(-1);
        if (!last || xs.length < 1000 || (last.blockTime !== null && last.blockTime < floor)) return out;
        before = last.signature;
      }
      throw new Error(`batch lookup: the pool wallet's history past ${LOOKUP_PAGES} pages`);
    }
    for (const asset of b.assets.keys()) {
      const xs = await signaturesOf(rpcUrl, asset, { limit: 20 });
      // Newest first: the oldest successful one is the creation — checked first.
      const ok = xs.filter((x) => x.err === null).reverse();
      if (ok.length) out.set(asset, ok.map((x) => x.signature));
    }
    return out;
  };
}

export const REVIEW_MESSAGE: Record<string, string> = {
  not_in_review: "Проверка идёт с конца сезона до Final.",
  not_draft: "Черновик пересчитывается только до Provisional: итоги уже Provisional или Final. Изменить Provisional можно снятием или возвратом гильдии.",
  bad_guild: "Нужен id гильдии с доски сезона.",
  bad_check: "Этого пункта нет в чек-листе этого места (GS §7.4, reviewChecksFor).",
  not_placed: "Гильдия не на призовом месте 1–10.",
  bad_rule: "Правило — номер вида Z-9, A-14.",
  needs_flag: "Снятие гильдии (кроме Z-9) — только по подтверждённому флагу этой гильдии.",
  flag_not_theirs: "Флаг не про эту гильдию.",
  flag_not_confirmed: "Флаг не подтверждён (confirmed).",
  guild_sanction: "Санкция против гильдии целиком требует A-14: участие её стороны (лидер или офицер, либо ≥ 3 участника с подтверждёнными флагами) и улика с её стороны.",
  not_sister: "Подтверждённой пары Z-9, где сестра стоит выше, нет.",
  not_removed: "Гильдия не снята.",
  no_replays: "Ни у одной сессии гильдии не осталось реплея (п. 7): ✓ — только с заметкой, почему смотреть нечего.",
  final: "Сезон уже Final.",
};

export const FINAL_MESSAGE: Record<string, string> = {
  no_season: "Нет сезона с концом.",
  too_early: "Рано: Provisional — с T+5 д, Final — с T+8 д.",
  review_incomplete: "Чек-лист проверки заполнен не у всех гильдий топ-10 (или сестра Z-9 не снята).",
  not_provisional: "Сначала Provisional.",
  appeal_window: "Идёт окно апелляций (72 ч после Provisional).",
  open_appeals: "Есть открытые апелляции участников гильдий с наградой.",
  already_final: "Сезон уже Final.",
  mismatch: "Два расчёта манифеста дали разный хэш — выплата запрещена.",
  over_fund: "Сумма выплат не сходится с фондом.",
  bad_fund: "Добавка к фонду: неотрицательная сумма в SPOILS и публичная причина.",
};

export const PAYOUT_MESSAGE: Record<string, string> = {
  not_found: "Таких выплат нет.",
  bad_status: "Статус выплаты не позволяет это действие.",
  not_screened: "Подтвердите проверку кошельков по санкционным спискам (screened: true, GS §7.6).",
  still_held: "Причина удержания ещё действует.",
  in_batch: "Выплата в живой пачке: дождитесь её подписи или истечения blockhash.",
  bad_signature: "Это не подпись транзакции Solana и не idos:<ref>.",
  pending: "Транзакция ещё не подтверждена в сети — страница спросит снова.",
  tx_failed: "Транзакция попала в сеть с ошибкой — выплаты не отправлены; пачка сверится с сетью при следующей сборке.",
  tx_mismatch: "Эта подпись — не транзакция этих выплат: нет перевода фонда на их кошельки с мемо пачки (SPOILS) или создания их ассетов в коллекции (NFT).",
  not_in_batch: "Выплата не в пачке: отметить подписью можно только строки собранной пачки (iDos — idos:<ref>).",
  not_one_tx: "Одна подпись — одна транзакция: выбраны строки разных транзакций или пачек.",
  no_chain: "Нет настроек сети для проверки подписи (кошелёк фонда / коллекция NFT, env).",
  needs_note: "Укажите причину.",
  signature_mismatch: "Выплата уже отмечена отправленной другой подписью.",
  no_cosmetic: "Для этого сезона нет косметики в каталоге (grant season).",
  nothing: "Нечего собирать: нет одобренных выплат вне пачек (живая пачка ждёт подписи или истечения blockhash, потом сверяется с сетью).",
  chain_unavailable: "Не удалось сверить истёкшие пачки с сетью — ничего не собрано, повторите.",
  pool_short: "В кошельке фонда меньше SPOILS, чем платит пачка.",
  no_config: "Не заданы кошелёк фонда / коллекция NFT / authority (env).",
};

/** Why a row is held, for the admin (season_payouts.hold_reason). */
export const HOLD_MESSAGE: Record<string, string> = {
  no_dest: "у игрока нет адреса выплаты",
  dest_not_current: "адрес выплаты не совпадает с привязкой",
  payout_dest_flag: "открыт флаг Z-6 (смена адреса после T−14) — проверьте флаг",
  no_wallet: "у игрока нет Solana-кошелька для NFT",
  late_wallet: "кошелёк NFT привязан после T−14: проверьте его и снимите удержание ещё раз — это и есть ручная проверка",
  dest_changed: "адрес выплаты сменился после Final (кошелёк NFT — после одобрения): проверьте новый и снимите удержание ещё раз — это и есть ручная проверка",
  manual: "ручное удержание",
};
