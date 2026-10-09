import type { Metadata } from "next";
import { TopBar } from "@/components/top-bar";
import { WalletPanel } from "@/components/wallet-panel";
import { WalletLinkSection } from "@/components/wallet/wallet-link-card";
import { ZooaAmbientBg } from "@/components/zooa-ambient-bg";
import { SpoilsRewardsBanner } from "@/components/spoils-rewards";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Wallet — SPOILS", robots: { index: false, follow: true } };

/**
 * Wallet: the custodial market balance (WalletPanel) and, below it, the self-custody Solana wallet
 * linked to the account by Sign-In with Solana (identity only, registered users).
 */
export default function WalletPage() {
  return (
    <div className="relative flex min-h-[100dvh] flex-col overflow-hidden bg-[#090b08] text-white">
      <ZooaAmbientBg />
      <div className="relative z-10 flex min-h-0 flex-1 flex-col">
        <TopBar />
        <main className="relative flex-1">
          <WalletPanel />
          <WalletLinkSection />
          <div className="relative mx-auto w-full max-w-7xl px-4 pb-10 md:px-6 md:pb-14">
            <SpoilsRewardsBanner className="max-w-xl" />
          </div>
        </main>
      </div>
    </div>
  );
}
