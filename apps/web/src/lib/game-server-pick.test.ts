/**
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/game-server-pick.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { COUNTRY_KEY_RE, WORLD_KEY_RE, parseUrlMap, pickGameServerUrl } from "./game-server-pick";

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
