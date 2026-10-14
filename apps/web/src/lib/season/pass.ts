/**
 * Season pass (docs/SPOILS_ECONOMY_V2.md decision 9 and «Цифры»): $5 in SPOILS through the payment
 * rails (lib/spoils-pay, reason `season_pass`, default 50 % owner / 50 % season pool), one per player
 * per season (season_passes primary key). A holder is «verified»: the badge next to the nickname in
 * guild views, and the only members who can receive season prizes. Earning season points does not
 * need the pass (points.ts), except the +5 verified daily bonus.
 *
 * The pass row is written only by the grant (grantSeasonPass), after the payment is confirmed. The
 * intent ref is `<season>:<userId>:<n>` (a new one after an unpaid intent expires); a second paid
 * intent of the same player and season (only possible by paying an old one late) throws in the grant,
 * so it stays `paid` with grant_error = already_has_pass: on record for a refund, nothing granted twice.
 */
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { SEASON } from "@extract/shared";
import type { Db } from "../inventory/db";
import { createIntent, getIntent, type CreateDeps, type IntentDto } from "../spoils-pay/ledger";
import { seasonNow, seasonOpen, type SeasonInfo } from "./config";
import { hasPass } from "./verified";

export const SEASON_PASS_REASON = "season_pass";
/** A pending intent someone started paying keeps blocking a new one this long after it expired. */
const STARTED_GRACE_MS = 10 * 60_000;

export type PassBuyResult = { ok: true; intent: IntentDto } | { ok: false; code: "has_pass" | "season_over" };

export interface PassBuyDeps extends CreateDeps {
  season?: SeasonInfo;
}

type OpenIntent = { id: string; status: "pending" | "paid"; expires_at: Date | string; backend: string | null; last_signature: string | null };

/**
 * POST /api/season/pass: the caller's payment intent for this season's pass (the same one while it
 * can still be paid). has_pass when they hold it; season_over after the season's end (the `seasons` table,
 * seasonNow — never the process's env fallback).
 */
export async function startPassPurchase(db: Db, userId: string, deps: PassBuyDeps = {}): Promise<PassBuyResult> {
  const now = deps.now?.() ?? new Date();
  const season = deps.season ?? (await seasonNow(db, now.getTime()));
  if (!seasonOpen(season, now.getTime())) return { ok: false, code: "season_over" };
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`spoils/season-pass/${userId.toLowerCase()}`}, 0))`);
    if (await hasPass(tx, userId, season.id)) return { ok: false, code: "has_pass" } as const;
    const open = await tx.execute<OpenIntent>(sql`
      select id, status, expires_at, backend, last_signature from spoils_intents
      where user_id = ${userId}::uuid and reason = ${SEASON_PASS_REASON} and season_id = ${season.id} and status in ('pending', 'paid')
      order by created_at desc`);
    for (const it of open.rows) {
      const exp = new Date(it.expires_at).getTime();
      const started = it.backend !== null || it.last_signature !== null;
      const live = it.status === "paid" || exp > now.getTime() || (started && exp + STARTED_GRACE_MS > now.getTime());
      if (live) {
        const same = await getIntent(tx as unknown as Db, userId, it.id);
        if (same) return { ok: true, intent: same } as const;
      }
      await tx.execute(sql`
        update spoils_intents set status = 'cancelled', updated_at = ${now}
        where id = ${it.id} and status = 'pending'`);
    }
    const refId = `${season.id}:${userId.toLowerCase()}:${randomBytes(4).toString("hex")}`;
    const intent = await createIntent(tx as unknown as Db, { userId, reason: SEASON_PASS_REASON, refId, usdCents: SEASON.PASS_USD_CENTS, seasonId: season.id }, deps);
    return { ok: true, intent } as const;
  });
}
