"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { SEASON_RULES, appealMaxChars, type SanctionKind } from "@extract/shared";
import { shortAddress } from "@/lib/wallet/siws";
import { fetchWithReauth } from "./reauth";
import { SeasonPrizesSection } from "@/components/season/my-prizes";

/**
 * Account & payouts (WP-13, GS §8.4, §8.8, Z-6): the player's side of integrity.
 *  - Payout address: where a top-3 guild's SPOILS share goes — the linked Solana wallet (the NFT goes there
 *    too) or the linked iDos account. Setting it asks for a fresh sign-in (the re-auth prompt); after the
 *    payout lock (T−14) a change holds the payout for a manual check, so the dialog says the date.
 *  - Season prizes (WP-16, components/season/my-prizes.tsx): what the account won and what each prize waits for.
 *  - Log out everywhere: every other session ends (other devices, the iDos app); this one stays.
 *  - Account standing: sanctions in force and past ones, with the one appeal each allows (within
 *    SEASON_RULES.APPEAL_MS).
 * No <form> (the iDos frame drops form submits).
 */

export interface PayoutDest {
  dest: string | null;
  kind: "sol" | "idos" | null;
  at: string | null;
  wallet: string | null;
  idos: boolean;
  held: boolean;
  current: boolean;
  lockAt: string | null;
}

export interface Sanction {
  id: number;
  kind: SanctionKind;
  reason: string;
  until: string | null;
  at: string;
  revokedAt: string | null;
  live: boolean;
  appeal: { status: "open" | "upheld" | "granted"; decision: string | null } | null;
}

const KIND_TEXT: Record<SanctionKind, string> = {
  warn: "Warning",
  strike: "Strike",
  chat_hide: "Chat messages hidden",
  chat_mute: "Muted in chat",
  chat_shadow: "Chat limited",
  chat_ban: "Banned from chat",
  name_reset: "Nickname reset",
  reports_ignored: "Reports paused",
  no_points: "No season points",
  no_prize: "No season prize",
  ban: "Account banned",
};

export function sanctionTitle(kind: SanctionKind): string {
  return KIND_TEXT[kind] ?? "Restriction";
}

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const dateTime = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

export function sanctionUntilText(s: Pick<Sanction, "until" | "live" | "revokedAt">): string {
  if (s.revokedAt) return "Lifted";
  if (!s.live) return "Over";
  return s.until ? `Until ${dateTime(s.until)}` : "No end date";
}

export function appealOpen(s: Pick<Sanction, "at" | "live" | "appeal" | "revokedAt">, now = Date.now()): boolean {
  return !s.appeal && !s.revokedAt && now - new Date(s.at).getTime() <= SEASON_RULES.APPEAL_MS;
}

async function readJson<T>(res: Response): Promise<T | null> {
  return (await res.json().catch(() => null)) as T | null;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border-[3px] border-black bg-black/25 p-3">
      <h3 className="text-lg tracking-wide text-white">{title}</h3>
      <div className="mt-2 flex flex-col gap-2">{children}</div>
    </section>
  );
}

function Note({ ok, text }: { ok: boolean; text: string }) {
  return (
    <p role={ok ? "status" : "alert"} className={clsx("font-body text-sm font-semibold", ok ? "text-zooa-lime" : "text-rose-300")}>
      {text}
    </p>
  );
}

