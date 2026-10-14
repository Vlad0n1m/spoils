import Link from "next/link";
import clsx from "clsx";

/**
 * GS §7.6: the pass purchase and the guild founding windows link the Official Season Rules (the contest terms on
 * /season/rules, above the points rules). Opens in a new tab: the lobby keeps its state (and inside the iDos frame
 * the page opens outside the game).
 */
export function OfficialRulesLink({ className }: { className?: string }) {
  return (
    <p className={clsx("font-body text-xs text-white/60", className)}>
      Paid entry and prizes follow the{" "}
      <Link href="/season/rules#official" target="_blank" rel="noreferrer" className="font-semibold text-sky-300 underline underline-offset-4">
        Official Season Rules
      </Link>
      .
    </p>
  );
}
