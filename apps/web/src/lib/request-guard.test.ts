/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/request-guard.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkApiMutation, checkSameOriginRequest, shellCorsHeaders, isShellClientOrigin, isServerToServerApi } from "./request-guard";

const req = (headers: Record<string, string>) =>
  new Request("https://game.example/api/auth/login", { method: "POST", headers: { host: "game.example", ...headers } });

describe("checkSameOriginRequest", () => {
  it("allows the app's own fetch (same-origin, application/json)", () => {
    assert.equal(
      checkSameOriginRequest(
        req({ origin: "https://game.example", "sec-fetch-site": "same-origin", "content-type": "application/json" }),
        { json: true },
      ),
      null,
    );
    assert.equal(checkSameOriginRequest(req({ "content-type": "application/json; charset=utf-8" }), { json: true }), null, "no browser headers (server-side caller)");
    assert.equal(checkSameOriginRequest(req({ origin: "https://game.example", "sec-fetch-site": "same-origin" }), { json: false }), null, "logout without a body");
  });

  it("blocks a cross-site text/plain form post that parses as JSON (login CSRF)", () => {
    const attack = req({ origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "text/plain" });
    assert.deepEqual(checkSameOriginRequest(attack, { json: true }), { status: 403, error: "cross_site" });
    assert.deepEqual(checkSameOriginRequest(attack, { json: false }), { status: 403, error: "cross_site" }, "forced logout");
  });

  it("blocks a foreign Origin even without fetch metadata, and same-site subdomains", () => {
    assert.equal(checkSameOriginRequest(req({ origin: "https://evil.example", "content-type": "application/json" }), { json: true })?.error, "cross_site");
    assert.equal(checkSameOriginRequest(req({ origin: "null", "content-type": "application/json" }), { json: true })?.error, "cross_site");
    assert.equal(checkSameOriginRequest(req({ "sec-fetch-site": "same-site", "content-type": "application/json" }), { json: true })?.error, "cross_site");
  });

  it("requires application/json for body routes (a form cannot send it cross-origin)", () => {
    for (const ct of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", ""]) {
      const r = req(ct ? { "content-type": ct } : {});
      assert.deepEqual(checkSameOriginRequest(r, { json: true }), { status: 415, error: "unsupported_media_type" }, ct);
    }
  });

  it("accepts the proxy's X-Forwarded-Host as the app host", () => {
    const r = new Request("http://internal:3000/api/auth/login", {
      method: "POST",
      headers: { host: "internal:3000", "x-forwarded-host": "game.example", origin: "https://game.example", "content-type": "application/json" },
    });
    assert.equal(checkSameOriginRequest(r, { json: true }), null);
  });
});

