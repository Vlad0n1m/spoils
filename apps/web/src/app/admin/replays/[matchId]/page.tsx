import { notFound } from "next/navigation";
import { db } from "@/db/client";
import { readReplay } from "@/lib/admin/replay";
import { requireAdminPage } from "@/lib/admin/server";
import { ReplayViewer } from "@/components/admin/replay-viewer";
import { auditSeasonRead } from "@/lib/integrity/audit";

export const dynamic = "force-dynamic";

/** /admin/replays/:matchId: the replay viewer of one shard-cycle (chunks load in the browser). */
export default async function AdminReplayPage({ params }: { params: Promise<{ matchId: string }> }) {
  const admin = await requireAdminPage();
  const { matchId } = await params;
  const r = await readReplay(db, matchId);
  if (!r) notFound();
  // WP-13 (GS §5.8): opening a replay while a season runs is journaled (once per viewing, lib/integrity/audit.ts).
  await auditSeasonRead(db, admin, `replay:${r.replay.matchId}`);
  return <ReplayViewer replay={r.replay} chunks={r.chunks} now={Date.now()} />;
}
