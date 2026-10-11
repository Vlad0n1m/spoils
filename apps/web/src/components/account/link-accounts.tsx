"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { useSession } from "@/lib/session-context";
import { MAIN_SITE_URL, isIdosAccountEmail } from "@/lib/edition";
import { playPageUrl } from "@/lib/play-url";
import { forgetLastRaidSeen } from "@/lib/lobby/news-seen";
import { useInIdosClient } from "@/components/menu/use-idos-frame";
import { onEnterKey } from "@/lib/enter-key";

/**
 * Cross-account linking (app/api/account/link-code, app/api/account/link): one account on spoils.gg,
 * the Android app and the iDos Games client.
 *  - "Get code": a one-time code (10 minutes) of the signed-in account, with a countdown.
 *  - "Enter code": signed out or guest → signs in as the code's account (how an iDos account is used
 *    on spoils.gg or the phone without an email); signed in → a preview of both accounts, then a
 *    confirmed merge into the one with more XP.
 *  - iDos-made accounts can add an email login (app/api/account/email).
 * After a sign-in or a merge the page reloads, so every per-account resource is fetched again.
 */

interface Summary {
  nickname: string;
  level: number;
  xp: number;
  credits: number;
  items: number;
  wallet: string | null;
  idos: boolean;
  emailLogin: boolean;
}

type LinkAnswer =
  | { status: "signed_in" | "merged"; nickname: string; carried?: unknown }
  | { status: "preview"; primary: Summary; secondary: Summary; callerIs: "primary" | "secondary" }
  | { error: string; message?: string };

async function postJson<T>(path: string, body: unknown): Promise<{ ok: boolean; status: number; data: T | null }> {
  const r = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(body),
  });
  const data = (await r.json().catch(() => null)) as T | null;
  return { ok: r.ok, status: r.status, data };
}

function errorText(data: { error?: string; message?: string } | null, status: number): string {
  if (data?.message) return data.message;
  if (status === 429) return "Too many tries. Wait a minute and try again.";
  if (data?.error === "invalid_code") return "This code is wrong, expired or already used.";
  return "Something went wrong. Try again.";
}

const input =
  "font-mono w-full rounded-xl border-[3px] border-black bg-white px-4 py-3 text-center text-2xl uppercase tracking-[0.25em] text-black placeholder:text-black/30 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70";

