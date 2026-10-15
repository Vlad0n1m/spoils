"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import bs58 from "bs58";
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { StandardConnect, type StandardConnectFeature } from "@wallet-standard/features";
import { SolanaSignAndSendTransaction, type SolanaSignAndSendTransactionFeature } from "@solana/wallet-standard-features";
import { startWalletRegistry } from "@/components/wallet/wallet-registry";

/**
 * Writes of /admin/season (WP-16, GS §7.4–§7.6), for INTEGRITY_WRITERS (the server refuses everyone else with 403 and
 * writes an admin_audit row for each): review marks, removals, the Provisional, the Final, payout approval, holds,
 * unsigned batches and their signatures. JSON posts, no <form>. The server never signs or sends: a batch is shown, and
 * «Sign in wallet» hands each transaction to Vlad's wallet (Wallet Standard solana:signAndSendTransaction — the wallet
 * signs with the fee payer's key and broadcasts), then reports the signature, which the server checks on the cluster.
 * Every post names the season of the page (`seasonId`, /admin/season?season=): without it the routes act on the season
 * that ended last — the wrong one when an older season's held payouts are handled after the next season ended.
 */

const btn =
  "inline-flex min-h-[36px] items-center rounded-lg bg-white/10 px-3 text-xs font-semibold text-white hover:bg-white/15 disabled:opacity-50";
const okBtn = `${btn} bg-emerald-500/20 hover:bg-emerald-500/30`;
const badBtn = `${btn} bg-red-500/20 hover:bg-red-500/30`;
const input = "min-h-[36px] rounded-lg border border-white/15 bg-black/30 px-2 text-xs text-white placeholder:text-white/30";

function usePost(path: string, seasonId: string) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const post = async (body: Record<string, unknown>): Promise<Record<string, unknown> | null> => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...body, seasonId }) });
      const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) throw new Error(String(j.message ?? j.error ?? res.status));
      if (res.status === 202) {
        // Accepted, not done (a signature not confirmed yet): say so, change nothing.
        setMsg(String(j.message ?? "ждёт подтверждения"));
        return null;
      }
      setMsg("готово");
      router.refresh();
      return j;
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "ошибка");
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { busy, msg, post };
}

const Msg = ({ msg }: { msg: string | null }) => (msg ? <span className="text-xs text-white/60">{msg}</span> : null);

/** ✓ / ✗ on one item of a guild's checklist (GS §7.4). */
export function CheckMark({ seasonId, guildId, check }: { seasonId: string; guildId: string; check: string }) {
  const { busy, msg, post } = usePost("/api/admin/season/review", seasonId);
  const [note, setNote] = useState("");
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <input className={`${input} w-32`} value={note} onChange={(e) => setNote(e.target.value)} placeholder="заметка" aria-label="Заметка" />
      <button className={okBtn} disabled={busy} onClick={() => post({ action: "check", guildId, check, ok: true, note })}>
        ✓
      </button>
      <button className={badBtn} disabled={busy} onClick={() => post({ action: "check", guildId, check, ok: false, note })}>
        ✗
      </button>
      <Msg msg={msg} />
    </span>
  );
}

/** Removed: rule N (Z-9 by a confirmed pair; another rule — a confirmed flag of the guild and A-14), or its restore. */
export function RemoveGuild({ seasonId, guildId, removed }: { seasonId: string; guildId: string; removed: boolean }) {
  const { busy, msg, post } = usePost("/api/admin/season/review", seasonId);
  const [rule, setRule] = useState("Z-9");
  const [flag, setFlag] = useState("");
  const [note, setNote] = useState("");
  const [routes, setRoutes] = useState(false);
  if (removed)
    return (
      <span className="inline-flex flex-wrap items-center gap-1">
        <input className={`${input} w-40`} value={note} onChange={(e) => setNote(e.target.value)} placeholder="причина" aria-label="Причина" />
        <button className={btn} disabled={busy} onClick={() => post({ action: "restore", guildId, note })}>
          Вернуть
        </button>
        <Msg msg={msg} />
      </span>
    );
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <input className={`${input} w-16`} value={rule} onChange={(e) => setRule(e.target.value)} aria-label="Правило" />
      <input className={`${input} w-20`} value={flag} onChange={(e) => setFlag(e.target.value)} placeholder="флаг #" aria-label="Флаг" />
      <input className={`${input} w-40`} value={note} onChange={(e) => setNote(e.target.value)} placeholder="причина" aria-label="Причина" />
      <label className="inline-flex items-center gap-1 text-xs text-white/60">
        <input type="checkbox" checked={routes} onChange={(e) => setRoutes(e.target.checked)} /> маршруты в реплее
      </label>
      <button className={badBtn} disabled={busy} onClick={() => post({ action: "remove", guildId, rule, flagId: flag || null, note, replayRoutes: routes })}>
        Снять с призов
      </button>
      <Msg msg={msg} />
    </span>
  );
}

