"use client";

/**
 * End-of-raid overlay v2: extracted gear (to the stash), the junk auto-sell receipt (CR lines,
 * coin tick per line), dog tags, broken items (lost to the pool) and items left in your body,
 * kills and time; on a death the recap card (who killed you and with what, OutcomeMsg.recap). Driven by S2C.OUTCOME (OutcomeMsg) and S2C.SETTLED (MatchSummaryMsg); the web
 * API's final credits (after applyExit: autosell mult, dog-tag repeat rule) can be passed later
 * through `finalCredits`, and the receipt re-totals itself. The way on: "Play again" (the lobby's
 * PLAY gate), "Back to lobby", and for a guest the register call (this raid's loot after an extract).
 */

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { BREAK_CHANCE_ON_DEATH, XP, type MatchSummaryMsg, type OutcomeMsg, type SoldLine, type SpectateEndReason } from "@extract/shared";
import { playUi } from "@/game/audio/ui-sounds";
import { buildReceipt, fmtClock, xpLineText } from "@/lib/items-ui";
import { REGISTER_HREF, guestRegisterCta } from "@/lib/raid-screen";
import type { RoomExit } from "@/lib/room-exit";
import { killedByLine, npcKillsLine, npcLabels, type KillTally } from "@/game/npc-labels";
import { earlyExtract } from "@/game/hud";
import { DogTagRow, ItemStrip, SellReceipt } from "./inventory/outcome-receipt";
import { DeathRecapCard } from "./death-recap-card";
import { nextMateKey, spectateEndedLine } from "./spectate-replay";

/** Delay before the result card appears, so the player sees the moment of death / extraction. */
const CONTENT_DELAY_MS = 900;

export interface FinalCredits {
  /** CR actually credited by applyExit. */
  credits: number;
  /** Autosell multiplier applied. */
  mult: number;
  /** Final receipt lines, when the API returns them. */
  lines?: SoldLine[];
}

export interface MatchOutcomeOverlayProps {
  visible: boolean;
  /** This player's personal result (S2C.OUTCOME). */
  outcome: OutcomeMsg | null;
  /** End-of-match scoreboard (S2C.SETTLED). */
  settlement: MatchSummaryMsg | null;
  raidEnded: boolean;
  disconnected: boolean;
  /** Why the room dropped us, when it was a kick (e.g. joined from another tab). */
  kick?: RoomExit | null;
  /** Final numbers from the web API after settlement; null/undefined = show the server estimate. */
  finalCredits?: FinalCredits | null;
  /**
   * The local player's kills split by victim (renderer tally of its own KillMsgs): "Players killed N ·
   * NPCs killed M (boss K)". Missing (e.g. after a reconnect) = the server's total under "Kills".
   */
  killTally?: KillTally | null;
  /**
   * WORLD v6: match clock when this entry started (SelfState.enteredAt); the stats then show the
   * time on the map instead of the map clock. 0 / missing = legacy (the clock is the raid time).
   */
  enteredAtMs?: number;
  /** Coin sound per receipt line; defaults to the shared UI coin sound. Pass a no-op to mute. */
  onCoin?: () => void;
  onContinue: () => void;
  /**
   * "Play again" next to "Back to lobby" on the result card: back to the menu, which presses PLAY
   * (play-again.tsx). Missing = only "Back to lobby".
   */
  onPlayAgain?: () => void;
  /**
   * Party mates still on the map that can be watched (server-checked, sim/spectate.ts), and why the
   * last watch ended. Null / no mates = no Spectate button.
   */
  spectate?: SpectateOffer | null;
  /** The death replay can be watched (again): a "Watch replay" button. */
  onWatchReplay?: () => void;
  /** The first-raid quest chain ran in this raid: a guest who extracted gets the save prompt. */
  ranFirstRaid?: boolean;
}

export interface SpectateOffer {
  mates: Array<{ key: string; name: string }>;
  ended: { reason: SpectateEndReason; name: string } | null;
  onSpectate: (key: string) => void;
}