/** "Enter code" form; also on the sign-in page ("Have a code from iDos? Enter it"). */
export function LinkCodeEntry({ signedIn, onDone }: { signedIn: boolean; onDone?: (a: { status: "signed_in" | "merged"; nickname: string }) => void }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Extract<LinkAnswer, { status: "preview" }> | null>(null);

  const done =
    onDone ??
    (() => {
      window.location.assign(playPageUrl());
    });

  const send = async (confirm: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const r = await postJson<LinkAnswer>("/api/account/link", { code: code.trim(), ...(confirm ? { confirm: true } : {}) });
      const d = r.data;
      if (r.ok && d && "status" in d) {
        if (d.status === "preview") setPreview(d);
        else {
          // A guest's last extraction moved into the account: its card shows again with the CR and XP.
          if (d.carried) forgetLastRaidSeen();
          done(d);
        }
        return;
      }
      setPreview(null);
      setError(errorText(d as { error?: string; message?: string } | null, r.status));
    } catch {
      setError("Network error. Check your connection.");
    } finally {
      setBusy(false);
    }
  };

  if (preview) {
    const keep = preview.primary;
    return (
      <div className="flex flex-col gap-3 text-left">
        <p className="font-body text-sm text-white/80">
          These two accounts become one. <b className="text-zooa-lime">{keep.nickname}</b> stays (more XP). The other account&apos;s
          items, credits, friends and cosmetics move into it; XP and pass progress keep the higher value.
        </p>
        <div className="grid grid-cols-2 gap-2">
          <AccountCard s={preview.primary} label={preview.callerIs === "primary" ? "This account · stays" : "Code account · stays"} keep />
          <AccountCard s={preview.secondary} label={preview.callerIs === "secondary" ? "This account · merged in" : "Code account · merged in"} />
        </div>
        {error && (
          <p role="alert" className="font-body text-sm font-semibold text-rose-300">
            {error}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} onClick={() => void send(true)} className="toon-btn min-h-12 flex-1 px-5 text-base">
            <span className="optical-center">{busy ? "Merging…" : "Merge accounts"}</span>
          </button>
          <button type="button" disabled={busy} onClick={() => setPreview(null)} className="toon-btn-ghost min-h-12 px-5 text-base">
            <span className="optical-center">Cancel</span>
          </button>
        </div>
        <p className="font-body text-xs text-white/55">Merging can&apos;t be undone.</p>
      </div>
    );
  }

  const ready = !busy && code.trim().length >= 8;
  // No <form>: the iDos frame drops form submits (lib/enter-key.ts).
  return (
    <div className="flex flex-col gap-3">
      <label className="font-body text-sm text-white/80" htmlFor="link-code-input">
        {signedIn ? "Enter a code from your other account to merge the two." : "Enter the code from your other device to sign in to that account here."}
      </label>
      <input
        id="link-code-input"
        className={input}
        value={code}
        onChange={(e) => setCode(e.target.value.toUpperCase())}
        onKeyDown={onEnterKey(() => {
          if (ready) void send(false);
        })}
        placeholder="ABCD-EFGH"
        autoComplete="one-time-code"
        autoCapitalize="characters"
        spellCheck={false}
        maxLength={12}
        enterKeyHint="go"
      />
      {error && (
        <p role="alert" className="font-body text-sm font-semibold text-rose-300">
          {error}
        </p>
      )}
      <button type="button" onClick={() => void send(false)} disabled={!ready} className="toon-btn min-h-12 px-5 text-base">
        <span className="optical-center">{busy ? "Checking…" : signedIn ? "Continue" : "Sign in with code"}</span>
      </button>
    </div>
  );
}

function AccountCard({ s, label, keep = false }: { s: Summary; label: string; keep?: boolean }) {
  return (
    <div className={clsx("rounded-xl border-[3px] border-black p-3", keep ? "bg-[#24301a]" : "bg-[#1d2333]")}>
      <p className="font-body text-[11px] font-semibold uppercase tracking-wider text-white/55">{label}</p>
      <p className="mt-1 truncate text-lg tracking-wide text-white">{s.nickname}</p>
      <dl className="font-body mt-1 grid grid-cols-[auto_1fr] gap-x-2 text-xs text-white/75">
        <dt>Level</dt>
        <dd className="tabular-nums">{s.level}</dd>
        <dt>CR</dt>
        <dd className="tabular-nums">{s.credits.toLocaleString("en-US")}</dd>
        <dt>Items</dt>
        <dd className="tabular-nums">{s.items}</dd>
        <dt>Wallet</dt>
        <dd className="truncate">{s.wallet ? `${s.wallet.slice(0, 4)}…${s.wallet.slice(-4)}` : "none"}</dd>
        <dt>Login</dt>
        <dd>{[s.emailLogin && "email", s.idos && "iDos"].filter(Boolean).join(" + ") || "none"}</dd>
      </dl>
    </div>
  );
}

function useCountdown(expiresAt: string | null): number {
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (!expiresAt) return;
    const end = new Date(expiresAt).getTime();
    const tick = () => setLeft(Math.max(0, Math.round((end - Date.now()) / 1000)));
    tick();
    const t = window.setInterval(tick, 1000);
    return () => window.clearInterval(t);
  }, [expiresAt]);
  return left;
}

