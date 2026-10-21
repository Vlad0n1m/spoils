/**
 * Which client the page runs in, for the sign-in UI (client-safe, pure; the same signals as the server's
 * lib/analytics/platform.ts detectPlatform):
 * - "seeker": a Solana phone (Seeker, or the older Saga) — the webshell's WebView keeps the model in the user
 *   agent; in Chrome / the TWA the platform hint cookie (lib/analytics/hint.ts, from userAgentData's model)
 *   says it;
 * - "android-app": the SPOILS Android app on another phone — the webshell's user agent says `Solana Mobile
 *   Web Shell` (webshell/README.md), the TWA runs in display-mode fullscreen / standalone, or the hint cookie
 *   says "apk";
 * - "web": everything else (the browser, desktop wallets).
 * In "seeker" and "android-app" the primary sign-in is the wallet (Mobile Wallet Adapter → Seed Vault /
 * Phantom / Solflare); email stays a secondary option and no iDos Games sign-in is offered (Vlad 21.10).
 */
import { PLATFORM_COOKIE } from "./analytics/types";

export type AppClient = "seeker" | "android-app" | "web";

export interface AppClientSignals {
  userAgent: string;
  /** PLATFORM_COOKIE value, if any. */
  hint?: string | null;
  /** display-mode fullscreen or standalone. */
  installed?: boolean;
  /** navigator.userAgentData model (Chrome), if read. */
  model?: string | null;
}

const SOLANA_PHONE_RE = /\b(Seeker|Saga)\b/i;
const WEBSHELL_RE = /Solana Mobile Web Shell/i;

export function detectAppClient(s: AppClientSignals): AppClient {
  const android = /android/i.test(s.userAgent);
  if (!android) return "web";
  if (s.hint === "seeker" || SOLANA_PHONE_RE.test(s.userAgent) || SOLANA_PHONE_RE.test(s.model ?? "")) return "seeker";
  if (WEBSHELL_RE.test(s.userAgent) || s.hint === "apk" || s.installed) return "android-app";
  return "web";
}

/** The signals of this page (browser only). */
export function readAppClientSignals(): AppClientSignals {
  const hint = document.cookie
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${PLATFORM_COOKIE}=`))
    ?.slice(PLATFORM_COOKIE.length + 1);
  const installed = window.matchMedia?.("(display-mode: fullscreen), (display-mode: standalone)").matches ?? false;
  return { userAgent: navigator.userAgent, hint: hint ?? null, installed };
}

/** The phone's model from userAgentData (Chrome on Android), or null. */
export async function readDeviceModel(): Promise<string | null> {
  const uad = (navigator as Navigator & { userAgentData?: { getHighEntropyValues?: (h: string[]) => Promise<{ model?: string }> } }).userAgentData;
  if (!uad?.getHighEntropyValues) return null;
  try {
    return (await uad.getHighEntropyValues(["model"])).model ?? null;
  } catch {
    return null;
  }
}
