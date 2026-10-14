"use client";

/**
 * Hex hop (HW §12.3): the screen between room A's TRANSIT and room B's first frame — `Crossing…` and the
 * destination (`Ridgeback · T2`). The battle screen shows it; /dev/hex-raid renders it for the screenshots.
 */
export function CrossingCard({ dest }: { dest: string }) {
  return (
    <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/55" role="status" aria-live="polite">
      <div className="toon-panel flex flex-col items-center gap-1 px-7 py-4 tracking-wide">
        <span className="flex items-center gap-3 text-xl">
          <span className="h-6 w-6 animate-spin rounded-full border-4 border-black border-t-zooa-lime motion-reduce:animate-none" aria-hidden />
          <span className="toon-text-thin">Crossing…</span>
        </span>
        <span className="font-body text-sm font-extrabold text-white/80">{dest}</span>
      </div>
    </div>
  );
}
