"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import type { Wallet } from "@wallet-standard/base";
import type { AppClient } from "@/lib/app-client";
import { NICKNAME_RE } from "@/lib/guest-nickname";
import type { MeUser } from "@/lib/session-context";
import { WalletChooser } from "./wallet-chooser";
import { useWalletRegistry } from "./wallet-registry";
import {
  clearWalletSignInError,
  pickWalletNickname,
  prefetchLoginChallenge,
  signInWithWallet,
  useWalletSignIn,
  type WalletSignInDone,
} from "./wallet-sign-in-store";

/** Button label of the wallet sign-in per client (Vlad 21.10: on the Seeker it is the main way in). */
export function walletSignInLabel(client: AppClient): string {
  if (client === "seeker") return "Connect Seeker wallet";
  if (client === "android-app") return "Connect wallet";
  return "Sign in with wallet";
}

function WalletGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" className={className} aria-hidden>
      <rect x="2.5" y="5" width="15" height="11" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2" />
      <path d="M5 5 13.5 2.5 14.5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M13 10.5h2" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Sign in / sign up with a Solana wallet (Sign-In with Solana, lib/wallet/login.ts): the Seed Vault through
 * the Mobile Wallet Adapter on a Seeker and other Android phones, Phantom / Solflare / Backpack in the
 * browser. One signature, never a transaction. A wallet without an account gets a new one with a
 * generated nickname, then the nickname picker; `onSignedIn` runs once that is settled.
 *
 * On Android with one wallet entry (the MWA) the button's tap goes straight to the wallet app (Android opens
 * it only from a fresh tap; the challenge was prefetched when this mounted). Otherwise the tap opens the
 * wallet list inline.
 */
export function WalletSignIn({
  client,
  onSignedIn,
  buttonClassName,
  hint = true,
  className,
}: {
  client: AppClient;
  onSignedIn: (user: MeUser, done: WalletSignInDone) => void;
  buttonClassName: string;
  /** The one-line "what happens" note under the button. */
  hint?: boolean;
  className?: string;
}) {
  const flow = useWalletSignIn();
  const { wallets, ready } = useWalletRegistry();
  const [choosing, setChoosing] = useState(false);
  const [picking, setPicking] = useState<WalletSignInDone | null>(null);
  const busy = flow.phase !== "idle";

  useEffect(() => {
    prefetchLoginChallenge();
    clearWalletSignInError();
  }, []);

  const go = async (w: Wallet) => {
    const done = await signInWithWallet(w);
    if (!done) return;
    setChoosing(false);
    if (done.status === "created" && done.pickUntil) setPicking(done);
    else onSignedIn(done.user, done);
  };

  const onButton = () => {
    clearWalletSignInError();
    const android = /android/i.test(navigator.userAgent);
    if (android && ready && wallets.length === 1) return void go(wallets[0]!);
    setChoosing((v) => !v);
  };

  let status: string | null = null;
  if (flow.phase === "signing") status = `Approve the sign-in in ${flow.walletName ?? "your wallet"}…`;
  else if (flow.phase === "verifying") status = "Checking the signature…";

  return (
    // A flex column, not a block: the global text-box-trim (globals.css) trims a block's first line box, which
    // would pull an inline-flex button up over whatever sits above it.
    <div className={clsx("flex flex-col", className)}>
      <button type="button" onClick={onButton} disabled={busy} aria-expanded={choosing} className={clsx(buttonClassName, "gap-2")}>
        <WalletGlyph className="h-5 w-5 shrink-0" />
        <span className="optical-center">{busy ? "Waiting for the wallet…" : walletSignInLabel(client)}</span>
      </button>
      {hint && !choosing && !status && !flow.error && (
        <p className="font-body mt-2 text-xs leading-relaxed text-white/55">
          {client === "seeker"
            ? "Signs in with your Seed Vault. No email, no password. One signature, never a transaction."
            : "Phantom, Solflare, Backpack or Seed Vault. One signature, never a transaction. New wallet = new account."}
        </p>
      )}
      {choosing && (
        <div className="mt-3 rounded-xl bg-black/25 p-2 text-left">
          <p className="font-body px-2 pb-2 text-xs font-semibold uppercase tracking-wider text-white/55">Choose a wallet</p>
          <WalletChooser compact busy={busy} onPick={(w) => void go(w)} />
        </div>
      )}
      <div className={clsx("font-body text-sm", (status || flow.error) && "mt-2")} aria-live="polite">
        {status && <p className="text-white/75">{status}</p>}
        {flow.error && (
          <p role="alert" className="font-semibold text-rose-300/90">
            {flow.error}
          </p>
        )}
      </div>
      {picking && (
        <WalletNicknamePicker
          done={picking}
          onClose={(nickname) => {
            const user = { ...picking.user, nickname };
            setPicking(null);
            onSignedIn(user, picking);
          }}
        />
      )}
    </div>
  );
}

/**
 * Right after a wallet sign-up: the account has a generated nickname; the player keeps it or picks their own
 * (POST /api/auth/wallet/nickname, once). No <form> (the iDos sandbox drops submits; same as the guest dialog).
 */
export function WalletNicknamePicker({ done, onClose }: { done: WalletSignInDone; onClose: (nickname: string) => void }) {
  const current = done.user.nickname;
  const [nickname, setNickname] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nick = nickname.trim();
  const valid = NICKNAME_RE.test(nick);

  const save = async (value: string) => {
    if (busy) return;
    if (!NICKNAME_RE.test(value)) return setError("2–16 characters: letters, numbers, underscores.");
    setBusy(true);
    setError(null);
    const err = await pickWalletNickname(value);
    setBusy(false);
    if (err) return setError(err);
    onClose(value);
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/75 p-4 pl-[max(1rem,var(--safe-l))] pr-[max(1rem,var(--safe-r))]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wallet-nick-title"
    >
      <div className="toon-panel scroll-fade max-h-[calc(100dvh-1.5rem)] w-full max-w-md space-y-4 overflow-y-auto bg-[#161b28] p-6 md:p-8 short:space-y-3 short:p-4">
        <div>
          <p className="font-body text-xs font-semibold uppercase tracking-wider text-zooa-lime/80">Wallet connected · account created</p>
          <h2 id="wallet-nick-title" className="toon-text mt-1 text-3xl tracking-wide text-zooa-lime short:text-2xl">
            Pick your nickname
          </h2>
          <p className="font-body mt-2 text-base leading-relaxed text-white/70 short:text-sm">
            Other raiders see it on the map and in the kill feed. 2–16 letters, numbers or underscores.
            {done.carried ? " Your guest raid's loot is already in your stash." : ""}
          </p>
        </div>
        <input
          autoFocus
          aria-label="Nickname"
          className="w-full rounded-2xl border-[3px] border-black bg-white px-4 py-3 text-lg tracking-wide text-black placeholder:text-black/35 focus:outline-none focus:ring-4 focus:ring-zooa-lime/60"
          value={nickname}
          onChange={(e) => setNickname(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void save(nick);
          }}
          placeholder="your_nick"
          maxLength={16}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          enterKeyHint="done"
        />
        {error && (
          <p className="font-body text-sm font-semibold text-rose-300" role="alert">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-3">
          <button type="button" onClick={() => void save(current)} disabled={busy} className="toon-btn-ghost min-h-11 px-4 text-sm">
            Keep {current}
          </button>
          <button type="button" onClick={() => void save(nick)} disabled={busy || !valid} className="toon-btn min-h-11 px-5 text-base tracking-wide">
            {busy ? "…" : "Save"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
