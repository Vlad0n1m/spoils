import { db } from "@/db/client";
import { adminJson } from "@/lib/admin/guard";
import { adminRoute } from "@/lib/admin/server";
import { readBody, writerOnly } from "@/lib/integrity/admin-route";
import { MAIN_SITE_URL } from "@/lib/edition";
import { SITE_URL } from "@/lib/site-url";
import { spoilsPayConfig } from "@/lib/spoils-pay/config";
import { storedManifest } from "@/lib/season/final";
import { buildNftBatch, buildSpoilsBatch, idosPayoutList, payoutsAdminView, reconcileBatches } from "@/lib/season/payout";
import { PAYOUT_MESSAGE, batchChain, batchLookup, endSeason, explorerCluster, payoutChain, payoutChainConfig, payoutRpc } from "@/lib/season/payout-route";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const ids = (v: unknown): number[] | undefined =>
  Array.isArray(v) ? v.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 1000) : undefined;

/**
 * GET /api/admin/season/payout-manifest[?season=] — the Provisional and Final manifests (hash, fund, body) and every
 * payout row with its status (WP-16, GS §7.5). Admins read.
 * POST — INTEGRITY_WRITERS only: an unsigned batch for Vlad to sign (nothing is signed with his key or sent here):
 *   { kind: "spoils", ids? }  TransferChecked from the pool wallet (SPOILS_SEASON_POOL_WALLET) to every approved `sol:`
 *                             share, packed ≤ 1232 bytes, a memo each; refused when the pool holds less;
 *   { kind: "nft", ids? }     Metaplex Core CreateV1 into SEASON_NFT_COLLECTION (authority SEASON_NFT_AUTHORITY),
 *                             partially signed by the new assets' own keys;
 *   { kind: "idos" }          the list of approved shares paid to iDos accounts (a transfer Vlad makes in iDos).
 * Before a SPOILS or NFT batch, the earlier batches of that kind whose blockhash expired are checked on chain
 * (reconcileBatches: a transaction that landed — read back and checked to be that batch's — marks its rows sent, the
 * rest may be batched again); a chain that cannot be read builds nothing (502 chain_unavailable). The blockhash, the height, the balance and the history are read
 * from SEASON_PAYOUT_RPC_URL (default the payment rails' RPC). The answer names the cluster (the wallet's chain), never the
 * RPC URL: a keyed endpoint's key is a secret.
 */
export async function GET(req: Request) {
  return adminRoute(async () => {
    const now = Date.now();
    const season = await endSeason(db, now, new URL(req.url).searchParams.get("season"));
    if (!season) return adminJson({ error: "no_season" }, 404);
    const [fin, prov] = await Promise.all([storedManifest(db, season, "final"), storedManifest(db, season, "provisional")]);
    const show = (m: Awaited<ReturnType<typeof storedManifest>>) => (m ? { sha256: m.sha256, fund: m.fundBase.toString(), createdAt: new Date(m.createdAt).toISOString(), body: m.body } : null);
    return adminJson({ seasonId: season.pointsId, final: show(fin), provisional: show(prov), payouts: await payoutsAdminView(db, season) });
  });
}

export async function POST(req: Request) {
  return adminRoute(async (admin) => {
    const deny = writerOnly(admin);
    if (deny) return deny;
    const b = await readBody(req);
    const now = new Date();
    const season = await endSeason(db, now.getTime(), typeof b?.seasonId === "string" ? b.seasonId : null);
    if (!season) return adminJson({ error: "no_season" }, 404);
    if (b?.kind === "idos") return adminJson({ ok: true, list: await idosPayoutList(db, season) });
    if (b?.kind !== "spoils" && b?.kind !== "nft") return adminJson({ error: "bad_body", message: "kind: spoils | nft | idos" }, 400);
    const cfg = payoutChainConfig();
    const pay = spoilsPayConfig();
    const rpc = payoutRpc(cfg);
    const pool = pay.wallets?.pool ?? null;
    if (b.kind === "spoils" ? !pool : !cfg.collection || !cfg.authority) return adminJson({ error: "no_config", message: PAYOUT_MESSAGE.no_config }, 503);
    const chain = await batchChain(rpc);
    let reconciled: Awaited<ReturnType<typeof reconcileBatches>>;
    try {
      reconciled = await reconcileBatches(
        db,
        admin,
        season,
        { kind: b.kind, currentHeight: chain.currentHeight, lookup: batchLookup(cfg.rpcUrl, pool), chain: payoutChain(cfg, rpc, pay) },
        now,
      );
    } catch (e) {
      console.error("[season/payout-manifest] reconcile failed", e);
      return adminJson({ error: "chain_unavailable", message: PAYOUT_MESSAGE.chain_unavailable }, 502);
    }
    const { blockhash, lastValidBlockHeight } = chain;
    if (b.kind === "spoils") {
      const poolBalance = await rpc.getTokenBalance(pool!, pay.mint);
      const r = await buildSpoilsBatch(db, season, { pool: pool!, mint: pay.mint, decimals: pay.decimals, blockhash, lastValidBlockHeight, ids: ids(b.ids), poolBalance }, now);
      return r.ok ? adminJson({ ok: true, cluster: explorerCluster(cfg.rpcUrl), batch: r.batch, reconciled }) : adminJson({ ...r, reconciled, message: PAYOUT_MESSAGE[r.error] }, 400);
    }
    const uriBase = (SITE_URL ?? new URL(MAIN_SITE_URL)).origin;
    const r = await buildNftBatch(db, season, { authority: cfg.authority!, collection: cfg.collection!, uriBase, blockhash, lastValidBlockHeight, ids: ids(b.ids) }, now);
    return r.ok ? adminJson({ ok: true, cluster: explorerCluster(cfg.rpcUrl), batch: r.batch, reconciled }) : adminJson({ ...r, reconciled, message: PAYOUT_MESSAGE[r.error] }, 400);
  });
}
