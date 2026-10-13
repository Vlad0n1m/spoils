"use client";

import { useCallback, useEffect, useState } from "react";
import type { Wallet } from "@wallet-standard/base";
import { signingWallets } from "@/components/onchain/sign";
import { useInIdosClient } from "@/components/menu/use-idos-frame";
import { refreshSpoilsBalance, useSpoilsBalance } from "@/components/menu/spoils-balance-store";
import { idosClientSession, type IdosClientSession } from "@/lib/idos/client-session";
import { useLobby } from "@/lib/lobby/lobby-context";
import { api } from "@/components/lobby/use-lobby";
import { payIntent, type PayOutcome } from "./pay-client";

/**
 * Who pays a SPOILS intent on this device (Shop · Store, Shop · Market): inside the iDos client the
 * iDos balance (the session of lib/idos/client-session.ts), elsewhere the linked wallet (its SPOILS
 * balance from /api/spoils/wallet) signed by a Wallet Standard wallet found on the device.
 */
export interface SpoilsPayer {
  /** "idos" inside the iDos client, "wallet" elsewhere. */
  via: "idos" | "wallet";
  idos: IdosClientSession | null;
  /** The linked wallet (wallet mode); null when none is linked (or not loaded yet). */
  linked: string | null;
  /** Whole SPOILS available (iDos game balance, or the linked wallet's), null when unknown. */
  balance: number | null;
  /** Wallets on this device that can sign (wallet mode). */
  wallets: Wallet[];
  walletName: string | null;
  setWalletName: (n: string) => void;
  /** Wallet payments are enabled on the server (owner + pool wallets set). */
  payEnabled: boolean;
  loaded: boolean;
  reload: () => Promise<void>;
  pay: (intentId: string, onStage?: (s: "signing" | "sending" | "confirming") => void) => Promise<PayOutcome>;
}

interface WalletInfo {
  wallet: string | null;
  spoils: string | null;
  payEnabled: boolean;
}

export function useSpoilsPayer(): SpoilsPayer {
  const inIdos = useInIdosClient();
  const { user } = useLobby();
  const [idos, setIdos] = useState<IdosClientSession | null>(null);
  const sb = useSpoilsBalance(user?.id ?? null);
  const [info, setInfo] = useState<WalletInfo | null>(null);
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [walletName, setWalletName] = useState<string | null>(null);

  useEffect(() => {
    setIdos(idosClientSession());
  }, [inIdos]);
  const via: "idos" | "wallet" = idos ? "idos" : "wallet";

  const reload = useCallback(async () => {
    if (via === "idos") {
      await refreshSpoilsBalance({ after: true });
      return;
    }
    try {
      setInfo(await api<WalletInfo>("/api/spoils/wallet"));
    } catch {
      setInfo((i) => i ?? { wallet: null, spoils: null, payEnabled: true });
    }
  }, [via]);

  useEffect(() => {
    if (!user || user.isGuest || via === "idos") return;
    void reload();
  }, [user, via, reload]);

  useEffect(() => {
    if (via === "idos") return;
    const refresh = () => {
      const ws = signingWallets();
      setWallets(ws);
      setWalletName((cur) => cur ?? ws[0]?.name ?? null);
    };
    refresh();
    const t = window.setInterval(refresh, 1500);
    return () => window.clearInterval(t);
  }, [via]);

  const linked = info?.wallet ?? null;
  const wallet = wallets.find((w) => w.name === walletName) ?? null;
  const pay = useCallback(
    (intentId: string, onStage?: (s: "signing" | "sending" | "confirming") => void) =>
      payIntent(intentId, via === "idos" ? { idos } : { wallet, linked, onStage }),
    [via, idos, wallet, linked],
  );

  return {
    via,
    idos,
    linked,
    balance: via === "idos" ? (sb.spoils ?? null) : info?.spoils != null ? Number(info.spoils) : null,
    wallets,
    walletName,
    setWalletName,
    payEnabled: info?.payEnabled ?? true,
    loaded: via === "idos" || info !== null,
    reload,
    pay,
  };
}
