import { sql } from "drizzle-orm";
import { SHOP_GUARD } from "@extract/shared";
import { spoilsPriceSamples } from "../../db/schema";
import type { Db } from "../inventory/db";
import { readSpoilsUsd, type SpotReading } from "./spot-price";

/**
 * Intent price guard (loot v2, docs/HEX_WORLD.md §10.14; SHOP_GUARD.INTENT): a USD-priced intent (store,
 * season pass, guild) converts at min(spot, TWAP 30 min, TWAP 6 h) of the SPOILS price, so a price
 * pumped for ten minutes never lowers the SPOILS anyone pays; while the spot is more than JUMP_MAX off the
 * 30-minute TWAP, or the last 30 minutes hold fewer than MIN_SAMPLES samples, no new USD intent is made
 * (`Token price is moving — try again in a few minutes`). The samples come once a minute from the
 * spoils-price cron (spoils_price_samples). Samples are evenly spaced, so the TWAP is their mean.
 *
 * SPOILS_PRICE_GUARD=0 turns the guard off (dev without the cron); the default is on.
 */
export const PRICE_GUARD = SHOP_GUARD.INTENT;

export interface PriceSample {
  at: number;
  usd: number;
}

export type GuardResult = { ok: true; usd: number; twap30: number; twap6h: number } | { ok: false; reason: "too_few_samples" | "jump" };

/** The guarded price of a USD intent from `samples` (any order, any age) and the live `spotUsd`. Pure. */
export function guardedPrice(samples: readonly PriceSample[], spotUsd: number, nowMs: number): GuardResult {
  const g = PRICE_GUARD;
  const mean = (xs: readonly PriceSample[]) => xs.reduce((s, x) => s + x.usd, 0) / xs.length;
  const ok = (x: PriceSample) => Number.isFinite(x.usd) && x.usd > 0 && x.at <= nowMs;
  const short = samples.filter((x) => ok(x) && x.at > nowMs - g.TWAP_SHORT_MS);
  const long = samples.filter((x) => ok(x) && x.at > nowMs - g.TWAP_LONG_MS);
  if (short.length < g.MIN_SAMPLES || !(spotUsd > 0) || !Number.isFinite(spotUsd)) return { ok: false, reason: "too_few_samples" };
  const twap30 = mean(short);
  const twap6h = mean(long);
  if (Math.abs(spotUsd / twap30 - 1) > g.JUMP_MAX) return { ok: false, reason: "jump" };
  return { ok: true, usd: Math.min(spotUsd, twap30, twap6h), twap30, twap6h };
}

/**
 * A price-jump hour (HW §10.14 "часы скачков"): some sample of the last JUMP_HOUR_MS sat more than JUMP_MAX off the
 * TWAP 30 min of the samples up to it (only samples with a full short window — MIN_SAMPLES — count). Pure.
 */
export function inJumpHour(samples: readonly PriceSample[], nowMs: number): boolean {
  const g = PRICE_GUARD;
  const xs = samples.filter((x) => Number.isFinite(x.usd) && x.usd > 0 && x.at <= nowMs && x.at > nowMs - g.JUMP_HOUR_MS - g.TWAP_SHORT_MS).sort((a, b) => a.at - b.at);
  let lo = 0;
  let sum = 0;
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i]!;
    sum += x.usd;
    while (xs[lo]!.at <= x.at - g.TWAP_SHORT_MS) sum -= xs[lo++]!.usd;
    const n = i - lo + 1;
    if (x.at <= nowMs - g.JUMP_HOUR_MS || n < g.MIN_SAMPLES) continue;
    if (Math.abs(x.usd / (sum / n) - 1) > g.JUMP_MAX) return true;
  }
  return false;
}

/** A USD price as a player sees it before buying: the same guarded price an intent converts at, or the pause. */
export interface GuardedQuote {
  /** USD per SPOILS the next intent would convert at; null = no price, or paused. */
  usd: number | null;
  /** The guard refuses new USD intents now (`Token price is moving — try again in a few minutes`). */
  moving: boolean;
}

