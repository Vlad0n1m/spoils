/**
 * SPOILS iDos Games client (docs/IDOS_EDITION.md §3.2–3.3), the same game as spoils.gg. iDos hosts this static page at
 * https://<titleid>.idos.games (the game must be hosted there, not framed from elsewhere). It:
 *   1. signs the player in with @idosgames/core: the iDos Games account (SSO from idosgames.com, the
 *      returned one-time code in the URL fragment), a remembered session (autoLogin, refresh token),
 *      or a guest account;
 *   2. trades the player's iDos UserID and session ticket for a session of our backend: POST
 *      /api/idos/session checks them with iDos (apps/web/src/lib/idos/verify.ts) and answers with a
 *      session token, which every API call then carries (api.ts);
 *   3. runs the game itself: the web app's lobby and PixiJS client, built into this bundle (app.tsx),
 *      talking to our API and game server.
 * The SDK calls follow the iDos skills "authentication" and "idosgames-getting-started" (core 0.21.1).
 */
import { beginSsoRedirect, createIDosGamesClient, readSsoCodeFromUrl, type IDosGamesClient } from "@idosgames/core";
import { API_URL, authorization, installApiFetch, loadToken, saveToken } from "./api";
import { IDOS_TITLE_ID } from "./idos.title";
import { installNavigation, playUrl } from "./nav";

declare const __SPOILS_TITLE_IDS__: string[];

/** {titleid}.idos.games → "TITLEID", {titleid}-dev.idos.games → "TITLEID-DEV" (iDos base config.ts). */
function resolveTitleId(): string {
  if (IDOS_TITLE_ID) return IDOS_TITLE_ID;
  const m = window.location.hostname.toLowerCase().match(/^([a-z0-9]{8})(-dev)?\.idos\.games$/);
  if (!m) return "";
  return `${m[1]!.toUpperCase()}${m[2] ? "-DEV" : ""}`;
}

/** The SDK's own storage keys for a remembered login (@idosgames/core 0.21.1). */
function hasSavedSession(titleID: string): boolean {
  try {
    return !!localStorage.getItem(`Saved_AuthType_${titleID}`) || !!localStorage.getItem(`Saved_Auth_RefreshToken_${titleID}`);
  } catch {
    return false;
  }
}

// The entry module runs: index.html's boot timeout (the entry chunk failed to load) is not needed.
clearTimeout((window as { __spoilsBoot?: ReturnType<typeof setTimeout> }).__spoilsBoot);

const app = document.getElementById("app")!;

/** A full-screen card (index.html styles); `spinner` = the same loader index.html paints before JS. */
function card(title: string, text: string, spinner = false): HTMLDivElement {
  app.replaceChildren();
  const wrap = document.createElement("div");
  wrap.className = "card";
  const inner = document.createElement("div");
  const h = document.createElement("h1");
  h.textContent = title;
  const p = document.createElement("p");
  p.textContent = text;
  inner.append(h);
  if (spinner) {
    const s = document.createElement("div");
    s.className = "spinner";
    s.setAttribute("aria-hidden", "true");
    inner.append(s);
    p.setAttribute("role", "status");
  }
  inner.append(p);
  wrap.append(inner);
  app.append(wrap);
  return inner;
}

/** A failure card; `retry` adds Try again, which loads the page afresh (a new build's chunks too). */
function fail(text: string, retry = false): void {
  const inner = card("SPOILS", text);
  if (!retry) return;
  const b = document.createElement("button");
  b.className = "primary";
  b.textContent = "Try again";
  b.onclick = () => window.location.assign(playUrl());
  inner.append(b);
}

/** What POST /api/idos/session answered: ok, or why not (status 0 = no answer at all). */
type SignIn = { ok: true } | { ok: false; status: number; error?: string; retryAfterSec?: number };

