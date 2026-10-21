/**
 * Battery saver (power-saver.ts): the pref, the Android default, the half-rate gate.
 *
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/power-saver.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { POWER_STORAGE_KEY, halvesRate, isAndroidUa, loadPowerPref, medianMs, powerSaverOn, savePowerPref, shouldDraw, type PowerKV } from "./power-saver";

const SEEKER_WV = "Mozilla/5.0 (Linux; Android 15; Seeker Build/AP3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function kv(init: Record<string, string> = {}): PowerKV & { data: Record<string, string> } {
  const data = { ...init };
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v) };
}

describe("power saver pref", () => {
  it("auto is on for Android (the Seeker WebView, the TWA) and off elsewhere", () => {
    assert.equal(isAndroidUa(SEEKER_WV), true);
    assert.equal(powerSaverOn("auto", SEEKER_WV), true);
    assert.equal(powerSaverOn("auto", IPHONE), false);
    assert.equal(powerSaverOn("auto", MAC), false);
  });

  it("an explicit pref wins over the device; ?fps=max wins over both", () => {
    assert.equal(powerSaverOn("off", SEEKER_WV), false);
    assert.equal(powerSaverOn("on", MAC), true);
    assert.equal(powerSaverOn("on", SEEKER_WV, "?perf=1&fps=max"), false);
    assert.equal(powerSaverOn("auto", SEEKER_WV, "?fps=maximum"), true);
  });

  it("persists on / off and reads junk or nothing as auto", () => {
    const s = kv();
    assert.equal(loadPowerPref(s), "auto");
    assert.equal(savePowerPref("off", s), true);
    assert.equal(s.data[POWER_STORAGE_KEY], "off");
    assert.equal(loadPowerPref(s), "off");
    assert.equal(loadPowerPref(kv({ [POWER_STORAGE_KEY]: "maybe" })), "auto");
    const broken: PowerKV = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    assert.equal(loadPowerPref(broken), "auto");
    assert.equal(savePowerPref("on", broken), false);
    assert.equal(loadPowerPref(null), "auto");
  });
});

describe("half-rate gate", () => {
  it("halves only panels of 100 Hz and faster", () => {
    assert.equal(halvesRate(1000 / 120), true);
    assert.equal(halvesRate(1000 / 144), true);
    assert.equal(halvesRate(1000 / 90), false);
    assert.equal(halvesRate(1000 / 60), false);
    assert.equal(halvesRate(0), false);
  });

  it("draws every other vsync of a jittery 120 Hz panel", () => {
    const fr = 1000 / 120;
    let lastDrawn = -Infinity;
    let rnd = 1;
    const gaps: number[] = [];
    let prev = 0;
    for (let i = 1; i <= 1200; i++) {
      rnd = (rnd * 16807) % 2147483647;
      const t = i * fr + ((rnd / 2147483647) - 0.5) * 2; // ±1 ms
      if (!shouldDraw(t, lastDrawn, fr)) continue;
      lastDrawn = t;
      if (prev) gaps.push(Math.round((t - prev) / fr));
      prev = t;
    }
    assert.ok(gaps.length >= 590 && gaps.length <= 600, `${gaps.length} frames drawn of 1200`);
    assert.ok(gaps.every((g) => g === 2), "every gap is two vsyncs");
  });

  it("median ignores a long settling frame", () => {
    assert.equal(medianMs([8.3, 8.4, 8.3, 120, 8.2]), 8.3);
    assert.equal(medianMs([]), 0);
  });
});
