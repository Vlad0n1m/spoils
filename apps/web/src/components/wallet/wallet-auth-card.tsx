"use client";

import { useRouter } from "next/navigation";
import { useSession } from "@/lib/session-context";
import { forgetLastRaidSeen } from "@/lib/lobby/news-seen";
import type { AppClient } from "@/lib/app-client";
import { authLabelClass } from "@/components/auth-field-styles";
import { WalletSignIn } from "./wallet-sign-in";

const glass =
  "rounded-[2rem] border border-white/10 bg-zooa-dark/80 p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_20px_40px_-15px_rgba(0,0,0,0.35)] backdrop-blur md:p-8";

/**
 * The wallet card of /auth/login and /auth/register (next to the email form): Sign in with wallet (one flow
 * for sign-in and sign-up, lib/wallet/login.ts), then on to `nextPath`. On the Seeker / Android app it is
 * the filled, primary button. Not rendered inside the iDos client (the forms check).
 */
export function WalletAuthCard({ client, nextPath, className = "mb-4" }: { client: AppClient; nextPath: string; className?: string }) {
  const router = useRouter();
  const { setUser, refresh } = useSession();
  const app = client !== "web";
  return (
    <div className={`${glass} ${className}`}>
      <p className={authLabelClass}>Solana wallet</p>
      <WalletSignIn
        className="mt-3"
        client={client}
        buttonClassName={
          app
            ? "font-display inline-flex min-h-12 w-full items-center justify-center rounded-full bg-zooa-lime px-8 text-base tracking-wide text-zinc-950 transition hover:brightness-105 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
            : "font-display inline-flex min-h-12 w-full items-center justify-center rounded-full border-2 border-zooa-lime/70 px-8 text-base tracking-wide text-zooa-lime transition hover:bg-zooa-lime/10 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50"
        }
        onSignedIn={(u, done) => {
          if (done.carried) forgetLastRaidSeen();
          setUser(u);
          void refresh().then(() => router.replace(nextPath));
        }}
      />
      <p className="font-body mt-4 text-center text-xs uppercase tracking-[0.2em] text-white/40">or with email</p>
    </div>
  );
}