/** Pure: the quote of `spotUsd` with the guard's `samples` (null = the guard is off). */
export function quoteGuarded(samples: readonly PriceSample[] | null, spotUsd: number | null, nowMs: number): GuardedQuote {
  if (spotUsd === null || !(spotUsd > 0) || !Number.isFinite(spotUsd)) return { usd: null, moving: false };
  if (samples === null) return { usd: spotUsd, moving: false };
  const g = guardedPrice(samples, spotUsd, nowMs);
  return g.ok ? { usd: g.usd, moving: false } : { usd: null, moving: true };
}

/**
 * The quote the store (and any USD price shown in SPOILS) shows: the live spot through the same guard createIntent
 * applies (min(spot, TWAP 30 min, TWAP 6 h); the pause on a jump or without samples), so the SPOILS shown are the
 * SPOILS asked. `samples` as in CreateDeps (default: spoils_price_samples when the guard is on).
 */
export async function guardedQuote(
  db: Pick<Db, "execute">,
  spot: { usd: number } | null,
  now: Date,
  samples?: (() => Promise<readonly PriceSample[]>) | null,
): Promise<GuardedQuote> {
  const src = samples === undefined ? (priceGuardEnabled() ? () => recentSamples(db, now) : null) : samples;
  return quoteGuarded(src ? await src() : null, spot?.usd ?? null, now.getTime());
}

/** Is the guard on (SPOILS_PRICE_GUARD, default on)? */
export function priceGuardEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.SPOILS_PRICE_GUARD?.trim() !== "0";
}

/** The samples of the last TWAP_LONG_MS (oldest first). */
export async function recentSamples(db: Pick<Db, "execute">, now: Date): Promise<PriceSample[]> {
  const since = new Date(now.getTime() - PRICE_GUARD.TWAP_LONG_MS);
  const r = await db.execute<{ at: Date | string; usd_per_spoils: number }>(sql`
    select at, usd_per_spoils from spoils_price_samples where at > ${since} and at <= ${now} order by at`);
  return r.rows.map((x) => ({ at: new Date(x.at).getTime(), usd: Number(x.usd_per_spoils) }));
}

export interface SampleDeps {
  /** One reading (default: readSpoilsUsd — the DBC pool's sqrtPrice, Jupiter as the fallback). */
  read?: () => Promise<SpotReading | null>;
  /** A bare USD read, stored as a Jupiter sample (tests and old callers). */
  fetchUsd?: () => Promise<number | null>;
  now?: () => Date;
}

/**
 * The spoils-price cron (once a minute): one sample of the SPOILS price into spoils_price_samples with its source
 * (`dbc` or `jupiter`), and the samples older than a day are pruned. Source (HW §10.14): the DBC pool's on-chain
 * sqrtPrice, Jupiter when the pool gives none (lib/spoils-pay/spot-price.ts — the same reading the routes'
 * spot uses). Returns the sample, or null when no source had a price (nothing written).
 */
export async function samplePrice(db: Db, deps: SampleDeps = {}): Promise<(PriceSample & { source: string }) | null> {
  const now = deps.now?.() ?? new Date();
  const fetchUsd = deps.fetchUsd;
  const reading: SpotReading | null = fetchUsd
    ? await fetchUsd().then((usd) => (usd === null ? null : { usd, source: "jupiter" as const }))
    : await (deps.read ?? (() => readSpoilsUsd()))();
  const usd = reading?.usd ?? null;
  if (reading === null || usd === null || !(usd > 0) || !Number.isFinite(usd)) return null;
  await db.insert(spoilsPriceSamples).values({ at: now, usdPerSpoils: usd, source: reading.source });
  await db.execute(sql`delete from spoils_price_samples where at < ${new Date(now.getTime() - 24 * 3_600_000)}`);
  return { at: now.getTime(), usd, source: reading.source };
}