/**
 * The review's season-wide steps by phase: the draft rewrite only while the results are none or a draft (the server
 * refuses a Provisional or a Final: `not_draft`), Z-9 until the Final, the Provisional from the review.
 */
export function ReviewSteps({ seasonId, phase, results }: { seasonId: string; phase: string; results: string }) {
  const { busy, msg, post } = usePost("/api/admin/season/review", seasonId);
  if (phase === "final" || phase === "live") return null;
  const draftable = results === "none" || results === "draft";
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {draftable ? (
        <button className={btn} disabled={busy} onClick={() => post({ action: "draft" })}>
          Пересчитать черновик
        </button>
      ) : null}
      <button className={btn} disabled={busy} onClick={() => post({ action: "sisters" })}>
        Применить Z-9
      </button>
      {phase === "review" ? (
        <button className={okBtn} disabled={busy} onClick={() => post({ action: "provisional" })}>
          Provisional
        </button>
      ) : null}
      <Msg msg={msg} />
    </div>
  );
}

/** The Final: the fund snapshot plus Vlad's addition (whole SPOILS, a public reason). */
export function Finalize({ seasonId }: { seasonId: string }) {
  const { busy, msg, post } = usePost("/api/admin/season/finalize", seasonId);
  const [extra, setExtra] = useState("");
  const [reason, setReason] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input className={`${input} w-32`} value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="+ SPOILS к фонду" aria-label="Добавка к фонду" inputMode="decimal" />
      <input className={`${input} w-56`} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="публичная причина добавки" aria-label="Причина" />
      <button className={okBtn} disabled={busy} onClick={() => post({ fundExtra: extra || null, reason })}>
        Final
      </button>
      <Msg msg={msg} />
    </div>
  );
}

export interface PayoutRowView {
  id: number;
  kind: string;
  status: string;
}

interface BatchView {
  txs: Array<{ base64: string; payoutIds: number[]; bytes: number }>;
}

const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** The fee payer of a serialized legacy transaction: the first account key of its message (after the signatures). */
function feePayerOf(raw: Uint8Array): string {
  let o = 0;
  let n = 0;
  for (let shift = 0; ; shift += 7) {
    const b = raw[o++]!;
    n |= (b & 0x7f) << shift;
    if (!(b & 0x80)) break;
  }
  o += 64 * n + 3; // the signatures, then the header (3 bytes)
  for (let b = raw[o++]!; b & 0x80; b = raw[o++]!); // the account count (shortvec)
  return bs58.encode(raw.subarray(o, o + 32));
}

