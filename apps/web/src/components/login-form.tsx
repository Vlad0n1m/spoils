"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useSession, type MeUser } from "@/lib/session-context";
import { parseJsonResponse } from "@/lib/parse-json-response";
import { authErrorMessage } from "@/lib/auth-error-messages";
import { safeAuthRedirect } from "@/lib/safe-auth-redirect";
import { Reveal } from "@/components/reveal";
import { authInputClass, authLabelClass } from "@/components/auth-field-styles";
import { BRAND } from "@/lib/brand";
import { LinkCodeEntry } from "@/components/account/link-accounts";
import { WalletAuthCard } from "@/components/wallet/wallet-auth-card";
import { useInIdosClient } from "@/components/menu/use-idos-frame";
import { useAppClient } from "@/hooks/use-app-client";

const glass =
  "rounded-[2rem] border border-white/10 bg-zooa-dark/80 p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_20px_40px_-15px_rgba(0,0,0,0.35)] backdrop-blur md:p-8";

export function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, loading, refresh, setUser } = useSession();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nextPath = safeAuthRedirect(searchParams.get("next"));
  const client = useAppClient();
  const inIdos = useInIdosClient();
  // Seeker / the Android app: the wallet is the main way in, and no iDos Games sign-in is offered (Vlad 21.10).
  const app = client !== "web" && !inIdos;

  useEffect(() => {
    if (user && !user.isGuest) {
      router.replace(nextPath);
    }
  }, [user, router, nextPath]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email, password }),
      });
      const data = (await parseJsonResponse(r)) as {
        status?: string;
        error?: string;
        user?: MeUser;
      };
      if (data.status === "ok" && data.user) {
        setUser(data.user);
        await refresh();
        router.replace(nextPath);
        return;
      }
      setError(authErrorMessage(data.error));
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "network_error");
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="mx-auto w-full max-w-7xl px-4 py-16 text-center text-white/55 md:px-6">
        Loading…
      </div>
    );
  }

  if (user && !user.isGuest) {
    return (
      <div className="mx-auto w-full max-w-7xl px-4 py-16 text-center text-white/55 md:px-6">
        Redirecting…
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-8 md:px-6 md:py-14">
      <div className="grid grid-cols-1 items-start gap-10 lg:grid-cols-12 lg:gap-12">
        <Reveal as="div" delay={0} className="lg:col-span-5">
          <p className="font-display text-xs uppercase tracking-[0.2em] text-zooa-lime/80">{BRAND.name}</p>
          <h1 className="mt-3 font-display text-3xl tracking-wide text-[#c4f07a] md:text-4xl">Sign in</h1>
          <p className="font-body mt-4 max-w-[52ch] text-base leading-relaxed text-white/65">
            {app
              ? "Connect your Solana wallet (Seed Vault on the Seeker): it signs you in, or makes your account in one tap. Email works too."
              : "Use your Solana wallet, or the email and password you registered with. New here? A new wallet makes an account in one tap, or register by email — it takes under a minute."}
          </p>
          {/* Only a sign-up carries a guest's last extraction over (api/auth/register): say so before they sign in. */}
          {user?.isGuest && (
            <p className="font-body mt-3 max-w-[52ch] text-sm font-semibold leading-relaxed text-zooa-lime/90">
              Your guest raids stay with the guest when you sign in. To keep your last extraction, register a new account instead.
            </p>
          )}
          <Link
            href="/auth/register"
            className="mt-8 inline-flex text-sm font-medium text-zooa-lime/90 underline-offset-4 transition hover:text-zooa-lime hover:underline"
          >
            Need an account? Register
          </Link>
        </Reveal>

        <Reveal as="div" delay={100} className="lg:col-span-7">
          {!inIdos && <WalletAuthCard client={client} nextPath={nextPath} />}
          <form onSubmit={submit} className={`${glass} space-y-4`}>
            <label className="flex flex-col gap-2">
              <span className={authLabelClass}>Email</span>
              <input
                autoComplete="email"
                className={authInputClass}
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </label>

            <label className="flex flex-col gap-2">
              <span className={authLabelClass}>Password</span>
              <input
                autoComplete="current-password"
                className={authInputClass}
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={1}
              />
            </label>

            {error && (
              <p className="font-body text-sm font-semibold text-rose-300/90" role="alert">
                {error}
              </p>
            )}

            <div className="flex flex-col gap-3 pt-2 sm:flex-row sm:items-center sm:justify-between">
              <Link
                href="/"
                className="order-2 text-center text-sm text-white/45 transition hover:text-white/70 sm:order-1 sm:text-left"
              >
                Back to home
              </Link>
              <button
                type="submit"
                disabled={busy}
                className="order-1 font-display inline-flex min-h-12 w-full min-w-[12rem] items-center justify-center rounded-full bg-zooa-lime px-8 text-base tracking-wide text-zinc-950 transition hover:brightness-105 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 sm:order-2 sm:w-auto"
              >
                {busy ? "Signing in…" : "Sign in"}
              </button>
            </div>
          </form>
          {!app && (
          <details className={`${glass} group mt-4`}>
            <summary className="font-display flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 text-base tracking-wide text-zooa-lime [&::-webkit-details-marker]:hidden">
              Have a code from iDos? Enter it
              <span aria-hidden className="transition-transform group-open:rotate-90">›</span>
            </summary>
            <p className="font-body mt-2 text-sm text-white/65">
              Playing SPOILS on iDos Games? Open the account menu there, choose &quot;Play on spoils.gg &amp; phone&quot; and get a code. Enter
              it here to play with the same raider and stash.
            </p>
            <div className="mt-4">
              <LinkCodeEntry
                signedIn={false}
                onDone={() => {
                  void refresh().then(() => router.replace(nextPath));
                }}
              />
            </div>
          </details>
          )}
        </Reveal>
      </div>
    </div>
  );
}
