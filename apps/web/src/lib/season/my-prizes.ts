/**
 * A player's own season prizes (GS §7.5, WP-16): what the account won in every ended season and what each prize waits
 * for — the account dialog (Account & payouts → Season prizes, components/season/my-prizes.tsx) and a lobby notice
 * while a prize waits for the player. The public /season/results lists names and amounts only; this is the one place
 * a recipient learns that the NFT waits for a wallet (NFT_WALLET_WAIT_DAYS after the Final, then returned) or that the
 * share waits for a payout address (UNCLAIMED_DAYS) — with the date it goes back to the prize pool.
 *
 *   provisional  the Provisional's manifest names the account (appeals open); `action` — what it would wait for now;
 *   preparing    after the Final, a draft row (Vlad's approval and the sanctions screening are ahead);
 *   approved     approved, in a batch for Vlad's wallet;
 *   paid         sent (`txUrl` — the transaction on the payout cluster; an iDos transfer has none);
 *   waiting_you  held for the player (final.ts PLAYER_HOLDS): link a wallet, choose or re-choose the payout address
 *                before `deadline`, or it is returned;
 *   checking     held for Vlad's manual check (a wallet or an address changed after T−14, an open Z-6 flag, his hold):
 *                nothing for the player to do, and it never expires (§5 п. 526);
 *   returned     back in the prize pool (unclaimed, or refused at the screening).
 * Never the destination or the wallet itself (the account dialog shows the payout address on its own).
 */
import { sql } from "drizzle-orm";
import { COSMETICS, SEASON_RULES, type PayoutKind, type PayoutStatus } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { formatBase } from "../spoils-pay/rules";
import { PLAYER_HOLDS, endedSeasons, storedManifest } from "./final";
import { destFacts, holdReason, nftWalletsByLock, seasonCosmeticId, type HoldReason, type ManifestLine, type NftTier } from "./payout";
import { explorerCluster, txExplorerUrl, type ExplorerCluster } from "./payout-route";
import type { SeasonInfo } from "./config";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const DAY = 86_400_000;

export type MyPrizeState = "provisional" | "preparing" | "approved" | "paid" | "waiting_you" | "checking" | "returned";
/** What the player can do: link a Solana wallet (the NFT), choose a payout address, choose it again (it lost its link). */
export type MyPrizeAction = "link_wallet" | "set_dest" | "relink_dest";

export interface MyPrizeDto {
  seasonId: string;
  seasonName: string;
  place: number;
  /** The guild's tag as it is now (null — the guild is gone). */
  tag: string | null;
  kind: PayoutKind;
  tier: NftTier | null;
  /** SPOILS: whole SPOILS grouped by thousands ("1,234.5"). */
  amount: string | null;
  /** A cosmetic's name (places 4–10: the season title). */
  title: string | null;
  state: MyPrizeState;
  action: MyPrizeAction | null;
  /** waiting_you: when it goes back to the prize pool (ISO). */
  deadline: string | null;
  txUrl: string | null;
}

/** What the player can do about a hold (null — the hold waits for Vlad, or there is none). */
export function playerAction(reason: HoldReason | null): MyPrizeAction | null {
  return reason === "no_wallet" ? "link_wallet" : reason === "no_dest" ? "set_dest" : reason === "dest_not_current" ? "relink_dest" : null;
}

/** "1234567.5" → "1,234,567.5" (the fraction as is). */
function grouped(base: bigint | string): string {
  const [whole, frac] = formatBase(base).split(".");
  const g = whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return frac ? `${g}.${frac}` : g;
}

const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;

/** The state of a payout row for its player. */
export function prizeState(status: PayoutStatus, reason: HoldReason | null): MyPrizeState {
  if (status === "sent") return "paid";
  if (status === "approved") return "approved";
  if (status === "returned") return "returned";
  if (status === "held") return (PLAYER_HOLDS as readonly string[]).includes(reason ?? "") ? "waiting_you" : "checking";
  return "preparing";
}