/** iDos player → our session token. */
async function signInToGame(client: IDosGamesClient, titleId: string): Promise<SignIn> {
  const auth = client.auth.context;
  if (!auth) return { ok: false, status: 401, error: "no_idos_session" };
  const res = await fetch(`${API_URL}/api/idos/session`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json", Authorization: authorization() },
    body: JSON.stringify({ titleId, userId: auth.userID, ticket: auth.clientSessionTicket }),
  }).catch(() => null);
  if (!res) return { ok: false, status: 0 };
  const body = (await res.json().catch(() => null)) as { status?: string; token?: string; error?: string } | null;
  if (!res.ok) {
    console.warn("[idos] game sign-in refused:", res.status, body?.error);
    // A stale or foreign token: forget it, the next attempt starts a fresh session.
    if (res.status === 401) saveToken("");
    const retry = Number(res.headers.get("Retry-After"));
    return { ok: false, status: res.status, error: body?.error, ...(Number.isFinite(retry) && retry > 0 ? { retryAfterSec: retry } : {}) };
  }
  if (body?.token) saveToken(body.token);
  return body?.status === "same" || !!body?.token ? { ok: true } : { ok: false, status: res.status, error: "no_token" };
}

/** The card's text for a refused game sign-in (FTUE audit F15/F16: never "check your connection" for a refusal). */
function signInFailText(r: Extract<SignIn, { ok: false }>): string {
  if (r.status === 0) return "Could not reach the game server. Check your connection.";
  if (r.status === 429) {
    const wait = r.retryAfterSec ? ` in ${r.retryAfterSec < 90 ? `${Math.ceil(r.retryAfterSec)} s` : `${Math.ceil(r.retryAfterSec / 60)} min`}` : " in a minute";
    return `Too many sign-ins from your network. Try again${wait}.`;
  }
  if (r.error === "idos_unavailable") return "iDos Games sign-in is down right now. Try again shortly.";
  if (r.error === "nickname_unavailable") return "We couldn't create your raider name. Try again.";
  if (r.error === "wrong_title" || r.status === 404) return "This build is not set up for this iDos Games title.";
  if (r.status === 401) return "Your iDos Games sign-in expired. Try again to sign in afresh.";
  return `The game server refused the sign-in (error ${r.status}). Try again.`;
}

