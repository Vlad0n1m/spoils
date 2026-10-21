"use client";

/**
 * /dev/hex-resources — bench for the lobby's resource UI (WP-10, dev builds only; Vlad's rule: screens are verified by
 * forcing the state). The real components with a forced server state: the stash's Resources section (StashResources),
 * the Base tab's Donate button and window (GuildDonate), the market's resource lots — the board, the sell panel and its
 * dialog, the seller's lots (p2p-resource-lots.tsx) — and the raid result's resources line (ResourcesOut). The JSON
 * is what the real reads returned on the local stand database for a seeded [IW] member (stashResources, donateWindow,
 * browseResourceLots, myResourceLots — 20.10, times shifted to now); the page answers the components' fetches with it.
 * Nothing here talks to a server.
 */

import { useEffect, useState } from "react";
import { StashResources } from "@/components/lobby/stash-resources";
import { GuildDonate } from "@/components/menu/panels/guild-donate-dialog";
import { MyResourceLots, ResourceLotsBoard, ResourceSell } from "@/components/lobby/p2p-resource-lots";
import { ResourcesOut } from "@/components/inventory/resources-out";
import type { SpoilsPayer } from "@/components/spoils-pay/use-spoils-payer";
import type { DonateStateDto } from "@/lib/guild/donate";
import type { ResourceLotDto } from "@/lib/p2p/resource-lots";
import type { StashResourceDto } from "@/lib/world/resource-stash";

const H = 3_600_000;
const D = 24 * H;

function snapshot(now: number) {
  const stash: StashResourceDto[] = [
    { resource: "oil", def: "res_oil", units: 24, bp: 24, own: 24, listed: 6, donateBy: now + 8 * D - 3 * H },
    { resource: "water", def: "res_water", units: 12, bp: 12, own: 12, listed: 0, donateBy: now + D - 6 * H },
    { resource: "provisions", def: "res_provisions", units: 10, bp: 20, own: 0, listed: 0, donateBy: null },
  ];
  const donate: DonateStateDto = {
    rows: [
      { resource: "oil", name: "Oil", units: 24, bp: 24, bpLabel: "24 BP", counted: 24, baseOnly: 0, splitLabel: "24 counts for points" },
      { resource: "water", name: "Water", units: 12, bp: 12, bpLabel: "12 BP", counted: 12, baseOnly: 0, splitLabel: "12 counts for points" },
      { resource: "provisions", name: "Provisions", units: 10, bp: 20, bpLabel: "20 BP", counted: 0, baseOnly: 10, splitLabel: "10 base only" },
    ],
    pending: "Pending: 108 pts · donate by Oct 19",
  };
  const lot = (o: Partial<ResourceLotDto>): ResourceLotDto => ({
    id: "00000000-0000-4000-a000-0000000000b1", resource: "provisions", def: "res_provisions", units: 15, bp: 30, seller: "dust12df5", mine: false,
    price: 450, currency: "spoils", status: "active", reserved: false, reservedByMe: false, createdAt: now - 20 * 60_000, expiresAt: now + 2 * D, closedAt: null, ...o,
  });
  const theirs = lot({});
  const mine = lot({ id: "00000000-0000-4000-a000-0000000000b2", resource: "oil", def: "res_oil", units: 6, bp: 6, seller: "BenchIW", mine: true, price: 120, createdAt: now - 10 * 60_000 });
  const sold = lot({ id: "00000000-0000-4000-a000-0000000000b3", resource: "water", def: "res_water", units: 10, bp: 10, seller: "BenchIW", mine: true, price: 90, status: "sold", closedAt: now - H });
  const rules = { lotMin: 5, lotMax: 100, feeBps: 500, maxActive: 10, ttlMs: 2 * D, crPriceMax: 10_000_000 };
  const crLot = lot({ id: "00000000-0000-4000-a000-0000000000b4", resource: "water", def: "res_water", units: 20, bp: 20, price: 2_400, currency: "cr" });
  return { stash, donate, board: { lots: [crLot, theirs, mine], rules, usdPerSpoils: 0.0004 }, mine: { lots: [mine, sold], rules, usdPerSpoils: 0.0004 } };
}

const payer: SpoilsPayer = {
  via: "wallet", idos: null, linked: null, balance: null, wallets: [], walletName: null, setWalletName: () => {}, payEnabled: true, loaded: true,
  reload: async () => {}, pay: async () => ({ status: "failed", message: "bench" }) as never,
};

/** Answers the components' reads with the snapshot (everything else goes to the network as usual). */
function useBenchFetch(snap: ReturnType<typeof snapshot>): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const real = window.fetch.bind(window);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (path.startsWith("/api/guild/base/donate")) {
        if ((init?.method ?? "GET") === "GET") return json(snap.donate);
        return json({ units: 24, bp: 24, scoredUnits: 24, points: 72, message: "Donated 24 · 24 BP to the base · +72 pts" });
      }
      if (path.startsWith("/api/p2p/res/listings?mine=1")) return json(snap.mine);
      if (path.startsWith("/api/p2p/res/listings")) {
        const r = new URL(path, "http://x").searchParams.get("resource");
        return json({ ...snap.board, lots: r ? snap.board.lots.filter((l) => l.resource === r) : snap.board.lots });
      }
      return real(input, init);
    };
    setReady(true);
    return () => {
      window.fetch = real;
    };
  }, [snap]);
  return ready;
}

export default function HexResourcesDevPage() {
  if (process.env.NODE_ENV === "production") {
    return <main className="p-8 font-mono text-sm text-white/70">Not available in production builds.</main>;
  }
  return <Bench />;
}

function Bench() {
  const [snap] = useState(() => snapshot(Date.now()));
  const ready = useBenchFetch(snap);
  const [said, setSaid] = useState<string | null>(null);
  if (!ready) return null;
  const run = async (action: string) => {
    const r = await fetch(`/api/guild/${action}`, { method: "POST", body: "{}" });
    const b = (await r.json()) as { message?: string };
    return { ok: r.ok, message: b.message ?? "" };
  };
  return (
    <main className="min-h-dvh bg-[#0f1320] p-4 text-white">
      <div className="mx-auto flex max-w-3xl flex-col gap-4">
        <section className="toon-panel bg-[#161b28]/95 p-4" data-bench="stash">
          <h2 className="toon-text-thin text-lg">Stash</h2>
          <StashResources resources={snap.stash} />
        </section>
        <section className="toon-panel flex flex-col gap-2 bg-[#161b28]/95 p-4" data-bench="donate">
          <h2 className="toon-text-thin text-lg">Guild · Base</h2>
          <GuildDonate run={run} reload={async () => {}} say={(r) => setSaid(r.message)} />
          {said && <p className="font-body text-sm text-zooa-lime">{said}</p>}
        </section>
        <section data-bench="board">
          <ResourceLotsBoard registered inIdos={false} credits={null} refreshKey={0} onBought={() => {}} payer={payer} />
        </section>
        <section data-bench="sell">
          <ResourceSell resources={snap.stash} feeBps={snap.board.rules.feeBps} onListed={() => {}} />
        </section>
        <section data-bench="mine">
          <MyResourceLots refreshKey={0} onChanged={() => {}} />
        </section>
        <section className="toon-panel bg-[#161b28]/95 p-4" data-bench="outcome">
          <ResourcesOut items={[{ def: "res_oil", qty: 24 }, { def: "res_water", qty: 6 }, { def: "rifle", qty: 1 }]} guest={false} />
        </section>
      </div>
    </main>
  );
}