/** The account's prizes in every ended season with a Provisional or a Final, newest season first. */
export async function myPrizes(q: Q, userId: string, now: number = Date.now(), cluster: ExplorerCluster = explorerCluster()): Promise<MyPrizeDto[]> {
  const me = userId.toLowerCase();
  const ended = (await endedSeasons(q, now)).filter((x) => x.state !== "none").reverse();
  if (ended.length === 0) return [];
  const out: MyPrizeDto[] = [];
  const tagOf = async (ids: readonly string[]) => {
    if (ids.length === 0) return new Map<string, string>();
    const r = await q.execute<{ id: string; tag: string }>(sql`select id::text as id, tag from guilds where id = any(${`{${[...new Set(ids)].join(",")}}`}::uuid[])`);
    return new Map(r.rows.map((x) => [x.id.toLowerCase(), x.tag] as const));
  };
  const titleOf = (season: SeasonInfo) => {
    const id = seasonCosmeticId(season);
    return id ? (Object.values(COSMETICS).find((c) => c.id === id)?.name ?? null) : null;
  };
  for (const { season, state } of ended) {
    if (state === "final") {
      const fin = await storedManifest(q, season, "final");
      const r = await q.execute<{ id: string; kind: PayoutKind; guild_id: string; place: number; amount_base: string; status: PayoutStatus; hold_reason: HoldReason | null; tx_sig: string | null; tier: NftTier | null }>(sql`
        select p.id::text as id, p.kind, p.guild_id::text as guild_id, p.place, p.amount_base::text as amount_base, p.status, p.hold_reason, p.tx_sig, m.tier
        from season_payouts p left join season_nft_mints m on m.payout_id = p.id
        where p.season_id = ${season.pointsId} and p.user_id = ${me}::uuid order by p.place, p.kind`);
      const tags = await tagOf(r.rows.map((x) => x.guild_id.toLowerCase()));
      for (const x of r.rows) {
        const st = prizeState(x.status, x.hold_reason);
        const waitDays = x.kind === "nft" ? SEASON_RULES.PRIZE.NFT_WALLET_WAIT_DAYS : SEASON_RULES.PRIZE.UNCLAIMED_DAYS;
        out.push({
          seasonId: season.pointsId,
          seasonName: season.name,
          place: Number(x.place),
          tag: tags.get(x.guild_id.toLowerCase()) ?? null,
          kind: x.kind,
          tier: x.kind === "nft" ? x.tier : null,
          amount: x.kind === "spoils" ? grouped(x.amount_base) : null,
          title: x.kind === "cosmetic" ? titleOf(season) : null,
          state: st,
          action: st === "waiting_you" ? playerAction(x.hold_reason) : null,
          deadline: st === "waiting_you" && fin ? new Date(fin.createdAt + waitDays * DAY).toISOString() : null,
          txUrl: st === "paid" && x.tx_sig && SIG_RE.test(x.tx_sig) ? txExplorerUrl(x.tx_sig, cluster) : null,
        });
      }
      continue;
    }
    // The Provisional: the manifest's lines of this account; what each would wait for if the Final were now.
    const prov = await storedManifest(q, season, "provisional");
    const lines = (prov?.body.lines ?? []).filter((l: ManifestLine) => l.userId === me && !(l.kind === "spoils" && BigInt(l.amount ?? "0") <= 0n));
    if (lines.length === 0) continue;
    const facts = (await destFacts(q, season, [me])).get(me);
    const byLock = (await nftWalletsByLock(q, season, [me])).get(me) ?? false;
    const tags = await tagOf(lines.map((l) => l.guildId));
    for (const l of lines) {
      out.push({
        seasonId: season.pointsId,
        seasonName: season.name,
        place: l.place,
        tag: tags.get(l.guildId) ?? null,
        kind: l.kind,
        tier: l.kind === "nft" ? (l.tier ?? null) : null,
        amount: l.kind === "spoils" ? grouped(l.amount ?? "0") : null,
        title: l.kind === "cosmetic" ? titleOf(season) : null,
        state: "provisional",
        action: playerAction(holdReason(l.kind, facts, byLock)),
        deadline: null,
        txUrl: null,
      });
    }
  }
  return out;
}
