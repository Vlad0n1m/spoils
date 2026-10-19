/**
 * Registry of the review's per-unit resource check (GS §7.4 item 6 «100 % засчитанных единиц проходят P-4», WP-16):
 * the check walks the resource units a guild's donation rows counted (`extracted_by`, `mg`, the `acq` chain, the
 * week of the extract — GS §2.5 P-4 points 1–4) and says how many pass. The unit tables are WP-10's (resource events),
 * so WP-10 registers its check here with one line (plan §0.3: the package that creates the data registers its reader):
 * resourceUnitReview (resource-review.ts). With the list empty the review would show only the donation rows, their
 * zero reasons and the A-8 flags.
 */
import type { Db, Tx } from "../inventory/db";
import type { SeasonInfo } from "./config";
import { resourceUnitReview } from "./resource-review";

export interface ResourceUnitCheck {
  /** Who registered it (a package name, for the review's hint). */
  by: string;
  /** Russian, for the reviewer: «единиц засчитано N, проходят P-4 M; …». */
  run(q: Pick<Db, "execute"> | Pick<Tx, "execute">, season: SeasonInfo, guildId: string): Promise<string>;
}

export const RESOURCE_UNIT_CHECKS: readonly ResourceUnitCheck[] = [
  { by: "WP-10", run: resourceUnitReview },
];
