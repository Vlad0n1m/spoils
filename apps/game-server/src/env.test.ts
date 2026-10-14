/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/game-server/src/env.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertProductionEnv, hostEnvProblem, hostIdentity, productionEnvProblems } from "./env.js";

const prod = {
  NODE_ENV: "production",
  GAME_SERVER_ID: "eu1-h2",
  WORLD_SERVER_ID: "eu1",
  GAME_HOST_PATH: "/h2",
  WEB_API_BASE_URL: "http://web:3000",
  GAME_SERVER_HMAC_SECRET: "0123456789abcdef0123456789abcdef",
};

describe("game-server production env", () => {
  it("passes a complete production env and ignores dev", () => {
    assert.deepEqual(productionEnvProblems(prod), []);
    assert.deepEqual(productionEnvProblems({ NODE_ENV: "development" }), []);
    assert.deepEqual(productionEnvProblems({}), []);
  });

  it("lists every missing production variable", () => {
    const problems = productionEnvProblems({ NODE_ENV: "production", GAME_SERVER_HMAC_SECRET: "short" });
    assert.equal(problems.length, 4);
    assert.match(problems.join(" "), /WORLD_SERVER_ID/);
    assert.match(problems.join(" "), /GAME_SERVER_ID/);
    assert.match(problems.join(" "), /WEB_API_BASE_URL/);
    assert.match(problems.join(" "), /GAME_SERVER_HMAC_SECRET/);
  });

  it("throws without GAME_SERVER_ID and never echoes values", () => {
    const env = { ...prod, GAME_SERVER_ID: " " };
    assert.throws(() => assertProductionEnv(env), (e: Error) => {
      assert.match(e.message, /GAME_SERVER_ID/);
      assert.doesNotMatch(e.message, /0123456789abcdef/);
      return true;
    });
  });
});

describe("hex world host identity (WP-7, plan §5 p. 113)", () => {
  it("production: the id ends with the path segment (eu1-h2b ↔ /h2b), the world prefixes the id", () => {
    assert.equal(hostEnvProblem({ ...prod, GAME_SERVER_ID: "eu1-h2b", GAME_HOST_PATH: "/h2b" }), null);
    assert.match(hostEnvProblem({ ...prod, GAME_HOST_PATH: "/h3" })!, /GAME_HOST_PATH/);
    assert.match(hostEnvProblem({ ...prod, GAME_SERVER_ID: "eu2-h2" })!, /GAME_SERVER_ID/);
    assert.match(hostEnvProblem({ ...prod, GAME_SERVER_ID: "world-1" })!, /GAME_SERVER_ID/);
    assert.match(hostEnvProblem({ ...prod, WORLD_SERVER_ID: "" })!, /WORLD_SERVER_ID/);
    assert.throws(() => assertProductionEnv({ ...prod, GAME_HOST_PATH: "" }), /GAME_HOST_PATH/);
  });

  it("hostIdentity: null without WORLD_SERVER_ID (the Steppe directory); a dev host may run any id and no path", () => {
    assert.equal(hostIdentity({}), null);
    assert.deepEqual(hostIdentity({ WORLD_SERVER_ID: "eu1", GAME_SERVER_ID: "eu1-h2", GAME_HOST_PATH: "/h2" }), { worldId: "eu1", serverId: "eu1-h2", hostPath: "/h2" });
    assert.deepEqual(hostIdentity({ WORLD_SERVER_ID: "eu1" }), { worldId: "eu1", serverId: "eu1-h1", hostPath: "" });
  });
});
