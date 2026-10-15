import { Keypair, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";

/**
 * Season prize NFTs (GUILD_SEASON_RULES §7.5; WP-16 builds the payout batches on it): Metaplex Core
 * CreateV1 / CreateCollectionV1, hand-built (the mpl-core JS SDK does not load with this web3.js /
 * @noble/hashes set). Moved here from lib/onchain/core.ts by loot v2 (WP-3), which removed the SOL
 * escrow and the devnet item export around it. Layout from mpl-core 1.10's generated serializers: u8
 * discriminator, Borsh strings (u32 length + UTF-8), plugins as Option<Vec<…>> = Some([]). Absent
 * optional accounts are passed as the Core program id. nft.test.ts pins the bytes.
 */

/** Metaplex Core (the same id on devnet and mainnet). */
export const CORE_PROGRAM_ID = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");

function borshString(s: string): Buffer {
  const b = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(b.length);
  return Buffer.concat([len, b]);
}

/** Option<Vec<PluginAuthorityPair>> = Some(empty). */
const NO_PLUGINS = Buffer.from([1, 0, 0, 0, 0]);
const ro = (pubkey: PublicKey) => ({ pubkey, isSigner: false, isWritable: false });

export function createV1Data(name: string, uri: string): Buffer {
  // discriminator 0, dataState 0 = AccountState
  return Buffer.concat([Buffer.from([0, 0]), borshString(name), borshString(uri), NO_PLUGINS]);
}

export function createCollectionV1Data(name: string, uri: string): Buffer {
  return Buffer.concat([Buffer.from([1]), borshString(name), borshString(uri), NO_PLUGINS]);
}

/**
 * CreateV1 of one asset into the collection, owned by `owner`, from public keys only: the asset's key signs (it is a
 * new account), the collection's update authority signs as `authority`, `payer` pays the rent and the fee. The season
 * payout batches (lib/season/payout.ts) build these for Vlad's wallet — no key of his on the server.
 */
export function createV1Ix(a: {
  asset: PublicKey;
  collection: PublicKey;
  authority: PublicKey;
  payer: PublicKey;
  owner: PublicKey;
  name: string;
  uri: string;
}): TransactionInstruction {
  return new TransactionInstruction({
    programId: CORE_PROGRAM_ID,
    keys: [
      { pubkey: a.asset, isSigner: true, isWritable: true },
      { pubkey: a.collection, isSigner: false, isWritable: true },
      { pubkey: a.authority, isSigner: true, isWritable: false },
      { pubkey: a.payer, isSigner: true, isWritable: true },
      ro(a.owner),
      ro(CORE_PROGRAM_ID), // update authority: None (the collection is the authority)
      ro(SystemProgram.programId),
      ro(CORE_PROGRAM_ID), // log wrapper: None
    ],
    data: createV1Data(a.name.slice(0, 32), a.uri),
  });
}

/** CreateV1 of one asset (a prize NFT) into the collection, owned by `owner`; the authority signs and pays. */
export function mintItemIxs(a: {
  authority: Keypair;
  collection: PublicKey;
  owner: PublicKey;
  name: string;
  uri: string;
}): { asset: Keypair; ixs: TransactionInstruction[] } {
  const asset = Keypair.generate();
  const pk = a.authority.publicKey;
  return { asset, ixs: [createV1Ix({ asset: asset.publicKey, collection: a.collection, authority: pk, payer: pk, owner: a.owner, name: a.name, uri: a.uri })] };
}

/** CreateCollectionV1 (one-time setup, programs/scripts/onchain-admin.ts create-collection). */
export function createCollectionIxs(a: { authority: Keypair; name: string; uri: string }): {
  collection: Keypair;
  ixs: TransactionInstruction[];
} {
  const collection = Keypair.generate();
  const ix = new TransactionInstruction({
    programId: CORE_PROGRAM_ID,
    keys: [
      { pubkey: collection.publicKey, isSigner: true, isWritable: true },
      ro(a.authority.publicKey),
      { pubkey: a.authority.publicKey, isSigner: true, isWritable: true },
      ro(SystemProgram.programId),
    ],
    data: createCollectionV1Data(a.name, a.uri),
  });
  return { collection, ixs: [ix] };
}
