"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { fmtOrdinal } from "@extract/shared";
import type { MyPrizeDto } from "@/lib/season/my-prizes";

/**
 * The player's own season prizes (GS §7.5, WP-16; GET /api/season/prizes, lib/season/my-prizes.ts):
 *  - SeasonPrizesSection — in Account & payouts under the payout address: every prize of every ended season, where
 *    it stands, what it waits for and until when (an NFT waits for a linked wallet, a share for a payout address — then
 *    it goes back to the prize pool), the transaction once paid. Nothing when the account has no prize.
 *  - PrizeNotice (prize-notice.tsx) — in the lobby, while a prize waits for the player.
 * No <form> (the iDos frame drops form submits).
 */

const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const TIER: Record<string, string> = { gold: "Gold", silver: "Silver", bronze: "Bronze" };

export function prizeLabel(p: Pick<MyPrizeDto, "kind" | "tier" | "amount" | "title">): string {
  if (p.kind === "nft") return `${TIER[p.tier ?? ""] ?? "Prize"} medal NFT`;
  if (p.kind === "spoils") return `${p.amount ?? "—"} SPOILS`;
  return p.title ? `Title “${p.title}”` : "Season title";
}

/** What the prize waits for, said for the place it is read in (the dialog has the payout address above it). */
export function prizeStateText(p: Pick<MyPrizeDto, "state" | "action" | "deadline" | "kind">, where: "dialog" | "notice"): string {
  const address = where === "dialog" ? "above" : "in Account & payouts";
  const by = p.deadline ? ` by ${day(p.deadline)}` : "";
  const ask =
    p.action === "link_wallet"
      ? `link a Solana wallet${by} (account menu → Connect wallet, on spoils.gg)`
      : p.action === "set_dest"
        ? `choose your payout address ${address}${by}`
        : p.action === "relink_dest"
          ? `your payout address no longer matches a linked account: choose it again ${address}${by}`
          : null;
  switch (p.state) {
    case "provisional":
      return ask ? `Provisional, final after the appeals. To receive it, ${ask}.` : "Provisional, final after the appeals.";
    case "preparing":
      return p.kind === "cosmetic" ? "Confirmed: granted after the review." : "Confirmed: being prepared for payout.";
    case "approved":
      return "Approved: on its way.";
    case "paid":
      return p.kind === "cosmetic" ? "Granted: it's in your cosmetics." : "Paid.";
    case "waiting_you":
      return ask ? `Waiting for you: ${ask}, or it goes back to the prize pool.` : "Waiting for you.";
    case "checking":
      return "Under a manual check (a wallet or address changed after the payout lock). Nothing to do on your side.";
    case "returned":
      return "Returned to the prize pool.";
  }
}

export async function loadPrizes(): Promise<MyPrizeDto[] | null> {
  try {
    const res = await fetch("/api/season/prizes", { credentials: "include", cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as { prizes?: MyPrizeDto[] } | null;
    return body?.prizes ?? [];
  } catch {
    return null;
  }
}

export function PrizeCard({ p, where }: { p: MyPrizeDto; where: "dialog" | "notice" }) {
  const waiting = p.state === "waiting_you";
  return (
    <div className={clsx("rounded-lg border-2 border-black px-3 pb-3 pt-2", waiting ? "bg-amber-950/40" : "bg-white/[0.04]")}>
      <p className={clsx("text-base tracking-wide", waiting ? "text-amber-200" : "text-white")}>{prizeLabel(p)}</p>
      <p className="font-body text-xs text-white/60">
        {p.seasonName} · {fmtOrdinal(p.place)} place{p.tag ? ` · [${p.tag}]` : ""}
      </p>
      <p className={clsx("font-body mt-1 text-sm", waiting ? "font-semibold text-amber-200" : p.state === "returned" ? "text-white/50" : "text-white/80")}>
        {prizeStateText(p, where)}
      </p>
      {p.txUrl && (
        <a href={p.txUrl} target="_blank" rel="noopener noreferrer" className="font-body mt-1 inline-flex min-h-10 items-center text-sm font-semibold text-zooa-lime underline-offset-4 hover:underline">
          View the transaction ↗
        </a>
      )}
    </div>
  );
}

/** Account & payouts → Season prizes (nothing when the account has none). */
export function SeasonPrizesSection() {
  const [list, setList] = useState<MyPrizeDto[] | null>(null);
  useEffect(() => {
    let off = false;
    void loadPrizes().then((l) => {
      if (!off) setList(l);
    });
    return () => {
      off = true;
    };
  }, []);
  if (!list || list.length === 0) return null;
  return (
    <section className="rounded-xl border-[3px] border-black bg-black/25 p-3">
      <h3 className="text-lg tracking-wide text-white">Season prizes</h3>
      <div className="mt-2 flex flex-col gap-2">
        {list.map((p, k) => (
          <PrizeCard key={`${p.seasonId}:${p.kind}:${k}`} p={p} where="dialog" />
        ))}
      </div>
    </section>
  );
}
