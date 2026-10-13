"use client";

import { useEffect } from "react";
import { useLobby } from "@/lib/lobby/lobby-context";
import { panelHref } from "@/lib/lobby/panels";
import { LEGACY_ECONOMY_UI } from "@/lib/lobby/economy-ui";
import { MarketTab } from "@/components/lobby/market-tab";
import { P2pMarketTab } from "@/components/lobby/p2p-market";
import { StoreTab } from "@/components/lobby/store-tab";
import { TraderJunker } from "@/components/lobby/trader-junker";
import { SpoilsShop } from "@/components/lobby/spoils-shop";
import { BuySpoils } from "@/components/lobby/buy-spoils";
import { Gate, StashWait } from "./gate";
import { idosClientSession } from "@/lib/idos/client-session";

/**
 * Shop (WORLD v6 spec §6.3; economy v2, docs/SPOILS_ECONOMY_V2.md):
 * - Store: the SPOILS store (gear up to T3, kits, cosmetics; lib/store), paid from the linked wallet or,
 *   inside the iDos client, from the iDos balance. Anyone may browse.
 * - Market: the player market in SPOILS (lib/p2p): wallet to wallet, 5 % fee. Anyone may browse.
 * - Traders: consumables and bound gear for CR (registered only). CR never converts to money.
 * - SPOILS: Buy SPOILS (linked wallet, SOL → SPOILS via Jupiter) outside iDos; the iDos wallet link inside.
 * LEGACY_ECONOMY_UI (lib/lobby/economy-ui.ts) brings back the CR market and the old iDos SPOILS shop.
 */
export function ShopPanel({ tab }: { tab: string }) {
  const { registered, sessionLoading, sessionKind, stash } = useLobby();
  const { reload, mutate } = stash;
  useEffect(() => {
    if (registered) void reload();
  }, [registered, reload]);

  if (tab === "spoils") {
    if (!registered) return <Gate loading={sessionLoading} guest={sessionKind === "guest"} next={panelHref({ panel: "shop", tab: "spoils" })} />;
    // Legacy: inside the iDos client the old SPOILS shop (crates, kit, CR pack, donations).
    const idos = LEGACY_ECONOMY_UI ? idosClientSession() : null;
    if (idos) return <SpoilsShop session={idos} onDelivered={() => void reload()} />;
    return <BuySpoils />;
  }
  if (tab === "store" && !LEGACY_ECONOMY_UI) return <StoreTab registered={registered} onDelivered={() => void reload()} />;
  if (tab !== "traders") {
    if (LEGACY_ECONOMY_UI) return <MarketTab stash={registered ? stash : null} sessionLoading={sessionLoading} />;
    return <P2pMarketTab stash={registered ? stash : null} registered={registered} />;
  }
  if (!registered) return <Gate loading={sessionLoading} guest={sessionKind === "guest"} next={panelHref({ panel: "shop", tab: "traders" })} />;
  const s = stash.data;
  if (!s) return <StashWait error={stash.error} onRetry={() => void reload()} />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
        <TraderJunker
          credits={s.credits}
          stacks={s.stacks}
          autosellMult={s.autosellMult}
          level={s.level}
          onBought={(r) => mutate((d) => ({ ...d, credits: r.credits, stacks: { ...d.stacks, [r.def]: r.qty } }))}
          onBoundBought={() => void reload()}
        />
    </div>
  );
}
