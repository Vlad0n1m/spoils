"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { SANCTION_KINDS } from "@extract/shared";

/**
 * Write controls of /admin/integrity (INTEGRITY_WRITERS only; the server refuses everyone else with 403).
 * Each control posts JSON to /api/admin/integrity/** and reloads the page data. No <form>.
 */

const btn =
  "inline-flex min-h-[36px] items-center rounded-lg bg-white/10 px-3 text-xs font-semibold text-white hover:bg-white/15 disabled:opacity-50";
const input = "min-h-[36px] rounded-lg border border-white/15 bg-black/30 px-2 text-xs text-white placeholder:text-white/30";

function usePost() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const post = async (url: string, body: unknown) => {
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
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

export function FlagActions({ id, status }: { id: number; status: string }) {
  const { busy, err, post } = usePost();
  const [note, setNote] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input className={`${input} w-40`} placeholder="заметка" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Заметка к флагу" />
      {status !== "confirmed" ? (
        <button type="button" disabled={busy} className={btn} onClick={() => post("/api/admin/integrity/flags", { id, status: "confirmed", note })}>
          Подтвердить
        </button>
      ) : null}
      {status !== "dismissed" ? (
        <button type="button" disabled={busy} className={btn} onClick={() => post("/api/admin/integrity/flags", { id, status: "dismissed", note })}>
          Снять
        </button>
      ) : null}
      {status !== "open" ? (
        <button type="button" disabled={busy} className={btn} onClick={() => post("/api/admin/integrity/flags", { id, status: "open", note })}>
          Открыть снова
        </button>
      ) : null}
      {err ? <span className="text-xs text-red-300">{err}</span> : null}
    </div>
  );
}

const KINDS = SANCTION_KINDS;

export function IssueSanction({ userId = "", flagId = "" }: { userId?: string; flagId?: string }) {
  const { busy, err, post } = usePost();
  const [u, setU] = useState(userId);
  const [kind, setKind] = useState("warn");
  const [reason, setReason] = useState("");
  const [until, setUntil] = useState("");
  const [flag, setFlag] = useState(flagId);
  const [watched, setWatched] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input className={`${input} w-72`} placeholder="userId" value={u} onChange={(e) => setU(e.target.value)} aria-label="Аккаунт" />
      <select className={input} value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Вид санкции">
        {KINDS.map((k) => (
          <option key={k} value={k}>
            {k}
          </option>
        ))}
      </select>
      <input className={`${input} w-56`} placeholder="причина (правило)" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Причина" />
      <input className={input} type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} aria-label="До (UTC, пусто — бессрочно)" />
      <input className={`${input} w-24`} placeholder="флаг №" value={flag} onChange={(e) => setFlag(e.target.value)} aria-label="Номер флага" />
      <label className="flex items-center gap-1 text-xs text-white/70">
        <input type="checkbox" checked={watched} onChange={(e) => setWatched(e.target.checked)} /> реплей просмотрен
      </label>
      <button
        type="button"
        disabled={busy}
        className={btn}
        onClick={() =>
          post("/api/admin/integrity/sanctions", {
            action: "issue",
            userId: u.trim(),
            kind,
            reason,
            until: until ? new Date(`${until}Z`).toISOString() : null,
            flagId: flag.trim() || null,
            replayWatched: watched,
          })
        }
      >
        Выдать
      </button>
      {err ? <span className="text-xs text-red-300">{err}</span> : null}
    </div>
  );
}

export function RevokeSanction({ id }: { id: number }) {
  const { busy, err, post } = usePost();
  return (
    <span className="inline-flex items-center gap-1.5">
      <button type="button" disabled={busy} className={btn} onClick={() => post("/api/admin/integrity/sanctions", { action: "revoke", id })}>
        Отменить
      </button>
      {err ? <span className="text-xs text-red-300">{err}</span> : null}
    </span>
  );
}

export function DecideAppeal({ appealId }: { appealId: number }) {
  const { busy, err, post } = usePost();
  const [note, setNote] = useState("");
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <input className={`${input} w-40`} placeholder="ответ" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Ответ на апелляцию" />
      <button type="button" disabled={busy} className={btn} onClick={() => post("/api/admin/integrity/sanctions", { action: "appeal", appealId, status: "granted", note })}>
        Удовлетворить
      </button>
      <button type="button" disabled={busy} className={btn} onClick={() => post("/api/admin/integrity/sanctions", { action: "appeal", appealId, status: "upheld", note })}>
        Оставить
      </button>
      {err ? <span className="text-xs text-red-300">{err}</span> : null}
    </span>
  );
}

export function SessionReset({ userId }: { userId: string }) {
  const { busy, err, post } = usePost();
  return (
    <span className="inline-flex items-center gap-1.5">
      <button type="button" disabled={busy} className={btn} onClick={() => post("/api/admin/integrity/sessions", { userId })}>
        Сбросить сессии
      </button>
      {err ? <span className="text-xs text-red-300">{err}</span> : null}
    </span>
  );
}

export function RunNow() {
  const { busy, err, post } = usePost();
  return (
    <span className="inline-flex items-center gap-2">
      {err ? <span className="text-xs text-red-300">{err}</span> : null}
      <button type="button" disabled={busy} className={btn} onClick={() => post("/api/admin/integrity/run", {})}>
        {busy ? "Идёт прогон…" : "Прогнать детекторы"}
      </button>
    </span>
  );
}

/** Guild dossier lookup: a tag or id → ?tab=dossier&guild=… (navigation, not a form). */
export function GuildLookup({ value }: { value: string }) {
  const router = useRouter();
  const [v, setV] = useState(value);
  const go = () => v.trim() && router.push(`/admin/integrity?tab=dossier&guild=${encodeURIComponent(v.trim())}`);
  return (
    <div className="flex items-center gap-1.5">
      <input
        className={`${input} w-56`}
        placeholder="тег или id гильдии"
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") go();
        }}
        aria-label="Гильдия"
      />
      <button type="button" className={btn} onClick={go}>
        Открыть досье
      </button>
    </div>
  );
}

/** Links lookup by account id. */
export function AccountLookup({ value }: { value: string }) {
  const router = useRouter();
  const [v, setV] = useState(value);
  const go = () => router.push(`/admin/integrity?tab=links${v.trim() ? `&user=${encodeURIComponent(v.trim())}` : ""}`);
  return (
    <div className="flex items-center gap-1.5">
      <input
        className={`${input} w-72`}
        placeholder="userId (пусто — сильнейшие пары)"
        value={v}
        onChange={(e) => setV(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") go();
        }}
        aria-label="Аккаунт"
      />
      <button type="button" className={btn} onClick={go}>
        Показать связи
      </button>
    </div>
  );
}
