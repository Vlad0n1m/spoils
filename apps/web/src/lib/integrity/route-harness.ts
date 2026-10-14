/**
 * Test-only harness for route handlers that read the session (WP-13 route tests): runs a handler inside
 * Next's request scope (the work and work-unit async storages a route gets in `next start`), so
 * headers() / getSession() work as in a request. Sessions travel as the iDos edition's Bearer seal
 * (lib/session.ts), sealed here with the app's own password, so a test sets any session it needs and reads
 * back what a route re-sealed. Never imported by app code.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { sealData, unsealData } from "iron-session";
import type { AppSession } from "../session";
import { SESSION_TTL_SEC, sessionPassword } from "../session-secret";

// What `next start` sets before it loads anything (next/dist/server/node-environment): Next's request
// storages are real AsyncLocalStorages only when this global exists when they load. Import this module
// before any route.
(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage ??= AsyncLocalStorage;

type Store = object;
type Storage = { run<T>(store: Store, fn: () => T): T };

let scope: { work: Storage; unit: Storage; requestStore: (req: { headers: Headers; url: string }) => Store; workStore: (page: string) => Store } | null = null;

async function nextScope() {
  if (scope) return scope;
  const work = (await import("next/dist/server/app-render/work-async-storage.external")) as unknown as { workAsyncStorage: Storage };
  const unit = (await import("next/dist/server/app-render/work-unit-async-storage.external")) as unknown as { workUnitAsyncStorage: Storage };
  const rs = (await import("next/dist/server/async-storage/request-store")) as unknown as {
    createRequestStoreForAPI: (req: { headers: Headers; url: string }, url: { pathname: string; search: string }, tags: unknown, onUpdate: unknown, preview: unknown) => Store;
  };
  const ws = (await import("next/dist/server/async-storage/work-store")) as unknown as {
    createWorkStore: (o: { page: string; renderOpts: Record<string, unknown>; isPrefetchRequest: boolean; buildId: string; previouslyRevalidatedTags: string[] }) => Store;
  };
  scope = {
    work: work.workAsyncStorage,
    unit: unit.workUnitAsyncStorage,
    requestStore: (req) => {
      const u = new URL(req.url);
      return rs.createRequestStoreForAPI(req, { pathname: u.pathname, search: u.search }, { tags: [], expirationsByCacheKind: new Map() }, undefined, undefined);
    },
    workStore: (page) => ws.createWorkStore({ page, renderOpts: { supportsDynamicResponse: true, experimental: {} }, isPrefetchRequest: false, buildId: "test", previouslyRevalidatedTags: [] }),
  };
  return scope;
}

/** A session seal as the iDos client sends it (`Authorization: Bearer <seal>`). */
export function seal(session: AppSession): Promise<string> {
  return sealData(session, { password: sessionPassword(), ttl: SESSION_TTL_SEC });
}

/** What a seal holds (a route's re-sealed `token`). */
export function unseal(token: string): Promise<AppSession> {
  return unsealData<AppSession>(token, { password: sessionPassword(), ttl: SESSION_TTL_SEC });
}

export interface CallOpts {
  method?: string;
  /** Bearer seal; "none" asks for a fresh token session; undefined sends no Authorization. */
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

/** Calls `handler(req, ctx)` as Next would, with a same-origin JSON request. */
export async function callRoute<C>(
  handler: (req: Request, ctx: C) => Promise<Response>,
  url: string,
  opts: CallOpts = {},
  ctx?: C,
): Promise<{ res: Response; status: number; body: Record<string, unknown> }> {
  const s = await nextScope();
  const headers = new Headers({ host: "localhost", "sec-fetch-site": "same-origin", ...(opts.headers ?? {}) });
  if (opts.token !== undefined) headers.set("authorization", `Bearer ${opts.token}`);
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  const full = `http://localhost${url}`;
  const req = new Request(full, { method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"), headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const res = await s.work.run(s.workStore(new URL(full).pathname), () =>
    s.unit.run(s.requestStore({ headers, url: full }), () => handler(req, ctx as C)),
  );
  const text = await res.clone().text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { text };
  }
  return { res, status: res.status, body };
}