describe("checkApiMutation (middleware.ts, every /api route)", () => {
  const api = (path: string, method: string, headers: Record<string, string>) =>
    new Request(`https://idos.example${path}`, { method, headers: { host: "idos.example", ...headers } });
  const listingBody = JSON.stringify({ listingId: "00000000-0000-4000-8000-000000000001" });

  it("blocks a cross-site text/plain form post to market/buy", () => {
    const attack = new Request("https://idos.example/api/market/buy", {
      method: "POST",
      headers: { host: "idos.example", origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "text/plain" },
      body: listingBody,
    });
    assert.deepEqual(checkApiMutation(attack), { status: 403, error: "cross_site" });
    // without fetch metadata or Origin (old browser), the form body type alone is refused
    const bare = new Request("https://idos.example/api/market/buy", { method: "POST", headers: { host: "idos.example", "content-type": "text/plain" }, body: listingBody });
    assert.deepEqual(checkApiMutation(bare), { status: 415, error: "unsupported_media_type" });
  });

  it("covers every state-changing method and the money routes", () => {
    for (const [path, method] of [
      ["/api/market/buy", "POST"],
      ["/api/market/list", "POST"],
      ["/api/market/cancel", "POST"],
      ["/api/trader/buy", "POST"],
      ["/api/stash/starter", "POST"],
      ["/api/loadout/draft", "PUT"],
      ["/api/loadout/unlock", "POST"],
      ["/api/world/join", "POST"],
      ["/api/withdraw", "POST"],
      ["/api/wallet/link", "DELETE"],
    ]) {
      const r = api(path!, method!, { "sec-fetch-site": "cross-site", "content-type": "application/json" });
      assert.deepEqual(checkApiMutation(r), { status: 403, error: "cross_site" }, `${method} ${path}`);
    }
    for (const ct of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      assert.equal(checkApiMutation(api("/api/trader/buy", "POST", { "sec-fetch-site": "same-origin", "content-type": ct }))?.status, 415, ct);
    }
  });

  it("lets the app's own calls through, including the page inside the iDos iframe", () => {
    const own = { origin: "https://idos.example", "sec-fetch-site": "same-origin" };
    assert.equal(checkApiMutation(api("/api/market/buy", "POST", { ...own, "content-type": "application/json" })), null);
    assert.equal(checkApiMutation(api("/api/loadout/unlock", "POST", own)), null, "bodiless POST");
    assert.equal(checkApiMutation(api("/api/market/buy", "GET", { "sec-fetch-site": "cross-site" })), null, "reads are not guarded");
    assert.equal(checkApiMutation(api("/api/market/buy", "POST", { "x-forwarded-host": "idos.example", origin: "https://idos.example", "content-type": "application/json" })), null);
  });

  it("leaves the game server (HMAC) and cron (Bearer) routes to their own checks", () => {
    for (const path of ["/api/raids/end", "/api/raids/exit", "/api/world/event", "/api/cron/chain-events", "/api/admin/replays/ingest", "/api/integrity/crash"]) {
      assert.equal(checkApiMutation(api(path, "POST", { origin: "null", "content-type": "application/json" })), null, path);
      assert.equal(isServerToServerApi(path), true, path);
    }
    for (const path of ["/api/world/events", "/api/world/join", "/api/raidsx", "/api/market/buy", "/api/admin/params", "/api/admin/replays"]) {
      assert.equal(isServerToServerApi(path), false, path);
    }
  });

  it("the middleware answers 403 with the guard's error and passes the app's own calls", async () => {
    const { middleware, config } = await import("../middleware");
    const { NextRequest } = await import("next/server");
    // Pages too: they get the runtime frame-ancestors CSP.
    assert.equal(config.matcher.length, 1);
    const attack = new NextRequest("https://idos.example/api/market/buy", {
      method: "POST",
      headers: { host: "idos.example", origin: "https://evil.example", "sec-fetch-site": "cross-site", "content-type": "text/plain" },
      body: listingBody,
    });
    const res = middleware(attack);
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: "cross_site" });
    const ok = middleware(
      new NextRequest("https://idos.example/api/market/buy", {
        method: "POST",
        headers: { host: "idos.example", "sec-fetch-site": "same-origin", "content-type": "application/json" },
        body: listingBody,
      }),
    );
    assert.equal(ok.headers.get("x-middleware-next"), "1");
  });

  it("serves the SOL pages with the frame-ancestors CSP; /api/idos is 404 without IDOS_TITLE_IDS", async () => {
    const { middleware } = await import("../middleware");
    const { NextRequest } = await import("next/server");
    const saved = process.env.IDOS_TITLE_IDS;
    delete process.env.IDOS_TITLE_IDS;
    try {
      for (const path of ["/wallet", "/economy", "/play"]) {
        const res = middleware(new NextRequest(`https://spoils.example${path}`, { method: "GET", headers: { host: "spoils.example" } }));
        assert.equal(res.headers.get("x-middleware-next"), "1", path);
        assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'self' https://idosgames.com https://www.idosgames.com", path);
      }
      const bridge = middleware(
        new NextRequest("https://spoils.example/api/idos/session", {
          method: "POST",
          headers: { host: "spoils.example", "sec-fetch-site": "same-origin", "content-type": "application/json" },
          body: "{}",
        }),
      );
      assert.equal(bridge.status, 404);
      assert.deepEqual(await bridge.json(), { error: "not_found" });
    } finally {
      if (saved === undefined) delete process.env.IDOS_TITLE_IDS;
      else process.env.IDOS_TITLE_IDS = saved;
    }
  });

  it("with IDOS_TITLE_IDS: the shell's preflight gets CORS, its Bearer POSTs pass, the shell may frame pages", async () => {
    const { middleware } = await import("../middleware");
    const { NextRequest } = await import("next/server");
    const saved = process.env.IDOS_TITLE_IDS;
    process.env.IDOS_TITLE_IDS = "8YECHSD4";
    try {
      const shell = "https://8yechsd4.idos.games";
      const pre = middleware(new NextRequest("https://spoils.example/api/idos/session", { method: "OPTIONS", headers: { host: "spoils.example", origin: shell } }));
      assert.equal(pre.status, 204);
      assert.equal(pre.headers.get("access-control-allow-origin"), shell);
      const post = middleware(
        new NextRequest("https://spoils.example/api/account/link", {
          method: "POST",
          headers: { host: "spoils.example", origin: shell, "sec-fetch-site": "cross-site", "content-type": "application/json", authorization: "Bearer none" },
          body: "{}",
        }),
      );
      assert.equal(post.headers.get("x-middleware-next"), "1");
      assert.equal(post.headers.get("access-control-allow-origin"), shell);
      const foreign = middleware(
        new NextRequest("https://spoils.example/api/account/link", {
          method: "POST",
          headers: { host: "spoils.example", origin: "https://abcd1234.idos.games", "sec-fetch-site": "cross-site", "content-type": "application/json" },
          body: "{}",
        }),
      );
      assert.equal(foreign.status, 403);
      const page = middleware(new NextRequest("https://spoils.example/", { method: "GET", headers: { host: "spoils.example" } }));
      assert.match(page.headers.get("content-security-policy")!, / https:\/\/8yechsd4\.idos\.games$/);
    } finally {
      if (saved === undefined) delete process.env.IDOS_TITLE_IDS;
      else process.env.IDOS_TITLE_IDS = saved;
    }
  });
});

