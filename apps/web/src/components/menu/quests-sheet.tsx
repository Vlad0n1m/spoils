"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { QUEST, QUEST_POOL, nextMarkReward, type QuestSlotDto } from "@extract/shared";
import { useLobby, useNow } from "@/lib/lobby/lobby-context";
import { cosmeticLabel } from "@/lib/lobby/levels";
import { playUi } from "@/game/audio/ui-sounds";
import { Panel } from "./panel";
import { usePass } from "./pass-context";
import { PassTab } from "./pass-tab";
import { useQuests } from "./quests-context";
import { idosClientSession } from "@/lib/idos/client-session";
import { SPOILS_TASK_REWARDS, type SpoilsQuestInfo } from "@/lib/idos/spoils-rules";
import { RewardsTab } from "./rewards-tab";
import { EarnTab, useSocialTasks } from "./earn-tab";
import { fmtInt } from "./xp-bar";
import { SPOILS_SOON_TEXT, SpoilsSoonTag, TradeSpoilsLink } from "@/components/spoils-rewards";

/** "5h 12m", "12m", "<1m" until `at`. */
export function fmtUntil(at: number, now: number): string {
  const mins = Math.max(0, Math.floor((at - now) / 60_000));
  if (mins < 1) return "<1m";
  const h = Math.floor(mins / 60);
  return h > 0 ? `${h}h ${mins % 60}m` : `${mins}m`;
}

export type QuestsTab = "today" | "earn" | "rewards" | "pass";
const TABS: readonly QuestsTab[] = ["today", "earn", "rewards", "pass"];
const TAB_LABELS: Readonly<Record<QuestsTab, string>> = { today: "Today", earn: "Earn", rewards: "Rewards", pass: "Alpha Pass" };
const SHEET_TITLE: Readonly<Record<QuestsTab, string>> = { today: "Daily tasks", earn: "Earn SPOILS", rewards: "Rewards", pass: "Alpha Pass" };

/**
 * Daily tasks, level rewards and the Alpha Pass (RETENTION.md §3, §5; GAME_DESIGN §18e): a drawer
 * from the left with three tabs; Rewards (rewards-tab.tsx) and the Alpha Pass (pass-tab.tsx) open as
 * full game screens.
 * Today: the three tasks with progress, the day's free swap, task XP today, marks. Rewards: the next
 * reward, what to wear (title, name colour, badge frame — unlocked ones only, the server checks
 * again) and every reward by level and by task marks. Not a URL panel: opened by the tasks strip,
 * the Tasks button, the top-bar badge, the LEVEL N window and the phone's More sheet.
 */
export function QuestsSheet({ tab, onTab, onClose }: { tab: QuestsTab; onTab: (t: QuestsTab) => void; onClose: () => void }) {
  const { sessionKind } = useLobby();
  const { reload, markSeen } = useQuests();
  const pass = usePass();
  // Earn (social tasks, earn-tab.tsx): the tab shows while SPOILS rewards are on and a task is configured.
  // Guests see the tasks too (Vlad 13.10): the server sends them a preview with the rewards, locked.
  const guest = sessionKind === "guest";
  const social = useSocialTasks(sessionKind === "user" || guest);
  const hasEarn = !!social.data?.enabled && social.data.tasks.length > 0;
  const tabs = hasEarn ? TABS : TABS.filter((t) => t !== "earn");
  const shown: QuestsTab = tab === "earn" && !hasEarn ? "today" : tab;
  // Fresh numbers on open (the last raid may have settled since the menu loaded); the dot goes.
  useEffect(() => {
    if (guest) return;
    void reload();
    void pass.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload]);
  useEffect(() => {
    markSeen();
  }, [markSeen]);

  return (
    <Panel
      title={SHEET_TITLE[shown]}
      variant={shown === "today" || shown === "earn" ? "drawer-left" : "screen"}
      tabs={tabs}
      tab={shown}
      onTab={(t) => onTab(t as QuestsTab)}
      onClose={onClose}
      tabLabels={TAB_LABELS}
    >
      {guest && shown === "today" ? (
        <GuestTodayTab earn={hasEarn ? earnLeft(social.data) : null} onEarn={() => onTab("earn")} />
      ) : guest && shown === "earn" ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2.5">
          <EarnTab tasks={social} />
          <RegisterCta text="Register free to start these tasks and earn SPOILS." />
        </div>
      ) : sessionKind !== "user" ? (
        <RegisterHint />
      ) : shown === "pass" ? (
        <PassTab />
      ) : shown === "rewards" ? (
        <RewardsTab loading={<Skeleton />} error={<LoadError />} />
      ) : shown === "earn" ? (
        <EarnTab tasks={social} />
      ) : (
        <TodayTab onRewards={() => onTab("rewards")} earn={hasEarn ? earnLeft(social.data) : null} onEarn={() => onTab("earn")} />
      )}
    </Panel>
  );
}

