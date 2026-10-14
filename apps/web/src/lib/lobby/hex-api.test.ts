/**
 * The world API adapter: a missing route (before the WP-7 merge) vs the API's own 404, the client-config flag.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/lobby/hex-api.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { CLIENT_PROTOCOL_V, hexFeatureOn } from "./hex-dto";
import { WorldApiError, fetchClientConfig, fetchWorldHex, resetWorldApiMode, routeMissing, worldApiMode } from "./hex-api";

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

describe("a missing route vs the API's own 404 (plan §5 p. 202)", () => {
  it("routeMissing: a 404 without the API's JSON {error} only", () => {
    assert.equal(routeMissing(new WorldApiError(404, null)), true);
    assert.equal(routeMissing(new WorldApiError(404, { error: "no_server" })), false);
    assert.equal(routeMissing(new WorldApiError(500, null)), false);
    assert.equal(routeMissing(new Error("x")), false);
  });

  it("Next's not-found page (the route is not in this build) turns the page to the mock, Preview data", async () => {
    stubFetch(() => ({ status: 404, body: "<!DOCTYPE html><title>404</title>" }));
    const r = await fetchWorldHex("eu1", NOW);
    assert.equal(r.source, "mock");
    assert.equal(worldApiMode(), "mock");
  });

  it("{error:'no_server'} (a stale or unknown server id) throws a WorldApiError and never turns the page to the mock", async () => {
    stubFetch(() => ({ status: 404, body: { error: "no_server" } }));
    await assert.rejects(fetchWorldHex("zz9", NOW), (e: unknown) => e instanceof WorldApiError && e.code === "no_server" && e.status === 404);
    assert.equal(worldApiMode(), null, "still auto: the next live answer is live");
    stubFetch(() => ({ status: 200, body: { serverId: "eu1", layoutId: "s1a", protocolV: CLIENT_PROTOCOL_V, serverTime: NOW, level: 3, players: 1, capacity: 500, tiles: [] } }));
    assert.equal((await fetchWorldHex("eu1", NOW)).source, "live");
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

  it("not answered / malformed: off; the route missing (before WP-7): the mock's, on", async () => {
    assert.equal(hexFeatureOn(null), false);
    assert.equal(hexFeatureOn({ features: {} as never }), false);
    stubFetch(() => ({ status: 200, body: { features: { hex: "yes" } } }));
    await assert.rejects(fetchClientConfig());
    stubFetch(() => ({ status: 500, body: { error: "internal" } }));
    await assert.rejects(fetchClientConfig(), (e: unknown) => e instanceof WorldApiError && e.status === 500);
    stubFetch(() => ({ status: 404, body: "<html>404</html>" }));
    const mock = await fetchClientConfig();
    assert.equal(mock.source, "mock");
    assert.equal(hexFeatureOn(mock.data), true);
  });

  it("a production build never falls back to the mock: the flag stays unanswered, the lobby keeps the Steppe", async () => {
    const env = process.env as Record<string, string | undefined>;
    const was = env.NODE_ENV;
    env.NODE_ENV = "production";
    try {
      stubFetch(() => ({ status: 404, body: "<html>404</html>" }));
      await assert.rejects(fetchClientConfig(), (e: unknown) => e instanceof WorldApiError && e.status === 404);
      await assert.rejects(fetchWorldHex("eu1", NOW));
      assert.equal(worldApiMode(), null, "still auto: never mock");
      // `?world=mock` (or NEXT_PUBLIC_WORLD_API=mock) still forces the preview on purpose.
      resetWorldApiMode("mock");
      assert.equal((await fetchClientConfig()).source, "mock");
    } finally {
      env.NODE_ENV = was;
    }
  });

  it("forced live: a missing route is an error, never the mock", async () => {
    resetWorldApiMode("live");
    stubFetch(() => ({ status: 404, body: "<html>404</html>" }));
    await assert.rejects(fetchClientConfig());
  });
});
