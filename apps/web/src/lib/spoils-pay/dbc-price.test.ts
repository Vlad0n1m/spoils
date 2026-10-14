/**
 * The DBC pool price (HW §10.14: on-chain sqrtPrice first, Jupiter as the fallback). Pure: the pool account is a
 * fixture of the live mainnet account (fixtures/dbc-pool.json, read 14.10), the RPC and Jupiter are stubs.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/spoils-pay/dbc-price.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import {
  DBC_LAYOUT,
  DBC_PROGRAM,
  DEFAULT_SPOILS_DBC_POOL,
  VIRTUAL_POOL_DISCRIMINATOR,
  dbcPoolAddress,
  decodeDbcPool,
  fetchDbcUsd,
  priceFromSqrt,
} from "./dbc-price";
import { readSpoilsUsd } from "./spot-price";
import { DEFAULT_SPOILS_MINT } from "../idos/token-price";
import { SPOILS_DECIMALS } from "./rules";

const fx = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "dbc-pool.json"), "utf8")) as {
  value: { owner: string; data: [string, string] };
};
const DATA = Buffer.from(fx.value.data[0], "base64");
/** Jupiter's prices the minute the fixture was read. */
const JUP_SPOILS = 0.0000037295453979001464;
const JUP_SOL = 107.28635776810741;

/** A JSON-RPC stub answering getAccountInfo with `value` (or an HTTP status). */
function rpc(value: unknown, status = 200): { fetchImpl: typeof fetch; calls: unknown[] } {
  const calls: unknown[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { context: { slot: 1 }, value } }), { status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
const account = (data: Buffer, owner = DBC_PROGRAM) => ({ owner, lamports: 1, executable: false, data: [data.toString("base64"), "base64"] });
const opts = (fetchImpl: typeof fetch, solUsd: number | null = JUP_SOL) => ({
  rpcUrl: "http://rpc.test",
  mint: DEFAULT_SPOILS_MINT,
  decimals: SPOILS_DECIMALS,
  solUsd: async () => solUsd,
  fetchImpl,
});

test("decodeDbcPool reads the live SPOILS pool: discriminator, base mint, sqrt price, not migrated", () => {
  assert.equal(DATA.length, DBC_LAYOUT.SIZE);
  assert.deepEqual([...DATA.subarray(0, 8)], [...VIRTUAL_POOL_DISCRIMINATOR]);
  const p = decodeDbcPool(DATA)!;
  assert.deepEqual(p, { baseMint: DEFAULT_SPOILS_MINT, sqrtPrice: 107048517260631812n, migrated: false });
  // Not a pool: short data or another account type.
  assert.equal(decodeDbcPool(DATA.subarray(0, DBC_LAYOUT.SIZE - 1)), null);
  const other = Buffer.from(DATA);
  other[0] = other[0]! ^ 0xff;
  assert.equal(decodeDbcPool(other), null);
});

test("priceFromSqrt: (sqrt / 2^64)² scaled by the decimals; the pool's price is within a few % of Jupiter's", () => {
  assert.equal(priceFromSqrt(1n << 64n, 9, 9), 1);
  assert.equal(priceFromSqrt(2n << 64n, 6, 9), 4 / 1000);
  assert.equal(priceFromSqrt(0n, 6, 9), 0);
  const sol = priceFromSqrt(107048517260631812n, SPOILS_DECIMALS, 9);
  assert.ok(Math.abs(sol - 3.3676e-8) / 3.3676e-8 < 1e-3, `SOL per SPOILS ${sol}`);
  const usd = sol * JUP_SOL;
  // The curve's own price vs Jupiter's price API the same minute (fees and rounding make the gap): well inside
  // the guard's JUMP_MAX, so switching sources never pauses intents by itself.
  assert.ok(Math.abs(usd / JUP_SPOILS - 1) < 0.05, `DBC ${usd} vs Jupiter ${JUP_SPOILS}`);
});

test("fetchDbcUsd: one getAccountInfo of the pool → USD; any doubt → null", async () => {
  const ok = rpc(account(DATA));
  const usd = await fetchDbcUsd(opts(ok.fetchImpl));
  assert.ok(usd !== null && Math.abs(usd - priceFromSqrt(107048517260631812n, 6, 9) * JUP_SOL) < 1e-15);
  assert.deepEqual((ok.calls[0] as { method: string; params: unknown[] }).method, "getAccountInfo");
  assert.equal((ok.calls[0] as { params: [string] }).params[0], DEFAULT_SPOILS_DBC_POOL);

  // Not owned by the DBC program, another mint, migrated, missing account, HTTP error, no SOL price.
  assert.equal(await fetchDbcUsd(opts(rpc(account(DATA, "11111111111111111111111111111111")).fetchImpl)), null);
  const otherMint = Buffer.from(DATA);
  otherMint.set(bs58.decode("So11111111111111111111111111111111111111112"), DBC_LAYOUT.BASE_MINT);
  assert.equal(await fetchDbcUsd(opts(rpc(account(otherMint)).fetchImpl)), null);
  const migrated = Buffer.from(DATA);
  migrated[DBC_LAYOUT.IS_MIGRATED] = 1;
  assert.equal(await fetchDbcUsd(opts(rpc(account(migrated)).fetchImpl)), null);
  assert.equal(await fetchDbcUsd(opts(rpc(null).fetchImpl)), null);
  assert.equal(await fetchDbcUsd(opts(rpc(account(DATA), 500).fetchImpl)), null);
  assert.equal(await fetchDbcUsd(opts(rpc(account(DATA)).fetchImpl, null)), null);
  const thrower = (async () => {
    throw new Error("network");
  }) as typeof fetch;
  assert.equal(await fetchDbcUsd(opts(thrower)), null);
});

test("dbcPoolAddress: SPOILS_DBC_POOL when it is an address, else the SPOILS pool", () => {
  assert.equal(dbcPoolAddress(undefined), DEFAULT_SPOILS_DBC_POOL);
  assert.equal(dbcPoolAddress(" nope "), DEFAULT_SPOILS_DBC_POOL);
  assert.equal(dbcPoolAddress(DBC_PROGRAM), DBC_PROGRAM);
});

test("readSpoilsUsd: the DBC pool first, Jupiter when the pool gives nothing, null when neither", async () => {
  assert.deepEqual(await readSpoilsUsd({ dbc: async () => 2, jupiter: async () => 3 }), { usd: 2, source: "dbc" });
  assert.deepEqual(await readSpoilsUsd({ dbc: async () => null, jupiter: async () => 3 }), { usd: 3, source: "jupiter" });
  assert.deepEqual(
    await readSpoilsUsd({
      dbc: async () => {
        throw new Error("rpc");
      },
      jupiter: async () => 3,
    }),
    { usd: 3, source: "jupiter" },
  );
  assert.deepEqual(await readSpoilsUsd({ dbc: async () => Number.NaN, jupiter: async () => 0 }), null);
});