function RegisterHint() {
  return (
    <div className="toon-panel bg-[#161b28]/95 p-6 text-center">
      <p className="font-body text-white/80">
        Registered raiders get 3 daily tasks for bonus XP, the Alpha Pass with founder cosmetics, and unlock titles, name colours and badge
        frames as they level up.
      </p>
      <Link prefetch={false} href="/auth/register?next=/play" className="toon-btn mt-4 inline-flex min-h-11 items-center px-5 text-base">
        <span className="optical-center">Register</span>
      </Link>
    </div>
  );
}

/** A guest's register call under a preview (quests and Earn). */
function RegisterCta({ text }: { text: string }) {
  return (
    <div className="toon-panel flex shrink-0 flex-col items-center gap-2 bg-[#161b28]/95 p-3 text-center sm:flex-row sm:text-left">
      <p className="font-body flex-1 text-sm font-semibold text-white/80">{text}</p>
      <Link prefetch={false} href="/auth/register?next=/play" className="toon-btn inline-flex min-h-11 items-center px-5 text-base">
        <span className="optical-center">Register</span>
      </Link>
    </div>
  );
}

/**
 * Guests (Vlad 13.10): what the daily tasks are and what they pay — XP for each, and SPOILS for the
 * day's 1st / 2nd / 3rd finished task (accounts linked to iDos) — the whole pool, then Register.
 */
function GuestTodayTab({ earn, onEarn }: { earn: number | null; onEarn: () => void }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain pb-2">
      <p className="font-body text-sm text-white/75">
        Registered raiders get {QUEST.SLOTS} tasks a day from this list. Each pays {QUEST.XP} XP.
      </p>
      <p className="font-body text-xs font-bold uppercase tracking-wider text-amber-300 lg:text-[0.8125rem]">
        Today&apos;s 1st / 2nd / 3rd finished task: {SPOILS_TASK_REWARDS.map(fmtInt).join(" / ")} SPOILS
      </p>
      <RegisterCta text="Register free to get your daily tasks and start earning SPOILS." />
      <ul className="flex flex-col gap-2">
        {QUEST_POOL.map((q) => (
          <li key={q.id} className="flex items-start gap-3 rounded-2xl border-[3px] border-black bg-[#1d2333]/90 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="text-base tracking-wide text-white">{q.label}</p>
              <p className="font-body mt-0.5 text-xs leading-snug text-white/65 lg:text-[0.8125rem]">{q.hint}</p>
            </div>
            <span className="font-body shrink-0 whitespace-nowrap rounded-full border-2 border-black bg-zooa-lime px-2 py-0.5 text-xs font-bold text-black">
              +{q.xp} XP
            </span>
          </li>
        ))}
      </ul>
      {earn !== null && (
        <button type="button" onClick={onEarn} className="toon-panel flex min-h-11 items-center justify-between gap-3 bg-amber-300 px-4 py-2 text-left text-black hover:bg-amber-200">
          <span className="font-body text-sm font-semibold">One-time Earn tasks: up to {fmtInt(earn)} SPOILS more</span>
          <span className="whitespace-nowrap text-sm font-extrabold">Earn →</span>
        </button>
      )}
    </div>
  );
}

