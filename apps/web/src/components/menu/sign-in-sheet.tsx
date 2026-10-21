"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { guestPlayUiEnabled } from "@/lib/client-env";
import { usePlay } from "@/lib/lobby/lobby-context";
import { useSession } from "@/lib/session-context";
import { forgetLastRaidSeen } from "@/lib/lobby/news-seen";
import { useAppClient } from "@/hooks/use-app-client";
import { WalletSignIn } from "@/components/wallet/wallet-sign-in";
import { useInIdosClient } from "./use-idos-frame";

/**
 * PLAY without a session (WORLD v6 spec §6.5, draft C §7.4; one tap since FTUE 11.10). Escape, the backdrop
 * and Not now close it. A landscape phone gets a compact sheet that scrolls when it still doesn't fit, so
 * Not now stays reachable.
 * - Seeker / the Android app (lib/app-client.ts; Vlad 21.10): Connect Seeker wallet first (sign in or sign up
 *   with the Seed Vault through the Mobile Wallet Adapter), then Play as guest; email is a small secondary
 *   link. No iDos Games sign-in here.
 * - The browser: Play as guest drops in at once (the server names the guest), or Sign in / Register by
 *   email, or Sign in with wallet (Phantom & co.).
 * - Inside the iDos client: unchanged (iDos signs the player in itself; iDos blocks wallet hosts).
 */
export function SignInSheet({ onClose }: { onClose: () => void }) {
  const { guest } = usePlay();
  const { setUser, refresh } = useSession();
  const client = useAppClient();
  const inIdos = useInIdosClient();
  const app = client !== "web" && !inIdos;
  const wallet = !inIdos;
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    title.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const walletButton = (primary: boolean) => (
    <WalletSignIn
      client={client}
      hint={primary}
      buttonClassName={primary ? "toon-btn min-h-14 w-full text-xl tracking-wide short:min-h-12 short:text-lg" : "toon-btn-ghost min-h-12 w-full text-base short:min-h-11"}
      onSignedIn={(user, done) => {
        if (done.carried) forgetLastRaidSeen();
        setUser(user);
        void refresh();
        onClose();
      }}
    />
  );

  const playAsGuest = (primary: boolean) => (
    <button
      type="button"
      onClick={() => {
        // Inside the tap: the drop asks for fullscreen on phones (browsers allow it only here).
        guest();
        onClose();
      }}
      className={primary ? "toon-btn min-h-14 text-xl tracking-wide short:min-h-12 short:text-lg" : "toon-btn-ghost min-h-12 text-base short:min-h-11"}
    >
      <span className="optical-center">Play as guest</span>
    </button>
  );

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-end p-3 pl-[max(0.75rem,var(--safe-l))] pr-[max(0.75rem,var(--safe-r))] pb-[max(0.75rem,var(--safe-b))] sm:place-items-center short:place-items-center short:p-2 short:pb-[max(0.5rem,var(--safe-b))]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="signin-sheet-title"
    >
      <div className="absolute inset-0 bg-black/65" onClick={onClose} aria-hidden />
      <div className="toon-panel scroll-fade relative max-h-[calc(100dvh-1.5rem)] w-full max-w-md overflow-y-auto overscroll-contain bg-[#161b28] p-6 text-center animate-sheet-up motion-reduce:animate-none md:p-8 short:max-h-[calc(100dvh-1rem)] short:p-4">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/sprites/player.png" alt="" className="mx-auto h-20 w-20 -rotate-12 animate-float-sm motion-reduce:animate-none short:hidden" draggable={false} />
        <h2 ref={title} tabIndex={-1} id="signin-sheet-title" className="toon-text mt-3 text-4xl tracking-wide text-zooa-lime focus:outline-none short:mt-0 short:text-2xl">
          Ready to drop?
        </h2>
        <p className="font-body mx-auto mt-3 max-w-[40ch] text-base text-white/75 short:mt-1 short:text-sm">
          {app
            ? client === "seeker"
              ? "Your Seeker wallet is your account: one tap signs you in, or makes it. Keeps your raider, stash and rank."
              : "Your Solana wallet is your account: one tap signs you in, or makes it. Keeps your raider, stash and rank."
            : guestPlayUiEnabled
              ? "No sign-up needed: drop in as a guest right now. Register any time to keep your raider, stash, XP and rank."
              : "Register to keep your raider, stash, XP and rank."}
        </p>
        <div className="mt-6 flex flex-col gap-3 short:mt-3 short:gap-2">
          {app ? (
            <>
              {walletButton(true)}
              {guestPlayUiEnabled && playAsGuest(false)}
              <p className="font-body text-sm text-white/60">
                Or use email:{" "}
                <Link prefetch={false} href="/auth/login?next=/play" className="font-semibold text-white/85 underline underline-offset-4 hover:text-white">
                  Sign in
                </Link>{" "}
                ·{" "}
                <Link prefetch={false} href="/auth/register?next=/play" className="font-semibold text-white/85 underline underline-offset-4 hover:text-white">
                  Register
                </Link>
              </p>
            </>
          ) : guestPlayUiEnabled ? (
            <>
              {playAsGuest(true)}
              <div className="grid grid-cols-2 gap-3 short:gap-2">
                <Link prefetch={false} href="/auth/login?next=/play" className="toon-btn-ghost min-h-12 text-base short:min-h-11">
                  <span className="optical-center">Sign in</span>
                </Link>
                <Link prefetch={false} href="/auth/register?next=/play" className="toon-btn-ghost min-h-12 text-base short:min-h-11">
                  <span className="optical-center">Register</span>
                </Link>
              </div>
              {wallet && walletButton(false)}
            </>
          ) : (
            <>
              <Link prefetch={false} href="/auth/register?next=/play" className="toon-btn min-h-14 text-xl short:min-h-12 short:text-lg">
                <span className="optical-center">Register</span>
              </Link>
              <Link prefetch={false} href="/auth/login?next=/play" className="toon-btn-ghost min-h-12 text-base short:min-h-11">
                <span className="optical-center">Sign in</span>
              </Link>
              {wallet && walletButton(false)}
            </>
          )}
          <button type="button" onClick={onClose} className="font-body mt-1 min-h-10 text-sm font-semibold text-white/75 underline-offset-4 hover:text-white hover:underline short:mt-0">
            Not now
          </button>
        </div>
      </div>
    </div>
  );
}
