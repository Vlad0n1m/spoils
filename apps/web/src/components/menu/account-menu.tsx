"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useLobby } from "@/lib/lobby/lobby-context";
import { AccountWalletEntry } from "@/components/wallet/account-wallet-entry";
import { useInIdosClient } from "./use-idos-frame";
import { LinkAccountsDialog } from "@/components/account/link-accounts";
import { AccountSafetyDialog } from "@/components/account/account-safety";
import { GuestNicknameDialog } from "./guest-nickname-dialog";
import { isIdosAccountEmail, isWalletAccountEmail } from "@/lib/edition";
import { useAppClient } from "@/hooks/use-app-client";
import { walletSignInLabel } from "@/components/wallet/wallet-sign-in";
import { playPageUrl } from "@/lib/play-url";

const item =
  "font-body flex min-h-11 w-full items-center rounded-xl px-3 text-left text-sm font-semibold text-white/85 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zooa-lime";

/**
 * Account menu (WORLD v6 spec §6.2): ☰ in the top bar. Signed in: nick, email, the linked Solana
 * wallet (short address + copy) or Connect wallet, Wallet, Economy stats, Sign out. Guest: Change
 * nickname (one-tap guest play names the guest itself), Register to keep your raider, Sign in with wallet
 * (Connect Seeker wallet in the Android app; not in the iDos client), Sign out.
 * Signed out: Sign in with wallet, Sign in, Register.
 * Closes on Escape (focus back to the button) and on an outside click.
 * Account & payouts (WP-13: payout address, account standing and appeals, Log out everywhere;
 * components/account/account-safety.tsx) for registered users.
 * Link accounts (one-time code, components/account/link-accounts.tsx) for registered users. Inside the
 * iDos client Connect wallet becomes a link to spoils.gg (iDos blocks wallet hosts there).
 */
export function AccountMenu() {
  const { user, sessionKind } = useLobby();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const inIdos = useInIdosClient();
  const client = useAppClient();
  const [linking, setLinking] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [safety, setSafety] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const signOut = useCallback(async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "include" });
    } finally {
      // A full reload drops every per-account resource (stash, me/world, tickets) at once.
      window.location.assign(playPageUrl());
    }
  }, []);

  return (
    <div ref={root} className="relative">
      <button
        ref={button}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-controls={id}
        aria-label="Account menu"
        className="grid h-11 w-11 place-items-center rounded-xl border-[3px] border-black bg-white text-black shadow-[0_3px_0_#000] transition-[transform,box-shadow] active:translate-y-[2px] active:shadow-[0_1px_0_#000] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70"
      >
        <svg viewBox="0 0 20 20" className="h-5 w-5" aria-hidden>
          <path d="M3 5h14M3 10h14M3 15h14" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" />
        </svg>
      </button>
      {open && (
        <div
          id={id}
          className="toon-panel absolute right-0 top-full z-50 mt-2 w-64 bg-[#161b28] p-2 animate-panel-in motion-reduce:animate-none"
        >
          {user ? (
            <div className="border-b-2 border-black/40 px-3 pb-3 pt-2">
              <p className="truncate text-base tracking-wide text-white">{user.nickname}</p>
              <p className="font-body mt-1 truncate text-xs lg:text-[0.8125rem] text-white/75">{sessionKind === "guest" ? "Guest · loot isn't kept" : isIdosAccountEmail(user.email) ? "iDos Games account" : isWalletAccountEmail(user.email) ? "Solana wallet account" : user.email}</p>
            </div>
          ) : (
            <p className="font-body px-3 pb-3 pt-2 text-sm text-white/70">Not signed in</p>
          )}
          <nav className="mt-1 flex flex-col" aria-label="Account">
            {sessionKind === "user" && user && (
              <>
                <AccountWalletEntry userId={user.id} itemClassName={item} inIdos={inIdos} />
                <button
                  type="button"
                  className={item}
                  onClick={() => {
                    setOpen(false);
                    setSafety(true);
                  }}
                >
                  Account &amp; payouts
                </button>
                <Link prefetch={false} href="/economy" className={item}>
                  Economy stats
                </Link>
              </>
            )}
            <button
              type="button"
              className={clsx(item, inIdos && "text-zooa-lime")}
              onClick={() => {
                setOpen(false);
                setLinking(true);
              }}
            >
              {sessionKind === "user" ? (inIdos ? "Play on spoils.gg & phone" : "Link accounts") : "Have a link code? Enter it"}
            </button>
            {sessionKind === "guest" && (
              <>
                <button
                  type="button"
                  className={item}
                  onClick={() => {
                    setOpen(false);
                    setRenaming(true);
                  }}
                >
                  Change nickname
                </button>
                <Link prefetch={false} href="/auth/register?next=/play" className={clsx(item, "text-zooa-lime")}>
                  Register to keep your raider
                </Link>
                {!inIdos && (
                  <Link prefetch={false} href="/auth/login?next=/play" className={item}>
                    {walletSignInLabel(client)}
                  </Link>
                )}
              </>
            )}
            {sessionKind === "anon" ? (
              <>
                {!inIdos && (
                  <Link prefetch={false} href="/auth/login?next=/play" className={clsx(item, client !== "web" && "text-zooa-lime")}>
                    {walletSignInLabel(client)}
                  </Link>
                )}
                <Link prefetch={false} href="/auth/login?next=/play" className={item}>
                  Sign in
                </Link>
                <Link prefetch={false} href="/auth/register?next=/play" className={item}>
                  Register
                </Link>
                <Link prefetch={false} href="/economy" className={item}>
                  Economy stats
                </Link>
              </>
            ) : (
              <button type="button" onClick={() => void signOut()} className={item}>
                Sign out
              </button>
            )}
          </nav>
        </div>
      )}
      {linking && <LinkAccountsDialog onClose={() => setLinking(false)} />}
      {renaming && <GuestNicknameDialog onClose={() => setRenaming(false)} />}
      {safety && <AccountSafetyDialog onClose={() => setSafety(false)} />}
    </div>
  );
}
