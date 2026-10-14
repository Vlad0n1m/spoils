"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/**
 * Season points hold / release / void (GS §8.6–§8.7, WP-11) and the global pause, for INTEGRITY_WRITERS (the
 * server refuses everyone else with 403). Posts JSON to /api/admin/season/marks; no <form>. A guild's rows need a
 * flag of that guild, an account's rows a flag about the account, a victim-side flag takes only the PvP rows from its
 * victims (A-2), a void needs a confirmed flag and, for a whole guild, A-14 — the server checks it all.
 */

const btn =
  "inline-flex min-h-[36px] items-center rounded-lg bg-white/10 px-3 text-xs font-semibold text-white hover:bg-white/15 disabled:opacity-50";
const input = "min-h-[36px] rounded-lg border border-white/15 bg-black/30 px-2 text-xs text-white placeholder:text-white/30";

function usePost() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const post = async (body: unknown) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/api/admin/season/marks", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = (await res.json().catch(() => ({}))) as { error?: string; message?: string; rows?: number; points?: number };
      if (!res.ok) throw new Error(j.message ?? j.error ?? String(res.status));
      setMsg(j.rows !== undefined ? `строк: ${j.rows}, очков: ${j.points ?? 0}` : "готово");
      router.refresh();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "ошибка");
    } finally {
      setBusy(false);
    }
  };
  return { busy, msg, post };
}

/** Hold / release / void the season rows of a flag's guild or accounts. */
export function SeasonMarks({ flagId, guildId = null, userIds = [], flagIds = [] }: { flagId?: number; guildId?: string | null; userIds?: readonly string[]; flagIds?: readonly number[] }) {
  const { busy, msg, post } = usePost();
  const [rule, setRule] = useState("");
  const [week, setWeek] = useState("");
  const [note, setNote] = useState("");
  const [flag, setFlag] = useState(flagId !== undefined ? String(flagId) : String(flagIds[0] ?? ""));
  const [who, setWho] = useState(guildId ? `guild:${guildId}` : userIds[0] ? `user:${userIds[0]}` : "");
  const [routes, setRoutes] = useState(false);
  const [victimGuild, setVictimGuild] = useState("");
  const send = (action: "hold" | "release" | "void") => {
    const [kind, id] = who.split(":");
    post({
      action,
      flagId: flag,
      rule,
      week: week || null,
      note,
      replayRoutes: routes,
      ...(kind === "guild" ? { guildId: id, victimGuildId: victimGuild.trim() || null } : { userId: id }),
    });
  };
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-xs text-white/50">Очки сезона:</span>
      <select className={input} value={who} onChange={(e) => setWho(e.target.value)} aria-label="Чьи строки">
        {guildId ? <option value={`guild:${guildId}`}>гильдия</option> : null}
        {userIds.map((u) => (
          <option key={u} value={`user:${u}`}>
            аккаунт {u.slice(0, 8)}…
          </option>
        ))}
      </select>
      {flagId === undefined ? (
        <select className={input} value={flag} onChange={(e) => setFlag(e.target.value)} aria-label="Флаг">
          {flagIds.map((f) => (
            <option key={f} value={String(f)}>
              флаг #{f}
            </option>
          ))}
        </select>
      ) : null}
      <input className={`${input} w-20`} placeholder="правило" value={rule} onChange={(e) => setRule(e.target.value)} aria-label="Номер правила" />
      <input className={`${input} w-28`} placeholder="неделя" value={week} onChange={(e) => setWeek(e.target.value)} aria-label="Неделя сезона (дата начала)" />
      <input className={`${input} w-36`} placeholder="заметка" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Заметка" />
      {who.startsWith("guild:") ? (
        <input
          className={`${input} w-40`}
          placeholder="PvP от гильдии (id)"
          value={victimGuild}
          onChange={(e) => setVictimGuild(e.target.value)}
          aria-label="Только PvP от этой гильдии жертв"
        />
      ) : null}
      {who.startsWith("guild:") ? (
        <label className="inline-flex min-h-[36px] items-center gap-1 text-xs text-white/60" title="A-14: договорённые маршруты видны в реплее (улика с её стороны)">
          <input type="checkbox" checked={routes} onChange={(e) => setRoutes(e.target.checked)} />
          маршруты в реплее
        </label>
      ) : null}
      <button type="button" disabled={busy || !who || !flag} className={btn} onClick={() => send("hold")}>
        Hold
      </button>
      <button type="button" disabled={busy || !who || !flag} className={btn} onClick={() => send("release")}>
        Release
      </button>
      <button type="button" disabled={busy || !who || !flag || !rule} className={btn} onClick={() => send("void")}>
        Void
      </button>
      {msg ? <span className="text-xs text-white/60">{msg}</span> : null}
    </div>
  );
}

/**
 * The global pause of new season points and the release of what it held (public: changelog lines with the reason).
 * The release goes after the resume; rows Vlad held with a flag meanwhile stay held.
 */
export function SeasonPause() {
  const { busy, msg, post } = usePost();
  const [reason, setReason] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <input className={`${input} w-48`} placeholder="причина (публично)" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Причина паузы очков" />
      <button type="button" disabled={busy || !reason} className={btn} onClick={() => post({ action: "pause", reason })}>
        Пауза очков
      </button>
      <button type="button" disabled={busy || !reason} className={btn} onClick={() => post({ action: "resume", reason })}>
        Снять паузу
      </button>
      <button type="button" disabled={busy || !reason} className={btn} onClick={() => post({ action: "release_paused", reason })}>
        Вернуть удержанное паузой
      </button>
      {msg ? <span className="text-xs text-white/60">{msg}</span> : null}
    </div>
  );
}
