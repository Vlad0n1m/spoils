/**
 * Route-handler tests without a Next server (test-only): runs a handler the way Next runs it for one request,
 * so `headers()` / `cookies()` of next/headers read that request — Next keeps them in two AsyncLocalStorage
 * stores (the work store of the route, the work unit of the request), which this fills with the minimum the
 * request APIs read. A session rides as `Authorization: Bearer <seal>` (lib/session.ts, the iDos client's way):
 * bearerFor seals one with the app's own password, so the real getSession / caller / guards run unchanged.
 * Set SESSION_COOKIE_SECURE=false in the test (lib/session.ts then reads no forwarded proto), and import this
 * module first (it installs the AsyncLocalStorage Next's stores are built from).
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { sealData } from "iron-session";
import { SESSION_TTL_SEC, sessionPassword } from "../session-secret";

// Next builds its stores from globalThis.AsyncLocalStorage (its server sets it; without it every store is a fake
// that throws). Import this module before anything that loads next/headers.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage ??= AsyncLocalStorage;
const req = createRequire(import.meta.url);
type Als = { run<T>(store: unknown, fn: () => T): T };
const { workAsyncStorage } = req("next/dist/server/app-render/work-async-storage.external") as { workAsyncStorage: Als };
const { workUnitAsyncStorage } = req("next/dist/server/app-render/work-unit-async-storage.external") as { workUnitAsyncStorage: Als };
const { RequestCookies } = req("next/dist/compiled/@edge-runtime/cookies") as { RequestCookies: new (h: Headers) => object };

/** `Authorization` value of a session (AppSession fields: userId, nickname, guest, epoch, authAt). */
export async function bearerFor(session: Record<string, unknown>): Promise<string> {
  return `Bearer ${await sealData(session, { password: sessionPassword(), ttl: SESSION_TTL_SEC })}`;
}

/** Runs `fn` (a route handler call) inside the request scope of `request`. */
export function inRequest<T>(request: Request, fn: () => Promise<T>): Promise<T> {
  const url = new URL(request.url);
  const work = { route: url.pathname, page: url.pathname, forceStatic: false, dynamicShouldError: false, isStaticGeneration: false };
  const headers = new Headers(request.headers);
  // A route handler's reads (phase "render": cookies() is the request's, read-only — a session without a Bearer
  // header reads the cookie jar of the request, empty here).
  const unit = { type: "request", phase: "render", headers, cookies: new RequestCookies(headers), implicitTags: { tags: [], expirationsByCacheKind: new Map() } };
  return workAsyncStorage.run(work, () => workUnitAsyncStorage.run(unit, fn));
}

/** A JSON request to `path` (POST with a body, GET without), with `authorization` when given. */
export function jsonRequest(path: string, body?: unknown, authorization?: string): Request {
  const headers: Record<string, string> = {};
  if (authorization) headers.authorization = authorization;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`http://localhost${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}
