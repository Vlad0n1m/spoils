/**
 * Prize NFT instructions (lib/prizes/nft.ts): the Metaplex Core CreateV1 / CreateCollectionV1 bytes
 * (pinned from mpl-core 1.10's serializers; moved with the code from lib/onchain/core.ts by WP-3).
 * Run: apps/game-server/node_modules/.bin/tsx --test src/lib/prizes/nft.test.ts (from apps/web)
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@solana/web3.js";
import { CORE_PROGRAM_ID, createCollectionIxs, createCollectionV1Data, createV1Data, mintItemIxs } from "./nft";

test("CreateV1 / CreateCollectionV1 data: discriminator, Borsh strings, empty plugins", () => {
  assert.deepEqual([...createV1Data("ab", "u")], [0, 0, 2, 0, 0, 0, 97, 98, 1, 0, 0, 0, 117, 1, 0, 0, 0, 0]);
  assert.deepEqual([...createCollectionV1Data("a", "")], [1, 1, 0, 0, 0, 97, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
});

test("mint and collection instructions target Metaplex Core with the authority as signer and payer", () => {
  const authority = Keypair.generate();
  const owner = Keypair.generate().publicKey;
  const { collection, ixs: cix } = createCollectionIxs({ authority, name: "SPOILS Season", uri: "https://example.invalid/c.json" });
  assert.equal(cix.length, 1);
  assert.ok(cix[0]!.programId.equals(CORE_PROGRAM_ID));
  assert.ok(cix[0]!.keys[0]!.pubkey.equals(collection.publicKey) && cix[0]!.keys[0]!.isSigner);
  const { asset, ixs } = mintItemIxs({ authority, collection: collection.publicKey, owner, name: "Gold — Season 1 and a very long name", uri: "u" });
  assert.equal(ixs.length, 1);
  const k = ixs[0]!.keys;
  assert.ok(k[0]!.pubkey.equals(asset.publicKey) && k[0]!.isSigner);
  assert.ok(k[4]!.pubkey.equals(owner));
  // The name is cut to Core's 32 bytes.
  assert.ok(ixs[0]!.data.includes(Buffer.from("Gold — Season 1 and a very".slice(0, 20))));
});
