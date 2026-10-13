"use client";

import { useEffect } from "react";
import { useLobby } from "@/lib/lobby/lobby-context";
import { panelHref } from "@/lib/lobby/panels";
import { MarketTab } from "@/components/lobby/market-tab";
import { TraderJunker } from "@/components/lobby/trader-junker";
import { SpoilsShop } from "@/components/lobby/spoils-shop";
import { BuySpoils } from "@/components/lobby/buy-spoils";
import { Gate, StashWait } from "./gate";
import { idosClientSession } from "@/lib/idos/client-session";

/**
 * Shop (WORLD v6 spec §6.3): Market (player lots for CR, plus treasury lots; anyone
 * can browse), Traders (consumables and bound gear for CR, registered only) and SPOILS: inside the iDos
 * client the SPOILS shop (lib/idos/shop.ts, paid from the iDos balance), elsewhere Buy SPOILS (the
 * linked wallet's balance and SOL to SPOILS via Jupiter, buy-spoils.tsx). CR never converts to money,
 * and the Traders tab says so.
 */
export function ShopPanel({ tab }: { tab: string }) {
  const { registered, sessionLoading, sessionKind, stash } = useLobby();
  const { reload, mutate } = stash;
  useEffect(() => {
    if (registered) void reload();
  }, [registered, reload]);

  // SPOILS (inside the iDos client only: it pays with the iDos session's ticket).
  const idos = tab === "spoils" ? idosClientSession() : null;
  if (idos) {
    if (!registered) return <Gate loading={sessionLoading} guest={sessionKind === "guest"} next={panelHref({ panel: "shop", tab: "spoils" })} />;
    return <SpoilsShop session={idos} onDelivered={() => void reload()} />;
  }
  // SPOILS outside the iDos client (spoils.gg, Android): the linked wallet's balance and Buy SPOILS.
  if (tab === "spoils") {
    if (!registered) return <Gate loading={sessionLoading} guest={sessionKind === "guest"} next={panelHref({ panel: "shop", tab: "spoils" })} />;
    return <BuySpoils />;
  }
  if (tab !== "traders") return <MarketTab stash={registered ? stash : null} sessionLoading={sessionLoading} />;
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
