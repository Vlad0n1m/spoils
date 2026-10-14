/**
 * What the season end's admin routes share (WP-16, /api/admin/season/{review,finalize,approve,payout-manifest}): the
 * season under review, amounts typed in whole SPOILS, the chain reads a batch needs (blockhash, height, the pool's
 * balance, a signature's status — read-only; nothing is ever sent from the server), and the Russian messages.
 *
 * Env (names only, GS §7.5): SPOILS_SEASON_POOL_WALLET — the pool wallet that pays (lib/spoils-pay/config.ts);
 * SEASON_NFT_COLLECTION — the prize collection (Metaplex Core, created by Vlad); SEASON_NFT_AUTHORITY — its update
 * authority (Vlad's wallet, it signs every mint); SEASON_PAYOUT_RPC_URL — the cluster the batches are built for
 * (default the payment rails' mainnet RPC; a devnet URL for the T−14 dry run).
 */
import { SPOILS_BASE, SPOILS_DECIMALS, isBase58Address } from "../spoils-pay/rules";
import { payRpcUrl } from "../spoils-pay/config";
import { createPayRpc, type PayRpc } from "../spoils-pay/rpc";
import type { Db } from "../inventory/db";
import { listSeasons, type SeasonInfo } from "./config";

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

/** A signature Vlad reports as sent: confirmed on the cluster without an error. */
export async function confirmedOnChain(rpc: PayRpc, signature: string): Promise<boolean> {
  try {
    const s = await rpc.getSignatureStatus(signature);
    return !!s && s.err === null && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized");
  } catch {
    return false;
  }
}

export const REVIEW_MESSAGE: Record<string, string> = {
  not_in_review: "Проверка идёт с конца сезона до Final.",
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
  bad_signature: "Подпись не найдена в сети или не подтверждена (или это не подпись).",
  signature_mismatch: "Выплата уже отмечена отправленной другой подписью.",
  no_cosmetic: "Для этого сезона нет косметики в каталоге (grant season).",
  nothing: "Нечего собирать: нет одобренных выплат вне живых пачек.",
  pool_short: "В кошельке фонда меньше SPOILS, чем платит пачка.",
  no_config: "Не заданы кошелёк фонда / коллекция NFT / authority (env).",
};
