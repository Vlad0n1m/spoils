/**
 * One product everywhere (docs/IDOS_EDITION.md): spoils.gg, the Android APK and the iDos Games client
 * (deploy/idos-shell, a static bundle of this app's lobby served from https://{titleid}.idos.games)
 * run the same build against the same server. There is no edition build flag any more.
 *
 * What differs is runtime context only:
 *  - server: the iDos Titles of IDOS_TITLE_IDS (runtime env) turn on CORS + Bearer sessions for their
 *    shell origins, frame-ancestors for idosgames.com and the shells, and /api/idos/*;
 *  - client: inside the iDos client (the shell sets NEXT_PUBLIC_SPOILS_SHELL=idos, or the page is framed
 *    by idosgames.com / an idos.games shell) wallet hosts are blocked by iDos, so wallet CONNECT actions
 *    are replaced by "Open on spoils.gg to connect a wallet" (inIdosClient).
 */

export {
  DEFAULT_IDOS_FRAME_ANCESTORS,
  frameAncestorSources,
  frameAncestorsDirective,
  idosShellOrigins,
  parseFrameAncestors,
  parseIdosTitleIds,
  titleShellOrigin,
  wildcardSources,
} from "./edition-frame.mjs";
import { idosShellOrigins, parseIdosTitleIds } from "./edition-frame.mjs";

/** Where players open the full site (wallet connect, sign-in by code). */
export const MAIN_SITE_URL = "https://spoils.gg";

/** The SPOILS token's page on iDos Games (Buy / Sell widget). */
export const SPOILS_TRADE_URL = "https://idosgames.com/app/8YECHSD4/";

/**
 * Client context baked in by the iDos shell's bundler (deploy/idos-shell/vite.config.ts). Not a product
 * switch: it only tells the shared UI that it runs inside the iDos client. The literal
 * `process.env.NEXT_PUBLIC_SPOILS_SHELL` is what the bundlers inline, so keep it spelled out.
 */
export const SHELL_CLIENT: string = (process.env.NEXT_PUBLIC_SPOILS_SHELL ?? "").trim().toLowerCase();

/** The part of `window` that isFramed / framedByIdos read (so tests can pass a stub). */
export interface FrameWindow {
  readonly self: unknown;
  readonly top: unknown;
  readonly location?: { readonly ancestorOrigins?: { readonly length: number; readonly [i: number]: string } };
  readonly document?: { readonly referrer?: string };
}

/**
 * Whether the page runs inside a frame (window.top !== window.self). Comparing the two references
 * is allowed across origins; if a browser throws anyway, the page is framed by someone else.
 */
export function isFramed(win: FrameWindow | undefined = typeof window === "undefined" ? undefined : window): boolean {
  if (!win) return false;
  try {
    return win.top !== win.self;
  } catch {
    return true;
  }
}

/** idosgames.com (any subdomain) or an iDos Title host {titleid}(-dev).idos.games. */
export function isIdosHostOrigin(origin: string | null | undefined): boolean {
  if (!origin) return false;
  let host: string;
  try {
    const u = new URL(origin);
    if (u.protocol !== "https:") return false;
    host = u.hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "idosgames.com" || host.endsWith(".idosgames.com") || /^[a-z0-9]{8}(-dev)?\.idos\.games$/.test(host);
}

/**
 * Framed by an iDos page: the nearest ancestor (Chrome / Safari `location.ancestorOrigins`) or, where
 * that is missing (Firefox), the referrer is an iDos host. Framed by anyone else → false.
 */
export function framedByIdos(win: FrameWindow | undefined = typeof window === "undefined" ? undefined : window): boolean {
  if (!win || !isFramed(win)) return false;
  const anc = win.location?.ancestorOrigins;
  if (anc && anc.length > 0) return isIdosHostOrigin(anc[0]);
  return isIdosHostOrigin(win.document?.referrer || null);
}

/**
 * The page runs inside the iDos Games client: the shell bundle, or framed by an iDos page. iDos blocks
 * wallet hosts there, so our wallet connect (Wallet Standard / SIWS) is replaced by a link to spoils.gg.
 */
export function inIdosClient(shell: string = SHELL_CLIENT, win?: FrameWindow): boolean {
  return shell === "idos" || framedByIdos(win);
}

/** Runtime shell origins of this server (IDOS_TITLE_IDS). Read per call: a restart picks up new ids. */
export function serverShellOrigins(env: Record<string, string | undefined> = process.env): string[] {
  return idosShellOrigins(env);
}

/** /api/idos/* (iDos sign-in, SPOILS shop) is on when IDOS_TITLE_IDS names at least one Title. */
export function idosApiEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return parseIdosTitleIds(env.IDOS_TITLE_IDS).length > 0;
}

/** `/api/idos` covers `/api/idos` and `/api/idos/session`, never `/api/idosx`. */
export function isIdosApiPath(pathname: string): boolean {
  const p = (pathname.replace(/\/+$/, "") || "/").toLowerCase();
  return p === "/api/idos" || p.startsWith("/api/idos/");
}

/**
 * Accounts made by the iDos sign-in (app/api/idos/session) have no email of their own; they get a
 * placeholder at the reserved `.invalid` domain (RFC 2606), which no one can register or receive.
 */
export const IDOS_ACCOUNT_EMAIL_DOMAIN = "idos.invalid";

export function isIdosAccountEmail(email: string | null | undefined): boolean {
  return typeof email === "string" && email.toLowerCase().endsWith(`@${IDOS_ACCOUNT_EMAIL_DOMAIN}`);
}

/**
 * Accounts made by the wallet sign-in (lib/wallet/login.ts) have no email either: a placeholder at
 * `wallet.invalid` (never deliverable) and no usable password; the linked wallet is their login.
 */
export const WALLET_ACCOUNT_EMAIL_DOMAIN = "wallet.invalid";

export function isWalletAccountEmail(email: string | null | undefined): boolean {
  return typeof email === "string" && email.toLowerCase().endsWith(`@${WALLET_ACCOUNT_EMAIL_DOMAIN}`);
}

/** No real email login: an iDos-made or a wallet-made account (it may add one, POST /api/account/email). */
export function isPlaceholderEmail(email: string | null | undefined): boolean {
  return isIdosAccountEmail(email) || isWalletAccountEmail(email);
}
