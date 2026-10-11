/**
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/orientation.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isAppleTouchDevice, isPortraitViewport, landscapeRequired, lockLandscape, releaseLandscape } from "./orientation";

describe("landscape lock", () => {
  it("portrait = taller than wide; square, landscape and empty sizes are not", () => {
    assert.equal(isPortraitViewport(390, 844), true);
    assert.equal(isPortraitViewport(844, 390), false);
    assert.equal(isPortraitViewport(500, 500), false);
    assert.equal(isPortraitViewport(0, 800), false);
  });

  it("only the game (/play) needs landscape; the landing, news, auth, alpha, economy and on-chain pages read in portrait", () => {
    for (const p of ["/play", "/play/"]) assert.equal(landscapeRequired(p), true, p);
    for (const p of ["/", "/news", "/patch-notes", "/alpha", "/auth/login", "/auth/register", "/economy", "/onchain", "/player", "/playground", null, undefined, ""]) {
      assert.equal(landscapeRequired(p), false, String(p));
    }
  });

  it("iPhone / iPad (also iPadOS posing as a Mac) get the Control Center hint; Android and desktop Macs do not", () => {
    assert.equal(isAppleTouchDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15", 5), true);
    assert.equal(isAppleTouchDevice("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)", 5), true);
    assert.equal(isAppleTouchDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15", 5), true);
    assert.equal(isAppleTouchDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15", 0), false);
    assert.equal(isAppleTouchDevice("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/129.0 Mobile Safari/537.36", 5), false);
  });

  it("a refused or missing orientation lock never throws", async () => {
    const g = globalThis as { screen?: unknown };
    const prev = Object.getOwnPropertyDescriptor(globalThis, "screen");
    const set = (v: unknown) => Object.defineProperty(globalThis, "screen", { value: v, configurable: true, writable: true });
    try {
      set({ orientation: undefined });
      lockLandscape();
      set({ orientation: {} });
      lockLandscape();
      set({ orientation: { lock: () => Promise.reject(new Error("NotSupportedError")) } });
      lockLandscape();
      set({
        orientation: {
          lock: () => {
            throw new Error("sync");
          },
        },
      });
      lockLandscape();
      // Releasing: no API, an engine that throws, a working unlock.
      set({ orientation: {} });
      releaseLandscape();
      set({
        orientation: {
          unlock: () => {
            throw new Error("not locked");
          },
        },
      });
      releaseLandscape();
      let unlocked = 0;
      set({ orientation: { unlock: () => void unlocked++ } });
      releaseLandscape();
      assert.equal(unlocked, 1);
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      if (prev) Object.defineProperty(globalThis, "screen", prev);
      else delete g.screen;
    }
  });
});
