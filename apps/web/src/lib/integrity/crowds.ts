import { sql } from "drizzle-orm";
import { INTEGRITY } from "@extract/shared";
import type { Db } from "../inventory/db";
import { seasonKey, type FlagDraft } from "./flags";
import type { Crowd } from "./signals";

/**
 * Crowds (INTEGRITY.CROWD, GS §8.2): a wallet funder, device hash or visitor shared by more than
 * REVIEW_FROM accounts. Its edges count like any others up to EDGE_MAX accounts (graph.ts) — GS §8.2
 * excludes only the whitelisted exchanges — and the crowd is an A-1 `link_crowd` flag for the admin:
 * dismiss it (and put an exchange on INTEGRITY_ROOT_WHITELIST), or confirm it (a farm or one shared device).
 * Above EDGE_MAX no pairwise edges are written; a CONFIRMED crowd flag then links its accounts for Z-7 and
 * Z-9 (confirmedCrowds: WP-16 treats each group as one person's accounts).
 */

/** A-1 `link_crowd` drafts (pure): one per crowd and season, its accounts listed (signals.ts CROWD_LIST). */
export function crowdDrafts(crowds: readonly Crowd[], seasonId: string): FlagDraft[] {
  return crowds.map((c) => ({
    detector: "link_crowd" as const,
    subjectKind: "group" as const,
    subjectId: `crowd:${c.kind}:${c.label}`,
    side: "self" as const,
    windowKey: seasonKey(seasonId),
    userIds: c.userIds,
    seasonId,
    evidence: {
      kind: c.kind,
      label: c.label,
      accounts: c.accounts,
      listed: c.userIds.length,
      // Above EDGE_MAX the graph wrote no pairs for it: only this flag links the accounts (once confirmed).
      edges: c.accounts <= INTEGRITY.CROWD.EDGE_MAX,
    },
  }));
}

/** Account groups of the season's confirmed crowd flags (Z-7 / Z-9 at the review: one person's accounts). */
export async function confirmedCrowds(db: Pick<Db, "execute">, seasonId: string): Promise<string[][]> {
  const r = await db.execute<{ users: string[] | string }>(sql`
    select user_ids as users from integrity_flags where detector = 'link_crowd' and status = 'confirmed' and window_key = ${seasonKey(seasonId)}`);
  return r.rows.map((x) => (Array.isArray(x.users) ? x.users.map(String) : String(x.users).replace(/^\{|\}$/g, "").split(",").filter(Boolean)));
}