/** Signs and broadcasts one prepared transaction in the wallet that holds its fee payer; returns the signature. */
async function signAndSend(txB64: string, chain: `solana:${string}`): Promise<string> {
  startWalletRegistry();
  const raw = fromB64(txB64);
  const payer = feePayerOf(raw);
  const wallets = getWallets()
    .get()
    .filter((w: Wallet) => SolanaSignAndSendTransaction in w.features && StandardConnect in w.features);
  if (wallets.length === 0) throw new Error("Нет кошелька с solana:signAndSendTransaction (Phantom, Solflare, Backpack).");
  for (const w of wallets) {
    let account: WalletAccount | undefined = w.accounts.find((a) => a.address === payer);
    if (!account) {
      const { accounts } = await (w.features[StandardConnect] as StandardConnectFeature[typeof StandardConnect]).connect();
      account = accounts.find((a) => a.address === payer);
    }
    if (!account) continue;
    const send = w.features[SolanaSignAndSendTransaction] as SolanaSignAndSendTransactionFeature[typeof SolanaSignAndSendTransaction];
    const [out] = await send.signAndSendTransaction({ account, transaction: raw, chain });
    if (!out) throw new Error("Кошелёк не вернул подпись.");
    return bs58.encode(out.signature);
  }
  throw new Error(`Откройте в кошельке адрес ${payer} (плательщик комиссии пачки).`);
}

/** How long the page asks the server to confirm a broadcast signature: about a blockhash's life. */
const CONFIRM_TRIES = 40;
const CONFIRM_EVERY_MS = 3_000;

type TxState = { sig: string; state: "sending" | "confirmed" | "pending" | "failed"; msg?: string };

/**
 * Reports a broadcast signature as `sent` and asks again while the cluster has not confirmed it (202 `pending`) — the
 * rows become sent only once it is confirmed. A signature that never confirms is not lost: the rows stay in their batch
 * and the next build checks the expired batch on chain (reconcileBatches) before any row is batched again.
 */
async function reportSent(seasonId: string, ids: readonly number[], sig: string, onState: (s: TxState) => void): Promise<void> {
  for (let n = 0; n < CONFIRM_TRIES; n++) {
    let res: Response | null = null;
    let j: Record<string, unknown> = {};
    try {
      res = await fetch("/api/admin/season/approve", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "sent", ids, proof: sig, seasonId }) });
      j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    } catch {
      res = null; // the network: ask again
    }
    if (res?.ok && res.status !== 202) return onState({ sig, state: "confirmed" });
    if (res && res.status !== 202) return onState({ sig, state: "failed", msg: String(j.message ?? j.error ?? res.status) });
    onState({ sig, state: "pending" });
    await new Promise((ok) => setTimeout(ok, CONFIRM_EVERY_MS));
  }
  onState({ sig, state: "pending", msg: "не подтверждена — пачка сверится с сетью при следующей сборке" });
}

/** «Sign in wallet» for each transaction of a built batch; each signature goes back as `sent` once the cluster confirms it. */
function SignBatch({ seasonId, batch, chain }: { seasonId: string; batch: BatchView; chain: `solana:${string}` }) {
  const router = useRouter();
  const [done, setDone] = useState<Record<number, TxState>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const LABEL: Record<TxState["state"], string> = { sending: "отправлена", confirmed: "подтверждена", pending: "ждёт подтверждения", failed: "ошибка" };
  return (
    <div className="space-y-1">
      {batch.txs.map((t, k) => (
        <div key={k} className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-white/60">
            #{k + 1} · выплаты {t.payoutIds.join(", ")} · {t.bytes} B
          </span>
          {done[k] ? (
            <span className={`break-all font-mono ${done[k]!.state === "confirmed" ? "text-emerald-300" : done[k]!.state === "failed" ? "text-red-300" : "text-amber-200"}`}>
              {done[k]!.sig} · {LABEL[done[k]!.state]}
              {done[k]!.msg ? ` · ${done[k]!.msg}` : ""}
            </span>
          ) : (
            <button
              className={okBtn}
              disabled={busy}
              onClick={async () => {
                setErr(null);
                setBusy(true);
                try {
                  const sig = await signAndSend(t.base64, chain);
                  setDone((d) => ({ ...d, [k]: { sig, state: "sending" } }));
                  await reportSent(seasonId, t.payoutIds, sig, (st) => setDone((d) => ({ ...d, [k]: st })));
                  router.refresh();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : "ошибка кошелька");
                } finally {
                  setBusy(false);
                }
              }}
            >
              Подписать в кошельке
            </button>
          )}
        </div>
      ))}
      {err ? <div className="text-xs text-red-300">{err}</div> : null}
    </div>
  );
}