function PayoutSection() {
  const [dto, setDto] = useState<PayoutDest | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/account/payout-dest", { credentials: "include", cache: "no-store" });
      if (!res.ok) throw new Error("bad");
      setDto(await readJson<PayoutDest>(res));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const choose = async (kind: "sol" | "idos") => {
    setBusy(true);
    setNote(null);
    try {
      const res = await fetchWithReauth("/api/account/payout-dest", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind }),
      });
      const body = await readJson<PayoutDest & { changed?: boolean; error?: string; message?: string }>(res);
      if (res.ok && body) {
        setDto(body);
        setNote({ ok: true, text: body.changed === false ? "That is your payout address already." : body.held ? "Saved. Changed after the lock, so the payout waits for a manual check." : "Saved." });
      } else setNote({ ok: false, text: body?.error === "reauth_required" ? "Not confirmed, nothing changed." : (body?.message ?? "Couldn't save it. Try again.") });
    } catch {
      setNote({ ok: false, text: "Network error. Check your connection." });
    } finally {
      setBusy(false);
    }
  };

  if (failed) return <Note ok={false} text="Couldn't load your payout address." />;
  if (!dto) return <span className="block h-16 animate-pulse rounded-xl bg-white/10 motion-reduce:animate-none" aria-hidden />;
  const now = Date.now();
  const locked = dto.lockAt !== null && now > new Date(dto.lockAt).getTime();
  return (
    <>
      <p className="font-body text-sm text-white/80">
        If your guild wins a season prize, your SPOILS share is paid here and the medal NFT goes to your Solana wallet.
      </p>
      <p className="font-body rounded-lg bg-white/[0.06] px-3 py-2 text-sm text-white">
        {dto.kind === "sol" && dto.dest ? (
          <>
            Solana wallet <span className="font-mono">{shortAddress(dto.dest.slice(4))}</span>
          </>
        ) : dto.kind === "idos" ? (
          "Your iDos Games account"
        ) : (
          <span className="text-amber-300">Not set</span>
        )}
      </p>
      {!dto.current && <Note ok={false} text="The wallet this address came from is no longer linked. Choose again." />}
      {dto.held && <p className="font-body text-xs text-amber-300">Changed after the payout lock: the payout waits for a manual check.</p>}
      {dto.lockAt && (
        <p className="font-body text-xs text-white/60">
          {locked ? `The payout lock was on ${day(dto.lockAt)}: a change now holds the payout for a manual check.` : `Set it before ${day(dto.lockAt)}. A change after that holds the payout for a manual check.`}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy || !dto.wallet} onClick={() => void choose("sol")} className={clsx(dto.kind === "sol" ? "toon-btn-ghost" : "toon-btn", "min-h-11 flex-1 px-4 text-sm")}>
          <span className="optical-center">Use my Solana wallet</span>
        </button>
        {dto.idos && (
          <button type="button" disabled={busy} onClick={() => void choose("idos")} className={clsx(dto.kind === "idos" ? "toon-btn-ghost" : "toon-btn", "min-h-11 flex-1 px-4 text-sm")}>
            <span className="optical-center">Use my iDos account</span>
          </button>
        )}
      </div>
      {!dto.wallet && <p className="font-body text-xs text-white/60">No wallet linked yet: connect one from the account menu (on spoils.gg).</p>}
      {note && <Note {...note} />}
    </>
  );
}

function SessionsSection() {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async () => {
    setBusy(true);
    setNote(null);
    try {
      const res = await fetch("/api/account/logout-all", { method: "POST", credentials: "include" });
      setNote(res.ok ? { ok: true, text: "Done. Every other session is signed out." } : { ok: false, text: "Couldn't do it. Try again." });
    } catch {
      setNote({ ok: false, text: "Network error. Check your connection." });
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };
  return (
    <>
      <p className="font-body text-sm text-white/80">Lost a phone or signed in somewhere else? Sign out everywhere except here, the iDos app included.</p>
      {confirming ? (
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => void run()} className="toon-btn min-h-11 flex-1 px-4 text-sm">
            <span className="optical-center">{busy ? "Signing out…" : "Yes, log out everywhere"}</span>
          </button>
          <button type="button" disabled={busy} onClick={() => setConfirming(false)} className="toon-btn-ghost min-h-11 px-4 text-sm">
            <span className="optical-center">Cancel</span>
          </button>
        </div>
      ) : (
        <button type="button" onClick={() => setConfirming(true)} className="toon-btn-ghost min-h-11 px-4 text-sm">
          <span className="optical-center">Log out everywhere</span>
        </button>
      )}
      {note && <Note {...note} />}
    </>
  );
}