export function MatchOutcomeOverlay({
  visible,
  outcome,
  settlement,
  raidEnded,
  disconnected,
  kick = null,
  finalCredits = null,
  killTally = null,
  enteredAtMs = 0,
  onCoin = defaultCoin,
  onContinue,
  onPlayAgain,
  spectate = null,
  onWatchReplay,
  ranFirstRaid = false,
}: MatchOutcomeOverlayProps) {
  const [dim, setDim] = useState(false);
  const [showContent, setShowContent] = useState(false);
  const [saveClosed, setSaveClosed] = useState(false);

  useEffect(() => {
    if (!visible) {
      setDim(false);
      setShowContent(false);
      return;
    }
    // Two frames so the opacity transition actually runs from 0.
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setDim(true));
    });
    const t = window.setTimeout(() => setShowContent(true), CONTENT_DELAY_MS);
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      window.clearTimeout(t);
    };
  }, [visible]);

  if (!visible) return null;

  return (
    <div className="fixed inset-0 z-[100] flex flex-col pl-[var(--safe-l)] pr-[var(--safe-r)]">
      <div
        className={clsx(
          "pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_center,rgba(6,8,12,0.55),rgba(6,8,12,0.92))] transition-opacity duration-700 ease-out",
          dim ? "opacity-100" : "opacity-0",
        )}
        aria-hidden
      />
      {showContent && (
        // Never a page scroll: the card is at most the screen's height; only its item list scrolls
        // (with faded edges) when a big haul doesn't fit. Landscape: a wide two-column card.
        <div className="relative flex min-h-0 flex-1 overflow-hidden p-4 sm:p-8 short:!p-2">
          <div className={clsx("m-auto flex max-h-full w-full max-w-xl flex-col animate-outcome-enter", outcome && "land:max-w-5xl")}>
            {outcome ? (
              <ResultCard
                outcome={outcome}
                settlement={settlement}
                finalCredits={finalCredits}
                killTally={killTally}
                enteredAtMs={enteredAtMs}
                onCoin={onCoin}
                onContinue={onContinue}
                onPlayAgain={onPlayAgain}
                spectate={spectate}
                onWatchReplay={onWatchReplay}
              />
            ) : (
              <WaitingCard raidEnded={raidEnded} disconnected={disconnected} kick={kick} onContinue={onContinue} />
            )}
          </div>
          {outcome?.guest && outcome.exit === "extract" && ranFirstRaid && !saveClosed && (
            <FirstRaidSavePrompt kept={buildReceipt(outcome.extracted, outcome.sold, null).kept.length} onClose={() => setSaveClosed(true)} />
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Vlad 13.10: a guest who finished the first-raid quest chain (extracted on it) is asked once, over
 * the result card, to make an account so the loot is kept (the new account, or a sign-in, takes over
 * the guest's last extraction). "Later" leaves the result card with its own register call.
 */
function FirstRaidSavePrompt({ kept, onClose }: { kept: number; onClose: () => void }) {
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/55 p-4 short:p-2" role="dialog" aria-modal="true" aria-labelledby="first-raid-save-title">
      <div className="toon-panel animate-outcome-enter w-full max-w-md bg-[#161b28] p-5 text-center short:p-3">
        <p className="font-body text-xs font-bold uppercase tracking-[0.2em] text-zooa-lime">First raid complete</p>
        <h2 id="first-raid-save-title" className="toon-text mt-1 text-3xl tracking-wide text-white short:text-2xl">
          Keep your loot
        </h2>
        <p className="font-body mx-auto mt-2 max-w-[36ch] text-sm font-semibold leading-snug text-white/80 short:mt-1">
          {kept > 0
            ? `You brought out ${kept} ${kept === 1 ? "item" : "items"}. Create a free account now and ${kept === 1 ? "it goes" : "they go"} to your stash — guests lose their loot.`
            : "Create a free account now: keep what you bring out, earn XP and climb the ranks. Guests lose their loot."}
        </p>
        <div className="mt-4 flex flex-col gap-2 short:mt-2">
          <Link href={REGISTER_HREF} replace className="toon-btn min-h-14 text-xl tracking-wide short:min-h-11 short:text-lg">
            <span className="optical-center">Create account</span>
          </Link>
          <Link href="/auth/login?next=/play" replace className="toon-btn-ghost min-h-11 text-base">
            <span className="optical-center">I have an account</span>
          </Link>
          <button type="button" onClick={onClose} className="font-body min-h-10 text-sm font-semibold text-white/70 underline-offset-4 hover:text-white hover:underline">
            Later
          </button>
        </div>
      </div>
    </div>
  );
}

function defaultCoin() {
  playUi("coin");
}

const EXIT_STYLE = {
  extract: { title: "Extracted!", color: "text-zooa-lime", band: "bg-zooa-lime" },
  dead: { title: "Eliminated", color: "text-rose-400", band: "bg-rose-500" },
  timeout: { title: "Time's up", color: "text-amber-300", band: "bg-amber-400" },
  mia: { title: "Caught in the wipe", color: "text-amber-300", band: "bg-amber-400" },
} as const satisfies Record<OutcomeMsg["exit"], { title: string; color: string; band: string }>;

function ResultCard({
  outcome,
  settlement,
  finalCredits,
  killTally,
  enteredAtMs,
  onCoin,
  onContinue,
  onPlayAgain,
  spectate,
  onWatchReplay,
}: {
  outcome: OutcomeMsg;
  settlement: MatchSummaryMsg | null;
  finalCredits: FinalCredits | null;
  killTally: KillTally | null;
  enteredAtMs: number;
  onCoin: () => void;
  onContinue: () => void;
  onPlayAgain?: () => void;
  spectate: SpectateOffer | null;
  onWatchReplay?: () => void;
}) {
  const style = EXIT_STYLE[outcome.exit];
  const recap = outcome.exit === "dead" ? outcome.recap : undefined;
  const L = npcLabels();
  // v5 participants are humans only; the filter keeps pre-v5 reports (with bots) honest too.
  const humans = settlement?.participants.filter((p) => !p.isBot) ?? [];
  const raidersOut = humans.filter((p) => p.exitType === "extract").length;
  const npc = settlement?.npcSummary;
  const receipt = useMemo(
    () => buildReceipt(outcome.extracted, outcome.sold, outcome.guest ? null : finalCredits),
    [outcome.extracted, outcome.sold, outcome.guest, finalCredits],
  );

  return (
    // Landscape: result, stats and the way back on the left, the loot and XP on the right. The right
    // side is the screen's only scroll area, and only when a big haul is taller than the screen.
    <section className="toon-panel flex max-h-full min-h-0 flex-col overflow-hidden bg-[#161b28]/95 p-0" aria-live="polite">
      <div className={clsx("h-3 shrink-0 border-b-[3px] border-black", style.band)} aria-hidden />
      <div className="flex min-h-0 flex-col p-6 sm:p-8 land:grid land:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] land:grid-rows-[minmax(0,1fr)] land:gap-8 short:!gap-4 short:!p-4">
        <div className="contents land:flex land:min-h-0 land:flex-col">
        <p className={clsx("shrink-0 text-xs uppercase tracking-[0.25em] text-white/50", recap && "short:hidden")}>Raid result</p>
        <h2
          className={clsx(
            "toon-text mt-2 shrink-0 text-5xl tracking-wide sm:text-6xl short:!text-4xl",
            // With the recap card the left column is tall: a smaller title on short screens.
            recap && "short:mt-0 short:!text-3xl",
            style.color,
          )}
        >
          {style.title}
        </h2>
        {recap ? (
          // Death recap: who killed you and with what (replaces the one-line "Killed by" subtitle).
          <DeathRecapCard recap={recap} className="mt-3 shrink-0 short:mt-1.5" />
        ) : (
          <p className="font-body mt-3 shrink-0 text-lg font-semibold leading-snug text-white/85 short:mt-1.5 short:text-base">{subtitle(outcome)}</p>
        )}


        <dl
          className={clsx(
            "mt-6 grid shrink-0 gap-2 border-t-[3px] border-black/50 pt-5 text-center short:mt-3 short:pt-3",
            // Short screens with the recap card: the stats fold into one line below (no scroll, no overlap).
            recap && "short:hidden",
            killTally ? "grid-cols-2 gap-y-4 sm:grid-cols-4" : "grid-cols-3",
          )}
        >
          {killTally ? (
            <>
              <Stat label={L.playersKilled} value={String(killTally.players)} />
              <Stat
                label={L.npcsKilled}
                value={npcKillsLine(killTally)}
                title="Marauders, guards and bosses you killed this raid"
              />
            </>
          ) : (
            <Stat label="Kills" value={String(outcome.kills)} />
          )}
          {enteredAtMs > 0 ? (
            <Stat
              label="On the map"
              value={fmtClock(Math.max(0, outcome.atMs - enteredAtMs))}
              title="Time from your drop-in to the end of this run"
            />
          ) : (
            <Stat label={outcome.exit === "extract" ? "Out at" : "Survived"} value={fmtClock(outcome.atMs)} />
          )}
          <Stat
            label="Extracted"
            value={settlement ? `${raidersOut}/${humans.length}` : "…"}
            title={settlement ? `${raidersOut} of ${humans.length} raiders got out` : "The map is still running"}
          />
        </dl>
        {recap && (
          <p className="font-body mt-1.5 hidden shrink-0 text-center text-xs font-semibold tabular-nums text-white/70 short:block">
            {[
              killTally ? `${L.playersKilled} ${killTally.players} · ${L.npcsKilled} ${npcKillsLine(killTally)}` : `Kills ${outcome.kills}`,
              enteredAtMs > 0 ? `On the map ${fmtClock(Math.max(0, outcome.atMs - enteredAtMs))}` : `Survived ${fmtClock(outcome.atMs)}`,
              settlement ? `Extracted ${raidersOut}/${humans.length}` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        )}
        {npc && (
          <p className={clsx("font-body mt-3 shrink-0 text-center text-xs leading-relaxed text-white/50", recap && "short:hidden")}>
            {npcRaidLine(npc)}
          </p>
        )}

        {/* After the run: watch a party mate still on the map, or the death replay again. */}
        <AfterRunActions spectate={spectate} onWatchReplay={outcome.exit === "dead" ? onWatchReplay : undefined} />

        {/* Always on screen: under the list in portrait, at the bottom of the left column in landscape. */}
        <OutcomeActions onContinue={onContinue} onPlayAgain={onPlayAgain} />
        </div>
        <div className="scroll-fade mt-6 min-h-0 flex-1 space-y-5 overflow-y-auto py-1 land:mt-0 short:space-y-3">
          {/* Guests: the register call heads the loot it promises to keep (and never squeezes the
              left column, which has to fit a 390 px tall phone with the death recap). */}
          {outcome.guest && <GuestRegister exit={outcome.exit} kept={receipt.kept.length} credits={receipt.total} />}
          {outcome.exit === "extract" && (
            <>
              <ItemStrip
                title={outcome.guest ? "Brought out — register to keep it" : "To your stash"}
                items={receipt.kept}
                tone={outcome.guest ? "dim" : "normal"}
                empty="No gear this time — the basic gear never counts. Search bodies and crates for weapons and armor."
              />
              <SellReceipt receipt={receipt} guest={outcome.guest} onCoin={onCoin} />
              <DogTagRow names={receipt.dogTags} />
            </>
          )}

          {outcome.exit === "dead" && (
            <>
              {outcome.dropped.length === 0 && outcome.lost.length === 0 ? (
                <p className="font-body text-base leading-relaxed text-white/70">
                  You only carried the basic gear, so nothing was lost.
                </p>
              ) : (
                <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
                  <ItemStrip title="Broken — lost" items={outcome.lost} tone="broken" empty="Nothing broke. Lucky!" />
                  <ItemStrip
                    title="Left in your body"
                    items={outcome.dropped}
                    empty="Nothing left behind."
                    note="Anyone who searches your body can take these."
                  />
                </div>
              )}
              <p className="font-body rounded-xl border-2 border-black/60 bg-black/30 px-3 py-2 text-sm leading-relaxed text-white/70">
                On death each weapon, armor and backpack has a {Math.round(BREAK_CHANCE_ON_DEATH * 100)}% chance to
                break. Everything else stays in your body, along with your dog tag. The basic gear never drops.
              </p>
            </>
          )}

          {(outcome.exit === "timeout" || outcome.exit === "mia") && (
            <ItemStrip
              title="Lost on the map"
              items={outcome.lost}
              tone="dim"
              empty="You only carried the basic gear, so nothing was lost."
            />
          )}
          <XpBlock outcome={outcome} enteredAtMs={enteredAtMs} />
        </div>
      </div>
    </section>
  );
}

/**
 * The way on from a result: "Back to lobby" beside "Play again" (yellow, like the lobby's PLAY; the
 * menu presses PLAY for the player, play-again.tsx). Without onPlayAgain only "Back to lobby". No
 * autofocus: a Space still held from a roll at the moment of death would press it.
 */
function OutcomeActions({ onContinue, onPlayAgain }: { onContinue: () => void; onPlayAgain?: () => void }) {
  return (
    <div className="order-last mt-6 flex shrink-0 gap-3 land:order-none land:mt-auto short:gap-2">
      <button
        type="button"
        onClick={onContinue}
        className={clsx(
          "min-h-14 shrink-0 tracking-wide short:min-h-12",
          onPlayAgain ? "toon-btn-ghost px-4 text-base" : "toon-btn w-full text-xl",
        )}
      >
        Back to lobby
      </button>
      {onPlayAgain && (
        <button
          type="button"
          onClick={onPlayAgain}
          title="Drop in again: the same as PLAY in the lobby"
          className="toon-btn min-h-14 min-w-0 flex-1 bg-[linear-gradient(180deg,#fff27a,#ffd91f_45%,#ffb800)] px-4 text-2xl tracking-wide short:min-h-12 short:text-xl"
        >
          Play again
        </button>
      )}
    </div>
  );
}

/**
 * A guest's register call (lime, like the menu's Register): after an extract with something brought
 * out it promises this raid's loot (the new account takes over the guest's last extraction),
 * otherwise XP and keeping loot from now on (lib/raid-screen.ts guestRegisterCta).
 */
/** `kept`: what reaches the stash (junk sells at the exit); `credits`: what the junk sells for. */
function GuestRegister({ exit, kept, credits }: { exit: OutcomeMsg["exit"]; kept: number; credits: number }) {
  const cta = guestRegisterCta(exit, kept, credits);
  return (
    // replace: the register page takes the place of the raid screen's own Back entry
    // (use-back-trap.ts), so Back from there lands in the lobby.
    <Link
      href={REGISTER_HREF}
      replace
      className="toon-btn !flex min-h-14 w-full flex-col gap-0.5 px-4 py-2 text-center short:min-h-12 short:py-1.5"
    >
      <span className="text-xl leading-tight tracking-wide short:text-lg">{cta.label}</span>
      <span className="font-body text-xs font-bold leading-snug text-black/70">{cta.sub}</span>
    </Link>
  );
}

/** "Spectate <mate>" (› picks the next mate), "Watch replay", and why the last watch ended. */
function AfterRunActions({ spectate, onWatchReplay }: { spectate: SpectateOffer | null; onWatchReplay?: () => void }) {
  const mates = spectate?.mates ?? [];
  const [pick, setPick] = useState<string | null>(null);
  const chosen = mates.find((m) => m.key === pick) ?? mates[0] ?? null;
  const note = spectateEndedLine(spectate?.ended ?? null);
  if (!chosen && !onWatchReplay && !note) return null;
  return (
    <div className="order-last mt-4 flex shrink-0 flex-col gap-2 land:order-none land:mt-4 short:mt-2">
      {note && <p className="font-body text-center text-sm font-semibold text-amber-200/90 short:text-xs">{note}</p>}
      <div className="flex gap-2">
        {chosen && spectate && (
          <div className="flex min-w-0 flex-1 gap-1.5">
            <button
              type="button"
              onClick={() => spectate.onSpectate(chosen.key)}
              className="toon-btn-ghost min-h-11 min-w-0 flex-1 px-3 text-base tracking-wide short:min-h-10"
              title="Watch your party mate's view until they die or extract"
              aria-label={`Spectate ${chosen.name}`}
            >
              <span className="shrink-0">Spectate</span>
              <span className="ml-1.5 min-w-0 truncate">{chosen.name}</span>
            </button>
            {mates.length > 1 && (
              <button
                type="button"
                aria-label="Next mate"
                onClick={() => setPick(nextMateKey(mates, chosen.key))}
                className="toon-btn-ghost min-h-11 shrink-0 px-3 text-lg short:min-h-10"
              >
                ›
              </button>
            )}
          </div>
        )}
        {onWatchReplay && (
          <button
            type="button"
            onClick={onWatchReplay}
            className={clsx("toon-btn-ghost min-h-11 px-3 text-base tracking-wide short:min-h-10", chosen ? "shrink-0" : "flex-1")}
            title="Watch your last moments again"
          >
            {chosen ? "Replay" : "Watch replay"}
          </button>
        )}
      </div>
    </div>
  );
}

function subtitle(o: OutcomeMsg): string {
  if (o.exit === "extract") return o.guest ? "You made it out! Register now to keep what you brought out." : "Everything you carried is yours to keep.";
  if (o.exit === "dead") return o.killedBy ? killedByLine(o.killedBy) : "You died.";
  if (o.exit === "mia") return "You were still on the map when it wiped. Everything you carried is lost.";
  return "You were still on the map when the raid ended. Everything you carried is lost.";
}

/**
 * XP of this exit (WORLD v6): granted by the web at settlement and re-sent in S2C.OUTCOME, so the
 * first outcome may come without it ("Counting XP…"). Guests earn none (the register call heads the
 * loot column, GuestRegister).
 */
function XpBlock({ outcome, enteredAtMs }: { outcome: OutcomeMsg; enteredAtMs: number }) {
  if (outcome.guest) {
    return (
      <p className="font-body rounded-xl border-2 border-black/60 bg-black/30 px-3 py-2 text-sm leading-relaxed text-white/70">
        Guests earn no XP or levels. Registered raiders get XP for kills, searches and extracts.
      </p>
    );
  }
  if (outcome.xp === undefined) {
    return (
      <p className="font-body flex items-center gap-2 text-sm text-white/55">
        <span className="h-4 w-4 animate-spin rounded-full border-2 border-black border-t-zooa-lime" aria-hidden />
        Counting XP…
      </p>
    );
  }
  const lines = outcome.xpLines ?? [];
  return (
    <section className="rounded-xl border-[3px] border-black/60 bg-black/30 px-4 py-3" aria-label="Experience">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-xs uppercase tracking-[0.22em] text-white/55">Experience</h3>
        <p className="toon-text-thin text-2xl tabular-nums text-sky-300">+{Math.max(0, Math.round(outcome.xp))} XP</p>
      </div>
      {lines.length > 0 ? (
        <ul className="font-body mt-2 space-y-1 text-sm">
          {lines.map((l, i) => {
            const t = xpLineText(l);
            return (
              <li key={`${l.key}-${i}`} className="flex items-baseline justify-between gap-3">
                <span className="text-white/80">
                  {t.label}
                  {t.detail && <span className="ml-2 text-white/45">{t.detail}</span>}
                </span>
                <span className={clsx("tabular-nums", l.xp < 0 ? "text-rose-300" : "text-white")}>{t.xp}</span>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="font-body mt-1 text-sm text-white/55">
          No XP this time — extract after 8 minutes on the map, search containers and take down NPCs.
        </p>
      )}
      {lines.length > 0 && earlyExtract(outcome, enteredAtMs) && (
        <p className="font-body mt-2 text-xs leading-relaxed text-amber-200/90">
          Stay {Math.round(XP.MIN_ONMAP_MS / 60_000)}+ min on the map for extract XP: this extract came after {fmtClock(outcome.atMs - enteredAtMs)}.
        </p>
      )}
      {outcome.level !== undefined && outcome.level > 0 && (
        <p
          className={clsx(
            "toon-text mt-3 text-center tracking-[0.2em]",
            outcome.levelUp ? "animate-outcome-enter text-3xl text-zooa-lime" : "text-lg text-white/70",
          )}
        >
          {outcome.levelUp ? `LEVEL ${outcome.level}` : `Level ${outcome.level}`}
        </p>
      )}
    </section>
  );
}

/** "This raid: 31 NPCs, 9 taken down by players (boss 1 of 2)". */
export function npcRaidLine(n: NonNullable<MatchSummaryMsg["npcSummary"]>): string {
  const spawned = n.spawned.boss + n.spawned.guard + n.spawned.marauder;
  const killed = n.killedByHumans.boss + n.killedByHumans.guard + n.killedByHumans.marauder;
  const boss = n.spawned.boss > 0 ? ` (boss ${n.killedByHumans.boss} of ${n.spawned.boss})` : "";
  return `This raid: ${spawned} NPCs, ${killed} taken down by players${boss}`;
}

function Stat({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div title={title}>
      <dt className="text-[0.65rem] uppercase tracking-[0.18em] text-white/45">{label}</dt>
      <dd className="toon-text-thin mt-1 text-2xl tabular-nums text-white">{value}</dd>
    </div>
  );
}

function WaitingCard({
  raidEnded,
  disconnected,
  kick,
  onContinue,
}: {
  raidEnded: boolean;
  disconnected: boolean;
  kick: RoomExit | null;
  onContinue: () => void;
}) {
  const title = kick ? kick.title : disconnected ? "Connection lost" : raidEnded ? "Raid over" : "Counting your loot…";
  const body = kick
    ? kick.message
    : disconnected
      ? "You were disconnected from the raid. Its result is saved when the raid ends."
      : "Waiting for the server to send your result.";
  return (
    <section className="toon-panel bg-[#161b28]/95 p-8 text-center">
      <h2 className="toon-text text-4xl tracking-wide text-white">{title}</h2>
      <p className="font-body mt-4 text-base leading-relaxed text-white/70">{body}</p>
      {!disconnected && (
        <div className="mx-auto mt-6 h-10 w-10 animate-spin rounded-full border-4 border-black border-t-zooa-lime" aria-hidden />
      )}
      <button type="button" onClick={onContinue} className="toon-btn mt-8 min-h-12 w-full text-lg tracking-wide">
        Back to lobby
      </button>
    </section>
  );
}
