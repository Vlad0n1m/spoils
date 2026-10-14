/**
 * Intent price guard, replayed minute by minute (loot v2, docs/HEX_WORLD.md §10.14, plan WP-3 test "спот ×2 / ×4 на
 * 10 мин не уменьшает сумму интента"): the spoils-price cron samples the pumped spot every minute, so the pump
 * walks into the 30-minute TWAP and then out of it; at every minute from before the pump to long after it, a
 * USD intent either is not made at all or asks at least the SPOILS it asked before the pump. Pure (no DB).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { PRICE_GUARD, guardedPrice, type PriceSample } from "./price-guard";
import { usdCentsToSpoils } from "./rules";

const MIN = 60_000;
const P0 = 0.000004; // USD per SPOILS before the pump
const CENTS = 1000; // a $10 intent
const T0 = Date.parse("2026-10-14T12:00:00Z"); // the pump starts here

interface Replay {
  /** Minutes from T0 → { asked SPOILS, or null when no intent could be made }. */
  minutes: Map<number, number | null>;
  paused: number;
  made: number;
}

/**
 * The cron's history: one sample a minute of `spotAt(minute)` for 6 h before T0 and every minute after it; at each
 * replayed minute the intent converts with the samples taken so far (this minute's sample included: the cron ran).
 */
function replay(spotAt: (min: number) => number, fromMin: number, toMin: number): Replay {
  const samples: PriceSample[] = [];
  for (let m = -PRICE_GUARD.TWAP_LONG_MS / MIN; m < fromMin; m++) samples.push({ at: T0 + m * MIN, usd: spotAt(m) });
  const out: Replay = { minutes: new Map(), paused: 0, made: 0 };
  for (let m = fromMin; m <= toMin; m++) {
    const now = T0 + m * MIN;
    samples.push({ at: now, usd: spotAt(m) });
    const g = guardedPrice(samples, spotAt(m), now);
    if (!g.ok) {
      out.paused++;
      out.minutes.set(m, null);
      continue;
    }
    out.made++;
    out.minutes.set(m, usdCentsToSpoils(CENTS, g.usd));
  }
  return out;
}

const BASE = usdCentsToSpoils(CENTS, P0)!;

test("price guard replay: a ×2 or ×4 spot for 10 minutes never lowers the SPOILS any intent asks, during or after it", () => {
  for (const k of [2, 4]) {
    const spot = (m: number) => (m >= 0 && m < 10 ? P0 * k : P0);
    const r = replay(spot, -5, 7 * 60);
    for (const [m, spoils] of r.minutes) {
      if (spoils === null) continue;
      assert.ok(spoils >= BASE, `×${k} at minute ${m}: asked ${spoils} < ${BASE} before the pump`);
    }
    // The pump itself and the minutes its samples weigh on the 30-minute TWAP pause new intents …
    for (let m = 0; m < 10; m++) assert.equal(r.minutes.get(m), null, `×${k}: paused at pump minute ${m}`);
    assert.equal(r.minutes.get(10), null, `×${k}: still paused right after it (the short TWAP holds the pump)`);
    // … and once the pumped samples leave the short window, intents are made again at the pre-pump price.
    const back = 10 + PRICE_GUARD.TWAP_SHORT_MS / MIN;
    assert.equal(r.minutes.get(back), BASE, `×${k}: back to the old price at minute ${back}`);
    assert.equal(r.minutes.get(-1), BASE, "before the pump: the old price");
    assert.ok(r.made > 0 && r.paused > 0);
  }
});

test("price guard replay: a pump that also leaves the price higher converts at the old price until the TWAPs catch up", () => {
  // ×2 for 10 minutes, then the spot settles 10 % above the old price for good.
  const spot = (m: number) => (m < 0 ? P0 : m < 10 ? P0 * 2 : P0 * 1.1);
  const r = replay(spot, 0, 6 * 60);
  for (const [m, spoils] of r.minutes) if (spoils !== null) assert.ok(spoils >= usdCentsToSpoils(CENTS, P0 * 1.1)!, `minute ${m}: never below the new price's amount`);
  // While the 6-hour TWAP still remembers the old price, min(…) converts below the new price: the intent asks at
  // least the SPOILS the settled new price would, never fewer (the guard only ever errs toward more SPOILS).
  const made = [...r.minutes.entries()].filter(([, s]) => s !== null);
  assert.ok(made.length > 0, "intents resume");
  assert.ok(made.every(([, s]) => s! <= BASE), "and never more than the old price's amount either (the spot only rose)");
});

test("price guard replay: a slow ramp under the jump limit is held to the 6-hour TWAP", () => {
  // +1 % a minute for 10 minutes (each step inside JUMP_MAX of the 30-minute TWAP), then back to P0.
  const spot = (m: number) => (m >= 0 && m < 10 ? P0 * (1 + 0.01 * (m + 1)) : P0);
  const samples: PriceSample[] = [];
  for (let m = -360; m <= 60; m++) {
    const now = T0 + m * MIN;
    samples.push({ at: now, usd: spot(m) });
    const g = guardedPrice(samples, spot(m), now);
    if (!g.ok) continue;
    assert.ok(g.usd <= g.twap6h + 1e-18 && g.usd <= spot(m) + 1e-18, `minute ${m}: min(spot, TWAPs)`);
    // The ramp's samples move the 6-hour mean by at most their excess over 360 samples.
    const excess = Array.from({ length: 10 }, (_, i) => 0.01 * (i + 1)).reduce((a, b) => a + b, 0);
    assert.ok(g.usd <= P0 * (1 + excess / 360) + 1e-18, `minute ${m}: ${g.usd} above the 6-hour bound`);
  }
});
