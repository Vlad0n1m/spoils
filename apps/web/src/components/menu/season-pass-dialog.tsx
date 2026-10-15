"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { api } from "@/components/lobby/use-lobby";
import { PayBox } from "@/components/spoils-pay/pay-box";
import type { SeasonPassBuyDto, SeasonPublicDto } from "@/lib/season/types";
import type { IntentDto } from "@/lib/spoils-pay/ledger";
import { passWindowNotes } from "@/components/season/pass-copy";
import { OfficialRulesLink } from "@/components/season/official-rules-link";

/**
 * The season pass window (GS §1, §7.1 Z-1, §7.6; WP-15): what the pass gives, the price, the Z-1 line that is always
 * shown — `Your prize share counts points from the day you get the pass.` (passWindowNotes) — the preseason plate
 * while it runs and the link to the Official Season Rules. Buy asks POST /api/season/pass for a payment intent and
 * pays it in place (PayBox: the iDos balance inside the iDos frame, else the linked wallet). Portaled to <body>;
 * Esc or the backdrop closes it. No <form> (the iDos frame drops form submits).
 */
export function SeasonPassDialog({
  rules,
  usdCents,
  preseason,
  seasonName,
  onClose,
  onBought,
}: {
  rules: SeasonPublicDto["rules"];
  usdCents: number;
  preseason: boolean;
  seasonName: string;
  onClose: () => void;
  onBought: () => void;
}) {
  const [buying, setBuying] = useState<IntentDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !buying) onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, buying]);

  const buy = async () => {
    setBusy(true);
    setError(null);
    try {
      setBuying((await api<SeasonPassBuyDto>("/api/season/pass", { body: {} })).intent);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  const price = `$${(usdCents / 100).toFixed(usdCents % 100 === 0 ? 0 : 2)}`;
  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4 pl-[max(1rem,var(--safe-l))] pr-[max(1rem,var(--safe-r))]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="season-pass-title"
      onClick={() => !buying && onClose()}
    >
      <div onClick={(e) => e.stopPropagation()} className="toon-panel scroll-fade max-h-[calc(100dvh-1.5rem)] w-full max-w-md space-y-3 overflow-y-auto bg-[#161b28] p-5 md:p-6 short:p-4">
        <div>
          <h2 id="season-pass-title" className="toon-text text-3xl tracking-wide text-zooa-lime short:text-2xl">
            Season pass
          </h2>
          <p className="font-body mt-1 text-sm text-white/70">
            {seasonName} · {price} in SPOILS
          </p>
        </div>
        <ul className="font-body list-disc space-y-2.5 pl-5 text-sm text-white/80">
          <li>Verified ✓ — eligible for the season prizes when your guild places: the NFT of the place and a share of the prize.</li>
          <li>The verified check next to your name — guild leaders see it when recruiting.</li>
          <li>
            +{rules.verifiedDaily} points for your guild each day you play a raid of {rules.raidMinMinutes}+ min (pass held when the raid starts, {rules.verifiedTenureHours} h in the guild).
          </li>
        </ul>
        {passWindowNotes({ preseason }).map((t) => (
          <p key={t} role="note" className={clsx("font-body rounded-xl border-[3px] border-black px-3 py-2 text-xs font-bold leading-snug text-black shadow-[0_3px_0_#000]", "bg-amber-300")}>
            {t}
          </p>
        ))}
        <OfficialRulesLink />
        {buying ? (
          <PayBox intent={buying} label="Season pass" onDone={onBought} onCancel={() => setBuying(null)} />
        ) : (
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => void buy()} disabled={busy} className="toon-btn min-h-12 px-5 font-display text-lg">
              <span className="optical-center">{busy ? "Getting the price…" : `Buy · ${price} in SPOILS`}</span>
            </button>
            <button type="button" onClick={onClose} className="toon-btn-ghost min-h-12 px-5 font-display text-lg">
              <span className="optical-center">Not now</span>
            </button>
          </div>
        )}
        {error && <p className="font-body text-sm text-rose-300">{error}</p>}
      </div>
    </div>,
    document.body,
  );
}