describe("iDos client origin (the static client on the Title host)", () => {
  const client = ["https://8yechsd4.idos.games", "https://8yechsd4-dev.idos.games"];
  const fromClient = (origin: string, type = "application/json") =>
    new Request("https://idos.example/api/idos/session", {
      method: "POST",
      headers: { host: "idos.example", origin, "sec-fetch-site": "cross-site", "content-type": type },
    });

  it("passes the CSRF checks only from the listed client origins", () => {
    assert.equal(checkSameOriginRequest(fromClient(client[0]!), { json: true }, client), null);
    assert.equal(checkApiMutation(fromClient(client[1]!), "/api/raids/enter-x", client), null);
    assert.deepEqual(checkSameOriginRequest(fromClient("https://evil.idos.games"), { json: true }, client), { status: 403, error: "cross_site" });
    assert.deepEqual(checkApiMutation(fromClient("https://8yechsd4.idos.games.evil.com"), "/api/x", client), { status: 403, error: "cross_site" });
  });

  it("still requires a JSON body from the client origin where a route asks for one", () => {
    assert.deepEqual(checkSameOriginRequest(fromClient(client[0]!, "text/plain"), { json: true }, client), { status: 415, error: "unsupported_media_type" });
  });

  it("is off when no client origins are configured (IDOS_TITLE_IDS unset)", () => {
    assert.equal(isShellClientOrigin(client[0]!, []), false);
    assert.deepEqual(checkSameOriginRequest(fromClient(client[0]!), { json: true }, []), { status: 403, error: "cross_site" });
    assert.equal(shellCorsHeaders(client[0]!, []), null);
  });

  it("CORS headers echo only a listed origin, without credentials", () => {
    const h = shellCorsHeaders(client[0]!, client)!;
    assert.equal(h["Access-Control-Allow-Origin"], client[0]);
    assert.match(h["Access-Control-Allow-Headers"]!, /Authorization/);
    assert.equal("Access-Control-Allow-Credentials" in h, false);
    assert.equal(h["Access-Control-Expose-Headers"], "Retry-After", "a 429's wait is readable cross-origin");
    assert.equal(shellCorsHeaders("https://other.example", client), null);
    assert.equal(shellCorsHeaders(null, client), null);
  });
});
