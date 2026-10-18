/**
 * The world API adapter: live routes only (the 404 → mock fallback is gone with the WP-7 / WP-8 merges, plan §5
 * p. 402, 429) — a 404 is an error, `?world=mock` still forces the development preview; the client-config flag.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/lobby/hex-api.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { CLIENT_PROTOCOL_V, hexFeatureOn } from "./hex-dto";
import { WorldApiError, fetchClientConfig, fetchWorldHex, resetWorldApiMode, selectServer, worldApiMode } from "./hex-api";

const realFetch = globalThis.fetch;

/** fetch answering every URL with `status` and `body` (a string body is HTML, like Next's not-found page). */
function stubFetch(answer: (url: string) => { status: number; body: unknown }): string[] {
  const seen: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    seen.push(url);
    const a = answer(url);
    const text = typeof a.body === "string" ? a.body : JSON.stringify(a.body);
    return new Response(text, { status: a.status, headers: { "content-type": typeof a.body === "string" ? "text/html" : "application/json" } });
  }) as typeof fetch;
  return seen;
}

const NOW = Date.UTC(2026, 9, 15, 12, 0, 0);

afterEach(() => {
  globalThis.fetch = realFetch;
  resetWorldApiMode(null);
});

describe("live routes only (plan §5 p. 402, 429)", () => {
  it("Next's not-found page is an error like any other: never the mock, never Preview data", async () => {
    stubFetch(() => ({ status: 404, body: "<!DOCTYPE html><title>404</title>" }));
    await assert.rejects(fetchWorldHex("eu1", NOW), (e: unknown) => e instanceof WorldApiError && e.status === 404);
    await assert.rejects(fetchClientConfig());
    assert.equal(worldApiMode(), null);
    assert.deepEqual(await selectServer("eu1"), { ok: false, error: "unknown" });
  });

  it("{error:'no_server'} (a stale or unknown server id) throws a WorldApiError; the next live answer is live", async () => {
    stubFetch(() => ({ status: 404, body: { error: "no_server" } }));
    await assert.rejects(fetchWorldHex("zz9", NOW), (e: unknown) => e instanceof WorldApiError && e.code === "no_server" && e.status === 404);
    stubFetch(() => ({ status: 200, body: { serverId: "eu1", layoutId: "s1a", protocolV: CLIENT_PROTOCOL_V, serverTime: NOW, level: 3, players: 1, capacity: 500, tiles: [] } }));
    assert.equal((await fetchWorldHex("eu1", NOW)).source, "live");
  });

  it("`?world=mock` (or NEXT_PUBLIC_WORLD_API=mock) forces the development preview, also in a production build", async () => {
    const env = process.env as Record<string, string | undefined>;
    const was = env.NODE_ENV;
    env.NODE_ENV = "production";
    try {
      const seen = stubFetch(() => ({ status: 500, body: {} }));
      resetWorldApiMode("mock");
      assert.equal((await fetchClientConfig()).source, "mock");
      assert.equal((await fetchWorldHex("eu1", NOW)).source, "mock");
      assert.deepEqual(seen, [], "no request goes out");
    } finally {
      env.NODE_ENV = was;
    }
  });
});

describe("GET /api/client-config: the hex world flag (HW §15)", () => {
  const cfg = (hex: boolean) => ({ features: { hex, chat: false, territory: false, events: [] }, rulesVersion: "r1", protocolV: CLIENT_PROTOCOL_V });

  it("live: features.hex decides; off keeps the Steppe lobby", async () => {
    const seen = stubFetch(() => ({ status: 200, body: cfg(false) }));
    const off = await fetchClientConfig();
    assert.equal(off.source, "live");
    assert.equal(hexFeatureOn(off.data), false);
    assert.deepEqual(seen, ["/api/client-config"]);
    stubFetch(() => ({ status: 200, body: cfg(true) }));
    assert.equal(hexFeatureOn((await fetchClientConfig()).data), true);
  });

  it("not answered / malformed: off (the lobby keeps the Steppe)", async () => {
    assert.equal(hexFeatureOn(null), false);
    assert.equal(hexFeatureOn({ features: {} as never }), false);
    stubFetch(() => ({ status: 200, body: { features: { hex: "yes" } } }));
    await assert.rejects(fetchClientConfig());
    stubFetch(() => ({ status: 500, body: { error: "internal" } }));
    await assert.rejects(fetchClientConfig(), (e: unknown) => e instanceof WorldApiError && e.status === 500);
  });
});
