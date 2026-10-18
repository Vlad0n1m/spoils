import { sql } from "drizzle-orm";
import { countAndSample, type CheckDef } from "./check";

/**
 * WP-16 (GS §7.5): the season's payouts against its Final.
 * - season_payouts_manifest: every payout row is a line of its season's final manifest (season_manifests `final`,
 *   the hash the row names) — the same account, kind, place and, for `spoils`, amount — and no season pays more SPOILS
 *   than the fund its manifest split. Sample `id` (a row) or `season:<id>` (over the fund).
 * - season_nft_mints_payouts: an `nft` payout and its season_nft_mints row go one to one (a mint without its payout,
 *   a payout without its mint, another account), and a minted NFT is a sent payout with the same signature. Sample
 *   `payout:<id>` / `mint:<id>`.
 */
export const payoutsManifestCheck: CheckDef = {
  key: "season_payouts_manifest",
  title: "Выплаты сезона: каждая строка — строка финального манифеста, сумма SPOILS ≤ фонда (GS §7.5)",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      with m as (select season_id, sha256, fund_base, body from season_manifests where kind = 'final'),
      l as (
        select m.season_id, m.sha256, x->>'kind' as kind, (x->>'userId')::uuid as user_id, (x->>'place')::int as place,
          coalesce((x->>'amount')::bigint, 0) as amount
        from m cross join lateral jsonb_array_elements(m.body->'lines') x
      )
      select p.id::text as id from season_payouts p
      left join l on l.season_id = p.season_id and l.sha256 = p.manifest_sha256 and l.kind = p.kind and l.user_id = p.user_id and l.place = p.place
        and (p.kind <> 'spoils' or l.amount = p.amount_base)
      where l.user_id is null
      union all
      select 'season:' || m.season_id as id from m
      where (select coalesce(sum(amount_base), 0) from season_payouts p where p.season_id = m.season_id and p.kind = 'spoils') > m.fund_base`,
    ),
};

export const nftMintsCheck: CheckDef = {
  key: "season_nft_mints_payouts",
  title: "NFT сезона: выплата nft и строка season_nft_mints — один к одному, minted = sent с той же подписью",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      select 'payout:' || p.id::text as id from season_payouts p left join season_nft_mints n on n.payout_id = p.id
      where p.kind = 'nft' and (n.id is null or n.user_id <> p.user_id or n.season_id <> p.season_id
        or (n.status = 'minted') <> (p.status = 'sent') or (n.status = 'minted' and n.tx_sig is distinct from p.tx_sig))
      union all
      select 'mint:' || n.id::text as id from season_nft_mints n left join season_payouts p on p.id = n.payout_id
      where p.id is null or p.kind <> 'nft'`,
    ),
};

export const PAYOUT_CHECKS: readonly CheckDef[] = [payoutsManifestCheck, nftMintsCheck];
