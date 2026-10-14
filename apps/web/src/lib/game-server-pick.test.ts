/**
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/game-server-pick.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COUNTRY_KEY_RE, WORLD_KEY_RE, parseUrlMap, pickGameServerUrl } from "./game-server-pick";
import { resetGameServerUrlForTests, resolveGameServerUrl } from "./game-server-url";
import { publicEnv } from "./env";

describe("/api/game-server: the world server's address first (HW §5.4, §12.5)", () => {
  const byWorld = parseUrlMap('{"eu1":"wss://eu1.example","us1":"wss://us1.example","BAD":"x","x2":""}', WORLD_KEY_RE);
  const byCountry = parseUrlMap('{"KZ":"wss://kz.example","de":"wss://nope"}', COUNTRY_KEY_RE);
  const base = { byWorld, byCountry, fallback: "wss://default.example" };

  it("parses only well-formed keys and non-empty urls; garbage is an empty map", () => {
    assert.deepEqual(byWorld, { eu1: "wss://eu1.example", us1: "wss://us1.example" });
    assert.deepEqual(byCountry, { KZ: "wss://kz.example" });
    assert.deepEqual(parseUrlMap("not json", WORLD_KEY_RE), {});
    assert.deepEqual(parseUrlMap("[1]", WORLD_KEY_RE), {});
    assert.deepEqual(parseUrlMap(undefined, WORLD_KEY_RE), {});
  });

  it("the picked world server wins over the country and the geo; an unknown one falls through", () => {
    assert.equal(pickGameServerUrl({ ...base, world: "us1", cc: "KZ", geo: "KZ" }), "wss://us1.example");
    assert.equal(pickGameServerUrl({ ...base, world: "zz9", geo: "KZ" }), "wss://kz.example");
    assert.equal(pickGameServerUrl({ ...base, world: "../x" }), "wss://default.example");
  });

  it("without a world: cc, then geo, then the default (one VPS needs no map)", () => {
    assert.equal(pickGameServerUrl({ ...base, cc: "kz" }), "wss://kz.example");
    assert.equal(pickGameServerUrl({ ...base, geo: "KZ" }), "wss://kz.example");
    assert.equal(pickGameServerUrl({ ...base, geo: "DE" }), "wss://default.example");
    assert.equal(pickGameServerUrl({ byWorld: {}, byCountry: {}, fallback: "ws://localhost:2567", world: "eu1" }), "ws://localhost:2567");
  });
});

describe("the client's game-server URL (lib/game-server-url.ts)", () => {
  it("a failed lookup is not cached: one blip never pins the session to a host that is not its world server's", async () => {
    const g = globalThis as unknown as { window?: unknown; fetch: typeof fetch };
    const prev = { window: g.window, fetch: g.fetch };
    const asked: string[] = [];
    let up = false;
    g.window = {};
    g.fetch = (async (url: string) => {
      asked.push(url);
      if (!up) throw new TypeError("network");
      const world = new URL(url, "http://x").searchParams.get("world");
      return new Response(JSON.stringify({ url: world ? `wss://${world}.example` : "wss://geo.example" }), { status: 200 });
    }) as typeof fetch;
    resetGameServerUrlForTests();
    try {
      // Down: this call gets the build default, and nothing is remembered.
      assert.equal(await resolveGameServerUrl("eu1"), publicEnv.gameServerUrl);
      up = true;
      assert.equal(await resolveGameServerUrl("eu1"), "wss://eu1.example", "asked again once the route answers");
      assert.equal(await resolveGameServerUrl("eu1"), "wss://eu1.example");
      assert.equal(asked.length, 2, "an answer is cached");
      // A world lookup that fails after the page knows its geo URL falls back to that, still uncached.
      assert.equal(await resolveGameServerUrl(null), "wss://geo.example");
      up = false;
      assert.equal(await resolveGameServerUrl("us1"), "wss://geo.example");
      up = true;
      assert.equal(await resolveGameServerUrl("us1"), "wss://us1.example");
    } finally {
      resetGameServerUrlForTests();
      g.window = prev.window;
      g.fetch = prev.fetch;
    }
  });
});
