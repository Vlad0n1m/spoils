import { test } from "node:test";
import assert from "node:assert/strict";
import { curveMultiple, lamportsToDex } from "./curve-estimate";

// Live state read 14.10 (sqrtPrice of the SPOILS pool, 1.93 SOL in the curve).
const SQRT = 107048517260631812n;
const SOL = 107;
const lamports = (passes: number) => ((passes * 5) / SOL) * 1e9;

test("100 passes on the curve ≈ +28% (Jupiter quoted +27.5% the same day)", () => {
  const m = curveMultiple(SQRT, lamports(100));
  assert.ok(m > 1.25 && m < 1.31, String(m));
});

test("the curve fills after ~84 SOL of reserve, i.e. ~1,880 passes at $107/SOL", () => {
  const passes = lamportsToDex(SQRT) / 1e9 / (5 / SOL);
  assert.ok(passes > 1800 && passes < 1950, String(passes));
});

test("past the curve the DEX pool continues from ~12× the start price", () => {
  const atDex = curveMultiple(SQRT, lamportsToDex(SQRT));
  assert.ok(atDex > 11 && atDex < 13, String(atDex));
  assert.ok(curveMultiple(SQRT, lamports(10_000)) > atDex);
});
