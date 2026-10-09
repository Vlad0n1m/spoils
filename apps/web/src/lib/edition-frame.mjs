/**
 * iDos Games embedding (docs/IDOS_EDITION.md): one product, one build. The main server always supports
 * the iDos client (deploy/idos-shell, served from https://{titleid}.idos.games) and the idosgames.com
 * page around it. Everything here is read from the RUNTIME env (IDOS_TITLE_IDS, IDOS_FRAME_ANCESTORS):
 * middleware.ts calls it per request, so a new Title id needs a restart, never a rebuild. Plain JS so
 * that next.config.mjs and the tests can import it; lib/edition.ts re-exports it with types.
 */

/**
 * Sites always allowed to frame our pages: idosgames.com and its www host (the Title page there
 * frames the iDos shell). Never `https://*.idos.games` by default: every publisher uploads their own
 * static build there, so a wildcard would let any other title frame spoils.gg and clickjack it.
 * @type {readonly string[]}
 */
export const DEFAULT_IDOS_FRAME_ANCESTORS = Object.freeze(["https://idosgames.com", "https://www.idosgames.com"]);

/**
 * Wildcard sources (`https://*.host`) of a list: allowed only when IDOS_FRAME_ANCESTORS names them
 * on purpose.
 * @param {readonly string[]} sources
 * @returns {string[]}
 */
export function wildcardSources(sources) {
  return sources.filter((s) => s.startsWith("https://*."));
}

/** https origin, optionally with one leading `*.` wildcard label and a port; no path. */
const HTTPS_SOURCE = /^https:\/\/(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/;
/** Plain http is accepted only for a local test page that frames a local server. */
const LOCAL_SOURCE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

/**
 * IDOS_FRAME_ANCESTORS: sources separated by spaces or commas that replace the defaults, e.g.
 * "https://idosgames.com https://www.idosgames.com https://<titleid>.idos.games". Unset or empty →
 * the defaults. A `https://*.host` wildcard is accepted (an explicit opt-in). Tokens that are not a
 * plain https origin (a bare `*`, `https:`, paths, quotes, `data:`…) are dropped and reported in
 * `rejected`; if nothing valid is left, the defaults are used, so a typo never opens the site to
 * every framer and never locks iDos out. A trailing slash is ignored; duplicates are removed.
 * @param {string | undefined | null} raw
 * @returns {{ sources: string[]; rejected: string[]; usedDefault: boolean }}
 */
export function parseFrameAncestors(raw) {
  const tokens = (raw ?? "")
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  /** @type {string[]} */
  const sources = [];
  /** @type {string[]} */
  const rejected = [];
  for (const token of tokens) {
    const t = token.toLowerCase().replace(/\/$/, "");
    if (HTTPS_SOURCE.test(t) || LOCAL_SOURCE.test(t)) {
      if (!sources.includes(t)) sources.push(t);
    } else {
      rejected.push(token);
    }
  }
  if (sources.length === 0) return { sources: [...DEFAULT_IDOS_FRAME_ANCESTORS], rejected, usedDefault: true };
  return { sources, rejected, usedDefault: false };
}

/**
 * The CSP directive. 'self' stays so our own pages may still frame each other.
 * @param {readonly string[]} sources
 * @returns {string}
 */
export function frameAncestorsDirective(sources) {
  return ["frame-ancestors", "'self'", ...sources].join(" ");
}

/** iDos Title id: 8 characters of [A-Z0-9], optionally with the DEV sandbox suffix `-DEV`. */
const TITLE_ID = /^[A-Z0-9]{8}(-DEV)?$/;

/**
 * IDOS_TITLE_IDS: the iDos Titles whose shell may sign players in, separated by spaces or commas,
 * e.g. "8YECHSD4" (prod) or "8YECHSD4-DEV" (the DEV sandbox) or both. Uppercased; anything else is
 * dropped. Empty → [] (the iDos bridge, /api/idos/*, stays off).
 * @param {string | undefined | null} raw
 * @returns {string[]}
 */
export function parseIdosTitleIds(raw) {
  /** @type {string[]} */
  const out = [];
  for (const token of (raw ?? "").split(/[\s,]+/)) {
    const t = token.trim().toUpperCase();
    if (TITLE_ID.test(t) && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * Where iDos hosts a Title's static build (its shell): `https://{titleid}.idos.games`, the DEV copy at
 * `https://{titleid}-dev.idos.games` (lowercase: that is how the platform's game host spells them).
 * @param {string} titleId
 * @returns {string}
 */
export function titleShellOrigin(titleId) {
  return `https://${titleId.toLowerCase()}.idos.games`;
}

/**
 * Shell origins of IDOS_TITLE_IDS: the only foreign origins that get CORS and may call the API with a
 * Bearer session (request-guard.ts), and frame-ancestors next to the defaults.
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function idosShellOrigins(env) {
  return parseIdosTitleIds(env.IDOS_TITLE_IDS).map(titleShellOrigin);
}

/**
 * frame-ancestors sources of the running server: IDOS_FRAME_ANCESTORS when set, else idosgames.com,
 * www.idosgames.com and the exact shell origins of IDOS_TITLE_IDS (never a wildcard).
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
export function frameAncestorSources(env) {
  const { sources, usedDefault } = parseFrameAncestors(env.IDOS_FRAME_ANCESTORS);
  if (usedDefault) for (const o of idosShellOrigins(env)) if (!sources.includes(o)) sources.push(o);
  return sources;
}
