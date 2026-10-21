"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import clsx from "clsx";
import { useSession } from "@/lib/session-context";
import { isPlaceholderEmail } from "@/lib/edition";
import { idosClientSession } from "@/lib/idos/client-session";
import { onEnterKey } from "@/lib/enter-key";
import { WalletChooser } from "@/components/wallet/wallet-chooser";
import { clearWalletLinkError, linkWallet, loadWalletLink, prefetchChallenge, useWalletLink, walletLinkReauthed } from "@/components/wallet/wallet-link-store";

/**
 * Re-auth prompt (GS §8.8, WP-13). Some actions answer 403 `reauth_required` without a sign-in in the last
 * 10 minutes: the payout address, and from T−30 leaving, kicking, disbanding and handing over a guild.
 * `requestReauth()` opens the prompt (one at a time, through the mounted <ReauthHost />) and resolves true
 * once the player confirmed, so the caller retries the action once. Ways to confirm:
 *  - inside the iDos client: «Confirm with iDos» (the current iDos ticket, POST /api/idos/session { reauth });
 *  - an account with a password: the password (POST /api/account/reauth);
 *  - a linked wallet (outside iDos, which blocks wallet hosts): a signature of THAT wallet (POST /api/wallet/link)
 *    — only a wallet linked before this session signed in; one this session linked itself does not count.
 * Every answer re-seals the session (cookie, or the iDos client's token, which deploy/idos-shell saves).
 * No <form>: the iDos frame drops form submits (lib/enter-key.ts).
 */

let pending: { promise: Promise<boolean>; resolve: (ok: boolean) => void } | null = null;
let hosts = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

/** Opens the prompt; true once the player re-confirmed (false: cancelled, or no prompt on this page). */
export function requestReauth(): Promise<boolean> {
  if (pending) return pending.promise;
  if (hosts === 0) return Promise.resolve(false);
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((r) => (resolve = r));
  pending = { promise, resolve };
  emit();
  return promise;
}

function settle(ok: boolean): void {
  const p = pending;
  pending = null;
  emit();
  p?.resolve(ok);
}

/** The body of a 403 the prompt answers. */
export function isReauthRequired(status: number, body: unknown): boolean {
  return status === 403 && (body as { error?: unknown } | null)?.error === "reauth_required";
}

/** Mount once per page (the lobby): renders the prompt while one is asked for. */
export function ReauthHost() {
  const open = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => pending !== null,
    () => false,
  );
  useEffect(() => {
    hosts++;
    return () => {
      hosts--;
      if (hosts === 0 && pending) settle(false);
    };
  }, []);
  return open ? <ReauthDialog onDone={settle} /> : null;
}

