/**
 * The session's time on the map from its legs (lib/inventory/legs.ts sessionOnMapMs, HW §7.5): pure, no database.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionOnMapMs, type LegRow } from "./legs";

const MIN = 60_000;
const leg = (legNo: number, enteredAt: number, leftAt: number | null): LegRow => ({ legNo, matchId: `m${legNo}`, tileKey: null, tier: 1, enteredAt, leftAt, leg: null });

test("Σ of touching legs = the lobby entry to the final exit", () => {
  const t0 = 1_900_000_000_000;
  assert.equal(sessionOnMapMs([leg(0, t0, t0 + 2 * MIN), leg(1, t0 + 2 * MIN, t0 + 5 * MIN), leg(2, t0 + 5 * MIN, t0 + 9 * MIN)], 0), 9 * MIN);
  assert.equal(sessionOnMapMs([leg(0, t0, t0 + 2 * MIN), leg(1, t0 + 2 * MIN, null)], t0 + 3 * MIN), 3 * MIN, "an open leg runs to now");
});

test("the hop boundaries on another clock than the entry and the exit (a dev clock offset) leave the sum right", () => {
  const real = 1_900_000_000_000;
  const offset = 30 * MIN;
  // Entry and exit by the web's own clock; the hops' commits by the world clock (real + offset).
  const legs = [leg(0, real, real + MIN + offset), leg(1, real + MIN + offset, real + 2 * MIN + offset), leg(2, real + 2 * MIN + offset, real + 3 * MIN)];
  assert.equal(sessionOnMapMs(legs, 0), 3 * MIN, "3 minutes on the map, not 3 + the offset");
  assert.equal(sessionOnMapMs([leg(0, real, real - MIN)], 0), 0, "never negative");
});