/** Approve the draft rows (the sanctions screening attested), build an unsigned batch, record what was sent. */
export function PayoutSteps({ seasonId, rows }: { seasonId: string; rows: readonly PayoutRowView[] }) {
  const approve = usePost("/api/admin/season/approve", seasonId);
  const batch = usePost("/api/admin/season/payout-manifest", seasonId);
  const [screened, setScreened] = useState(false);
  const [proof, setProof] = useState("");
  const [ids, setIds] = useState("");
  const [out, setOut] = useState<string>("");
  const [built, setBuilt] = useState<{ batch: BatchView; chain: `solana:${string}` } | null>(null);
  const drafts = rows.filter((r) => r.status === "draft");
  const build = async (kind: "spoils" | "nft" | "idos") => {
    const j = await batch.post({ kind });
    if (!j) return;
    setOut(JSON.stringify(kind === "idos" ? j.list : j.batch, null, 1));
    const cluster = j.cluster === "devnet" || j.cluster === "testnet" ? j.cluster : "mainnet";
    setBuilt(kind === "idos" ? null : { batch: j.batch as BatchView, chain: `solana:${cluster}` });
  };
  const idList = ids.split(/[\s,]+/).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="inline-flex items-center gap-1 text-xs text-white/70">
          <input type="checkbox" checked={screened} onChange={(e) => setScreened(e.target.checked)} /> кошельки проверены по санкционным спискам
        </label>
        <button className={okBtn} disabled={approve.busy || drafts.length === 0} onClick={() => approve.post({ action: "approve", ids: drafts.map((r) => r.id), screened })}>
          Одобрить черновики ({drafts.length})
        </button>
        <Msg msg={approve.msg} />
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <button className={btn} disabled={batch.busy} onClick={() => build("spoils")}>
          Пачка SPOILS
        </button>
        <button className={btn} disabled={batch.busy} onClick={() => build("nft")}>
          Пачка NFT
        </button>
        <button className={btn} disabled={batch.busy} onClick={() => build("idos")}>
          Список iDos
        </button>
        <Msg msg={batch.msg} />
      </div>
      {built ? <SignBatch seasonId={seasonId} batch={built.batch} chain={built.chain} /> : null}
      {out ? <textarea readOnly className={`${input} h-40 w-full font-mono`} value={out} aria-label="Неподписанная пачка" /> : null}
      <div className="flex flex-wrap items-center gap-1.5">
        <input className={`${input} w-40`} value={ids} onChange={(e) => setIds(e.target.value)} placeholder="id выплат" aria-label="Id выплат" />
        <input className={`${input} w-72`} value={proof} onChange={(e) => setProof(e.target.value)} placeholder="подпись транзакции или idos:<ref>" aria-label="Подпись" />
        <button className={okBtn} disabled={approve.busy || idList.length === 0 || !proof} onClick={() => approve.post({ action: "sent", ids: idList, proof })}>
          Отметить отправленным
        </button>
      </div>
    </div>
  );
}

/**
 * A manual hold of one row, or the release of a held one (releasing `late_wallet` is the manual check of that wallet;
 * on a row held for another reason the server first shows `late_wallet`, and the next release is the check), and the
 * return of a draft or held row to the fund (a wallet that failed the sanctions screening; the reason is required).
 */
export function HoldToggle({ seasonId, id, held, returnable }: { seasonId: string; id: number; held: boolean; returnable: boolean }) {
  const { busy, msg, post } = usePost("/api/admin/season/approve", seasonId);
  const [note, setNote] = useState("");
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <button className={held ? btn : badBtn} disabled={busy} onClick={() => post({ action: held ? "release" : "hold", id, note: note || null })}>
        {held ? "Снять удержание" : "Удержать"}
      </button>
      {returnable ? (
        <>
          <input className={`${input} w-32`} value={note} onChange={(e) => setNote(e.target.value)} placeholder="причина" aria-label="Причина" />
          <button className={badBtn} disabled={busy || !note.trim()} onClick={() => post({ action: "return", id, note })}>
            Вернуть в фонд
          </button>
        </>
      ) : null}
      <Msg msg={msg} />
    </span>
  );
}
