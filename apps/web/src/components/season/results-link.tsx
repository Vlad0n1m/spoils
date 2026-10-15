import Link from "next/link";

/**
 * The link to an ended season's published results (GS §7.5, WP-16: the list, the manifest hash and the payout
 * signatures live on /season/results). Server-rendered on /season above the live page; nothing when no season has
 * results out yet. No <form>, no client code.
 */
export function SeasonResultsLink({ results }: { results: { id: string; name: string; state: "provisional" | "final" } | null }) {
  if (!results) return null;
  return (
    <div className="mx-auto w-full max-w-6xl px-4 pt-4 md:px-8">
      <Link
        href={`/season/results?season=${encodeURIComponent(results.id)}`}
        className="flex min-h-12 items-center justify-between gap-3 rounded-2xl border-[3px] border-black bg-[#141a24] px-4 py-2 font-body text-sm text-white shadow-[0_4px_0_#000] hover:bg-[#1b2230]"
      >
        <span>
          <b className="text-[#ccff00]">Season results</b> · {results.name} · {results.state === "final" ? "final, with the payout transactions" : "provisional, appeals open"}
        </span>
        <span aria-hidden>→</span>
      </Link>
    </div>
  );
}
