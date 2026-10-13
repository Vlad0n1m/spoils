"use client";

/**
 * The Earn tab of the Daily Tasks sheet: one-time social tasks that pay SPOILS (lib/idos/spoils-social.ts;
 * GET /api/social/tasks, POST /api/social/tasks/{id}/start | verify). Honest steps: Open → countdown →
 * Verify for visits; Start the bot → join → Verify for Telegram; Post with your code → paste the link →
 * Verify for the X post. A verified task's SPOILS go out like the daily-task ones (the iDos sync in
 * quests-context.tsx), so the sheet's quests data is reloaded after a verify.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { useLobby, useNow } from "@/lib/lobby/lobby-context";
import { playUi } from "@/game/audio/ui-sounds";
import { idosClientSession } from "@/lib/idos/client-session";
import type { SocialPlatform, SocialTaskDto, SocialTasksDto } from "@/lib/idos/spoils-social";
import { useQuests } from "./quests-context";
import { fmtInt } from "./xp-bar";

type Load = { data: SocialTasksDto | null; error: boolean; at: number };

async function call(url: string, body?: unknown): Promise<{ ok: boolean; json: Record<string, unknown> | null }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });
    return { ok: res.ok, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
  } catch {
    return { ok: false, json: null };
  }
}

/** Whether there is anything to earn (the tab hides otherwise). */
export function useSocialTasks(enabled: boolean) {
  const [s, setS] = useState<Load>({ data: null, error: false, at: 0 });
  const seq = useRef(0);
  const reload = useCallback(async () => {
    if (!enabled) return;
    const my = ++seq.current;
    try {
      const res = await fetch("/api/social/tasks", { credentials: "include", cache: "no-store" });
      const body = (await res.json().catch(() => null)) as SocialTasksDto | null;
      if (my !== seq.current) return;
      if (!res.ok || !body || !Array.isArray(body.tasks)) setS((p) => ({ ...p, error: true }));
      else setS({ data: body, error: false, at: Date.now() });
    } catch {
      if (my === seq.current) setS((p) => ({ ...p, error: true }));
    }
  }, [enabled]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { ...s, reload };
}

const PLATFORM: Readonly<Record<SocialPlatform, { label: string; cls: string }>> = {
  x: { label: "X", cls: "bg-white text-black" },
  tiktok: { label: "TikTok", cls: "bg-[#25f4ee] text-black" },
  youtube: { label: "YouTube", cls: "bg-[#ff3b3b] text-white" },
  idos: { label: "iDos", cls: "bg-violet-400 text-black" },
  telegram: { label: "Telegram", cls: "bg-sky-400 text-black" },
};

const WHY: Readonly<Record<string, string>> = {
  not_linked: "Link your iDos Games account to earn SPOILS here.",
  guest: "Preview — register to start these tasks.",
};

export function EarnTab({ tasks }: { tasks: ReturnType<typeof useSocialTasks> }) {
  const { data, error, reload } = tasks;
  // Fresh states each time the tab opens (a grant may have been paid since).
  useEffect(() => {
    void reload();
  }, [reload]);
  if (!data) {
    return error ? (
      <div className="toon-panel bg-[#161b28]/95 p-6 text-center">
        <p className="font-body text-white/75">Couldn&apos;t load the tasks.</p>
        <button type="button" onClick={() => void reload()} className="toon-btn-ghost mt-4 min-h-11 px-5 text-sm">
          <span className="optical-center">Retry</span>
        </button>
      </div>
    ) : (
      <ul className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden" aria-busy="true" aria-label="Loading">
        {[0, 1, 2].map((i) => (
          <li key={i} className="h-20 animate-pulse rounded-2xl bg-white/[0.06] motion-reduce:animate-none" />
        ))}
      </ul>
    );
  }
  const why =
    data.ineligible === "low_level"
      ? `Reach level ${data.minLevel} to earn SPOILS here.`
      : data.ineligible === "too_new"
        ? `Your account is new. Social tasks open ${data.minAgeH} hours after sign-up.`
        : data.ineligible
          ? WHY[data.ineligible]
          : null;
  const total = data.tasks.filter((t) => t.state !== "done").reduce((s, t) => s + t.reward, 0);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pb-2">
      <p className="font-body text-sm text-white/70">
        One-time tasks. Each pays SPOILS once per account.
        {total > 0 && <span className="font-bold text-amber-300"> Up to {fmtInt(total)} SPOILS left.</span>}
      </p>
      {why && <p className="font-body text-xs font-bold uppercase tracking-wider text-amber-300 lg:text-[0.8125rem]">{why}</p>}
      <ul className="flex flex-col gap-2">
        {data.tasks.map((t) => (
          <SocialCard key={t.id} t={t} locked={!!data.ineligible} serverTime={data.serverTime} onChange={reload} />
        ))}
      </ul>
    </div>
  );
}

function doneChip(t: SocialTaskDto): { text: string; cls: string } {
  const amt = fmtInt(t.reward);
  switch (t.grant) {
    case "claimed":
      return { text: `${amt} SPOILS claimed`, cls: "bg-zooa-lime text-black" };
    case "iou":
      return { text: `${amt} SPOILS (pending pool)`, cls: "bg-amber-300/70 text-black" };
    case "pending":
    case "sent":
      return idosClientSession()
        ? { text: `${amt} SPOILS pending`, cls: "bg-white/15 text-white" }
        : { text: `Claim ${amt} SPOILS on iDos`, cls: "bg-white/15 text-white" };
    default:
      return { text: "Done", cls: "bg-zooa-lime text-black" };
  }
}

