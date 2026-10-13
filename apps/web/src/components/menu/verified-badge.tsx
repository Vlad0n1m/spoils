import clsx from "clsx";

/**
 * «Verified» = holds this season's pass (lib/season): eligible for season prizes. A small lime check
 * next to a nickname; screen readers hear "verified".
 */
export function VerifiedBadge({ className }: { className?: string }) {
  return (
    <span
      className={clsx(
        "inline-flex h-[1.15rem] w-[1.15rem] shrink-0 items-center justify-center rounded-full border-2 border-black bg-zooa-lime text-[0.65rem] font-black leading-none text-black",
        className,
      )}
      title="Verified: has the season pass (eligible for season prizes)"
    >
      <span aria-hidden>✓</span>
      <span className="sr-only">verified</span>
    </span>
  );
}
