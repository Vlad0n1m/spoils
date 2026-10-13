import { VISIT_STEPS, isPlatform, type Platform, type VisitStep } from "./types";

/**
 * Which client a request came from, from what the request itself carries (pure; unit-tested):
 * - idos: the iDos client (deploy/idos-shell on {titleid}.idos.games, framed by idosgames.com) is the
 *   only one that sends its session as `Authorization: Bearer` (lib/session.ts); its Origin / Referer
 *   is an idos.games / idosgames.com host;
 * - seeker: a Solana phone (Seeker, or the older Saga): the Android WebView of the webshell keeps the
 *   device model in the user agent; in Chrome / the TWA the model is hidden, so the page's own hint
 *   cookie (PLATFORM_COOKIE, set from navigator.userAgentData's model; lib/analytics/hint.ts) tells it;
 * - apk: the Android app: the webshell's WebView says `Solana Mobile Web Shell` in its user agent
 *   (webshell/README.md); the TWA is plain Chrome, so the hint cookie says it (the page runs in
 *   display-mode fullscreen / standalone on Android, or was opened from android-app://);
 * - web: everything else.
 */
export interface PlatformSignals {
  userAgent?: string | null;
  authorization?: string | null;
  origin?: string | null;
  referer?: string | null;
  /** The PLATFORM_COOKIE value. */
  hint?: string | null;
}

const IDOS_HOST_RE = /(^|\.)idos\.games$|(^|\.)idosgames\.com$/i;
const SOLANA_PHONE_RE = /\b(Seeker|Saga)\b/;
const WEBSHELL_RE = /Solana Mobile Web Shell/i;

export function hostOf(url: string | null | undefined): string | null {
  if (!url || url === "null") return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function detectPlatform(s: PlatformSignals): Platform {
  if (/^bearer\s+\S/i.test(s.authorization ?? "")) return "idos";
  const from = hostOf(s.origin) ?? hostOf(s.referer);
  if (from && IDOS_HOST_RE.test(from)) return "idos";
  const ua = s.userAgent ?? "";
  const hint = isPlatform(s.hint) ? s.hint : null;
  if (hint === "seeker" || (/android/i.test(ua) && SOLANA_PHONE_RE.test(ua))) return "seeker";
  if (hint === "apk" || WEBSHELL_RE.test(ua)) return "apk";
  return "web";
}

/** Crawlers, link previews, headless browsers and HTTP libraries: their visits are not counted. */
const BOT_RE =
  /\bbot\b|bot\/|crawl|spider|slurp|mediapartners|headless|lighthouse|pagespeed|preview|facebookexternalhit|embedly|whatsapp|telegrambot|discordbot|curl\/|wget\/|python-|httpclient|go-http|node-fetch|undici|axios|okhttp|scrapy|phantomjs|puppeteer|playwright|selenium/i;

export function isBotUserAgent(ua: string | null | undefined): boolean {
  if (!ua || ua.length < 20) return true;
  return BOT_RE.test(ua);
}

// ------------------------------------------------------------------------------- the visit beacon

/** POST /api/visit body after cleaning: short strings only, the referrer reduced to its host. */
export interface CleanVisit {
  step: VisitStep | null;
  referrerHost: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  landingPath: string | null;
}

const short = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim().replace(/[\u0000-\u001f]/g, "").slice(0, max);
  return t || null;
};

/**
 * Cleans the beacon body (pure). The referrer keeps only its host and is dropped when it is our own
 * (`ownHosts`: internal navigation is not a source). The path loses its query string (utm_* come
 * separately) and is capped.
 */
export function cleanVisit(body: unknown, ownHosts: readonly string[]): CleanVisit {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const step = (VISIT_STEPS as readonly string[]).includes(b.step as string) ? (b.step as VisitStep) : null;
  const ref = hostOf(typeof b.ref === "string" ? b.ref : null);
  const own = ownHosts.map((h) => h.toLowerCase().replace(/:\d+$/, ""));
  const path = short(b.path, 200)?.split(/[?#]/)[0] ?? null;
  return {
    step,
    referrerHost: ref && !own.includes(ref) ? ref.slice(0, 100) : null,
    utmSource: short(b.utm_source, 64),
    utmMedium: short(b.utm_medium, 64),
    utmCampaign: short(b.utm_campaign, 100),
    landingPath: path && path.startsWith("/") ? path.slice(0, 128) : null,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The visitor cookie's id, or null when absent or not ours. */
export function parseVisitorId(v: string | null | undefined): string | null {
  return v && UUID_RE.test(v) ? v.toLowerCase() : null;
}
