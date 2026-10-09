"use client";

import { useEffect } from "react";
import { useLobby } from "@/lib/lobby/lobby-context";
import { panelHref } from "@/lib/lobby/panels";
import { MarketTab } from "@/components/lobby/market-tab";
import { TraderJunker } from "@/components/lobby/trader-junker";
import { SpoilsShop } from "@/components/lobby/spoils-shop";
import { Gate, StashWait } from "./gate";
import { idosClientSession } from "@/lib/idos/client-session";

/**
 * Shop (WORLD v6 spec §6.3): Market (player lots for CR, plus treasury lots; anyone
 * can browse), Traders (consumables and bound gear for CR, registered only) and, only
 * inside the iDos client, SPOILS (lib/idos/shop.ts: crates, kits, CR packs and donations paid with the
 * SPOILS token). CR never converts to money, and the Traders tab says so.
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
