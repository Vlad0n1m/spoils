import { sql } from "drizzle-orm";
import type { DetectorName, LinkSignal } from "@extract/shared";
import type { AccountLinkEvidence } from "../../../db/schema";
import type { Db } from "../../inventory/db";
import { pairSubject, seasonKey, type FlagDraft } from "../flags";
import type { Detector } from "./types";

/**
 * A-1 (alt_link, pass_payer, wallet_root, handoff) and A-13 staff_link, both read from account_links
 * (graph.ts builds it first in the cron run).
 *  - A-1: one flag per linked pair per season, named after its strongest kind of evidence (a wallet
 *    root, then a payer, then a handoff, else alt_link for a device / visitor match). A merged pair (the
 *    two ids of one player, GS §5.7) is no finding, whatever else it shares: one player's two ids share
 *    the device, the visitor cookie and the wallet as a matter of course, and an open flag on them would
 *    block the primary's next merge (`open_flags`) for nothing.
 *  - A-13 staff_link: an account directly linked to staff (users.role admin, analytics_exclude) — staff
 *    gets no points or prizes and neither may its alts (GS §5.8).
 */

const ORDER: ReadonlyArray<[LinkSignal, DetectorName]> = [
  ["wallet_root", "wallet_root"],
  ["pass_payer", "pass_payer"],
  ["handoff", "handoff"],
  ["dev_h", "alt_link"],
  ["visitor", "alt_link"],
];

export interface LinkedPairRow {
  lo: string;
  hi: string;
  weight: number;
  evidence: ReadonlyArray<Pick<AccountLinkEvidence, "signal" | "detail" | "source">>;
}

/** The A-1 draft of a linked pair, or null for a merged pair (pure). */
export function altLinkDraft(p: LinkedPairRow, seasonId: string): FlagDraft | null {
  const kinds = new Set(p.evidence.map((e) => e.signal));
  if (kinds.has("merge")) return null;
  const named = ORDER.find(([k]) => kinds.has(k));
  if (!named) return null;
  return {
    detector: named[1],
    subjectKind: "pair",
    subjectId: pairSubject(p.lo, p.hi),
    side: "self",
    windowKey: seasonKey(seasonId),
    userIds: [p.lo, p.hi],
    seasonId,
    evidence: { weight: p.weight, signals: [...kinds].sort(), entries: p.evidence.map((e) => ({ signal: e.signal, detail: e.detail, source: e.source })) },
  };
}

/** The A-13 drafts: each non-staff account directly linked to a staff one (pure). */
export function staffLinkDrafts(pairs: readonly LinkedPairRow[], staff: ReadonlySet<string>, seasonId: string): FlagDraft[] {
  const out: FlagDraft[] = [];
  for (const p of pairs) {
    const loStaff = staff.has(p.lo);
    const hiStaff = staff.has(p.hi);
    if (loStaff === hiStaff) continue;
    const user = loStaff ? p.hi : p.lo;
    const by = loStaff ? p.lo : p.hi;
    out.push({
      detector: "staff_link",
      subjectKind: "user",
      subjectId: user,
      side: "self",
      windowKey: seasonKey(seasonId),
      userIds: [user, by],
      seasonId,
      evidence: { staff: by, weight: p.weight, signals: [...new Set(p.evidence.map((e) => e.signal))].sort() },
    });
  }
  return out;
}

export async function linkedPairs(db: Pick<Db, "execute">): Promise<LinkedPairRow[]> {
  const r = await db.execute<{ lo: string; hi: string; weight: number; evidence: AccountLinkEvidence[] }>(sql`
    select user_lo::text as lo, user_hi::text as hi, weight, evidence from account_links where linked order by user_lo, user_hi`);
  return r.rows.map((x) => ({ lo: x.lo, hi: x.hi, weight: Number(x.weight), evidence: x.evidence ?? [] }));
}

/** Staff accounts: users.role = 'admin' and the analytics exclusions (GS §5.8). */
export async function staffIds(db: Pick<Db, "execute">): Promise<Set<string>> {
  const r = await db.execute<{ id: string }>(sql`
    select id::text as id from users where role = 'admin'
    union select actor_id::text from analytics_exclude`);
  return new Set(r.rows.map((x) => x.id.toLowerCase()));
}

export const altLinkDetector: Detector = {
  name: "alt_link",
  async run(ctx) {
    return (await linkedPairs(ctx.db)).map((p) => altLinkDraft(p, ctx.seasonId)).filter((d): d is FlagDraft => d !== null);
  },
};

export const staffLinkDetector: Detector = {
  name: "staff_link",
  async run(ctx) {
    return staffLinkDrafts(await linkedPairs(ctx.db), await staffIds(ctx.db), ctx.seasonId);
  },
};