/** Inside idosgames.com's frame the wallet refuses (WALLET_USE_SITE_PANEL). */
function inFrame(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

/** ?donate=1: sign in with the iDos account (no guest), then the donation page. Never runs the game. */
async function donateFlow(client: IDosGamesClient, titleID: string): Promise<void> {
  if (inFrame()) {
    const direct = `https://${titleID.toLowerCase()}.idos.games/?donate=1`;
    const inner = card("Donate", "The wallet does not work inside the idosgames.com page. Open this page directly:");
    const a = document.createElement("a");
    a.href = direct;
    a.target = "_blank";
    a.rel = "noreferrer";
    a.textContent = direct;
    a.style.color = "#ccff00";
    a.style.wordBreak = "break-all";
    inner.append(a);
    return;
  }
  const open = async (): Promise<void> => {
    card("Donate", "Loading…", true);
    let mountDonate: typeof import("./donate").mountDonate;
    try {
      ({ mountDonate } = await import("./donate"));
    } catch (e) {
      console.warn("[idos] the donate page failed to load", e);
      return fail("The donate page didn't load. Check your connection and try again.", true);
    }
    mountDonate(app, client, titleID);
  };
  const sso = readSsoCodeFromUrl();
  if (sso) {
    const r = await client.auth.loginWithSsoCode(sso.code);
    if (r.ok) return open();
  }
  if (hasSavedSession(titleID)) {
    const resumed = await client.auth.autoLogin();
    if (resumed.ok) return open();
  }
  const inner = card("Donate", "Sign in with the iDos Games account that reports the donation.");
  const idos = document.createElement("button");
  idos.className = "primary";
  idos.textContent = "Continue with iDos Games";
  // Returns to this same address, ?donate=1 included.
  idos.onclick = () => beginSsoRedirect({ titleID });
  inner.append(idos);
}

async function main(): Promise<void> {
  const titleID = resolveTitleId();
  if (!titleID) return fail("This page only runs on its iDos Games address.");
  if (!__SPOILS_TITLE_IDS__.includes(titleID)) return fail("This build is not set up for this iDos Games title.");
  installNavigation();
  installApiFetch();
  loadToken(titleID);

  const client = createIDosGamesClient({ titleID, throttleMs: 0 });

  // Owner-only: ?donate=1 funds the players' reward pool from the owner's wallet (donate.tsx).
  if (new URLSearchParams(window.location.search).get("donate") === "1") return donateFlow(client, titleID);

  const play = async (): Promise<void> => {
    card("SPOILS", "Loading…", true);
    let signIn = await signInToGame(client, titleID);
    // One retry: with a fresh token session (an expired token was just dropped), or after a lost answer.
    if (!signIn.ok && (signIn.status === 401 || signIn.status === 0)) signIn = await signInToGame(client, titleID);
    if (!signIn.ok) return fail(signInFailText(signIn), true);
    // For the lobby's "back to the menu" reloads (apps/web lib/play-url.ts).
    (window as { __SPOILS_PLAY_URL__?: string }).__SPOILS_PLAY_URL__ = playUrl();
    // The iDos session for the lobby's SPOILS shop (apps/web lib/idos/client-session.ts): it pays from
    // the player's iDos balance with the current ticket. Getters, because the SDK refreshes its session.
    (window as { __SPOILS_IDOS__?: unknown }).__SPOILS_IDOS__ = {
      titleId: titleID,
      userId: () => client.auth.context?.userID,
      ticket: () => client.auth.context?.clientSessionTicket,
    };
    // The game is a separate chunk: a dropped connection (or a build re-uploaded meanwhile, whose old
    // chunks are gone) must end on a Try again card, not on the loader forever.
    let mountGame: typeof import("./app").mountGame;
    try {
      ({ mountGame } = await import("./app"));
    } catch (e) {
      console.warn("[idos] the game failed to load", e);
      return fail("The game didn't load. Check your connection and try again.", true);
    }
    try {
      mountGame(app);
    } catch (e) {
      console.warn("[idos] the game failed to start", e);
      fail("The game didn't start. Try again.", true);
    }
  };

  // 1. Back from idosgames.com with a one-time SSO code in the fragment (the SDK reads and clears it).
  const sso = readSsoCodeFromUrl();
  if (sso) {
    const r = await client.auth.loginWithSsoCode(sso.code);
    if (r.ok) return play();
  }
  // 2. A remembered session (refresh token, or a replayable guest / email login). Only when one was
  // saved: on a first visit autoLogin() replays the default method, Device, and silently makes a
  // guest, so the player would never see the choice below (checked on 8YECHSD4-DEV, 05.10).
  if (hasSavedSession(titleID)) {
    const resumed = await client.auth.autoLogin();
    if (resumed.ok) return play();
  }

  // 3. Ask.
  const inner = card("SPOILS", "Top-down extraction shooter. Sign in to keep your raider, stash and rank.");
  const err = document.createElement("p");
  err.className = "error";
  const idos = document.createElement("button");
  idos.className = "primary";
  idos.textContent = "Continue with iDos Games";
  idos.onclick = () => beginSsoRedirect({ titleID });
  const guest = document.createElement("button");
  guest.className = "ghost";
  guest.textContent = "Play as guest";
  guest.onclick = async () => {
    guest.disabled = true;
    const r = await client.auth.loginWithDeviceID().catch(() => null);
    if (r?.ok) return play();
    guest.disabled = false;
    err.textContent = "Guest sign-in failed. Try again.";
  };
  inner.append(idos, guest, err);
}

main().catch((e: unknown) => {
  // An SDK call that threw instead of answering { ok: false }: never leave the loader up.
  console.warn("[idos] start failed", e);
  fail("SPOILS couldn't start. Check your connection and try again.", true);
});