/** One sanction with its appeal (the account dialog and the lobby notice). */
export function SanctionCard({ s, onAppealed }: { s: Sanction; onAppealed: (s: Sanction) => void }) {
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const max = appealMaxChars(s.kind);
  const send = async () => {
    if (!text.trim()) return setError("Write what happened, briefly.");
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/account/sanctions", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sanctionId: s.id, text: text.trim() }),
      });
      const body = await readJson<{ message?: string }>(res);
      if (res.ok) {
        setWriting(false);
        onAppealed({ ...s, appeal: { status: "open", decision: null } });
      } else setError(body?.message ?? "Couldn't send it. Try again.");
    } catch {
      setError("Network error. Check your connection.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={clsx("rounded-lg border-2 border-black px-3 pb-3.5 pt-2", s.live ? "bg-rose-950/40" : "bg-white/[0.04]")}>
      <div className="flex items-baseline justify-between gap-2">
        <p className={clsx("text-base tracking-wide", s.live ? "text-rose-200" : "text-white/70")}>{sanctionTitle(s.kind)}</p>
        <p className="font-body shrink-0 text-xs text-white/60">{sanctionUntilText(s)}</p>
      </div>
      <p className="font-body mt-1 break-words text-sm text-white/80">{s.reason}</p>
      <p className="font-body mt-1 text-xs text-white/50">{dateTime(s.at)}</p>
      {s.appeal ? (
        <p className="font-body mt-2 text-xs text-white/75">
          Appeal: {s.appeal.status === "open" ? "sent, an admin will look at it" : s.appeal.status === "granted" ? "granted" : "upheld"}
          {s.appeal.decision ? ` — ${s.appeal.decision}` : ""}
        </p>
      ) : appealOpen(s) ? (
        writing ? (
          <div className="mt-2 flex flex-col gap-2">
            <textarea
              className="font-body min-h-24 w-full rounded-xl border-[3px] border-black bg-white px-3 py-2 text-sm text-black focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70"
              value={text}
              maxLength={max}
              onChange={(e) => setText(e.target.value)}
              placeholder="What happened? Links to a stream or a clip help."
              aria-label="Your appeal"
            />
            <div className="flex items-center gap-2">
              <button type="button" disabled={busy} onClick={() => void send()} className="toon-btn min-h-10 flex-1 px-4 text-sm">
                <span className="optical-center">{busy ? "Sending…" : "Send appeal"}</span>
              </button>
              <span className="font-body text-xs tabular-nums text-white/50">
                {text.length}/{max}
              </span>
            </div>
            {error && <Note ok={false} text={error} />}
          </div>
        ) : (
          <button type="button" onClick={() => setWriting(true)} className="toon-btn-ghost mt-2 min-h-10 px-4 text-sm">
            <span className="optical-center">Appeal</span>
          </button>
        )
      ) : null}
    </div>
  );
}

function StandingSection() {
  const [list, setList] = useState<Sanction[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/account/sanctions", { credentials: "include", cache: "no-store" });
        if (!res.ok) throw new Error("bad");
        setList((await readJson<{ sanctions: Sanction[] }>(res))?.sanctions ?? []);
      } catch {
        setFailed(true);
      }
    })();
  }, []);
  if (failed) return <Note ok={false} text="Couldn't load your account standing." />;
  if (!list) return <span className="block h-12 animate-pulse rounded-xl bg-white/10 motion-reduce:animate-none" aria-hidden />;
  if (list.length === 0) return <p className="font-body text-sm text-white/75">All clear: no restrictions on your account.</p>;
  return (
    <>
      {list.map((s) => (
        <SanctionCard key={s.id} s={s} onAppealed={(x) => setList((l) => l?.map((y) => (y.id === x.id ? x : y)) ?? null)} />
      ))}
    </>
  );
}

/** The dialog (account menu → Account & payouts; the sanction notice's Appeal opens it on the standing). */
export function AccountSafetyDialog({ onClose, standingOnly = false }: { onClose: () => void; standingOnly?: boolean }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  // A portal: the lobby's bars and panels make stacking contexts a fixed overlay inside them cannot rise above.
  return createPortal(
    <div
      className="fixed inset-0 z-[60] grid place-items-end p-3 pl-[max(0.75rem,var(--safe-l))] pr-[max(0.75rem,var(--safe-r))] pb-[max(0.75rem,var(--safe-b))] sm:place-items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-safety-title"
    >
      <div className="absolute inset-0 bg-black/65" onClick={onClose} aria-hidden />
      <div className="toon-panel relative max-h-[calc(100dvh-1.5rem)] w-full max-w-md overflow-y-auto bg-[#161b28] p-5 animate-sheet-up motion-reduce:animate-none md:p-6">
        <h2 ref={title} tabIndex={-1} id="account-safety-title" className="toon-text text-3xl tracking-wide text-zooa-lime focus:outline-none">
          {standingOnly ? "Account standing" : "Account & payouts"}
        </h2>
        <div className="mt-4 flex flex-col gap-3">
          {!standingOnly && (
            <Section title="Payout address">
              <PayoutSection />
            </Section>
          )}
          {!standingOnly && <SeasonPrizesSection />}
          <Section title="Account standing">
            <StandingSection />
          </Section>
          {!standingOnly && (
            <Section title="Sessions">
              <SessionsSection />
            </Section>
          )}
        </div>
        <button type="button" onClick={onClose} className="font-body mt-4 min-h-10 w-full text-sm font-semibold text-white/75 underline-offset-4 hover:text-white hover:underline">
          Close
        </button>
      </div>
    </div>,
    document.body,
  );
}