const BTN = "toon-btn inline-flex min-h-11 items-center px-4 text-sm disabled:opacity-60";
const GHOST = "toon-btn-ghost inline-flex min-h-11 items-center px-4 text-sm";

function SocialCard({ t, locked, serverTime, onChange }: { t: SocialTaskDto; locked: boolean; serverTime: number; onChange: () => Promise<void> }) {
  const { toast } = useLobby();
  const quests = useQuests();
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [postUrl, setPostUrl] = useState("");
  // Deadline on the lobby's server-adjusted clock; the server checks again.
  const [deadline, setDeadline] = useState(() => serverTime + t.remainingMs);
  useEffect(() => setDeadline(serverTime + t.remainingMs), [serverTime, t.remainingMs]);
  const left = Math.max(0, deadline - now);
  const p = PLATFORM[t.platform];

  const start = async () => {
    const r = await call(`/api/social/tasks/${t.id}/start`);
    if (!r.ok) {
      playUi("error");
      toast(String(r.json?.message ?? "Couldn't start the task. Try again."));
    }
    await onChange();
  };

  const verify = async () => {
    setBusy(true);
    const r = await call(`/api/social/tasks/${t.id}/verify`, t.kind === "x_post" ? { url: postUrl } : {});
    setBusy(false);
    playUi(r.ok ? "coin" : "error");
    toast(String(r.json?.message ?? (r.ok ? "Done!" : "Couldn't verify. Try again.")));
    if (typeof r.json?.remainingMs === "number") setDeadline(now + r.json.remainingMs);
    if (r.ok) {
      await onChange();
      await quests.reload();
    }
  };

  const done = t.state === "done";
  const chip = done ? doneChip(t) : null;

  return (
    <li className={clsx("rounded-2xl border-[3px] border-black px-3 py-2.5", done ? "bg-zooa-lime/15" : "bg-[#1d2333]/90")}>
      <div className="flex items-start gap-3">
        <span className={clsx("font-body mt-0.5 shrink-0 rounded-lg border-2 border-black px-1.5 py-0.5 text-[0.6875rem] font-bold", p.cls)} aria-hidden>
          {p.label}
        </span>
        <div className="min-w-0 flex-1">
          <p className={clsx("text-base tracking-wide", done ? "text-zooa-lime" : "text-white")}>{t.title}</p>
          <p className="font-body mt-0.5 text-xs leading-snug text-white/70 lg:text-[0.8125rem]">{t.hint}</p>
        </div>
        <span
          className={clsx(
            "font-body shrink-0 whitespace-nowrap rounded-full border-2 border-black px-2 py-0.5 text-xs font-bold lg:text-[0.8125rem]",
            chip ? chip.cls : "bg-amber-300 text-black",
          )}
        >
          {chip ? chip.text : `+${fmtInt(t.reward)} SPOILS`}
        </span>
      </div>

      {!done && !locked && (
        <div className="font-body mt-2 flex flex-wrap items-center gap-2">
          {t.kind === "visit" && (
            <>
              {/* A real link (popup blockers, the iDos frame), the start is recorded on the click. */}
              <a href={t.url} target="_blank" rel="noopener noreferrer" onClick={() => void start()} className={t.state === "open" ? BTN : GHOST}>
                <span className="optical-center">{t.state === "open" ? "Open" : "Open again"}</span>
              </a>
              {t.state === "started" && (
                <button type="button" disabled={busy || left > 0} onClick={() => void verify()} className={BTN}>
                  <span className="optical-center tabular-nums">{left > 0 ? `Verify in ${Math.ceil(left / 1000)}s` : busy ? "Checking…" : "Verify"}</span>
                </button>
              )}
            </>
          )}

          {t.kind === "telegram" &&
            (!t.tgLink ? (
              <button type="button" onClick={() => void start()} className={BTN}>
                <span className="optical-center">Start</span>
              </button>
            ) : (
              <>
                <a href={t.tgLink} target="_blank" rel="noopener noreferrer" className={t.tgBound ? GHOST : BTN}>
                  <span className="optical-center">{t.tgBound ? "Bot linked ✓" : "1. Open our bot"}</span>
                </a>
                <a href={t.url} target="_blank" rel="noopener noreferrer" className={GHOST}>
                  <span className="optical-center">2. Join channel</span>
                </a>
                <button type="button" disabled={busy} onClick={() => void verify()} className={BTN}>
                  <span className="optical-center">{busy ? "Checking…" : "3. Verify"}</span>
                </button>
              </>
            ))}

          {t.kind === "x_post" && t.xCode && t.intentUrl && (
            <div className="flex w-full flex-col gap-2">
              <p className="text-xs text-white/75 lg:text-[0.8125rem]">
                Your code: <span className="select-all rounded bg-black/40 px-1.5 py-0.5 font-bold tracking-wider text-amber-300">{t.xCode}</span> (keep
                it in the post)
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <a href={t.intentUrl} target="_blank" rel="noopener noreferrer" className={BTN}>
                  <span className="optical-center">1. Post on X</span>
                </a>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="url"
                  inputMode="url"
                  value={postUrl}
                  onChange={(e) => setPostUrl(e.target.value)}
                  placeholder="2. Paste your post link"
                  aria-label="Your X post link"
                  className="min-h-11 min-w-0 flex-1 rounded-xl border-[3px] border-black bg-black/40 px-3 text-sm text-white placeholder:text-white/45 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70"
                />
                <button type="button" disabled={busy || postUrl.trim().length < 10} onClick={() => void verify()} className={BTN}>
                  <span className="optical-center">{busy ? "Checking…" : "Verify"}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </li>
  );
}
