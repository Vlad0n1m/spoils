"use client";

import { useEffect } from "react";
import { useLobby } from "@/lib/lobby/lobby-context";
import { panelHref } from "@/lib/lobby/panels";
import { P2pMarketTab } from "@/components/lobby/p2p-market";
import { StoreTab } from "@/components/lobby/store-tab";
import { TraderJunker } from "@/components/lobby/trader-junker";
import { Gate, StashWait } from "./gate";

/**
 * Shop (WORLD v6 spec §6.3; economy v2, docs/SPOILS_ECONOMY_V2.md):
 * - Store: the SPOILS store (gear up to T3, starter packs, cosmetics; lib/store), priced in USD, paid in SPOILS
 *   from the linked wallet or, inside the iDos client, from the iDos balance. Anyone may browse.
 * - Market: the player market (lib/p2p): a lot is priced in CR (settled on the CR ledger) or in SPOILS
 *   (wallet to wallet, shown in USD at the live rate); 5 % fee. Anyone may browse.
 * - Traders: consumables, repairs and CR cosmetics for CR (registered only). CR never converts to money. Loot v2
 *   (WP-3): the bound gear for CR, the CR market, the SOL kit, the SOL escrow and the iDos crate shop are gone.
 * The Buy SPOILS tab (SOL → SPOILS swap) went with the 21.10 pivot.
 */
export function ShopPanel({ tab }: { tab: string }) {
  const { registered, sessionLoading, sessionKind, stash, user } = useLobby();
  const { reload, mutate } = stash;
  useEffect(() => {
    if (registered) void reload();
  }, [registered, reload]);

  if (tab === "store") return <StoreTab registered={registered} onDelivered={() => void reload()} />;
  if (tab !== "traders") return <P2pMarketTab stash={registered ? stash : null} registered={registered} />;
  if (!registered) return <Gate loading={sessionLoading} guest={sessionKind === "guest"} next={panelHref({ panel: "shop", tab: "traders" })} />;
  const s = stash.data;
  if (!s) return <StashWait error={stash.error} onRetry={() => void reload()} />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
        <TraderJunker
          credits={s.credits}
          stacks={s.stacks}
          uniques={s.uniques}
          autosellMult={s.autosellMult}
          nickname={user?.nickname ?? ""}
          onBought={(r) => mutate((d) => ({ ...d, credits: r.credits, stacks: { ...d.stacks, [r.def]: r.qty } }))}
          onRepaired={(r) =>
            mutate((d) => ({
              ...d,
              credits: r.credits,
              uniques: d.uniques.map((u) => (u.id === r.itemId ? { ...u, dur: r.dur, maxDur: r.maxDur, bound: r.bound, repair: null } : u)),
            }))
          }
          onCredits={(credits) => mutate((d) => ({ ...d, credits }))}
        />
    </div>
  );
}
