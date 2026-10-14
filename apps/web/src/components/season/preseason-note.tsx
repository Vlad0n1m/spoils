import clsx from "clsx";
import { PRESEASON_NOTE } from "@extract/shared";

/**
 * GS §1 preseason banner (WP-1): points earned now reset when the hex world launches; Season 1 runs
 * its 100 days from the launch and a pass bought now stays valid for it. Shown on /season, in the
 * lobby's Season tab, next to the pass purchase and in the home page season teaser while
 * SeasonInfoDto.preseason is set.
 */
export function PreseasonNote({ className, size = "sm" }: { className?: string; size?: "sm" | "lg" }) {
  return (
    <p
      role="note"
      className={clsx(
        "font-body rounded-xl border-[3px] border-black bg-amber-300 font-bold text-black shadow-[0_3px_0_#000]",
        size === "lg" ? "px-4 py-3 text-sm leading-relaxed md:text-base" : "px-3 py-2 text-xs leading-snug",
        className,
      )}
    >
      {PRESEASON_NOTE}
    </p>
  );
}
