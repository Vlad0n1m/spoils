"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/**
 * Write controls of /admin/moderation (WP-14, HW §11.5). The server refuses everyone but INTEGRITY_WRITERS
 * (403 read_only) and journals each write in admin_audit. Every control posts JSON to /api/admin/moderation
 * and reloads the page data. No <form>.
 */

const btn =
  "inline-flex min-h-[36px] items-center rounded-lg bg-white/10 px-3 text-xs font-semibold text-white hover:bg-white/15 disabled:opacity-50";
const danger =
  "inline-flex min-h-[36px] items-center rounded-lg bg-red-500/20 px-3 text-xs font-semibold text-red-100 hover:bg-red-500/30 disabled:opacity-50";
const input = "min-h-[36px] rounded-lg border border-white/15 bg-black/30 px-2 text-xs text-white placeholder:text-white/30";

function usePost() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const post = async (body: unknown) => {
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch("/api/admin/moderation", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      if (!res.ok) throw new Error(j.message ?? j.error ?? String(res.status));
      router.refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "ошибка");
    } finally {
      setBusy(false);
    }
  };
  return { busy, err, post };
}

const Err = ({ err }: { err: string | null }) => (err ? <span className="text-xs text-red-300">{err}</span> : null);

/** A group of reports: confirm (optionally deleting the lines) or reject (hidden lines come back). */
export function ReportActions({ ids }: { ids: number[] }) {
  const { busy, err, post } = usePost();
  const [note, setNote] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input className={`${input} w-40`} placeholder="заметка" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Заметка к решению" />
      <button type="button" disabled={busy} className={btn} onClick={() => post({ action: "reports", ids, decision: "confirmed", note })}>
        Подтвердить
      </button>
      <button type="button" disabled={busy} className={danger} onClick={() => post({ action: "reports", ids, decision: "confirmed", deleteLines: true, note })}>
        Подтвердить и удалить строки
      </button>
      <button type="button" disabled={busy} className={btn} onClick={() => post({ action: "reports", ids, decision: "rejected", note })}>
        Отклонить
      </button>
      <Err err={err} />
    </div>
  );
}

/** One line: hide (pending review), unhide, delete. */
export function LineActions({ id, state }: { id: number; state: string | null }) {
  const { busy, err, post } = usePost();
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      {state === "ok" ? (
        <button type="button" disabled={busy} className={btn} onClick={() => post({ action: "lines", ids: [id], op: "hide" })}>
          Скрыть
        </button>
      ) : null}
      {state === "hidden" || state === "shadow" ? (
        <button type="button" disabled={busy} className={btn} onClick={() => post({ action: "lines", ids: [id], op: "unhide" })}>
          Показать
        </button>
      ) : null}
      {state && state !== "deleted" ? (
        <button type="button" disabled={busy} className={danger} onClick={() => post({ action: "lines", ids: [id], op: "delete" })}>
          Удалить
        </button>
      ) : null}
      <Err err={err} />
    </span>
  );
}

/** A channel's manual slow mode (seconds) and lock. */
export function ChannelControls({ channel, slowMs, locked, maxSec }: { channel: string; slowMs: number; locked: boolean; maxSec: number }) {
  const { busy, err, post } = usePost();
  const [sec, setSec] = useState(String(Math.round(slowMs / 1000)));
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <input
        className={`${input} w-20`}
        inputMode="numeric"
        value={sec}
        onChange={(e) => setSec(e.target.value.replace(/[^0-9]/g, ""))}
        aria-label={`Медленный режим, секунд (0–${maxSec})`}
        title={`0–${maxSec} с`}
      />
      <button type="button" disabled={busy} className={btn} onClick={() => post({ action: "channel", channel, slowMs: Number(sec || 0) * 1000 })}>
        Задать паузу
      </button>
      <button type="button" disabled={busy} className={locked ? btn : danger} onClick={() => post({ action: "channel", channel, locked: !locked })}>
        {locked ? "Открыть" : "Закрыть канал"}
      </button>
      <Err err={err} />
    </span>
  );
}

/** A chat sanction by hand (mute / shadow / ban …), Global-only or every channel, for minutes or until revoked. */
export function ChatSanctionForm({ userId = "", kinds }: { userId?: string; kinds: readonly string[] }) {
  const { busy, err, post } = usePost();
  const [u, setU] = useState(userId);
  const [kind, setKind] = useState("chat_mute");
  const [reason, setReason] = useState("");
  const [minutes, setMinutes] = useState("60");
  const [global, setGlobal] = useState(true);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input className={`${input} w-72`} placeholder="userId" value={u} onChange={(e) => setU(e.target.value)} aria-label="Аккаунт" />
      <select className={input} value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Вид санкции">
        {kinds.map((k) => (
          <option key={k} value={k}>
            {k}
          </option>
        ))}
      </select>
      <input className={`${input} w-20`} inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value.replace(/[^0-9]/g, ""))} aria-label="Минут (пусто — до отзыва)" />
      <label className="inline-flex items-center gap-1 text-xs text-white/70">
        <input type="checkbox" checked={global} onChange={(e) => setGlobal(e.target.checked)} /> только Global
      </label>
      <input className={`${input} w-56`} placeholder="причина" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Причина" />
      <button
        type="button"
        disabled={busy || !u || !reason}
        className={danger}
        onClick={() => post({ action: "sanction", userId: u.trim(), kind, reason, minutes: minutes ? Number(minutes) : null, global })}
      >
        Выдать
      </button>
      <Err err={err} />
    </div>
  );
}

export function RevokeButton({ id }: { id: number }) {
  const { busy, err, post } = usePost();
  return (
    <span className="inline-flex items-center gap-1">
      <button type="button" disabled={busy} className={btn} onClick={() => post({ action: "revoke", id })}>
        Снять
      </button>
      <Err err={err} />
    </span>
  );
}

/** An appeal: upheld (the sanction stays) or granted (lifted); the player gets a system line. */
export function AppealDecision({ appealId }: { appealId: number }) {
  const { busy, err, post } = usePost();
  const [note, setNote] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input className={`${input} w-48`} placeholder="заметка" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Заметка к апелляции" />
      <button type="button" disabled={busy} className={btn} onClick={() => post({ action: "appeal", appealId, status: "upheld", note })}>
        Оставить
      </button>
      <button type="button" disabled={busy} className={btn} onClick={() => post({ action: "appeal", appealId, status: "granted", note })}>
        Снять санкцию
      </button>
      <Err err={err} />
    </div>
  );
}

export function NameReset({ userId }: { userId: string }) {
  const { busy, err, post } = usePost();
  return (
    <span className="inline-flex items-center gap-1">
      <button type="button" disabled={busy} className={danger} onClick={() => post({ action: "name_reset", userId })}>
        Сбросить ник
      </button>
      <Err err={err} />
    </span>
  );
}

/** Search a player's last lines (every opening is journaled). */
export function SearchBox({ value }: { value: string }) {
  const router = useRouter();
  const [q, setQ] = useState(value);
  const go = () => router.push(`/admin/moderation?tab=search&q=${encodeURIComponent(q.trim())}`);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input
        className={`${input} w-72`}
        placeholder="ник или userId"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") go();
        }}
        aria-label="Игрок"
      />
      <button type="button" className={btn} onClick={go} disabled={!q.trim()}>
        Найти
      </button>
    </div>
  );
}