async function post(path: string, body: unknown): Promise<{ ok: boolean; status: number; data: { error?: string; message?: string } | null }> {
  const r = await fetch(path, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { ok: r.ok, status: r.status, data: (await r.json().catch(() => null)) as { error?: string; message?: string } | null };
}

const field =
  "font-body w-full rounded-xl border-[3px] border-black bg-white px-3 py-2 text-base text-black focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70";

function ReauthDialog({ onDone }: { onDone: (ok: boolean) => void }) {
  const { user } = useSession();
  const idos = idosClientSession();
  const hasPassword = !!user && !user.isGuest && !isPlaceholderEmail(user.email);
  const wallet = useWalletLink();
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (user && !user.isGuest && !idos) void loadWalletLink(user.id);
  }, [user, idos]);
  const cancel = useCallback(() => onDone(false), [onDone]);
  useEffect(() => {
    title.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [cancel]);

  const run = async (fn: () => Promise<{ ok: boolean; status: number; data: { error?: string; message?: string } | null }>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fn();
      if (r.ok) return onDone(true);
      setError(r.status === 429 ? "Too many tries. Wait a minute and try again." : r.status === 401 && idos ? "iDos didn't confirm it. Reopen the game from iDos." : (r.data?.message ?? "That didn't work. Try again."));
    } catch {
      setError("Network error. Check your connection.");
    } finally {
      setBusy(false);
    }
  };

  const viaIdos = () =>
    run(async () => {
      const userId = idos?.userId();
      const ticket = idos?.ticket();
      if (!idos || !userId || !ticket) return { ok: false, status: 401, data: null };
      return post("/api/idos/session", { titleId: idos.titleId, userId, ticket, reauth: true });
    });
  const viaPassword = () => {
    if (!password) return setError("Enter your password.");
    void run(() => post("/api/account/reauth", { password }));
  };

  const walletLinked = !idos && wallet.linked !== null;
  const nothing = !idos && !hasPassword && !walletLinked;

  // A portal: the lobby's bars and panels make stacking contexts a fixed overlay inside them cannot rise above.
  return createPortal(
    <div
      className="fixed inset-0 z-[70] grid place-items-end p-3 pl-[max(0.75rem,var(--safe-l))] pr-[max(0.75rem,var(--safe-r))] pb-[max(0.75rem,var(--safe-b))] sm:place-items-center"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reauth-title"
    >
      <div className="absolute inset-0 bg-black/65" onClick={cancel} aria-hidden />
      <div className="toon-panel relative max-h-[calc(100dvh-1.5rem)] w-full max-w-sm overflow-y-auto bg-[#161b28] p-5 animate-sheet-up motion-reduce:animate-none">
        <h2 ref={title} tabIndex={-1} id="reauth-title" className="toon-text text-2xl tracking-wide text-zooa-lime focus:outline-none">
          Confirm it&apos;s you
        </h2>
        <p className="font-body mt-1 text-sm text-white/75">This keeps your guild and your payouts safe if someone else got hold of this session.</p>
        <div className="mt-4 flex flex-col gap-3">
          {idos && (
            <button type="button" disabled={busy} onClick={() => void viaIdos()} className="toon-btn min-h-12 px-5 text-base">
              <span className="optical-center">{busy ? "Checking…" : "Confirm with iDos"}</span>
            </button>
          )}
          {hasPassword && (
            <div className="flex flex-col gap-2">
              <input
                className={field}
                type="password"
                autoComplete="current-password"
                placeholder="Your password"
                aria-label="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={onEnterKey(viaPassword)}
                enterKeyHint="done"
                autoFocus={!idos}
              />
              <button type="button" disabled={busy} onClick={viaPassword} className={clsx(idos ? "toon-btn-ghost min-h-11 text-sm" : "toon-btn min-h-12 text-base", "px-5")}>
                <span className="optical-center">{busy ? "Checking…" : "Confirm with password"}</span>
              </button>
            </div>
          )}
          {walletLinked &&
            (choosing ? (
              <div className="rounded-xl bg-black/20 py-2">
                <p className="font-body px-3 pb-2 text-xs font-semibold uppercase tracking-wider text-white/55">Sign with your linked wallet</p>
                <WalletChooser
                  compact
                  onPick={(w) =>
                    void (async () => {
                      setBusy(true);
                      setError(null);
                      const ok = await linkWallet(w);
                      setBusy(false);
                      if (ok && walletLinkReauthed()) onDone(true);
                      else if (ok) setError("This wallet was linked after you signed in here. Confirm another way.");
                      else setError("Sign with the wallet that is linked to this account.");
                    })()
                  }
                />
              </div>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  clearWalletLinkError();
                  prefetchChallenge();
                  setChoosing(true);
                }}
                className="toon-btn-ghost min-h-11 px-5 text-sm"
              >
                <span className="optical-center">Sign with your wallet</span>
              </button>
            ))}
          {nothing && <p className="font-body text-sm text-white/75">Open the game from iDos Games again, then try once more.</p>}
          {(error || wallet.error) && (
            <p role="alert" className="font-body text-sm font-semibold text-rose-300">
              {error ?? wallet.error}
            </p>
          )}
        </div>
        <button type="button" onClick={cancel} className="font-body mt-4 min-h-10 w-full text-sm font-semibold text-white/75 underline-offset-4 hover:text-white hover:underline">
          Cancel
        </button>
      </div>
    </div>,
    document.body,
  );
}

/**
 * fetch with the re-auth prompt: a 403 reauth_required opens it and, once confirmed, the same request
 * goes again (once).
 */
export async function fetchWithReauth(input: string, init: RequestInit): Promise<Response> {
  const res = await fetch(input, init);
  if (res.status !== 403) return res;
  const body = await res.clone().json().catch(() => null);
  if (!isReauthRequired(res.status, body)) return res;
  return (await requestReauth()) ? fetch(input, init) : res;
}
