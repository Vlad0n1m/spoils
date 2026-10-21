"use client";

import { useSyncExternalStore } from "react";
import type { Wallet } from "@wallet-standard/base";
import type { MeUser } from "@/lib/session-context";
import type { SiwsChallenge } from "@/lib/wallet/siws";
import { FlowError, describeWalletError, readError, request, signChallenge, toBase64 } from "./wallet-link-store";

/**
 * Wallet sign-in / sign-up flow (POST /api/auth/wallet/nonce → the wallet signs → POST /api/auth/wallet),
 * one module store shared by the sign-in sheet, /auth/login and /auth/register. Same signing as the wallet
 * link (wallet-link-store.ts signChallenge: solana:signIn, else connect + signMessage of the SIWS text), so
 * Phantom in the browser and the Seed Vault through the Mobile Wallet Adapter both work.
 *
 * The challenge is prefetched when a sign-in surface opens (prefetchLoginChallenge): on Android the wallet
 * app opens only from a fresh tap, so the tap must go straight to the wallet without waiting on the network.
 */

export type SignInPhase = "idle" | "signing" | "verifying";

export interface WalletSignInDone {
  status: "signed_in" | "created";
  user: MeUser;
  /** A guest's extraction moved into the new account. */
  carried: boolean;
  /** "created": the free nickname pick is open until then. */
  pickUntil: string | null;
}

export interface WalletSignInState {
  phase: SignInPhase;
  walletName: string | null;
  error: string | null;
}

const INITIAL: WalletSignInState = { phase: "idle", walletName: null, error: null };
let state: WalletSignInState = INITIAL;
const listeners = new Set<() => void>();

function set(patch: Partial<WalletSignInState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function useWalletSignIn(): WalletSignInState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => INITIAL,
  );
}

export function clearWalletSignInError(): void {
  if (state.error) set({ error: null });
}

const JSON_HEADERS = { "content-type": "application/json" } as const;
/** Server nonces live 10 minutes; one older than this is fetched again before signing. */
const CHALLENGE_FRESH_MS = 8 * 60_000;
let prefetched: { at: number; promise: Promise<SiwsChallenge> } | null = null;

async function fetchLoginChallenge(): Promise<SiwsChallenge> {
  const res = await request("/api/auth/wallet/nonce", { method: "POST", headers: JSON_HEADERS, body: "{}" });
  if (!res.ok) throw await readError(res, "Couldn't start the wallet sign-in. Try again.");
  return ((await res.json()) as { challenge: SiwsChallenge }).challenge;
}

/** Call when a sign-in surface opens: the nonce is ready by the time the player taps a wallet. */
export function prefetchLoginChallenge(): void {
  if (prefetched && Date.now() - prefetched.at < CHALLENGE_FRESH_MS) return;
  const promise = fetchLoginChallenge();
  promise.catch(() => {
    if (prefetched?.promise === promise) prefetched = null;
  });
  prefetched = { at: Date.now(), promise };
}

function takeChallenge(): Promise<SiwsChallenge> {
  const p = prefetched && Date.now() - prefetched.at < CHALLENGE_FRESH_MS ? prefetched.promise : fetchLoginChallenge();
  prefetched = null; // single use
  return p;
}

/** Signs in (or up) with `wallet`; null on failure (the error is in the store). */
export async function signInWithWallet(wallet: Wallet): Promise<WalletSignInDone | null> {
  if (state.phase !== "idle") return null;
  set({ phase: "signing", walletName: wallet.name, error: null });
  try {
    const challenge = await takeChallenge();
    const proof = await signChallenge(wallet, challenge);
    set({ phase: "verifying" });
    const res = await request("/api/auth/wallet", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ address: proof.address, message: toBase64(proof.signedMessage), signature: toBase64(proof.signature) }),
    });
    if (!res.ok) throw await readError(res, "Couldn't sign in with the wallet. Try again.");
    const body = (await res.json()) as {
      status: "signed_in" | "created";
      user: MeUser | null;
      carried?: unknown;
      nicknamePick?: { until: string };
    };
    if (!body.user) throw new FlowError("Couldn't sign in with the wallet. Try again.");
    set(INITIAL);
    return { status: body.status, user: body.user, carried: !!body.carried, pickUntil: body.nicknamePick?.until ?? null };
  } catch (e) {
    set({ phase: "idle", walletName: null, error: describeWalletError(e) });
    // The nonce is spent; have the next one ready so a retry tap reaches the wallet at once.
    prefetchLoginChallenge();
    return null;
  }
}

/** The one free nickname pick after a wallet sign-up; returns the error text, or null when saved. */
export async function pickWalletNickname(nickname: string): Promise<string | null> {
  try {
    const res = await request("/api/auth/wallet/nickname", { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ nickname }) });
    if (res.ok) return null;
    return (await readError(res, "Couldn't save the nickname. Try again.")).message;
  } catch (e) {
    return e instanceof FlowError ? e.message : "Couldn't save the nickname. Try again.";
  }
}