function Skeleton() {
  return (
    <ul className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden" aria-busy="true" aria-label="Loading">
      {[0, 1, 2].map((i) => (
        <li key={i} className="h-24 animate-pulse rounded-2xl bg-white/[0.06] motion-reduce:animate-none" />
      ))}
    </ul>
  );
}

function LoadError() {
  const { reload } = useQuests();
  return (
    <div className="toon-panel bg-[#161b28]/95 p-6 text-center">
      <p className="font-body text-white/75">Couldn&apos;t load your tasks.</p>
      <button type="button" onClick={() => void reload()} className="toon-btn-ghost mt-4 min-h-11 px-5 text-sm">
        <span className="optical-center">Retry</span>
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------- Today

/** SPOILS still to earn on the Earn tab (null = nothing left). */
function earnLeft(d: ReturnType<typeof useSocialTasks>["data"]): number | null {
  const n = (d?.tasks ?? []).filter((t) => t.state !== "done").reduce((s, t) => s + t.reward, 0);
  return n > 0 ? n : null;
}

function TodayTab({ onRewards, earn, onEarn }: { onRewards: () => void; earn: number | null; onEarn: () => void }) {
  const { data, error } = useQuests();
  const now = useNow();
  if (!data) return error ? <LoadError /> : <Skeleton />;
  const nextMark = nextMarkReward(data.marks);
  return (
    // One scrolling list (Vlad 10.10): the three tasks side by side in reading order, no pages to flip.
    <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain pb-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="font-body text-sm text-white/70">
          Finish tasks in your raids for bonus XP. <SpoilsSoonTag className="ml-1 align-middle" />
        </p>
        <p className="font-body text-xs lg:text-[0.8125rem] font-semibold tabular-nums text-white/70">New tasks in {fmtUntil(data.resetAt, now)}</p>
      </div>
      {data.spoils && <SpoilsNote info={data.spoils} />}
      {earn !== null && (
        <button
          type="button"
          onClick={onEarn}
          className="font-body flex min-h-11 items-center justify-between gap-3 rounded-2xl border-[3px] border-black bg-amber-300/15 px-3 text-left text-sm font-bold text-amber-300 hover:bg-amber-300/25 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70"
        >
          <span>Earn up to {fmtInt(earn)} more SPOILS with social tasks</span>
          <span aria-hidden className="text-base">›</span>
        </button>
      )}
      <ul className="flex flex-col gap-2.5">
        {data.slots.map((s) => (
          <TaskCard key={s.slot} slot={s} canSwap={data.rerollAvailable} spoils={spoilsChip(data.spoils, s)} />
        ))}
      </ul>
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-2xl border-[3px] border-black bg-white/[0.05] px-3 py-2.5">
          <p className="text-xs lg:text-[0.8125rem] tracking-[0.12em] text-white/70">TASK XP TODAY</p>
          <p className="toon-text-thin mt-0.5 text-2xl tabular-nums text-sky-300">
            {fmtInt(data.xpToday)} <span className="text-base text-white/70">/ {fmtInt(data.xpMax)}</span>
          </p>
        </div>
        <button
          type="button"
          onClick={onRewards}
          className="rounded-2xl border-[3px] border-black bg-white/[0.05] px-3 py-2.5 text-left hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70"
        >
          <p className="text-xs lg:text-[0.8125rem] tracking-[0.12em] text-white/70">TASK MARKS</p>
          <p className="toon-text-thin mt-0.5 text-2xl tabular-nums text-white">{fmtInt(data.marks)}</p>
          <p className="font-body text-xs lg:text-[0.8125rem] text-white/75">
            {nextMark ? `${nextMark.marks} for ${cosmeticLabel(nextMark.ids[0]!)}` : "Every mark reward unlocked"}
          </p>
        </button>
      </div>
      {/* The rules fold away: one tap instead of a block of text to scroll past. */}
      <details className="font-body group rounded-2xl border-[3px] border-black bg-white/[0.05] px-3 text-xs leading-snug text-white/75 lg:text-[0.8125rem]">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 text-sm font-bold text-white/85 [&::-webkit-details-marker]:hidden">
          How tasks work
          <span aria-hidden className="text-base transition-transform group-open:rotate-90">›</span>
        </summary>
      <ul className="list-disc space-y-2.5 pb-3 pl-5">
        <li>Tasks count only in raids: an extract after 8+ minutes on the map, containers and bodies once each, real kills.</li>
        <li>Unfinished tasks carry over with their progress. One free swap a day.</li>
        <li>Each task pays {QUEST.XP} XP, up to {QUEST.DAILY_XP_MAX} a day, on top of the daily raid XP limit. No CR, no items.</li>
        <li>Each finished task is a mark toward cosmetic rewards.</li>
        <li>
          {SPOILS_SOON_TEXT} <TradeSpoilsLink className="font-bold text-zooa-lime underline-offset-4 hover:underline" />
        </li>
      </ul>
      </details>
    </div>
  );
}

/** What a task card says about SPOILS (lib/idos/spoils-grants), or null. */
type SpoilsChip = { text: string; tone: "earn" | "wait" | "done" | "iou" };

function spoilsChip(info: SpoilsQuestInfo | undefined, s: QuestSlotDto): SpoilsChip | null {
  if (!info?.linked) return null;
  const g = info.today[s.slot];
  const amt = g?.spoils ? `${fmtInt(g.spoils)} ` : "";
  if (g?.status === "pending" || g?.status === "sent") {
    // In the iDos client the grant goes out by itself (POST /api/idos/spoils/sync); elsewhere it waits for an iDos session.
    return idosClientSession() ? { text: `${amt}SPOILS pending`, tone: "wait" } : { text: `Claim ${amt}SPOILS on iDos`, tone: "wait" };
  }
  if (g?.status === "claimed") return { text: `+${amt}SPOILS`, tone: "done" };
  if (g?.status === "iou") return { text: `${amt}SPOILS (pending pool)`, tone: "iou" };
  if (g) return null;
  // Rewards go by the order tasks are finished today (1st / 2nd / 3rd), so every open task shows the next one.
  if (!s.done && info.eligibleNow && info.nextReward !== null && info.slots.includes(s.slot)) {
    return { text: `+${fmtInt(info.nextReward)} SPOILS`, tone: "earn" };
  }
  return null;
}

const CHIP_TONE: Readonly<Record<SpoilsChip["tone"], string>> = {
  earn: "bg-amber-300 text-black",
  wait: "bg-white/15 text-white",
  done: "bg-zooa-lime text-black",
  iou: "bg-amber-300/70 text-black",
};

/** One line above the tasks: how to earn SPOILS for them, or what is still owed. */
function SpoilsNote({ info }: { info: SpoilsQuestInfo }) {
  const text = !info.linked
    ? "Link iDos to earn SPOILS"
    : !info.eligibleNow
      ? info.why === "too_new"
        ? `Tasks earn SPOILS once your account is ${info.minAgeH} h old`
        : `Tasks earn SPOILS from level ${info.minLevel}`
      : info.waiting > 0 && !idosClientSession()
        ? `${info.waiting} SPOILS reward${info.waiting === 1 ? "" : "s"} to claim on iDos`
        : info.iou > 0
          ? `${info.iou} task reward${info.iou === 1 ? "" : "s"} in SPOILS (pending pool)`
          : `Today's 1st / 2nd / 3rd finished task: ${SPOILS_TASK_REWARDS.map(fmtInt).join(" / ")} SPOILS`;
  return <p className="font-body text-xs lg:text-[0.8125rem] font-bold uppercase tracking-wider text-amber-300">{text}</p>;
}

function TaskCard({ slot: s, canSwap, spoils }: { slot: QuestSlotDto; canSwap: boolean; spoils: SpoilsChip | null }) {
  const { reroll } = useQuests();
  const { toast } = useLobby();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const pct = s.need > 0 ? Math.min(100, (s.progress / s.need) * 100) : 0;

  const swap = async () => {
    setBusy(true);
    const r = await reroll(s.slot);
    setBusy(false);
    setConfirm(false);
    playUi(r.ok ? "click" : "error");
    toast(r.message);
  };

  return (
    <li
      className={clsx(
        "rounded-2xl border-[3px] border-black px-3 py-2.5",
        s.done ? "bg-zooa-lime/15" : "bg-[#1d2333]/90",
      )}
    >
      <div className="flex items-start gap-3">
        <span
          className={clsx(
            "mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border-[3px] border-black text-sm",
            s.done ? "bg-zooa-lime text-black" : "bg-white/10 text-white/70",
          )}
          aria-hidden
        >
          {s.done ? "✓" : s.slot + 1}
        </span>
        <div className="min-w-0 flex-1">
          <p className={clsx("text-base tracking-wide", s.done ? "text-zooa-lime" : "text-white")}>{s.label}</p>
          <p className="font-body mt-0.5 text-xs lg:text-[0.8125rem] leading-snug text-white/70">{s.hint}</p>
          {s.carried && <p className="font-body mt-1 text-xs lg:text-[0.8125rem] font-bold uppercase tracking-wider text-amber-300">Carried over</p>}
        </div>
        <span className="flex shrink-0 flex-col items-end gap-1">
          <span
            className={clsx(
              "font-body shrink-0 rounded-full border-2 border-black px-2 py-0.5 text-xs lg:text-[0.8125rem] font-bold tabular-nums",
              s.done ? "bg-zooa-lime text-black" : "bg-sky-300 text-black",
            )}
          >
            {s.done ? "Done" : `+${s.xp} XP`}
          </span>
          {spoils && (
            <span
              className={clsx(
                "font-body whitespace-nowrap rounded-full border-2 border-black px-2 py-0.5 text-xs lg:text-[0.8125rem] font-bold",
                CHIP_TONE[spoils.tone],
              )}
            >
              {spoils.text}
            </span>
          )}
        </span>
      </div>
      <div className="mt-2 flex items-center gap-3">
        <span
          className="block h-3 min-w-0 flex-1 overflow-hidden rounded-full border-2 border-black bg-black/55"
          role="progressbar"
          aria-label={s.label}
          aria-valuemin={0}
          aria-valuemax={s.need}
          aria-valuenow={s.progress}
        >
          <span className="block h-full rounded-full bg-zooa-lime" style={{ width: `${pct}%` }} />
        </span>
        <span className="font-body shrink-0 text-sm font-semibold tabular-nums text-white/80">
          {s.progress}/{s.need}
        </span>
        {!s.done && canSwap && !confirm && (
          <button
            type="button"
            onClick={() => setConfirm(true)}
            className="font-body min-h-11 shrink-0 rounded-xl border-[3px] border-black bg-white/10 px-3 text-xs lg:text-[0.8125rem] font-bold text-white/85 hover:bg-white/15 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70"
          >
            Swap
          </button>
        )}
      </div>
      {confirm && (
        <div className="font-body mt-2 flex flex-wrap items-center gap-2 rounded-xl border-2 border-black bg-black/30 px-3 py-2 text-sm">
          <span className="min-w-0 flex-1 text-white/80">
            Swap for a new task?{s.progress > 0 ? " Its progress resets." : ""} One free swap a day.
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={() => void swap()}
            className="toon-btn min-h-11 px-4 text-sm disabled:opacity-60"
          >
            <span className="optical-center">{busy ? "Swapping…" : "Swap"}</span>
          </button>
          <button type="button" disabled={busy} onClick={() => setConfirm(false)} className="toon-btn-ghost min-h-11 px-4 text-sm">
            <span className="optical-center">Keep</span>
          </button>
        </div>
      )}
    </li>
  );
}
