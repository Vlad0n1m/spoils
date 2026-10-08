/**
 * SKR holding check on a recorded mainnet JSON-RPC answer (fixtures/skr-accounts-holder.json, recorded
 * 2026-10-08 from api.mainnet-beta.solana.com; the owner wallet and token account are replaced with
 * random addresses, the amount and the mint are real).
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/seeker/skr.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { SgtRpcError, type FetchLike } from "./sgt";
import { SKR, findSkrBalance, skrBalanceIn } from "./skr";

const fixture = (name: string): Record<string, any> => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
const HOLDER = "57AoY689EJ8rhaHWG8Rpfn6UmGrRRrBnbzHeVJAgDVLL";
const OTHER = "GkTtEynos5M6f3kPExgq5UBDSvbGkXgYL9mFRwgSoffn";
const EMPTY = { jsonrpc: "2.0", result: { context: { slot: 1 }, value: [] }, id: 1 };

describe("skrBalanceIn (getTokenAccountsByOwner, mint filter, jsonParsed)", () => {
  it("reads the balance in base units (decimals 6)", () => {
    assert.equal(skrBalanceIn(fixture("skr-accounts-holder.json"), HOLDER), 9_737_558_613n);
    assert.equal(SKR.DECIMALS, 6);
  });

  it("no account / an empty account = 0", () => {
    assert.equal(skrBalanceIn(EMPTY, HOLDER), 0n);
    const zero = fixture("skr-accounts-holder.json");
    zero.result.value[0].account.data.parsed.info.tokenAmount.amount = "0";
    assert.equal(skrBalanceIn(zero, HOLDER), 0n);
  });

  it("skips accounts of another owner, another mint or another program", () => {
    assert.equal(skrBalanceIn(fixture("skr-accounts-holder.json"), OTHER), 0n);
    const mint = fixture("skr-accounts-holder.json");
    mint.result.value[0].account.data.parsed.info.mint = "So11111111111111111111111111111111111111112";
    assert.equal(skrBalanceIn(mint, HOLDER), 0n);
    const prog = fixture("skr-accounts-holder.json");
    prog.result.value[0].account.owner = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
    assert.equal(skrBalanceIn(prog, HOLDER), 0n);
  });

  it("throws on an RPC error or a malformed body", () => {
    assert.throws(() => skrBalanceIn({ jsonrpc: "2.0", error: { code: 429, message: "Too many requests" }, id: 1 }), SgtRpcError);
    assert.throws(() => skrBalanceIn({ result: {} }), SgtRpcError);
    assert.throws(() => skrBalanceIn(null), SgtRpcError);
  });
});

describe("findSkrBalance", () => {
  it("asks for the SKR accounts of the wallet (mint filter) and sums them", async () => {
    let sent: { method: string; params: unknown[] } | null = null;
    const f: FetchLike = async (_url, init) => {
      sent = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => fixture("skr-accounts-holder.json") };
    };
    assert.equal(await findSkrBalance(HOLDER, { fetch: f, rpcUrl: "http://rpc.test" }), 9_737_558_613n);
    assert.equal(sent!.method, "getTokenAccountsByOwner");
    assert.deepEqual(sent!.params[1], { mint: SKR.MINT });
  });

  it("HTTP errors and network failures throw SgtRpcError (never read as 'no SKR')", async () => {
    await assert.rejects(findSkrBalance(HOLDER, { fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }) }), SgtRpcError);
    await assert.rejects(
      findSkrBalance(HOLDER, {
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      }),
      SgtRpcError,
    );
  });
});
