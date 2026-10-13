/**
 * The developer's seed of the Season 1 prize pool (Vlad 14.10): 1,000,000 SPOILS sent straight to the
 * pool wallet. Shown on /season and on the landing teaser with a link to the transaction.
 */
export const SEASON_SEED = {
  spoils: 1_000_000,
  tx: "cuMxjshW5RARNGbGC2uffay3DZSrABttJiwxydsbBPThzDjG86u2a8sBgVe6nvsLKPMdWXrdZnzSyfUx2Ri8msP",
} as const;

export const seedTxUrl = () => `https://solscan.io/tx/${SEASON_SEED.tx}`;
