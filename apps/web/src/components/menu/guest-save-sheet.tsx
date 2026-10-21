"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { useSession } from "@/lib/session-context";
import { forgetLastRaidSeen } from "@/lib/lobby/news-seen";
import { useAppClient } from "@/hooks/use-app-client";
import { WalletSignIn } from "@/components/wallet/wallet-sign-in";
import { useInIdosClient } from "./use-idos-frame";

/**
 * Lobby sheet after a guest's first raid (Vlad 13.10; lib/lobby/guest-save.ts): the quest chain is
 * done and they extracted, so make an account to keep the loot (the new account, or a sign-in, takes
 * over the guest's last extraction). Escape, the backdrop and Later close it; every way out marks it
 * asked on the server (POST /api/me/guest-save). Same frame as SignInSheet. A wallet sign-up carries the
 * extraction over too (lib/wallet/login.ts); on the Seeker / Android app it is the first button.
 */
export function GuestSaveSheet({ kept, onClose }: { kept: number; onClose: () => void }) {
  const title = useRef<HTMLHeadingElement>(null);
  const { setUser, refresh } = useSession();
  const client = useAppClient();
  const inIdos = useInIdosClient();
  const app = client !== "web" && !inIdos;
  useEffect(() => {
    title.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const items = `${kept} ${kept === 1 ? "item" : "items"}`;
  const wallet = (primary: boolean) => (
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
  return (
    <div
      className="fixed inset-0 z-50 grid place-items-end p-3 pl-[max(0.75rem,var(--safe-l))] pr-[max(0.75rem,var(--safe-r))] pb-[max(0.75rem,var(--safe-b))] sm:place-items-center short:place-items-center short:p-2 short:pb-[max(0.5rem,var(--safe-b))]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="guest-save-title"
    >
      <div className="absolute inset-0 bg-black/65" onClick={onClose} aria-hidden />
      <div className="toon-panel scroll-fade relative max-h-[calc(100dvh-1.5rem)] w-full max-w-md overflow-y-auto overscroll-contain bg-[#161b28] p-6 text-center animate-sheet-up motion-reduce:animate-none md:p-8 short:max-h-[calc(100dvh-1rem)] short:p-4">
        <p className="font-body text-xs font-bold uppercase tracking-[0.2em] text-zooa-lime">First raid complete</p>
        <h2 ref={title} tabIndex={-1} id="guest-save-title" className="toon-text mt-1 text-4xl tracking-wide text-white focus:outline-none short:text-2xl">
          Keep your loot
        </h2>
        <p className="font-body mx-auto mt-3 max-w-[38ch] text-base text-white/75 short:mt-1 short:text-sm">
          {kept > 0
            ? `You brought out ${items}. Create a free account now and ${kept === 1 ? "it goes" : "they go"} to your stash — a guest's loot is not kept.`
            : "Create a free account now: keep what you bring out, earn XP and climb the ranks. A guest's loot is not kept."}
        </p>
        <div className="mt-6 flex flex-col gap-3 short:mt-3 short:gap-2">
          {app && wallet(true)}
          <Link
            prefetch={false}
            href="/auth/register?next=/play"
            onClick={onClose}
            className={app ? "toon-btn-ghost min-h-12 text-base short:min-h-11" : "toon-btn min-h-14 text-xl tracking-wide short:min-h-12 short:text-lg"}
          >
            <span className="optical-center">{app ? "Create account with email" : "Create account"}</span>
          </Link>
          {!app && !inIdos && wallet(false)}
          <Link prefetch={false} href="/auth/login?next=/play" onClick={onClose} className="toon-btn-ghost min-h-12 text-base short:min-h-11">
            <span className="optical-center">I have an account</span>
          </Link>
          <button type="button" onClick={onClose} className="font-body mt-1 min-h-10 text-sm font-semibold text-white/75 underline-offset-4 hover:text-white hover:underline short:mt-0">
            Later
          </button>
        </div>
      </div>
    </div>
  );
}