function GetCode({ inIdos }: { inIdos: boolean }) {
  const [issued, setIssued] = useState<{ code: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const left = useCountdown(issued?.expiresAt ?? null);
  const expired = issued !== null && left === 0;

  const get = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await postJson<{ code?: string; expiresAt?: string; error?: string; message?: string }>("/api/account/link-code", {});
      if (r.ok && r.data?.code && r.data.expiresAt) setIssued({ code: r.data.code, expiresAt: r.data.expiresAt });
      else setError(errorText(r.data, r.status));
    } catch {
      setError("Network error. Check your connection.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <p className="font-body text-sm text-white/80">
        {inIdos
          ? "Get a code, then open spoils.gg or the SPOILS app on your phone and enter it: you play there with this same raider, stash and level."
          : "Get a code, then enter it on your other device or inside SPOILS on iDos Games (account menu → Link accounts)."}
      </p>
      {issued && !expired ? (
        <div className="rounded-xl border-[3px] border-black bg-white px-4 py-3 text-center text-black">
          <p className="font-mono select-all text-3xl tracking-[0.2em]">{issued.code}</p>
          <p className="font-body mt-1 text-xs font-semibold text-black/60">
            Expires in {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} · works once
          </p>
        </div>
      ) : null}
      {expired && <p className="font-body text-sm text-amber-300">That code expired. Get a new one.</p>}
      {error && (
        <p role="alert" className="font-body text-sm font-semibold text-rose-300">
          {error}
        </p>
      )}
      <button type="button" disabled={busy} onClick={() => void get()} className={issued && !expired ? "toon-btn-ghost min-h-11 px-5 text-sm" : "toon-btn min-h-12 px-5 text-base"}>
        <span className="optical-center">{busy ? "Getting a code…" : issued && !expired ? "New code" : "Get code"}</span>
      </button>
      <p className="font-body text-xs text-white/60">
        Where to enter it: {MAIN_SITE_URL.replace("https://", "")} → account menu (☰) → &quot;Have a link code? Enter it&quot;, or the sign-in page.
      </p>
    </div>
  );
}

function AddEmailLogin() {
  const { refresh } = useSession();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const field =
    "font-body w-full rounded-xl border-[3px] border-black bg-white px-3 py-2 text-base text-black focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70";
  // No <form> (the iDos frame drops form submits, lib/enter-key.ts), so no browser validation either:
  // the two checks a form would have made run here.
  const save = async () => {
    if (busy) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return setMsg({ ok: false, text: "Enter a valid email address." });
    if (password.length < 8) return setMsg({ ok: false, text: "The password needs at least 8 characters." });
    setBusy(true);
    setMsg(null);
    try {
      const r = await postJson<{ status?: string; error?: string; message?: string }>("/api/account/email", { email: email.trim(), password });
      if (r.ok) {
        setMsg({ ok: true, text: "Done. You can now sign in with this email on spoils.gg and the app." });
        void refresh();
      } else setMsg({ ok: false, text: r.data?.error === "email_taken" ? "That email already has an account. Use Get code / Enter code to merge them." : errorText(r.data, r.status) });
    } catch {
      setMsg({ ok: false, text: "Network error. Check your connection." });
    } finally {
      setBusy(false);
    }
  };
  const enter = onEnterKey(() => void save());
  return (
    <div className="flex flex-col gap-2">
      <p className="font-body text-sm text-white/80">This account signs in through iDos Games only. Add an email login to use it anywhere.</p>
      <input className={field} type="email" autoComplete="email" placeholder="Email" aria-label="Email" value={email} onChange={(e) => setEmail(e.target.value)} onKeyDown={enter} enterKeyHint="next" />
      <input
        className={field}
        type="password"
        autoComplete="new-password"
        placeholder="Password (8+ characters)"
        aria-label="Password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={enter}
        enterKeyHint="done"
      />
      {msg && (
        <p role={msg.ok ? "status" : "alert"} className={clsx("font-body text-sm font-semibold", msg.ok ? "text-zooa-lime" : "text-rose-300")}>
          {msg.text}
        </p>
      )}
      <button type="button" onClick={() => void save()} disabled={busy} className="toon-btn-ghost min-h-11 px-5 text-sm">
        <span className="optical-center">{busy ? "Saving…" : "Add email login"}</span>
      </button>
    </div>
  );
}

type Tab = "get" | "enter" | "email";

/** The Link accounts dialog (account menu; the iDos client's "Play on spoils.gg & phone" card). */
export function LinkAccountsDialog({ onClose, initialTab }: { onClose: () => void; initialTab?: Tab }) {
  const { user, loading } = useSession();
  const inIdos = useInIdosClient();
  const registered = !!user && !user.isGuest;
  const idosOnly = registered && isIdosAccountEmail(user.email);
  const [tab, setTab] = useState<Tab>(initialTab ?? (registered ? "get" : "enter"));
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!loading && !registered && tab !== "enter") setTab("enter");
  }, [loading, registered, tab]);

  const close = useCallback(() => onClose(), [onClose]);
  useEffect(() => {
    title.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [close]);

  const tabs: { id: Tab; label: string }[] = registered
    ? [{ id: "get", label: "Get code" }, { id: "enter", label: "Enter code" }, ...(idosOnly ? [{ id: "email" as const, label: "Email login" }] : [])]
    : [{ id: "enter", label: "Enter code" }];

  return (
    <div
      className="fixed inset-0 z-[60] grid place-items-end p-3 pl-[max(0.75rem,var(--safe-l))] pr-[max(0.75rem,var(--safe-r))] pb-[max(0.75rem,var(--safe-b))] sm:place-items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="link-accounts-title"
    >
      <div className="absolute inset-0 bg-black/65" onClick={close} aria-hidden />
      <div className="toon-panel relative max-h-[calc(100dvh-1.5rem)] w-full max-w-md overflow-y-auto bg-[#161b28] p-5 animate-sheet-up motion-reduce:animate-none md:p-6">
        <h2 ref={title} tabIndex={-1} id="link-accounts-title" className="toon-text text-3xl tracking-wide text-zooa-lime focus:outline-none">
          {inIdos ? "Play on spoils.gg & phone" : "Link accounts"}
        </h2>
        <p className="font-body mt-1 text-sm text-white/70">One raider everywhere: spoils.gg, the Android app and iDos Games.</p>
        {tabs.length > 1 && (
          <div className="mt-4 flex gap-1 rounded-xl border-[3px] border-black bg-black/30 p-1" role="tablist">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={clsx("font-body min-h-10 flex-1 rounded-lg px-2 text-sm font-bold", tab === t.id ? "bg-zooa-lime text-black" : "text-white/75 hover:text-white")}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
        <div className="mt-4">
          {loading ? (
            <span className="block h-24 animate-pulse rounded-xl bg-white/10 motion-reduce:animate-none" aria-hidden />
          ) : tab === "get" && registered ? (
            <GetCode inIdos={inIdos} />
          ) : tab === "email" && idosOnly ? (
            <AddEmailLogin />
          ) : (
            <LinkCodeEntry signedIn={registered} />
          )}
        </div>
        <button type="button" onClick={close} className="font-body mt-4 min-h-10 w-full text-sm font-semibold text-white/75 underline-offset-4 hover:text-white hover:underline">
          Close
        </button>
      </div>
    </div>
  );
}

/**
 * Inside the iDos client: a card in the lobby that says the same account plays on spoils.gg and the
 * phone, and opens the Link accounts dialog. Renders nothing elsewhere.
 */
export function IdosCrossPlayCard({ className }: { className?: string }) {
  const inIdos = useInIdosClient();
  const { user } = useSession();
  const [open, setOpen] = useState(false);
  if (!inIdos || !user || user.isGuest) return null;
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={clsx(
          "toon-panel flex items-center gap-3 bg-[#1d2a12]/95 px-4 py-3 text-left transition hover:brightness-110 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70",
          className,
        )}
      >
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border-[3px] border-black bg-zooa-lime text-xl text-black" aria-hidden>
          ⇄
        </span>
        <span className="min-w-0">
          <span className="block text-base tracking-wide text-zooa-lime">Play on spoils.gg &amp; phone</span>
          <span className="font-body block text-xs text-white/75">Same account, same stash. Get a code and enter it there.</span>
        </span>
      </button>
      {open && <LinkAccountsDialog onClose={() => setOpen(false)} />}
    </>
  );
}
