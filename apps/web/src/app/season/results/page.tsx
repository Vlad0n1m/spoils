import type { Metadata } from "next";
import Link from "next/link";
import { fmtOrdinal } from "@extract/shared";
import { TopBar } from "@/components/top-bar";
import { db } from "@/db/client";
import { BRAND } from "@/lib/brand";
import { resultsSeason, seasonResultsView, type SeasonResultsDto } from "@/lib/season/final";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: `Season results — ${BRAND.name}`,
  description: `The prize places, the recipients and the payout transactions of the ${BRAND.name} guild season.`,
  alternates: { canonical: "/season/results" },
};

const REASON: Record<string, string> = {
  cap_cut: "Cut by the per-person cap",
  left_after_lock: "Shares of members who left after the roster lock",
  no_recipients: "No prize recipients",
  no_points: "No points after the pass",
  rounding: "Rounding",
  no_guild: "No guild in this place",
};

const TIER: Record<string, string> = { gold: "Gold", silver: "Silver", bronze: "Bronze" };

async function load(): Promise<SeasonResultsDto | null> {
  try {
    const season = await resultsSeason(db, Date.now());
    return season ? await seasonResultsView(db, season) : null;
  } catch (e) {
    console.error("[season/results] failed", e);
    return null;
  }
}

/**
 * /season/results (GUILD_SEASON_RULES §7.5, WP-16): the results of the season that ended last, from the Provisional
 * on — the prize places and the removals, every recipient as tag, nick, share of the guild prize, amount and NFT (never
 * a wallet), what goes to the next season's pool, the manifest's sha256 and the sorted signatures of the payout
 * transactions (not tied to anyone: the result is checked on chain, the pair «nick ↔ wallet» is never published).
 * Server-rendered, no client code, no <form>.
 */
export default async function SeasonResultsPage() {
  const r = await load();
  return (
    <div className="min-h-[100dvh] overflow-x-clip bg-[#0b0f14] text-white">
      <TopBar />
      <main className="mx-auto w-full max-w-4xl space-y-8 px-4 py-8 md:px-8 md:py-12">
        <header className="space-y-2">
          <Link href="/season" className="text-sm text-white/60 hover:text-white">
            ← Season
          </Link>
          <h1 className="text-3xl font-black tracking-tight md:text-4xl">{r ? `${r.seasonName} results` : "Season results"}</h1>
          {!r || r.state === "none" ? (
            <p className="text-white/70">The results appear here after the review, with the provisional standings.</p>
          ) : (
            <p className="text-white/70">
              {r.state === "provisional" ? "Provisional — the appeal window is open; the final payout follows it." : "Final — the payout is made from these lines."}
            </p>
          )}
        </header>
        {r && r.state !== "none" ? <Results r={r} /> : null}
      </main>
    </div>
  );
}

function Results({ r }: { r: SeasonResultsDto }) {
  return (
    <>
      <section className="grid gap-3 sm:grid-cols-3">
        {r.places.map((p) => (
          <div key={p.place} className="rounded-2xl border-2 border-black bg-white/5 p-4 shadow-[4px_4px_0_#000]">
            <div className="text-sm font-bold text-[#ccff00]">{fmtOrdinal(p.place)}</div>
            <div className="mt-1 text-xl font-black">{p.tag ? `[${p.tag}]` : "—"}</div>
            <div className="text-sm text-white/60">{p.name ?? "No guild in this place"}</div>
            <div className="mt-2 text-sm">
              {p.score.toLocaleString("en-US")} pts · {p.prize} SPOILS · {p.recipients.toLocaleString("en-US")} recipients
            </div>
          </div>
        ))}
      </section>
      {r.cosmetic.length ? (
        <section>
          <h2 className="mb-2 text-lg font-bold">Season cosmetics</h2>
          <ul className="space-y-1 text-sm text-white/80">
            {r.cosmetic.map((c) => (
              <li key={c.place}>
                {fmtOrdinal(c.place)} [{c.tag}] · {c.score.toLocaleString("en-US")} pts · {c.recipients.toLocaleString("en-US")} recipients
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {r.removed.length ? (
        <section>
          <h2 className="mb-2 text-lg font-bold">Removed at the review</h2>
          <ul className="space-y-1 text-sm text-white/80">
            {r.removed.map((x) => (
              <li key={x.tag}>
                [{x.tag}] Removed: rule {x.rule}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section>
        <h2 className="mb-2 text-lg font-bold">Recipients</h2>
        <div className="overflow-x-auto rounded-xl border border-white/10">
          <table className="w-full min-w-[480px] text-left text-sm">
            <thead className="bg-white/5 text-white/60">
              <tr>
                <th className="px-3 py-2">Place</th>
                <th className="px-3 py-2">Player</th>
                <th className="px-3 py-2">Share</th>
                <th className="px-3 py-2">SPOILS</th>
                <th className="px-3 py-2">NFT</th>
              </tr>
            </thead>
            <tbody>
              {r.recipients.map((x) => (
                <tr key={`${x.place}-${x.tag}-${x.nickname}`} className="border-t border-white/5">
                  <td className="px-3 py-1.5">{fmtOrdinal(x.place)}</td>
                  <td className="px-3 py-1.5">
                    [{x.tag}] {x.nickname}
                  </td>
                  <td className="px-3 py-1.5">{x.sharePct.toLocaleString("en-US")}%</td>
                  <td className="px-3 py-1.5">{x.amount}</td>
                  <td className="px-3 py-1.5">{x.nft ? TIER[x.nft] : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {r.unallocated.length ? (
        <section>
          <h2 className="mb-2 text-lg font-bold">To the next season&apos;s pool</h2>
          <ul className="space-y-1 text-sm text-white/80">
            {r.unallocated.map((u, k) => (
              <li key={k}>
                {u.place ? `${fmtOrdinal(u.place)} · ` : ""}
                {REASON[u.reason] ?? u.reason}: {u.amount} SPOILS
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="space-y-2 text-sm">
        <h2 className="text-lg font-bold">Check it</h2>
        <p className="text-white/70">
          Prize pool {r.fund} SPOILS
          {r.fundSources ? (
            <>
              {" "}
              (season passes {r.fundSources.pool}
              {r.fundSources.carry.map((c) => (
                <span key={c.season}> · carried over from {c.season}: {c.amount}</span>
              ))}
              {r.fundSources.extra !== "0" ? <> · added {r.fundSources.extra}</> : null})
            </>
          ) : null}
          . Manifest hash <span className="break-all font-mono text-xs text-white/60">{r.manifestSha256}</span>
        </p>
        {r.state === "final" && (r.returned.spoils !== "0" || r.returned.nft > 0) ? (
          <p className="text-white/70">
            Unclaimed after the final and moved to the next season&apos;s pool: {r.returned.spoils} SPOILS
            {r.returned.nft > 0 ? `, ${r.returned.nft.toLocaleString("en-US")} NFTs not minted` : ""}.
          </p>
        ) : null}
        {r.signatures.length ? (
          <>
            <p className="text-white/70">Payout transactions (sorted, not tied to players):</p>
            <ul className="space-y-0.5 font-mono text-xs text-white/60">
              {r.signatures.map((s) => (
                <li key={s} className="break-all">
                  <a className="hover:text-white" href={`https://solscan.io/tx/${s}`} target="_blank" rel="noreferrer">
                    {s}
                  </a>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </section>
    </>
  );
}
